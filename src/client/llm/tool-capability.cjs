'use strict';
const { createHash } = require('node:crypto');
const rejected = new Map();
const TTL = 30 * 60 * 1000;
function key(config) {
  return createHash('sha256')
    .update([config.base_url, config.model, config.api_key].join('\0'))
    .digest('hex');
}
function enabled(config, now = Date.now()) {
  const k = key(config);
  const until = rejected.get(k);
  if (until && until > now) {
    return false;
  }
  rejected.delete(k);
  return true;
}
function reject(config, outcome, now = Date.now()) {
  if (
    ![400, 404, 422].includes(outcome.httpStatus) ||
    !/(?:tools?|function.call|tool_choice)/i.test(outcome.message || '') ||
    !/(?:unsupported|not.support|unknown|unrecognized|not.allowed|unexpected|不支持)/i.test(
      outcome.message || ''
    )
  ) {
    return false;
  }
  if (rejected.size >= 256) {
    rejected.delete(rejected.keys().next().value);
  }
  rejected.set(key(config), now + TTL);
  return true;
}
module.exports = { enabled, reject };
