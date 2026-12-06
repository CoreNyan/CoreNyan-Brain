'use strict';
const valid = (value, fallback) =>
  Number.isSafeInteger(value) && value >= 1 && value <= 600000 ? value : fallback;
function llmTimeouts(config = {}) {
  const llm = config.llm || {};
  return {
    request: valid(llm.timeout_ms, 45000),
    fast: valid(llm.fast_timeout_ms, 15000),
    attention: valid(llm.attention_timeout_ms, 12000),
  };
}
module.exports = { llmTimeouts };
