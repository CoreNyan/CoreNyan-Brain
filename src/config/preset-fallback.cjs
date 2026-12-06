'use strict';
function mayFallback(result) {
  const text = [result?.code, result?.category, result?.error, result?.message]
    .filter(Boolean)
    .join(' ');
  if (/challenge|required.*verification|captcha/i.test(text)) {
    return false;
  }
  if (
    result?.status === 'truncated' ||
    result?.partialOutput ||
    result?.code === 'INVALID_TOOL_PROTOCOL'
  ) {
    return false;
  }
  return (
    ['unavailable', 'timeout', 'empty', 'blocked'].includes(result?.status) ||
    (result?.ok === false && ['API_ERROR', 'NETWORK_ERROR', 'NO_API_KEY'].includes(result?.code))
  );
}
module.exports = { mayFallback };
