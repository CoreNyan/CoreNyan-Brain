'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const POLICY = Object.freeze({
  maxBodyBytes: 16 * 1024 * 1024,
  maxRecords: 1000,
  maxStoreBytes: 512 * 1024 * 1024,
  maxAgeMs: 7 * 86400000,
  maxPending: 8,
});
const ROOT = path.resolve(__dirname, '../../data/api-records');
const sensitive =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|api[_-]?key|x-api-key|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|session[_-]?(?:id|token)|credential|private[_-]?key)$/i;
function redact(value, secrets = []) {
  if (Buffer.isBuffer(value)) {
    return { type: 'binary', bytes: value.length };
  }
  if (Array.isArray(value)) {
    return value.map((v) => redact(v, secrets));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        sensitive.test(k) ? '[REDACTED]' : redact(v, secrets),
      ])
    );
  }
  if (typeof value !== 'string') {
    return value;
  }
  let text = value;
  for (const secret of secrets.filter((s) => typeof s === 'string' && s.length > 5)) {
    text = text.split(secret).join('[REDACTED]');
  }
  text = text.replace(/^(data:\s*)(\{.*\})$/gm, (_, prefix, json) => {
    try {
      return prefix + JSON.stringify(redact(JSON.parse(json), secrets));
    } catch {
      return prefix + json;
    }
  });
  return text
    .replace(/(Bearer\s+)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|api_key|token|access_token|signature|sig)=)[^&#\s"']*/gi, '$1[REDACTED]');
}
function createRecorder(root = ROOT) {
  let tail = Promise.resolve();
  let pending = 0;
  let lastCleanup = 0;
  async function cleanup() {
    if (Date.now() - lastCleanup < 60000) {
      return;
    }
    lastCleanup = Date.now();
    const entries = [];
    for (const n of await fs.readdir(root)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(n)) {
        continue;
      }
      const p = path.join(root, n);
      const s = await fs.stat(p);
      entries.push({ p, ...s });
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let total = 0;
    for (const [i, e] of entries.entries()) {
      total += e.size;
      if (
        i >= POLICY.maxRecords ||
        total > POLICY.maxStoreBytes ||
        Date.now() - e.mtimeMs > POLICY.maxAgeMs
      ) {
        await fs.unlink(e.p);
        await fs.rm(e.p.replace(/\.json$/, '.meta'), { force: true });
      }
    }
  }
  function save(record) {
    if (pending >= POLICY.maxPending) {
      console.error('[API RECORDS] write queue full; record omitted');
      return;
    }
    record = structuredClone(record);
    pending++;
    tail = tail
      .then(async () => {
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        const tmp = path.join(root, record.id + '.tmp');
        const target = path.join(root, record.id + '.json');
        await fs.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
        await fs.rename(tmp, target);
        const summary = {
          id: record.id,
          startedAt: record.startedAt,
          kind: record.kind,
          purpose: record.purpose || record.name,
          model: record.model,
          status: record.status,
          httpStatus: record.response?.statusCode,
          durationMs: record.durationMs,
          requestId: record.requestId,
          attempt: record.attempt,
          error:
            record.error ||
            (record.outcome?.status !== 'ok'
              ? { code: record.outcome?.code, message: record.outcome?.reason }
              : null),
        };
        await fs.writeFile(tmp, JSON.stringify(summary), { mode: 0o600 });
        await fs.rename(tmp, path.join(root, record.id + '.meta'));
        await cleanup();
      })
      .catch(() => console.error('[API RECORDS] persistence failed'))
      .finally(() => pending--);
  }
  function start(meta) {
    const record = { id: randomUUID(), startedAt: Date.now(), status: 'running', ...meta };
    save(record);
    return {
      id: record.id,
      finish(fields) {
        save({
          ...record,
          ...fields,
          finishedAt: Date.now(),
          durationMs: Date.now() - record.startedAt,
        });
      },
    };
  }
  return { start, flush: () => tail };
}
const recorder = createRecorder();
function bodyCapture() {
  let size = 0;
  let stored = 0;
  const chunks = [];
  return {
    add(chunk, encoding) {
      if (chunk === undefined || typeof chunk === 'function') {
        return;
      }
      const b = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined);
      size += b.length;
      const part = b.subarray(0, Math.max(0, POLICY.maxBodyBytes - stored));
      stored += part.length;
      if (part.length) {
        chunks.push(Buffer.from(part));
      }
    },
    value(secrets) {
      const text = Buffer.concat(chunks).toString('utf8');
      let json;
      try {
        json = JSON.parse(text);
      } catch {}
      return {
        bytes: size,
        truncated: size > stored,
        ...(json !== undefined ? { json: redact(json, secrets) } : { text: redact(text, secrets) }),
      };
    },
  };
}
function request(client, meta, target = recorder) {
  return (options, callback) => {
    const secrets = Object.entries(options.headers || {})
      .filter(([k]) => sensitive.test(k))
      .flatMap(([, v]) => [String(v), String(v).replace(/^Bearer\s+/i, '')]);
    const input = bodyCapture();
    const output = bodyCapture();
    let response = {};
    let done = false;
    let req;
    let lastFields;
    let outcome;
    const trace = target.start({
      ...meta,
      kind: 'api',
      request: {
        method: options.method || 'GET',
        url: redact(
          (client === require('node:https') ? 'https://' : 'http://') +
            options.hostname +
            (options.port ? ':' + options.port : '') +
            options.path,
          secrets
        ),
      },
    });
    const finish = (status, error) => {
      if (done) {
        return;
      }
      done = true;
      const captured = output.value(secrets);
      if (captured.json?.error) {
        error = captured.json.error;
        status = 'error';
      }
      if (
        status === 'completed' &&
        /json/i.test(String(response.headers?.['content-type'])) &&
        !captured.truncated &&
        !Object.hasOwn(captured, 'json')
      ) {
        error = { code: 'INVALID_JSON', message: 'Response body is not valid JSON' };
        status = 'error';
      }
      lastFields = {
        status,
        request: {
          method: options.method || 'GET',
          url: redact(
            (client === require('node:https') ? 'https://' : 'http://') +
              options.hostname +
              (options.port ? ':' + options.port : '') +
              options.path,
            secrets
          ),
          headers: redact(req?.getHeaders?.() || options.headers, secrets),
          body: input.value(secrets),
        },
        response: { ...response, body: captured },
        error: error ? redact({ code: error.code, message: error.message }, secrets) : null,
        ...(outcome ? { outcome } : {}),
      };
      trace.finish(lastFields);
    };
    try {
      req = client.request(options, (res) => {
        response = {
          statusCode: res.statusCode,
          statusMessage: res.statusMessage,
          headers: redact(res.headers, secrets),
        };
        res.on('data', (b) => output.add(b));
        res.on('end', () => finish(res.statusCode >= 400 ? 'error' : 'completed'));
        res.on('aborted', () =>
          finish('error', { code: 'RESPONSE_ABORTED', message: 'Response ended before completion' })
        );
        res.on('error', (e) => finish('error', e));
        callback(res);
      });
    } catch (e) {
      finish('error', e);
      throw e;
    }
    req.recordOutcome = (result) => {
      outcome = redact(result, secrets);
      if (lastFields) {
        trace.finish({
          ...lastFields,
          status: result.status === 'ok' ? 'completed' : 'error',
          outcome,
        });
      }
    };
    const write = req.write;
    const end = req.end;
    req.write = function (chunk, encoding, ...args) {
      input.add(chunk, encoding);
      return write.call(this, chunk, encoding, ...args);
    };
    req.end = function (chunk, encoding, ...args) {
      input.add(chunk, encoding);
      return end.call(this, chunk, encoding, ...args);
    };
    req.on('error', (e) => finish('error', e));
    req.on('timeout', () => finish('error', { code: 'TIMEOUT', message: 'Request timed out' }));
    req.on('close', () => {
      if (!done) {
        finish('error', {
          code: 'CONNECTION_CLOSED',
          message: 'Connection closed before response completed',
        });
      }
    });
    return req;
  };
}
function bounded(value) {
  const safe = redact(value);
  const encoded = JSON.stringify(safe);
  return encoded && Buffer.byteLength(encoded) > POLICY.maxBodyBytes
    ? {
        truncated: true,
        bytes: Buffer.byteLength(encoded),
        preview: encoded.slice(0, POLICY.maxBodyBytes / 4),
      }
    : safe;
}
async function tool(name, args, context, invoke) {
  const t = recorder.start({
    kind: 'tool',
    name,
    context: redact({
      platform: context?.platform,
      accountId: context?.accountId,
      userId: context?.userId,
      threadId: context?.threadId,
      conversation: context?.convKey,
    }),
    request: { arguments: bounded(args) },
  });
  try {
    const result = await invoke();
    t.finish({
      status: result?.ok === false || result?.status === 'unknown' ? 'error' : 'completed',
      response: bounded(result),
    });
    return result;
  } catch (e) {
    t.finish({
      status: 'error',
      error: redact({ code: e.code, message: e.message, status: e.status }),
    });
    throw e;
  }
}
module.exports = { request, tool, redact, createRecorder, POLICY, flush: () => recorder.flush() };
