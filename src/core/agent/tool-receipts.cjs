'use strict';
const MAX_RAW = 1048576;
function decode(value) {
  if (typeof value === 'string' && value.length <= MAX_RAW) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {}
  }
  return value;
}
module.exports = { decode };
