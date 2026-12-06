'use strict';
const { policy } = require('./runtime.cjs');
function createTurnBudget(options = policy(), now = Date.now) {
  let modelMs = 0;
  let toolMs = 0;
  let backgroundMs = 0;
  let turns = 0;
  const modelLimit = options.modelBudgetMs || options.toolBudgetMs;
  return {
    claim() {
      if (modelMs >= modelLimit) {
        throw Error('CHAT_MODEL_BUDGET_EXCEEDED');
      }
      if (
        toolMs >= options.toolBudgetMs ||
        backgroundMs >= 45 * 60 * 1000 ||
        (options.maxToolTurns > 0 && turns >= options.maxToolTurns)
      ) {
        return false;
      }
      turns++;
      return true;
    },
    get turns() {
      return turns;
    },
    waitForAnimation(fn) {
      return this.measure('animation-wait', fn);
    },
    get modelRemaining() {
      return Math.max(0, modelLimit - modelMs);
    },
    async measure(kind, fn) {
      const start = now();
      try {
        return await fn();
      } finally {
        if (kind === 'model') {
          modelMs += now() - start;
        } else if (kind === 'animation-wait') {
          backgroundMs += now() - start;
        } else {
          toolMs += now() - start;
        }
      }
    },
  };
}
module.exports = { createTurnBudget };
