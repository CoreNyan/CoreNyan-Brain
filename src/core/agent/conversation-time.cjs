'use strict';
const language = require('../prompt/templates.cjs').catalog('conversation-time');
const timeZone = 'Asia/Shanghai';
const formatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
function valid(at) {
  return (
    typeof at === 'number' &&
    Number.isFinite(at) &&
    at > 0 &&
    Number.isFinite(new Date(at).getTime())
  );
}
function local(at) {
  return valid(at) ? formatter.format(new Date(at)) : null;
}
function snapshot({ now = Date.now(), previousAt = null, receivedAt = null } = {}) {
  const localTime = local(now);
  if (!localTime) {
    throw Error('INVALID_CONVERSATION_TIME');
  }
  const hour = Number(localTime.slice(11, 13));
  return {
    source: 'server-clock',
    timeZone,
    at: now,
    iso: new Date(now).toISOString(),
    localTime,
    period:
      hour < 6 ? '凌晨' : hour < 12 ? '上午' : hour < 13 ? '中午' : hour < 18 ? '下午' : '晚上',
    receivedAt: local(receivedAt),
    previousMessageAt: local(previousAt),
    gapSeconds:
      valid(previousAt) && valid(receivedAt) && receivedAt >= previousAt
        ? Math.floor((receivedAt - previousAt) / 1000)
        : null,
  };
}
function stamp(text, at) {
  return (valid(at) ? '[发送时间 ' + local(at) + ' ' + timeZone + ']\n' : '') + String(text || '');
}
function withTime(text, context = snapshot(), { concise = false } = {}) {
  return (
    String(text).replace(/\n?<runtime-clock>[\s\S]*?<\/runtime-clock>/g, '') +
    '\n' +
    require('../prompt/templates.cjs').render('context/clock.txt', {
      guidance: concise ? language.chatGuidance : language.guidance,
      clock: JSON.stringify(context),
    })
  );
}
// Reserved transcript metadata must never become a visible chat bubble.
function stripMetadata(text) {
  return String(text)
    .replace(
      /(?:^|\n)[ \t]*\[发送时间 \d{4}-\d{2}-\d{2}(?:[^\]\r\n]{0,64})?\][ \t]*(?:\r?\n|$)/g,
      '\n'
    )
    .trim();
}
module.exports = { snapshot, local, stamp, withTime, stripMetadata };
