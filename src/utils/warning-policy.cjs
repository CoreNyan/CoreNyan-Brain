'use strict';
const SQLITE_NOTICE = 'SQLite is an experimental feature and might change at any time';
function installWarningPolicy(target = process) {
  const original = target.emitWarning;
  target.emitWarning = function (warning, type, ...rest) {
    const message = warning instanceof Error ? warning.message : warning;
    const category =
      warning instanceof Error ? warning.name : typeof type === 'object' ? type.type : type;
    if (category === 'ExperimentalWarning' && message === SQLITE_NOTICE) {
      return;
    }
    return original.call(this, warning, type, ...rest);
  };
  return () => {
    target.emitWarning = original;
  };
}
module.exports = { installWarningPolicy };
