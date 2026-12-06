'use strict';
const { randomUUID } = require('node:crypto');
const POLICY = require('../../../heartbeat-policy.json');
const SOURCES = [
  'heartbeat-time',
  'heartbeat-physiology',
  'heartbeat-meal',
  'heartbeat-life',
  'heartbeat-platform',
];
function createScheduler({
  db,
  state,
  run,
  busy = () => false,
  enabled = () => true,
  now = Date.now,
  logger = () => {},
  completed = () => {},
  policy = POLICY,
}) {
  const events = require('../agent/event-store.cjs').createEventStore(db, { now });
  for (const source of SOURCES) {
    events.recover(source);
  }
  let running = false;
  let timer;
  function target() {
    try {
      const shared = require('../../shared.cjs');
      if (shared.enabled('telegram')) {
        const contract = require(shared.ROOT + '/channel-contract.cjs');
        const owners = new Set(
          (shared.config().identity?.platformOwners?.telegram || []).map(String)
        );
        const candidates = [];
        for (const r of db
          .prepare(
            "SELECT context FROM agent_events WHERE source IN ('channel-conversation','channel-turn') AND type='message' ORDER BY created DESC LIMIT 20"
          )
          .all()) {
          candidates.push(r.context);
        }
        if (
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_messages'")
            .get()
        ) {
          for (const r of db
            .prepare('SELECT context FROM channel_messages ORDER BY created DESC LIMIT 20')
            .all()) {
            candidates.push(r.context);
          }
        }
        for (const raw of candidates) {
          const ctx = JSON.parse(raw);
          if (
            ctx?.platform === 'telegram' &&
            ctx.authenticated === true &&
            ctx.transportAccountId &&
            ctx.userId &&
            (!owners.size || owners.has(String(ctx.userId)))
          ) {
            const priv = {
              platform: 'telegram',
              authenticated: true,
              transportAccountId: String(ctx.transportAccountId),
              conversationId: String(ctx.userId),
              topicId: null,
              userId: String(ctx.userId),
              nickname: ctx.nickname || shared.config().identity?.ownerName || 'LynnH',
              isPrivate: true,
              groupId: '',
              replyToId: null,
              isOwner: true,
              role: 'owner',
            };
            priv.convKey = contract.key(priv);
            return priv;
          }
        }
      }
    } catch {}
    const row = db
      .prepare(
        "SELECT context FROM agent_events WHERE source IN ('chat-turn','channel-turn','channel-conversation') AND type='message' ORDER BY created DESC LIMIT 1"
      )
      .get();
    return row ? JSON.parse(row.context) : null;
  }
  const owner = (c) =>
    ['telegram', 'bilibili'].includes(c.platform)
      ? require(require('../../shared.cjs').ROOT + '/channel-contract.cjs').owner(c)
      : String(c.accountId || c.userId);
  const thread = (c) => String(c.threadId || c.convKey);
  function schedule(c, seconds, task) {
    if (
      !Number.isInteger(seconds) ||
      seconds < 1 ||
      seconds > 366 * 86400 ||
      typeof task !== 'string' ||
      !task.trim() ||
      task.length > 2000
    ) {
      throw Error('INVALID_SCHEDULE');
    }
    const id = randomUUID();
    const due = now() + seconds * 1000;
    events.enqueue({
      id,
      source: 'heartbeat-time',
      sourceId: id,
      type: 'periodic',
      context: c,
      payload: { kind: 'TimeHeartbeat', task },
      due,
    });
    return { ok: true, id, due, task };
  }
  function list(c) {
    return {
      ok: true,
      tasks: db
        .prepare(
          "SELECT id,due,status,payload FROM agent_events WHERE source='heartbeat-time' AND owner=? AND thread=? ORDER BY due DESC LIMIT 50"
        )
        .all(owner(c), thread(c))
        .map((r) => ({ ...r, task: JSON.parse(r.payload).task, payload: undefined })),
    };
  }
  function cancel(c, id) {
    const row = events.get(id);
    if (
      !row ||
      row.source !== 'heartbeat-time' ||
      row.owner !== owner(c) ||
      row.thread !== thread(c)
    ) {
      throw Error('SCHEDULE_NOT_FOUND');
    }
    return { ok: events.transition(id, 'pending', 'cancelled'), id };
  }
  function recent(c) {
    return db
      .prepare(
        "SELECT id,source,created,status,result FROM agent_events WHERE source LIKE 'heartbeat-%' AND owner=? AND thread=? AND status NOT IN ('pending','deciding') ORDER BY created DESC LIMIT 5"
      )
      .all(owner(c), thread(c))
      .map((r) => ({ ...r, result: r.result ? JSON.parse(r.result) : null }));
  }
  function enqueue(source, kind, task, c) {
    return events.enqueue({
      source,
      sourceId: randomUUID(),
      type: 'periodic',
      context: c,
      payload: { kind, task, lifeMode: state.snapshot().mode },
    });
  }
  async function tick() {
    if (running || !enabled() || policy.enabled === false) {
      return;
    }
    running = true;
    try {
      state.advance();
      if (busy()) {
        return;
      }
      const c = target();
      if (c) {
        const snapshot = state.snapshot();
        const meal = snapshot.currentMeal;
        // One global opportunity per meal, independent of channel and life heartbeat cadence.
        if (
          snapshot.mode === 'Awake' &&
          meal &&
          !meal.eaten &&
          !db
            .prepare("SELECT 1 FROM agent_events WHERE source='heartbeat-meal' AND source_id=?")
            .get(meal.id)
        ) {
          events.enqueue({
            source: 'heartbeat-meal',
            sourceId: meal.id,
            type: 'periodic',
            context: c,
            payload: {
              kind: 'MealHeartbeat',
              task: require('../prompt/templates.cjs').render('heartbeat/meal-time.txt'),
              mealId: meal.id,
              lifeMode: snapshot.mode,
            },
          });
        }
        if (state.snapshot().mode === 'Awake' && state.snapshot().nextLifeAt <= now()) {
          enqueue(
            'heartbeat-life',
            'LifeHeartbeat',
            require('../prompt/templates.cjs').render('heartbeat/activity-choice.txt'),
            c
          );
          state.nextLife();
        }
        const advice = state.physiology();
        if (advice) {
          enqueue('heartbeat-physiology', 'PhysiologyHeartbeat', advice, c);
          state.reservePhysiology();
        }
      }
      for (const source of SOURCES) {
        for (const event of events.due(source, 1)) {
          if (busy()) {
            return;
          }
          // A state transition supersedes ordinary reviews queued under the old mode.
          if (
            ['heartbeat-life', 'heartbeat-physiology', 'heartbeat-meal'].includes(source) &&
            (event.created < state.snapshot().modeEnteredAt ||
              (event.payload.lifeMode && event.payload.lifeMode !== state.snapshot().mode))
          ) {
            events.transition(event.id, 'pending', 'cancelled', { code: 'LIFE_STATE_CHANGED' });
            continue;
          }
          if (source === 'heartbeat-meal') {
            const meal = state.snapshot().currentMeal;
            if (!meal || meal.id !== event.payload.mealId || meal.eaten) {
              events.transition(event.id, 'pending', 'cancelled', {
                code: 'MEAL_WINDOW_CLOSED_OR_EATEN',
              });
              continue;
            }
          }
          if (
            event.payload.platform &&
            !require('../../shared.cjs').enabled(event.payload.platform)
          ) {
            continue;
          }
          if (
            ['heartbeat-platform', 'heartbeat-life', 'heartbeat-meal'].includes(event.source) &&
            state.snapshot().mode === 'Dormancy'
          ) {
            continue;
          }
          if (!events.transition(event.id, 'pending', 'deciding')) {
            continue;
          }
          try {
            const result = await run({
              ...event,
              recent: recent(event.context),
              journal: events.journal(event.id),
            });
            const uncertain = events
              .journal(event.id)
              .receipts()
              .some(
                (r) => !r.read_only && ['reserved', 'unknown', 'unconfirmed'].includes(r.status)
              );
            events.transition(
              event.id,
              'deciding',
              uncertain ? 'unknown' : result?.blocked ? 'failed' : 'done',
              result
            );
            if (!uncertain && !result?.blocked) {
              completed({ ...event, journal: events.journal(event.id) }, result);
            }
          } catch (error) {
            const uncertain = events
              .journal(event.id)
              .receipts()
              .some(
                (r) => !r.read_only && ['reserved', 'unknown', 'unconfirmed'].includes(r.status)
              );
            const yielded = error.message === 'HEARTBEAT_YIELDED_TO_CONVERSATION';
            events.transition(
              event.id,
              'deciding',
              uncertain ? 'unknown' : yielded ? 'pending' : 'failed',
              { code: error.code || error.message }
            );
            logger('[HEARTBEAT] ' + event.payload.kind + ' ' + error.message);
          }
        }
      }
    } finally {
      running = false;
    }
  }
  return {
    schedule,
    list,
    cancel,
    recent,
    tick,
    start() {
      if (timer) {
        return;
      }
      void tick().catch((e) => logger('[HEARTBEAT] ' + e.message));
      timer = setInterval(
        () => void tick().catch((e) => logger('[HEARTBEAT] ' + e.message)),
        policy.tickMs
      );
      timer.unref?.();
    },
    close() {
      clearInterval(timer);
    },
  };
}
module.exports = { createScheduler };
