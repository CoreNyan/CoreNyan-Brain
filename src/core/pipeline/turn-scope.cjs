'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const scope = new AsyncLocalStorage();
class SupersededTurn extends Error {
  constructor() {
    super('TURN_SUPERSEDED');
    this.code = 'TURN_SUPERSEDED';
  }
}
function fresh() {
  scope.getStore()?.fresh();
}
function commit() {
  const turn = scope.getStore();
  if (turn) {
    turn.fresh();
    turn.committed = true;
  }
}
function run(turn, handler) {
  return scope.run(turn, handler);
}
module.exports = { fresh, commit, run, SupersededTurn };
