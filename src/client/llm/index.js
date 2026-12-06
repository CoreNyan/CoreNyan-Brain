const __lang = require('../../shared.cjs').language('corenyan-brain');
const {
  hasLeakedToolSyntax,
  hasTextToolSyntax,
  normalizeToolOutput,
} = require('./tool-protocol.cjs');
const https = require('https');
const http = require('http');
const { log } = require('../../utils/logger');
const { getConfig } = require('../../config');
const { createRetryPolicy, errorCategory } = require('./retry-policy');
const { llmTimeouts } = require('./timeouts');
const diagnostics = require('./diagnostics.cjs');
const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  family: 4,
  maxSockets: 64,
  timeout: 60000,
});

// Strip provider-injected reasoning / safety audit wrappers (<ds_safety>...</ds_safety>Safe, <think>...</think>, etc.)
// so internal classifier / CoT text never leaks into downstream parsers or chat channels.
function stripProviderControlBlocks(raw, { isStreaming = false } = {}) {
  if (typeof raw !== 'string' || !raw) {
    return '';
  }
  if (hasLeakedToolSyntax(raw)) {
    return '';
  }
  if (isStreaming && hasTextToolSyntax(raw)) {
    return '';
  }
  let s = raw
    // Complete <ds_safety>...</ds_safety> plus optional trailing "Safe" / "Unsafe" verdict word
    .replace(/<ds_safety\b[^>]*>[\s\S]*?<\/ds_safety>\s*(?:Safe|Unsafe)?\s*/gi, '')
    // Complete <think> / <thinking> / <reasoning> / <thought> blocks
    .replace(
      /<(?:think|thinking|reasoning|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|reasoning|thought)>\s*/gi,
      ''
    )
    // Complete DSML blocks
    .replace(/<｜DSML｜[\s\S]*?<\/｜DSML｜[^>]*>\s*/gi, '')
    .replace(/<｜｜DSML｜｜[\s\S]*?<\/｜｜DSML｜｜[^>]*>\s*/gi, '');
  // If unclosed internal tags remain (either mid-stream or truncated output), hide everything from the opening tag onward
  s = s.replace(/<(?:ds_safety|think|thinking|reasoning|thought)\b[\s\S]*$/i, '');
  s = s.replace(/<｜{1,2}DSML｜{1,2}[\s\S]*$/i, '');
  // Also strip bare ds_safety classifier lines if opening tag was lost
  if (/\[用户未成年\]\s*(?:是|否)|模型回答仅涉及|(?:\[分类\][^\n]*\[判定\])/.test(s)) {
    s = s.replace(/^.*(?:\[用户未成年\]|\[分类\].*\[判定\]|模型回答仅涉及|\[规则\]无).*$/gm, '');
  }
  return isStreaming ? s : s.trim();
}

function finalizeModelOutput(raw, toolCalls = []) {
  const normalized = normalizeToolOutput(raw, toolCalls);
  if (normalized.invalid) {
    return {
      status: 'unavailable',
      text: '',
      code: 'INVALID_TOOL_PROTOCOL',
      message: 'Incomplete or malformed tool call; no tool executed and no parameters delivered.',
      terminal: true,
    };
  }
  const text = stripProviderControlBlocks(normalized.text);
  if (require('./response-validation.cjs').policyFailure(text)) {
    return { status: 'blocked', text: '', code: 'POLICY_RESPONSE' };
  }
  return {
    status: text ? 'ok' : 'empty',
    text,
    code: text ? null : 'EMPTY_RESPONSE',
    ...(normalized.calls ? { toolCalls: normalized.calls } : {}),
  };
}

async function completeLlmSingle(messages, retries = 2, opts = {}, config = getConfig()) {
  const primaryModel = opts.model || config.llm.model;
  const fastModel = config.llm.fast_model || primaryModel;
  const timeouts = llmTimeouts(config);
  const maxTokens = opts.maxTokens || config.llm.max_tokens || 3000;
  const purpose =
    String(opts.purpose || 'general')
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 48) || 'general';
  const policy = createRetryPolicy(config, retries, opts);
  const attempts = policy.maxAttempts;
  const usedRetries = new Map();
  const deadline =
    Number.isFinite(opts.totalTimeoutMs) && opts.totalTimeoutMs > 0
      ? Date.now() + opts.totalTimeoutMs
      : Infinity;
  let pinnedModel = null;
  let targetModel = primaryModel;
  let outcome = { status: 'empty', text: '', code: 'EMPTY_RESPONSE' };
  const useStream = opts.stream !== false;
  const onDelta = typeof opts.onDelta === 'function' ? opts.onDelta : null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { ...outcome, status: 'timeout', text: '', code: 'TOTAL_TIMEOUT' };
    }
    const currentTimeout = Math.min(
      opts.timeout ?? (targetModel === fastModel ? timeouts.fast : timeouts.request),
      remainingMs
    );
    outcome = await new Promise((resolve) => {
      let settled = false;
      let httpStatus;
      let req;
      let absoluteTimer;
      const started = Date.now();
      const metadata = {
        requestId: opts.requestId,
        purpose,
        preset: config.llm.preset_id || null,
        model: targetModel,
        attempt: opts.routeAttempt || attempt,
        maxAttempts: opts.routeMaxAttempts || attempts,
        endpoint: diagnostics.endpointOf(config.llm.base_url),
      };
      diagnostics.event('request_start', { ...metadata, budgetMs: currentTimeout });
      const finish = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(absoluteTimer);
        req?.recordOutcome?.(result);
        const safe = {
          ...result,
          ...(result.status !== 'ok'
            ? { message: diagnostics.failureReason(result.code, result.message) }
            : {}),
        };
        diagnostics.event(result.status === 'ok' ? 'request_success' : 'request_failed', {
          ...metadata,
          durationMs: Date.now() - started,
          httpStatus,
          status: result.status,
          code: result.code || null,
          reason: safe.message || result.code || result.status,
        });
        resolve({ text: '', model: targetModel, ...safe });
      };
      let urlObj;
      try {
        urlObj = new URL(config.llm.base_url);
      } catch {
        finish({ status: 'unavailable', code: 'INVALID_ENDPOINT', terminal: true });
        return;
      }
      if (!['http:', 'https:'].includes(urlObj.protocol)) {
        finish({ status: 'unavailable', code: 'INVALID_ENDPOINT', terminal: true });
        return;
      }
      const payload = {
        model: targetModel,
        messages,
        temperature: opts.temperature ?? config.llm.temperature ?? 0.8,
        max_tokens: maxTokens,
        stream: useStream,
      };
      if (opts.agentTools && require('./tool-capability.cjs').enabled(config.llm)) {
        payload.tools = require('../../core/agent/tool-contract.cjs').schemas(opts.toolNames);
        payload.tool_choice = 'auto';
      }
      const enableThinking = typeof opts.thinking === 'boolean' ? opts.thinking : false;
      if (/deepseek|glm-5/i.test(String(targetModel))) {
        payload.thinking = { type: enableThinking ? 'enabled' : 'disabled' };
      }
      const postData = JSON.stringify(payload);
      req = require('../api-records.cjs').request(
        urlObj.protocol === 'http:' ? http : https,
        metadata
      )(
        {
          hostname: urlObj.hostname,
          port: urlObj.port || (urlObj.protocol === 'http:' ? 80 : 443),
          path: urlObj.pathname + urlObj.search,
          method: 'POST',
          agent: urlObj.protocol === 'https:' ? httpsAgent : undefined,
          headers: {
            'Content-Type': 'application/json',
            Accept: useStream ? 'text/event-stream, application/json' : 'application/json',
            Authorization: `Bearer ${config.llm.api_key}`,
            'Content-Length': Buffer.byteLength(postData),
          },
          timeout: currentTimeout,
        },
        (res) => {
          httpStatus = res.statusCode;
          if (httpStatus >= 300 && httpStatus < 400) {
            res.resume();
            finish({ status: 'unavailable', code: 'HTTP_REDIRECT', httpStatus, terminal: true });
            return;
          }
          const isEventStream = /text\/event-stream/i.test(
            String(res.headers['content-type'] || '')
          );
          if (useStream && isEventStream && res.statusCode < 400) {
            let sseBuffer = '';
            let accText = '';
            const nativeCalls = new Map();
            let finishReason = '';
            let streamError = null;
            const processLine = (line) => {
              const trimmed = line.trim();
              if (!trimmed || !trimmed.startsWith('data:')) {
                return;
              }
              const dataStr = trimmed.slice(5).trim();
              if (!dataStr || dataStr === '[DONE]') {
                return;
              }
              try {
                const parsed = JSON.parse(dataStr);
                if (parsed.promptFeedback?.blockReason) {
                  streamError = {
                    code: 'PROMPT_BLOCKED',
                    message: String(parsed.promptFeedback.blockReason),
                  };
                  return;
                }
                if (parsed.choices?.[0]?.delta?.refusal || parsed.choices?.[0]?.message?.refusal) {
                  streamError = { code: 'POLICY_RESPONSE', message: 'Provider returned a refusal' };
                  return;
                }
                if (parsed.error) {
                  streamError = parsed.error;
                  return;
                }
                const choice = parsed.choices?.[0];
                if (choice?.finish_reason) {
                  finishReason = choice.finish_reason;
                }
                for (const call of choice?.delta?.tool_calls || []) {
                  const index = call.index ?? 0;
                  const previous = nativeCalls.get(index) || {
                    function: { name: '', arguments: '' },
                  };
                  if (call.id) {
                    previous.id = call.id;
                  }
                  previous.function.name += call.function?.name || '';
                  previous.function.arguments += call.function?.arguments || '';
                  nativeCalls.set(index, previous);
                }
                const deltaContent = choice?.delta?.content ?? choice?.message?.content;
                if (typeof deltaContent === 'string' && deltaContent.length > 0) {
                  accText += deltaContent;
                  if (onDelta && !opts.agentTools && attempt === 1 && nativeCalls.size === 0) {
                    const safeAcc = stripProviderControlBlocks(accText, { isStreaming: true });
                    if (safeAcc && !require('./response-validation.cjs').policyFailure(safeAcc)) {
                      try {
                        onDelta('', safeAcc);
                      } catch (_) {}
                    }
                  }
                }
              } catch (_) {}
            };
            res.on('data', (chunk) => {
              sseBuffer += chunk.toString('utf8');
              let nlIdx;
              while ((nlIdx = sseBuffer.indexOf('\n')) !== -1) {
                const line = sseBuffer.slice(0, nlIdx);
                sseBuffer = sseBuffer.slice(nlIdx + 1);
                processLine(line);
              }
            });
            res.on('error', (e) =>
              finish({
                status: 'unavailable',
                code: e.code || 'RESPONSE_ERROR',
                message: e.message,
              })
            );
            res.on('end', () => {
              if (sseBuffer.trim()) {
                processLine(sseBuffer);
              }
              if (streamError) {
                const blocked = /prompt_blocked|prohibited_content|content_filter|safety/i.test(
                  `${streamError.code} ${streamError.type} ${streamError.message}`
                );
                const code = /CHALLENGE_REQUIRED|captcha/i.test(String(streamError.message))
                  ? 'CHALLENGE_REQUIRED'
                  : streamError.code || streamError.type || 'API_ERROR';
                const category = errorCategory({
                  status: blocked ? 'blocked' : 'unavailable',
                  code,
                  httpStatus: res.statusCode,
                  message: streamError.message,
                });
                finish({
                  status: blocked ? 'blocked' : 'unavailable',
                  code,
                  httpStatus: res.statusCode,
                  category,
                  message: streamError.message,
                  terminal: blocked,
                });
                return;
              }
              if (/^(?:content_filter|safety|prohibited_content)$/i.test(finishReason)) {
                finish({
                  status: 'blocked',
                  code: 'PROMPT_BLOCKED',
                  category: 'safety_blocked',
                  terminal: true,
                });
                return;
              }
              if (finishReason === 'length') {
                finish(
                  hasTextToolSyntax(accText) || nativeCalls.size
                    ? {
                        status: 'truncated',
                        text: '',
                        code: 'TOOL_OUTPUT_LENGTH',
                        message: 'Tool call exceeded output length; no tool executed.',
                        terminal: true,
                      }
                    : { status: 'truncated', code: 'OUTPUT_LENGTH', terminal: true }
                );
                return;
              }
              finish(finalizeModelOutput(accText, [...nativeCalls.values()]));
            });
            return;
          }
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('error', (e) =>
            finish({ status: 'unavailable', code: e.code || 'RESPONSE_ERROR', message: e.message })
          );
          res.on('end', () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (parsed.error) {
                const apiError = parsed.error;
                const blocked = /prompt_blocked|prohibited_content|content_filter|safety/i.test(
                  `${apiError.code} ${apiError.type} ${apiError.message}`
                );
                const noChannel = apiError.code === 'get_channel_failed';
                const terminal =
                  blocked ||
                  [401, 403].includes(res.statusCode) ||
                  /invalid token|no access to model|unauthorized/i.test(
                    String(apiError.message || '')
                  ) ||
                  (noChannel && (opts.model || fastModel === targetModel));
                const code = /CHALLENGE_REQUIRED|captcha/i.test(String(apiError.message))
                  ? 'CHALLENGE_REQUIRED'
                  : apiError.code || apiError.type || 'API_ERROR';
                const category = errorCategory({
                  status: blocked ? 'blocked' : 'unavailable',
                  code,
                  httpStatus: res.statusCode,
                  message: apiError.message,
                });
                finish({
                  status: blocked ? 'blocked' : 'unavailable',
                  code,
                  httpStatus: res.statusCode,
                  category,
                  message: apiError.message,
                  terminal,
                });
                return;
              }
              if (res.statusCode >= 400) {
                finish({
                  status: 'unavailable',
                  code: `HTTP_${res.statusCode}`,
                  httpStatus: res.statusCode,
                  category: errorCategory({ httpStatus: res.statusCode }),
                  terminal: [400, 401, 403, 404].includes(res.statusCode),
                });
                return;
              }
              const choice = parsed.choices?.[0];
              if (choice?.message?.refusal) {
                finish({ status: 'blocked', code: 'POLICY_RESPONSE', text: '' });
                return;
              }
              if (
                /^(?:content_filter|safety|prohibited_content)$/i.test(
                  choice?.finish_reason || ''
                ) ||
                parsed.promptFeedback?.blockReason
              ) {
                log(__lang('m_dff37d8b2a5f', [purpose, targetModel]));
                finish({
                  status: 'blocked',
                  code: 'PROMPT_BLOCKED',
                  category: 'safety_blocked',
                  terminal: true,
                });
                return;
              }
              if (choice?.finish_reason === 'length') {
                log(
                  __lang('m_e15dc8b78185', [
                    targetModel,
                    purpose,
                    maxTokens,
                    parsed.usage?.completion_tokens ?? 'unknown',
                    choice?.message?.content?.length || 0,
                    choice?.message?.reasoning_content?.length || 0,
                  ])
                );
                finish(
                  hasTextToolSyntax(choice?.message?.content) || choice?.message?.tool_calls?.length
                    ? {
                        status: 'truncated',
                        text: '',
                        code: 'TOOL_OUTPUT_LENGTH',
                        message: 'Tool call exceeded output length; no tool executed.',
                        terminal: true,
                      }
                    : { status: 'truncated', code: 'OUTPUT_LENGTH', terminal: true }
                );
                return;
              }
              const rawContent =
                typeof choice?.message?.content === 'string' ? choice.message.content : '';
              finish(finalizeModelOutput(rawContent, choice?.message?.tool_calls || []));
            } catch (e) {
              finish(
                res.statusCode >= 400
                  ? {
                      status: 'unavailable',
                      code: `HTTP_${res.statusCode}`,
                      httpStatus: res.statusCode,
                      category: errorCategory({ httpStatus: res.statusCode }),
                      terminal: [400, 401, 403, 404].includes(res.statusCode),
                    }
                  : { status: 'unavailable', code: 'INVALID_JSON' }
              );
            }
          });
        }
      );
      req.on('error', (e) => {
        if (settled) {
          return;
        }
        finish({ status: 'unavailable', code: e.code || 'NETWORK_ERROR', message: e.message });
      });
      // Socket timeouts reset on SSE heartbeats; this deadline never does.
      const expire = () => {
        if (settled) {
          return;
        }
        finish({ status: 'timeout', code: 'TIMEOUT' });
        req.destroy();
      };
      req.on('timeout', expire);
      absoluteTimer = setTimeout(expire, currentTimeout);
      req.write(postData);
      req.end();
    });
    outcome.attempts = attempt;
    const retry = policy.decide(outcome, attempt, usedRetries);
    if (!retry.retry) {
      return outcome;
    }
    if (Date.now() + retry.delayMs >= deadline) {
      log(__lang('m_fcfb42a91154', [purpose]));
      return { ...outcome, retryStopped: 'TOTAL_TIMEOUT' };
    }
    usedRetries.set(retry.key, (usedRetries.get(retry.key) || 0) + 1);
    if (retry.sameModel) {
      pinnedModel = targetModel;
    }
    const nextModel = pinnedModel || opts.model || fastModel;
    log(
      __lang('m_8a832e75bcbb', [
        purpose,
        outcome.status,
        outcome.code,
        retry.key,
        usedRetries.get(retry.key),
        retry.limit ?? Math.max(0, Number(retries) - 1),
        attempt + 1,
        attempts,
        retry.delayMs,
        nextModel === targetModel ? __lang('m_651385b1180b') : __lang('m_3827094d1433'),
        nextModel,
        maxTokens,
      ])
    );
    await new Promise((r) => setTimeout(r, retry.delayMs));
    targetModel = nextModel;
  }
  return outcome;
}
async function completeLlmResult(messages, retries = 2, opts = {}) {
  messages = require('../../core/agent/turn-context.cjs').apply(messages, undefined, {
    chatTools: opts.agentTools === true && opts.kind !== 'vision',
  });
  opts = { ...opts, requestId: diagnostics.requestTrace() };
  const config = getConfig();
  const kind = opts.kind === 'vision' ? 'vision' : 'text';
  const primary =
    kind === 'vision'
      ? config.vision_llm || { ...config.llm, model: config.llm.vision_model || config.llm.model }
      : config.llm;
  const route = require('../../config/model-route.cjs').expandModelRoute([
    { ...primary, preset_id: config.model_presets?.[kind] },
    ...(config.model_fallbacks?.[kind] || []),
  ]);
  const limit = createRetryPolicy({ ...config, llm: primary }, retries, opts).maxAttempts;
  const deadline =
    Number.isFinite(opts.totalTimeoutMs) && opts.totalTimeoutMs > 0
      ? Date.now() + opts.totalTimeoutMs
      : Infinity;
  const started = Date.now();
  const states = route.map(() => ({ count: 0, retries: new Map(), last: null }));
  let result;
  let delivered = false;
  let cursor = 0;
  const finish = (result) => {
    if (result.status !== 'ok') {
      diagnostics.event('call_failed', {
        requestId: opts.requestId,
        purpose: opts.purpose || 'general',
        preset: result.presetId || null,
        model: result.model || null,
        code: result.code,
        status: result.status,
        reason: result.message || result.code,
        durationMs: Date.now() - started,
        partialDelivered: delivered,
      });
    }
    return { ...result, requestId: opts.requestId, partialDelivered: delivered };
  };
  for (let attempt = 1; attempt <= limit; attempt++) {
    let index = -1;
    let rule;
    for (let scanned = 0; scanned < route.length; scanned++) {
      const candidate = cursor++ % route.length;
      const state = states[candidate];
      rule = state.compatibilityPending
        ? { allowed: true, key: 'tool_compatibility', delayMs: 0 }
        : require('./retry-policy').routeRetry(route[candidate], state);
      if (rule.allowed) {
        index = candidate;
        break;
      }
    }
    if (index < 0) {
      break;
    }
    const state = states[index];
    const preset = route[index];
    state.compatibilityPending = false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return finish({ ...result, status: 'timeout', code: 'TOTAL_TIMEOUT', text: '' });
    }
    if (state.count) {
      state.retries.set(rule.key, (state.retries.get(rule.key) || 0) + 1);
      const delay = Math.min(rule.delayMs, remaining);
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    const available = deadline - Date.now();
    if (available <= 0) {
      return finish({ ...result, status: 'timeout', code: 'TOTAL_TIMEOUT', text: '' });
    }
    const nextOpts = { ...opts, maxAttempts: 1, routeAttempt: attempt, routeMaxAttempts: limit };
    if (index) {
      delete nextOpts.model;
    }
    if (Number.isFinite(available)) {
      nextOpts.totalTimeoutMs = Math.min(
        available,
        Math.max(15000, Math.floor(available / Math.min(route.length, limit - attempt + 1)))
      );
    }
    if (opts.onDelta) {
      nextOpts.onDelta = (delta, full) => {
        if (full || delta) {
          delivered = true;
        }
        opts.onDelta(delta, full);
      };
    }
    if (result) {
      diagnostics.event('fallback', {
        requestId: opts.requestId,
        from: result.presetId,
        to: preset.preset_id,
        code: result.code,
        attempt,
        maxAttempts: limit,
      });
    }
    result = await completeLlmSingle(messages, 1, nextOpts, { ...config, llm: preset });
    if (
      kind === 'vision' &&
      result.status === 'ok' &&
      /^(?:抱歉[，,]?\s*)?(?:我无法查看|无法识别您发送)/.test(result.text)
    ) {
      result = { ...result, status: 'unavailable', code: 'VISION_RESPONSE_UNAVAILABLE', text: '' };
    }
    result.presetId = preset.preset_id || null;
    result.attempts = attempt;
    state.count++;
    state.last = result;
    if (
      opts.agentTools &&
      !delivered &&
      require('./tool-capability.cjs').enabled(preset) &&
      require('./tool-capability.cjs').reject(preset, result)
    ) {
      state.compatibilityPending = true;
      continue;
    }
    if (delivered || !require('../../config/preset-fallback.cjs').mayFallback(result)) {
      return finish(result);
    }
  }
  return finish(result || { status: 'unavailable', code: 'NO_ELIGIBLE_PRESET', text: '' });
}
async function completeLlm(messages, retries = 2, opts = {}) {
  return (await completeLlmResult(messages, retries, opts)).text;
}
module.exports = {
  completeLlm,
  completeLlmResult,
  stripProviderControlBlocks,
  finalizeModelOutput,
  httpsAgent,
};
