'use strict';
const { randomUUID } = require('node:crypto');
function createFollowups({
  db,
  now = Date.now,
  complete,
  deliver,
  recent,
  valid = () => true,
  logger = () => {},
  maxDaily = 2,
}) {
  const events = require('./event-store.cjs').createEventStore(db, { now });
  events.migrateFollowups();
  events.recover('followup');
  let busy = false;
  let timer;
  function cancel(c) {
    events.cancel({ owner: c.accountId, thread: c.threadId, source: 'followup' });
  }
  function schedule(c, anchor, proposal) {
    cancel(c);
    if (
      !proposal ||
      !(
        (c.platform === 'chat' && c.authenticated === true) ||
        (c.platform === 'qq' && c.isPrivate === true && /^[1-9]\d{4,15}$/.test(String(c.userId)))
      )
    ) {
      return null;
    }
    const bounds = { care: [120, 600], waiting: [300, 1800], casual: [600, 3600] };
    const b = bounds[proposal.kind];
    if (
      !b ||
      !Number.isInteger(proposal.delaySeconds) ||
      proposal.delaySeconds < b[0] ||
      proposal.delaySeconds > b[1] ||
      typeof proposal.reason !== 'string'
    ) {
      return null;
    }
    const count = events.activeCount('followup', c.accountId, now() - 86400000);
    if (count >= maxDaily) {
      return null;
    }
    const context = {
      platform: c.platform,
      authenticated: c.authenticated === true,
      isPrivate: c.isPrivate === true,
      userId: c.userId,
      nickname: c.nickname,
      convKey: c.convKey,
      accountId: c.accountId,
      threadId: c.threadId,
      username: c.username,
      role: c.role,
      linkedQQ: c.linkedQQ,
    };
    const id = randomUUID();
    events.enqueue({
      id,
      source: 'followup',
      sourceId: id,
      type: 'silence',
      context,
      payload: { anchor, kind: proposal.kind, reason: proposal.reason.slice(0, 500) },
      due: now() + proposal.delaySeconds * 1000,
    });
    return id;
  }
  async function tick() {
    if (
      busy ||
      require('../heartbeat/index.cjs').busy() ||
      require('../heartbeat/index.cjs').live().state.snapshot().mode === 'Dormancy'
    ) {
      return;
    }
    busy = true;
    try {
      const rows = events.due('followup');
      for (const event of rows) {
        const row = { ...event, ...event.payload };
        const c = row.context;
        if (!valid(c)) {
          cancel(c);
          continue;
        }
        const messages = recent(c);
        if (
          messages.filter((m) => m.role === 'user').at(-1)?.id !== row.anchor ||
          now() - row.due > 3600000
        ) {
          cancel(c);
          continue;
        }
        // Late-night ordinary waiting never turns into nagging. Safety checks remain bounded.
        const hour = Number(
          new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Shanghai',
            hour: '2-digit',
            hourCycle: 'h23',
          }).format(new Date(now()))
        );
        if (row.kind !== 'care' && (hour >= 23 || hour < 8)) {
          cancel(c);
          continue;
        }
        if (!events.transition(row.id, 'pending', 'deciding')) {
          continue;
        }
        try {
          const factScope = require('./turn-context.cjs');
          const r = await factScope.run(async () => {
            const memoryFacts = require('../memory/context-provider.cjs').read(c);
            const facts = factScope.create({
              context: c,
              history: messages,
              input: [{ id: row.id, at: row.due, type: 'followup' }],
              ...memoryFacts,
              receivedAt: row.due,
              previousAt: messages.at(-1)?.created,
              now,
            });
            factScope.bind(facts);
            facts.task({ goal: row.reason, status: 'deciding' });
            return complete(
              factScope.apply([
                {
                  role: 'system',
                  content: require('./conversation-policy.cjs').voice(
                    require('../prompt/templates.cjs').catalog('conversation-policy').followup
                  ),
                },
                {
                  role: 'user',
                  content: JSON.stringify({
                    reason: row.reason,
                    kind: row.kind,
                    elapsedSeconds: Math.floor((now() - row.created) / 1000),
                    messages: messages
                      .slice(-20)
                      .map((m) => ({ role: m.role, text: m.text, created: m.created || null })),
                  }),
                },
              ])
            );
          });
          if (events.get(row.id)?.status !== 'deciding') {
            continue;
          }
          if (
            recent(c)
              .filter((m) => m.role === 'user')
              .at(-1)?.id !== row.anchor
          ) {
            cancel(c);
            continue;
          }
          const v =
            r?.status === 'ok'
              ? JSON.parse(
                  String(r.text)
                    .trim()
                    .replace(/^```(?:json)?\s*|\s*```$/g, '')
                )
              : null;
          if (
            !v ||
            v.send !== true ||
            typeof v.text !== 'string' ||
            !v.text.trim() ||
            v.text.length > 500 ||
            /\[TOOL|\[SEND|\[IGNORE\]/i.test(v.text)
          ) {
            events.transition(row.id, 'deciding', 'skipped');
            continue;
          }
          if (!valid(c)) {
            cancel(c);
            continue;
          }
          const text = require('../pipeline/sanitizer').cleanOutgoingMessage(v.text);
          if (!text || require('../../shared.cjs').safety.reason(text)) {
            throw Error('FOLLOWUP_OUTPUT_REJECTED');
          }
          if (!events.transition(row.id, 'deciding', 'sending')) {
            continue;
          }
          const receipt = await deliver(c, text, row.id);
          if (receipt?.ok !== true && receipt?.status !== 'sent') {
            throw Error('FOLLOWUP_DELIVERY_NOT_CONFIRMED');
          }
          events.transition(row.id, 'sending', 'done', { delivery: 'confirmed' });
        } catch (e) {
          const current = events.get(row.id)?.status;
          if (current === 'sending' || current === 'deciding') {
            events.transition(row.id, current, current === 'sending' ? 'unknown' : 'failed', {
              code: String(e.code || e.message).slice(0, 150),
            });
          }
          logger('[FOLLOWUP] ' + String(e.code || e.name));
        }
      }
    } finally {
      busy = false;
    }
  }
  return {
    schedule,
    cancel,
    cancelOwners(owners) {
      for (const owner of owners) {
        events.cancel({ owner, source: 'followup' });
      }
    },
    tick,
    start() {
      timer = setInterval(
        () =>
          void tick().catch((e) => logger('[FOLLOWUP] tick failed: ' + String(e.code || e.name))),
        15000
      );
      timer.unref?.();
    },
    close() {
      clearInterval(timer);
    },
  };
}
module.exports = { createFollowups };
