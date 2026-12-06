'use strict';
const policy = require('../prompt/templates.cjs').catalog('recent-thoughts');
function createObserver({
  complete,
  store,
  persona = () => '',
  now = Date.now,
  logger = () => {},
  cooldownMs = policy.cooldownMs,
}) {
  let busy = false;
  let next = 0;
  let timer;
  const memory = [];
  const pending = () => (store.pending ? store.pending() : memory);
  function schedule() {
    if (timer || !pending().length) {
      return;
    }
    timer = setTimeout(
      () => {
        timer = null;
        void flush();
      },
      Math.max(0, next - now())
    );
    timer.unref?.();
  }
  async function flush() {
    if (busy) {
      return false;
    }
    if (now() < next) {
      schedule();
      return false;
    }
    const batch = pending().slice(0, 8);
    if (!batch.length) {
      return false;
    }
    busy = true;
    next = now() + cooldownMs;
    try {
      const r = await complete([
        {
          role: 'system',
          content: require('../prompt/templates.cjs').render('memory/thought.txt', {
            'doc-persona-style.md': persona(),
          }),
        },
        { role: 'user', content: JSON.stringify({ events: batch.map((e) => e.event) }) },
      ]);
      if (r.status !== 'ok') {
        throw Error(r.code || 'LLM_UNAVAILABLE');
      }
      const result = JSON.parse(
        r.text
          .trim()
          .replace(/^```(?:json)?\s*/, '')
          .replace(/\s*```$/, '')
      );
      if (typeof result.record !== 'boolean') {
        throw Error('INVALID_THOUGHT_DECISION');
      }
      if (result.record) {
        if (typeof result.text !== 'string' || !result.text.trim() || result.text.length > 600) {
          throw Error('INVALID_THOUGHT_TEXT');
        }
        store.append(result.text, {
          ...batch.at(-1).context,
          sourceEvents: batch.map((e) => e.id),
          platforms: [...new Set(batch.map((e) => e.context.platform))],
        });
      }
      const ids = batch.map((e) => e.id);
      if (store.settle) {
        store.settle(ids);
      } else {
        memory.splice(0, batch.length);
      }
      logger('[THOUGHTS] decision=' + (result.record ? 'record' : 'skip'));
      return result.record;
    } catch (e) {
      logger(
        '[THOUGHTS] decision unavailable ' +
          String(e.code || e.message)
            .replace(/[^A-Z_0-9]/g, '')
            .slice(0, 60)
      );
      return false;
    } finally {
      busy = false;
      schedule();
    }
  }
  async function observe(event, context = {}) {
    try {
      const at = event.at || now();
      const localTime = require('../agent/conversation-time.cjs').local(at);
      const value = {
        ...event,
        at,
        ...(localTime ? { localTime, timeZone: 'Asia/Shanghai' } : {}),
        evidence: require('./experience-evidence.cjs').facts(event.evidence || []),
      };
      if (store.enqueue) {
        store.enqueue(value, context);
      } else {
        memory.push({ id: event.id || require('node:crypto').randomUUID(), event: value, context });
      }
      return await flush();
    } catch (e) {
      logger('[THOUGHTS] queue unavailable ' + String(e.code || e.name));
      return false;
    }
  }
  return {
    observe,
    flush,
    start: schedule,
    close() {
      clearTimeout(timer);
      timer = null;
    },
  };
}
let instance;
function live() {
  return (instance ||= createObserver({
    store: require('./recent-thoughts.cjs'),
    persona: () => require('../affection/warning-reply').readPersonaStyle(),
    complete: (messages) =>
      require('../../client/llm').completeLlmResult(messages, 1, {
        purpose: 'recent-thought',
        timeout: policy.timeoutMs,
        maxTokens: policy.maxTokens,
        thinking: false,
      }),
    logger: require('../../utils/logger').log,
  }));
}
module.exports = {
  createObserver,
  observe: (event, c) => live().observe(event, c),
  start: () => live().start(),
};
