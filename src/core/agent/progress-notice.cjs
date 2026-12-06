'use strict';
// A notice is an optional side effect of running work, never its completion.
// One attempt per turn, including failed/unknown delivery; no retry with a new ID.
function createProgressNotice({
  complete,
  deliver,
  dialogue,
  fresh = () => {},
  clean = (x) => x,
  logger = () => {},
  now = Date.now,
}) {
  const started = now();
  let attempted = false;
  return async function notice(archives) {
    if (attempted || !complete) {
      return;
    }
    const pending = archives.filter((a) => !a.complete);
    if (
      !pending.length ||
      (!pending.some((a) => Number(a.total) - Number(a.read) >= 8) && now() - started < 15000)
    ) {
      return;
    }
    attempted = true;
    fresh();
    let result;
    try {
      result = await complete([
        {
          role: 'system',
          content: require('./conversation-policy.cjs').voice(
            require('../prompt/templates.cjs').catalog('conversation-policy').progress
          ),
        },
        {
          role: 'user',
          content: JSON.stringify({
            dialogue,
            archives: pending.map(({ read, total }) => ({ read, total })),
            elapsedSeconds: Math.floor((now() - started) / 1000),
          }),
        },
      ]);
    } catch (e) {
      fresh();
      logger('[TURN] progress_notice_unavailable');
      return;
    }
    fresh();
    if (result?.status !== 'ok') {
      return;
    }
    let value;
    try {
      value = JSON.parse(
        String(result.text)
          .trim()
          .replace(/^```(?:json)?\s*|\s*```$/g, '')
      );
    } catch {
      return;
    }
    if (
      value?.send !== true ||
      typeof value.text !== 'string' ||
      value.text.length > 500 ||
      /\[(?:TOOL|SEND|IGNORE)\b/i.test(value.text)
    ) {
      return;
    }
    const text = clean(value.text).trim();
    if (!text || require('../../shared.cjs').safety.reason(text)) {
      return;
    }
    fresh();
    await deliver(text);
    fresh();
  };
}
module.exports = { createProgressNotice };
