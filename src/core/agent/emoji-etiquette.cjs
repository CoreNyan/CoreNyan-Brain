'use strict';
const config = require('../../../config/emoji-etiquette.json');
const language = require('../prompt/templates.cjs').catalog('emoji-etiquette');
function conversation(c = {}) {
  if (c.platform === 'chat') {
    return c.accountId && c.threadId ? 'chat:' + c.accountId + ':' + c.threadId : null;
  }
  if (c.platform === 'qq' || c.isQq) {
    return c.isPrivate && c.userId
      ? 'qq:private:' + c.userId
      : !c.isPrivate && c.groupId
        ? 'qq:group:' + c.groupId
        : null;
  }
  if (['telegram', 'bilibili'].includes(c.platform) && c.authenticated === true) {
    return require(require('../../shared.cjs').ROOT + '/channel-contract.cjs').key(c);
  }
  if (
    c.platform &&
    /^[a-z][a-z0-9_-]{0,31}$/.test(c.platform) &&
    typeof c.fileScope === 'string' &&
    c.fileScope.startsWith('channel:' + c.platform + ':')
  ) {
    return c.fileScope;
  }
  return null;
}
function createEtiquette({ now = Date.now, policy = config } = {}) {
  const attempts = new Map();
  function prune() {
    for (const [k, entry] of attempts) {
      if (now() - entry.at >= policy.retentionMs) {
        attempts.delete(k);
      } else {
        entry.images = entry.images.filter((image) => now() - image.at < policy.retentionMs);
      }
    }
  }
  function recent(context) {
    prune();
    return (attempts.get(conversation(context))?.images || []).map((image) => image.name);
  }
  function canSuggest(context, random = Math.random) {
    prune();
    const at = attempts.get(conversation(context))?.at;
    return (
      (at === undefined || now() - at >= policy.recentWindowMs) &&
      random() < (policy.proactiveChance ?? config.proactiveChance)
    );
  }
  function prepared(context, name) {
    const key = conversation(context);
    if (!key) {
      return;
    }
    prune();
    const images = attempts.get(key)?.images || [];
    if (name && images.some((image) => image.name === name)) {
      const error = Error('EMOJI_RECENTLY_USED_SELECT_ANOTHER');
      error.code = error.message;
      throw error;
    }
    if (name) {
      images.push({ name, at: now() });
    }
    attempts.delete(key);
    attempts.set(key, {
      at: now(),
      images: images.slice(-(policy.maxRecentEmojis || config.maxRecentEmojis)),
    });
    while (attempts.size > policy.maxConversations) {
      attempts.delete(attempts.keys().next().value);
    }
  }
  function guidance(context) {
    prune();
    const at = attempts.get(conversation(context))?.at;
    const names = require('../media/emoji.cjs').catalog();
    const used = new Set(recent(context));
    const baseline =
      language.baseline +
      (names.length
        ? require('../prompt/templates.cjs').render('tools/emoji-candidates.txt') +
          JSON.stringify(names.map((name) => ({ name, recentlyUsed: used.has(name) })))
        : '');
    if (at === undefined) {
      return baseline;
    }
    const elapsed = Math.max(0, now() - at);
    const values = { seconds: Math.floor(elapsed / 1000), minutes: policy.recentWindowMs / 60000 };
    return (
      baseline +
      '\n' +
      language[elapsed < policy.recentWindowMs ? 'recent' : 'older'].replace(
        /\{(\w+)\}/g,
        (_, k) => values[k]
      ) +
      '\n' +
      language.variety.replace('{names}', JSON.stringify(recent(context)))
    );
  }
  return { prepared, guidance, recent, canSuggest };
}
module.exports = { conversation, createEtiquette, ...createEtiquette() };
