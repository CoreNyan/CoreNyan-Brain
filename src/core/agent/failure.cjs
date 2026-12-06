'use strict';
// Classify existing error codes without changing persisted/UI protocol values.
function classify(error) {
  const code =
    String(error?.code || error?.message || error || 'UNKNOWN_FAILURE')
      .replace(/[^A-Z0-9_: -]/g, '')
      .slice(0, 100) || 'UNKNOWN_FAILURE';
  let stage = 'runtime';
  let kind = 'failed';
  let recovery = 'inspect';
  if (/UNKNOWN|DELIVERY_IN_PROGRESS/.test(code)) {
    stage = 'tool';
    kind = 'unknown';
    recovery = 'reconcile';
  } else if (/STOPPED|SUPERSEDED|CANCEL|EXPIRED/.test(code)) {
    stage = 'lifecycle';
    kind = 'cancelled';
    recovery = 'none';
  } else if (/BUDGET/.test(code)) {
    stage = 'budget';
    kind = 'incomplete';
    recovery = 'checkpoint';
  } else if (/WORK_NOT_COMPLETED/.test(code)) {
    stage = 'completion';
    kind = 'incomplete';
    recovery = 'checkpoint';
  } else if (/OUTPUT_REJECTED|SENSITIVE|SANITIZED_EMPTY/.test(code)) {
    stage = 'output';
    recovery = 'regenerate';
  } else if (/TOOL_PROTOCOL|TOOL_ARGUMENT/.test(code)) {
    stage = 'protocol';
    recovery = 'regenerate';
  } else if (/COMPLETION_REVIEW/.test(code)) {
    stage = 'review';
    kind = 'unavailable';
    recovery = 'retry-review';
  } else if (/DELIVERY/.test(code)) {
    stage = 'delivery';
    recovery = 'reconcile';
  } else if (/LLM_|EMPTY_RESPONSE/.test(code)) {
    stage = 'model';
    kind = 'unavailable';
    recovery = 'next-model';
  }
  return { version: 1, code, stage, kind, recovery };
}
module.exports = { classify };
