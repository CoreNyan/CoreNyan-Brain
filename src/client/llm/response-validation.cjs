'use strict';
// Only detect standalone provider failure/refusal envelopes, never keyword-match
// normal documents discussing policies or quoting an error as an example.
function policyFailure(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return false;
  }
  const trimmed = text.trim();
  try {
    const value = JSON.parse(trimmed);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const failure = value.error || value.refusal || value.blockReason;
      if (
        failure &&
        /policy|safety|content.?filter|prohibited|prompt.?blocked|违规|违反.*政策/i.test(
          JSON.stringify(failure)
        )
      ) {
        return true;
      }
    }
  } catch {}
  if (trimmed.length > 700 || /```|\[TOOL:|\n\s*(?:#|\d+\.)/.test(trimmed)) {
    return false;
  }
  return /^(?:(?:sorry|i(?:'m| am) sorry|抱歉|对不起)[,，.。!！:\s]*)?(?:(?:this|your|the)\s+(?:request|prompt|content|response)\s+(?:has been |was |is )?(?:blocked|rejected|flagged|violates)[\s\S]*(?:policy|policies|safety)|(?:i cannot|i can't|i am unable to)[\s\S]*(?:violates? (?:our |the )?(?:policy|policies)|due to (?:our |the )?(?:policy|safety))|(?:该|此|你的|您的|本次)?(?:请求|内容|回答|提示词)[\s\S]*(?:违反|触发)[\s\S]*(?:政策|安全策略|内容策略|内容审核))[.!。！\s]*$/i.test(
    trimmed
  );
}
module.exports = { policyFailure };
