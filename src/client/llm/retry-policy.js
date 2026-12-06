'use strict';
const bounded = (value, fallback, min, max) =>
  Number.isInteger(value) && value >= min && value <= max ? value : fallback;
const PINNED = new Set([
  'safety_blocked',
  'invalid_token',
  'model_access_denied',
  'http_401',
  'http_403',
]);
function errorCategory({ status, code, httpStatus, message }) {
  const text = `${code || ''} ${message || ''}`;
  if (
    status === 'blocked' ||
    /prompt_blocked|prohibited_content|content_filter|safety/i.test(text)
  ) {
    return 'safety_blocked';
  }
  if (
    /invalid[ _-]?(?:token|api[ _-]?key)|token.{0,16}(?:expired|invalid)|incorrect api key/i.test(
      text
    )
  ) {
    return 'invalid_token';
  }
  if (
    /no access to model|model.{0,30}(?:access denied|permission)|permission.{0,30}model/i.test(text)
  ) {
    return 'model_access_denied';
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return `http_${httpStatus}`;
  }
  if (code === 'get_channel_failed') {
    return 'no_channel';
  }
  if (status === 'timeout') {
    return 'timeout';
  }
  if (status === 'empty') {
    return 'empty_response';
  }
  if (code === 'INVALID_JSON') {
    return 'invalid_json';
  }
  if (httpStatus >= 400) {
    return `http_${httpStatus}`;
  }
  if (code === 'RESPONSE_ERROR' || /^(?:E[A-Z_]+|NETWORK_ERROR)$/.test(String(code || ''))) {
    return 'network_error';
  }
  return 'api_error';
}
function createRetryPolicy(config = {}, legacyAttempts = 2, opts = {}) {
  const settings = config.llm?.retry || {};
  const rules =
    settings.retries_by_error &&
    typeof settings.retries_by_error === 'object' &&
    !Array.isArray(settings.retries_by_error)
      ? settings.retries_by_error
      : {};
  const original = bounded(Number(legacyAttempts), 1, 1, 3);
  const maxAttempts = bounded(
    opts.maxAttempts,
    bounded(settings.max_total_attempts, 6, 1, 21),
    1,
    21
  );
  const delayMs = bounded(settings.delay_ms, 800, 0, 60000);
  function decide(outcome, attempt, used) {
    if (
      outcome.status === 'ok' ||
      outcome.status === 'truncated' ||
      ['INVALID_ENDPOINT', 'HTTP_REDIRECT'].includes(outcome.code) ||
      attempt >= maxAttempts
    ) {
      return { retry: false };
    }
    const category = outcome.category || errorCategory(outcome);
    // Exact API code overrides category; HTTP fallback and defaults remain configurable.
    const keys = [
      outcome.code,
      category,
      outcome.httpStatus ? `http_${outcome.httpStatus}` : null,
      outcome.httpStatus >= 500 ? 'http_5xx' : null,
      'default',
    ];
    const key = keys.find((k) => k && bounded(rules[k], null, 0, 20) !== null);
    if (!key) {
      return {
        retry: !outcome.terminal && attempt < original,
        key: 'legacy',
        sameModel: false,
        delayMs,
      };
    }
    const limit = rules[key];
    return {
      retry: (used.get(key) || 0) < limit,
      key,
      limit,
      sameModel: PINNED.has(category),
      delayMs,
    };
  }
  return { decide, maxAttempts, delayMs };
}
// Error-specific limits apply to revisits of this preset, never pin the route.
function routeRetry(preset, state) {
  if (!state.count) {
    return { allowed: true };
  }
  if (
    ['INVALID_ENDPOINT', 'HTTP_REDIRECT', 'HTTP_401', 'HTTP_403', 'HTTP_404'].includes(
      state.last?.code
    )
  ) {
    return { allowed: false };
  }
  const settings = preset.retry || {};
  const rules = settings.retries_by_error || {};
  const result = state.last;
  const keys = [
    result.code,
    result.category || errorCategory(result),
    result.httpStatus ? 'http_' + result.httpStatus : null,
    result.httpStatus >= 500 ? 'http_5xx' : null,
    'default',
  ];
  const key = keys.find((k) => k && bounded(rules[k], null, 0, 20) !== null) || 'unconfigured';
  return {
    allowed: key === 'unconfigured' || (state.retries.get(key) || 0) < rules[key],
    key,
    delayMs: bounded(settings.delay_ms, 800, 0, 60000),
  };
}
module.exports = { createRetryPolicy, errorCategory, routeRetry };
