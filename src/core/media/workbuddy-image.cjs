'use strict';
const language = require('../../../lang/workbuddy-image.json');

// WorkBuddy exposes JSON image edits using image:[dataURL], not the GPT images envelope.
async function generate({ config, prompt, images = [], request, extract }) {
  let url;
  try {
    url = new URL(config.base_url);
  } catch {
    return { ok: false, code: 'INVALID_ENDPOINT', error: language.endpoint };
  }
  const edit = /\/images\/edits\/?$/.test(url.pathname);
  if (!edit && !/\/images\/generations\/?$/.test(url.pathname)) {
    return { ok: false, code: 'INVALID_ENDPOINT', error: language.endpoint };
  }
  if (edit && !images.length) {
    return {
      ok: false,
      code: 'API_ERROR',
      category: 'REFERENCE_REQUIRED',
      error: language.referenceRequired,
    };
  }
  if (!edit && images.length) {
    return {
      ok: false,
      code: 'API_ERROR',
      category: 'REFERENCE_UNSUPPORTED',
      error: language.referenceUnsupported,
    };
  }
  const payload = { model: config.model, prompt, n: 1, response_format: 'b64_json' };
  if (edit) {
    payload.image = images;
  }
  if (config.size && config.size !== 'auto') {
    payload.size = config.size;
  }
  try {
    const response = await request(url.href, config.api_key, payload, config.timeout_ms);
    if (response.statusCode < 200 || response.statusCode >= 300 || response.json?.error) {
      return {
        ok: false,
        code: 'API_ERROR',
        error: response.json?.error?.message || 'HTTP ' + response.statusCode,
        category: response.json?.error?.code,
      };
    }
    const buffer = await extract(response.json);
    if (!buffer || buffer.length <= 128) {
      return { ok: false, code: 'IMAGE_RESULT_UNAVAILABLE', error: language.resultUnavailable };
    }
    return { ok: true, buffer, model: config.model };
  } catch {
    return { ok: false, code: 'RESULT_UNKNOWN', error: language.unknown };
  }
}
module.exports = { generate };
