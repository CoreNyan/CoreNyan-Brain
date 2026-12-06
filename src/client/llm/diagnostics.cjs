'use strict';
const { randomUUID } = require('node:crypto');
const { scrub } = require('../../safety/index.cjs');
const { log } = require('../../utils/logger');
const TRANSPORT_REASONS = Object.freeze({
  HTTP_REDIRECT:
    '接口返回 HTTP 重定向，请使用服务商提供的 HTTPS 完整 API 地址；未向跳转目标转发密钥。',
  ECONNREFUSED:
    'Connection refused; the service is stopped or the configured port is not listening.',
  ECONNRESET: 'The peer closed the connection before the response completed.',
  ENOTFOUND: 'The endpoint hostname could not be resolved.',
  EAI_AGAIN: 'DNS lookup temporarily failed.',
  TIMEOUT: 'The model request exceeded its time limit.',
});

// Diagnostics contain transport metadata only, never messages, response bodies
// or the endpoint's credentials, path, query string and fragment.
function endpointOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return 'INVALID_ENDPOINT';
  }
}
function diagnosticText(value) {
  return scrub(String(value ?? '').slice(0, 4096))
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .slice(0, 300);
}
function failureReason(code, message) {
  return TRANSPORT_REASONS[code] || diagnosticText(message || code);
}
function event(name, fields) {
  const safe = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      typeof value === 'string' ? diagnosticText(value) : value,
    ])
  );
  // The endpoint is administrative transport metadata, not chat content.
  // It is supplied only after URL.origin strips credentials and query data.
  if (fields.endpoint) {
    safe.endpoint = fields.endpoint;
  }
  log(`[LLM] LLM ${name} ${JSON.stringify(safe)}`);
}
function requestTrace() {
  return randomUUID();
}
module.exports = { endpointOf, diagnosticText, failureReason, event, requestTrace };
