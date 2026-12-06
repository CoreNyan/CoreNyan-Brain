'use strict';

// Deliberately narrow: frequency alone, mentioning “机器人”, and ordinary questions
// are not harassment. Event identity and content similarity are separate concerns.
const WINDOW_MS = 10 * 60 * 1000;
const QUIET_RESET_MS = 6 * 60 * 60 * 1000;
const MAX_WARNINGS = 2;
const THRESHOLD = 3;
const DISINTEREST_THRESHOLD = 4;
function normalizeState(raw = {}) {
  const nonnegative = (value) => Math.max(0, Number(value) || 0);
  return {
    events: (Array.isArray(raw.events) ? raw.events : [])
      .filter((e) => e && typeof e.id === 'string' && Number.isFinite(e.at))
      .slice(-512),
    warningEvents: (Array.isArray(raw.warningEvents) ? raw.warningEvents : [])
      .filter((e) => e && typeof e.id === 'string' && Number.isFinite(e.at))
      .slice(-64),
    warningAttempts: (Array.isArray(raw.warningAttempts)
      ? raw.warningAttempts
      : Array.isArray(raw.warningEvents)
        ? raw.warningEvents.map((e) => ({ ...e, status: 'sent' }))
        : []
    )
      .filter((e) => e && typeof e.id === 'string' && Number.isFinite(e.at))
      .map((e) => ({ id: e.id, at: e.at, status: e.status === 'sent' ? 'sent' : 'reserved' }))
      .slice(-64),
    warningsSent: Math.min(MAX_WARNINGS, nonnegative(raw.warningsSent)),
    active: raw.active === true,
    lastBadAt: nonnegative(raw.lastBadAt),
    suppressedUntil: nonnegative(raw.suppressedUntil),
    lastNegativeAt: nonnegative(raw.lastNegativeAt),
  };
}
function stateAt(raw, at) {
  const state = normalizeState(raw);
  if (state.active && at >= state.suppressedUntil && at - state.lastBadAt >= QUIET_RESET_MS) {
    state.active = false;
    state.warningsSent = 0;
    state.suppressedUntil = 0;
    state.warningAttempts = [];
    state.warningEvents = [];
  }
  return state;
}
function classify(input = {}) {
  if (input.essentialHelp === true || input.helpContinuation === true) {
    return null;
  }
  const source = String(input.userText || '').trim();
  const mentioned =
    input.actualMention === true ||
    /\[CQ:at,qq=3055581141(?:,[^\]]*)?\]|[@＠]\s*(?:CoreNyan|小可|可可)(?:\b|\s|[，,。！？!?]|$)/iu.test(
      source
    );
  const content = source
    .replace(/\[CQ:at,qq=3055581141(?:,[^\]]*)?\]/giu, '')
    .replace(/[@＠]\s*(?:CoreNyan|小可|可可|傲娇机器人)/giu, '')
    .trim();
  const insult =
    /^(?:你|小可|CoreNyan)?\s*(?:是个?|就是|真是|真|个)?\s*(?:傻逼|傻批|智障|废物|滚开|fuck you|idiot)[啊呀吧！!。\s]*$/iu.test(
      content
    );
  if (insult && (mentioned || input.isPrivate === true)) {
    return { kind: 'direct_insult', content };
  }
  if (!mentioned && input.isPrivate !== true && input.addressed !== true) {
    return null;
  }
  // Boredom is not abuse: count only directed guessing/bait loops or a
  // grounded semantic finding validated by the store, never message frequency alone.
  if (
    input.semanticDisinterest === true ||
    /^(?:你猜(?:我(?:今天|刚才|刚刚)?(?:午饭|晚饭|早饭|吃|喝|在|拿|想|做|有|穿|买|是)|左手|右手|哪只手|哪边|几(?:个|碗|口|次)).{0,60}|(?:嘿嘿[，,\s]*)?(?:骗你的|逗你的|逗你玩|开玩笑的)[呢啊呀！!。\s]*|(?:又|再)(?:来)?(?:骗你|逗你|耍你|逗你玩|逗你的)[玩呢啊呀！!。\s]*|(?:没事|没啥事|没什么事)[，,\s]*(?:就|就是)?(?:叫叫你|逗逗你|想叫你|喊喊你|找你玩)[呀啊呢！!。\s]*)$/u.test(
      content
    )
  ) {
    return { kind: 'repeated_uninteresting_bait', content };
  }
  if (!mentioned && input.isPrivate !== true) {
    return null;
  }
  // A single label is not harassment; the store requires three distinct
  // directed transport events before any warning or harassment penalty.
  if (/^(?:机器人|bot|人机|大妈)[\s!！?？。~～]*$/iu.test(content)) {
    return { kind: 'repeated_directed_taunt', content };
  }
  if (
    !content ||
    /^[\p{P}\p{S}\p{N}\s\uFE0F\u200D]+$/u.test(content) ||
    /^(?:哈{2,}|嘿{2,}|呵{2,}|啊{2,}|喂{2,}|在吗|说话|怎么不说话了?|回我|理我)[\s!！?？。~～]*$/u.test(
      content
    ) ||
    /^(.)\1{3,}$/u.test(content)
  ) {
    return { kind: 'repeated_empty_mention', content };
  }
  return null;
}
function decision(raw, at) {
  const state = stateAt(raw, at);
  const warningAttempts = Math.max(
    state.warningsSent,
    new Set(state.warningAttempts.map((e) => e.id)).size
  );
  return {
    active: state.active,
    warningsSent: state.warningsSent,
    warningAttempts,
    action: !state.active ? null : warningAttempts < MAX_WARNINGS ? 'warn' : 'ignore',
    suppressedUntil: state.suppressedUntil,
  };
}
module.exports = {
  WINDOW_MS,
  QUIET_RESET_MS,
  MAX_WARNINGS,
  THRESHOLD,
  DISINTEREST_THRESHOLD,
  normalizeState,
  stateAt,
  classify,
  decision,
};
