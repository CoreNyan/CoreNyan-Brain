'use strict';
const { audience } = require('../intent/audience');
const safety = require('../../safety/index.cjs');
function seedRequest(_packet = {}) {
  // FreeCore 已暂时关服休整，禁用消息入口自动发起远程游戏服种子 RPC 查询（避免无意义的 6.5s 超时阻塞）
  return null;
}
function parseSeedResult(raw, request) {
  const rows = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const m = line.match(
      /^\[(survival|technical)\]\s+WORLD_SEED\|([A-Za-z0-9_.-]{1,32})\|(-?\d{1,19})$/
    );
    if (
      !m ||
      (request.server && request.server !== m[1]) ||
      (request.world && request.world !== m[2])
    ) {
      continue;
    }
    try {
      const n = BigInt(m[3]);
      if (n < -(2n ** 63n) || n > 2n ** 63n - 1n) {
        continue;
      }
    } catch {
      continue;
    }
    rows.push({ server: m[1], world: m[2], seed: m[3], fitsSingleBubble: true });
  }
  return {
    request,
    rows,
    status: rows.length ? 'verified' : 'unavailable',
    receipt: safety.scrub(String(raw || '')).slice(0, 2400),
  };
}
function seedContext(facts = []) {
  if (!facts.length) {
    return '';
  }
  return (
    require('../prompt/templates.cjs').render('context/world-seed-label.txt') +
    JSON.stringify(facts) +
    require('../prompt/templates.cjs').render('context/world-seed-guidance.txt')
  );
}
function seedReplyIssue(reply, facts = []) {
  if (!facts.length) {
    return '';
  }
  const blocks = [
    ...String(reply || '').matchAll(/\[SEND:qq_group:(\d+):reply:(-?\d+)\]([\s\S]*?)\[\/SEND\]/g),
  ];
  for (const [, sender, message, text] of blocks) {
    const relevant = facts.filter(
      (f) => f.request.senderId === sender && f.request.messageId === message
    );
    if (/种子|(?<![\d.])-?\d{6,20}(?![\d.])/i.test(text) && !relevant.length) {
      return 'SEED_ANSWER_WRONG_MESSAGE';
    }
    if (relevant.length) {
      const issue = seedReplyIssue(text, relevant);
      if (issue) {
        return issue;
      }
    }
  }
  const text = String(reply || '').replace(/\[(?:\/?SEND|CHANNEL)[^\]]*\]/gi, '');
  if (
    /(?:种子.{0,14}(?:没权限|无权限|权限不足|机密|保密|不能公开|需.{0,3}服主)|(?:问|找|联系|请示).{0,6}服主|需要.{0,6}(?:OP|权限|授权))/.test(
      text
    )
  ) {
    return 'INVENTED_SEED_PERMISSION';
  }
  if (
    facts.some((f) => f.rows.length) &&
    /种子.{0,8}(?:超长|放不下|太长|不能发|无法发送)/.test(text)
  ) {
    return 'FALSE_SEED_LENGTH_REFUSAL';
  }
  const allowed = new Set(facts.flatMap((f) => f.rows.map((r) => r.seed)));
  for (const m of text.matchAll(/(?<![\d.])-?\d{6,20}(?![\d.])/g)) {
    if (!allowed.has(m[0])) {
      return 'UNGROUNDED_SEED_NUMBER';
    }
  }
  for (const m of text.matchAll(/(?:种子|seed)\s*(?:是|为|[:：=])?\s*(-?\d{1,20})(?![\d.])/gi)) {
    if (!allowed.has(m[1])) {
      return 'UNGROUNDED_SEED_NUMBER';
    }
  }
  return '';
}
module.exports = { seedRequest, parseSeedResult, seedContext, seedReplyIssue };
