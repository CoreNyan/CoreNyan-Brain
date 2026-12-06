'use strict';
const templates = require('./templates.cjs');
const ALLOWED = new Set([
  'sit-alert',
  'freecore-welcome',
  'freecore-spark',
  'animation-frame',
  'animation-review',
  'video-scene',
  'video-review',
  'video-reference',
]);
function render(name, values = {}) {
  if (!ALLOWED.has(name) || !values || Array.isArray(values) || typeof values !== 'object') {
    throw Error('UNKNOWN_GATEWAY_PROMPT');
  }
  return templates.render('platform/' + name + '.txt', values);
}
module.exports = { render };
