'use strict';

const path = require('path');
const { log } = require('../../utils/logger');
const { createAffectionStore, LIMITS } = require('./store');

// Legacy path retained only for explicit backup/migration compatibility.
const AFFECTION_FILE = path.resolve(__dirname, '../../../affections.json');
const AFFECTION_DIRECTORY = path.resolve(__dirname, '../../../affections');
let defaultStore = null;
let loadError = null;
try {
  // Explicit migration happens with the old writer stopped, never on import.
  // Startup may recover a durable interrupted directory transaction under lock.
  // Missing/corrupt player files fail closed; never fall back to stale legacy data.
  defaultStore = createAffectionStore({ directoryPath: AFFECTION_DIRECTORY });
} catch (error) {
  loadError = error;
  log('[AFFECTION] Load failed; relationship writes disabled:', error.message);
}

const api = { createAffectionStore, LIMITS, AFFECTION_FILE, AFFECTION_DIRECTORY };
const methods = [
  'getChatProfile',
  'getProfile',
  'resolveProfileKey',
  'getQQProfile',
  'getMCProfile',
  'getPlayerBond',
  'ensurePlayerProfile',
  'observeInteraction',
  'observeHarassment',
  'recordRepeatedQuestion',
  'recordResponseOutcome',
  'reserveWarningAttempt',
  'markWarningSent',
  'applyAssessment',
  'recordOutgoing',
  'recordBehavior',
  'observeActiveOpportunity',
  'getBehavior',
  'mergeVerifiedBinding',
  'clearVerifiedBinding',
  'listProfiles',
  'findMentionedPlayers',
  'updatePlayerBond',
  'saveAffection',
  'backfillSummary',
];
for (const method of methods) {
  api[method] = (...args) => {
    if (!defaultStore) {
      return method === 'listProfiles' || method === 'findMentionedPlayers' ? [] : null;
    }
    try {
      return defaultStore[method](...args);
    } catch (error) {
      log(`[AFFECTION] ${method} failed; no update committed:`, error.code || error.message);
      // Runtime observation must not break message delivery; the factory retains throwing semantics for tests/tools.
      return method === 'listProfiles' || method === 'findMentionedPlayers' ? [] : null;
    }
  };
}
Object.defineProperty(api, 'affections', {
  enumerable: true,
  get: () => (defaultStore ? defaultStore.affections : Object.freeze({})),
});
Object.defineProperty(api, 'loadError', { enumerable: true, get: () => loadError });
api.getStoreStatus = () => ({
  available: Boolean(defaultStore),
  errorCode: loadError ? loadError.code : null,
});
module.exports = api;
