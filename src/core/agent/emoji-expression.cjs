'use strict';
const etiquette = require('./emoji-etiquette.cjs');
const library = require('../media/emoji.cjs');
const language = require('../prompt/templates.cjs').catalog('emoji-etiquette');
// Selection is optional and read-only. Delivery remains in the normal tool loop.
function createSelection({
  complete,
  context,
  plan,
  evidence = () => [],
  restricted = () => false,
  random = Math.random,
}) {
  let attempted = false;
  return async ({ text }) => {
    if (attempted || !require('./conversation-policy.cjs').isSocial(plan) || restricted()) {
      return null;
    }
    attempted = true;
    if (evidence().some((e) => ['send_emoji', 'send_file', 'draw_image'].includes(e.name))) {
      return null;
    }
    if (!etiquette.canSuggest(context, random)) {
      return null;
    }
    const recent = etiquette.recent(context);
    const used = new Set(recent);
    const files = library.catalog().filter((n) => !used.has(n));
    if (!files.length) {
      return null;
    }
    try {
      const result = await complete([
        { role: 'system', content: language.selection },
        {
          role: 'user',
          content: JSON.stringify({ input: context.userMessage || '', reply: text, files, recent }),
        },
      ]);
      if (result?.status !== 'ok') {
        return null;
      }
      const value = JSON.parse(
        String(result.text)
          .trim()
          .replace(/^```(?:json)?\s*|\s*```$/g, '')
      );
      return value && files.includes(value.emoji) ? value.emoji : null;
    } catch {
      return null;
    }
  };
}
module.exports = { createSelection };
