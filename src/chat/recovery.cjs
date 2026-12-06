'use strict';
// Called only with a current trusted account context; never resurrect credentials
// from a task record. Writes with any possible side effect remain interrupted.
function recoverSafe(store, c, { busy = () => false } = {}) {
  const { principal, key } = require(require('../shared.cjs').ROOT + '/chat-contract.cjs');
  principal(c);
  const rows = store.db
    .prepare(
      "SELECT m.id,m.thread FROM messages m JOIN threads t ON t.id=m.thread WHERE t.owner=? AND m.role='user' AND m.status='interrupted' AND m.error='SERVICE_RESTARTED_RESULT_UNKNOWN' AND m.effect_state='safe' AND m.attempt<2"
    )
    .all(c.accountId);
  let recovered = 0;
  for (const row of rows) {
    if (busy(key({ ...c, threadId: row.thread }))) {
      continue;
    }
    // The coarse message flag is an additional guard, not a substitute for receipts.
    const unknown = store.db
      .prepare(
        "SELECT 1 FROM agent_events e JOIN agent_effects x ON x.event=e.id WHERE e.owner=? AND e.thread=? AND e.source='chat-turn' AND x.read_only=0 AND x.status IN ('reserved','unknown','unconfirmed') LIMIT 1"
      )
      .get(c.accountId, row.thread);
    if (unknown) {
      continue;
    }
    recovered += store.db
      .prepare(
        "UPDATE messages SET status='queued',error='',attempt=attempt+1 WHERE id=? AND status='interrupted' AND effect_state='safe'"
      )
      .run(row.id).changes;
  }
  return recovered;
}
module.exports = { recoverSafe };
