'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const clock = require('./conversation-time.cjs');
const scope = new AsyncLocalStorage();
const copy = (value) => structuredClone(value);
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      freeze(child);
    }
    Object.freeze(value);
  }
  return value;
}
function eventTime(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : null;
}
function create({
  context,
  input = [],
  history = [],
  timeline = [],
  notes = '',
  capabilities = [],
  profiles = [],
  receivedAt,
  previousAt,
  now = Date.now,
  id = randomUUID(),
}) {
  const c = context || {};
  const platform = c.platform;
  if (!['chat', 'qq', 'mc', 'telegram', 'bilibili'].includes(platform)) {
    throw Error('TURN_CONTEXT_PLATFORM_INVALID');
  }
  if (
    platform === 'chat' &&
    (c.authenticated !== true || !/^[a-f0-9-]{36}$/i.test(String(c.accountId || '')))
  ) {
    throw Error('TURN_CONTEXT_ACCOUNT_INVALID');
  }
  if (['telegram', 'bilibili'].includes(platform)) {
    require(require('../../shared.cjs').ROOT + '/channel-contract.cjs').validate(c);
  }
  const subject = String(platform === 'chat' ? c.accountId : c.userId || '');
  if (!subject) {
    throw Error('TURN_CONTEXT_ACTOR_MISSING');
  }
  const privateScope = platform === 'chat' || c.isPrivate === true;
  const matches = profiles.filter((p) =>
    platform === 'chat'
      ? (p.chatAccountIds || []).includes(subject)
      : platform === 'qq' && (p.identities?.qq || []).map(String).includes(subject)
  );
  // Ambiguous mappings never select the first person or merge records.
  const profile = matches.length === 1 ? matches[0] : null;
  const actor = {
    platform,
    id: subject,
    canonicalId: profile?.key || platform + ':' + subject,
    identityStatus: matches.length > 1 ? 'ambiguous' : profile ? 'verified' : 'channel-only',
    name: String(c.username || c.nickname || ''),
    role: String(c.role || 'user'),
  };
  const conversation = {
    id: String(c.threadId || c.convKey || ''),
    platform,
    privacy: privateScope ? 'private' : 'group',
    groupId: privateScope ? null : String(c.groupId || ''),
  };
  const base = freeze(
    copy({
      version: 1,
      id,
      actor,
      conversation,
      input,
      history: {
        channel: history,
        timeline: privateScope && matches.length <= 1 ? timeline : [],
        notes: privateScope && matches.length <= 1 ? notes : '',
      },
      capabilities: [...new Set(capabilities)].sort(),
    })
  );
  let task = freeze({ goal: '', status: 'pending', receipts: [], unknown: false });
  let inputs = base.input;
  let presentedHistoryIds = [];
  return {
    snapshot() {
      return freeze({
        ...base,
        history: { ...base.history, presentedIds: presentedHistoryIds },
        input: inputs,
        time: freeze(
          clock.snapshot({
            now: now(),
            receivedAt: eventTime(receivedAt),
            previousAt: eventTime(previousAt),
          })
        ),
        task,
      });
    },
    presentHistory(ids) {
      presentedHistoryIds = freeze([...new Set(ids)]);
    },
    addInput(values) {
      inputs = freeze(copy([...inputs, ...values]));
    },
    task(value) {
      task = freeze(copy({ ...task, ...value }));
      return task;
    },
    receipt(call, result) {
      let value = result;
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value);
        } catch {
          value = { data: value };
        }
      }
      const unknown =
        value?.status === 'unknown' ||
        /RESULT_UNKNOWN|DELIVERY_IN_PROGRESS/.test(String(value?.error || value?.code || ''));
      const pending = [
        'queued',
        'pending',
        'running',
        'in_progress',
        'accepted',
        'reserved',
      ].includes(value?.status);
      const status = unknown
        ? 'unknown'
        : value?.ok === false || value?.error
          ? 'failed'
          : !pending &&
              (value?.ok === true || ['sent', 'done', 'completed', 'ready'].includes(value?.status))
            ? 'confirmed'
            : 'unconfirmed';
      const entry = {
        callId: call.id || null,
        name: call.name,
        status,
        fileId: value?.file?.id || null,
      };
      task = freeze({
        ...task,
        receipts: [...task.receipts, entry].slice(-32),
        unknown: task.unknown || unknown,
      });
      return entry;
    },
  };
}
function run(fn) {
  return scope.run({ facts: null }, fn);
}
function bind(facts) {
  const active = scope.getStore();
  if (!active) {
    throw Error('TURN_CONTEXT_SCOPE_MISSING');
  }
  active.facts = facts;
}
function current() {
  return scope.getStore()?.facts?.snapshot() || null;
}
function receipt(call, result) {
  return scope.getStore()?.facts?.receipt(call, result);
}
function task(value) {
  return scope.getStore()?.facts?.task(value);
}
function compact(facts) {
  if (!facts) {
    return null;
  }
  const { version, id, actor, conversation, time, task, capabilities } = facts;
  const social = ['conversation', 'support'].includes(task.mode);
  return {
    version,
    id,
    actor,
    conversation,
    time,
    task: social
      ? {
          status: task.status,
          receipts: task.receipts,
          unknown: task.unknown,
          restricted: task.restricted,
        }
      : task,
    capabilities,
    inputEvents: facts.input.map((m) => ({ id: m.id || null, at: m.at || null })),
    recentFacts: (social
      ? []
      : require('../memory/identity-context.cjs')
          .withoutLocalHistory(
            facts.history.timeline,
            { platform: facts.conversation.platform, threadId: facts.conversation.id },
            facts.history.presentedIds || []
          )
          .slice(-8)
    ).map((m) => ({
      platform: m.platform,
      at: m.at,
      role: m.role,
      text: String(m.text || '').slice(0, 700),
      status: m.status,
      files: m.files,
      task: m.task,
    })),
    historyEvents: facts.history.channel
      .map((m) => ({ id: m.id || null, at: m.at || m.created || null }))
      .slice(-32),
  };
}
function apply(messages, facts = current(), { chatTools = false } = {}) {
  if (!facts) {
    return messages;
  }
  const projection = compact(facts);
  if (chatTools) {
    projection.capabilities = require('./tool-contract.cjs')
      .moduleCatalog(facts.capabilities)
      .map((m) => m.id);
  }
  const note =
    '\n' +
    require('../prompt/templates.cjs').render('context/turn.txt', {
      guidance: require('../prompt/templates.cjs').catalog('turn-context').guidance,
      turn: JSON.stringify(projection),
    });
  const out = messages.map((m) => ({ ...m }));
  let index = out.findIndex((m) => m.role === 'system');
  if (index < 0) {
    out.unshift({ role: 'system', content: '' });
    index = 0;
  }
  out[index].content =
    clock.withTime(
      String(out[index].content).replace(/\n?<runtime-turn>[\s\S]*?<\/runtime-turn>/g, ''),
      facts.time,
      { concise: chatTools }
    ) + note;
  return out;
}
module.exports = { create, run, bind, current, receipt, task, apply, compact, eventTime };
