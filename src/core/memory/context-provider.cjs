'use strict';
// Read-only projection. No profile creation, identity merging or parallel store.
function read(context, { profiles, timeline, notes } = {}) {
  const failures = [];
  const attempt = (name, fn, fallback) => {
    try {
      return fn();
    } catch (error) {
      failures.push({ source: name, code: String(error.code || error.name || 'UNAVAILABLE') });
      return fallback;
    }
  };
  const people = profiles || attempt('identity', () => require('../affection').listProfiles(), []);
  const identity = require('./identity-context.cjs');
  const rows = attempt(
    'timeline',
    () =>
      timeline ? timeline() : identity.read(context, { profiles: people, includeCurrent: true }),
    []
  );
  const privateNotes = attempt(
    'notes',
    () => (notes ? notes() : identity.notes(context, { profiles: people })),
    ''
  );
  return { profiles: people, timeline: rows, notes: privateNotes, failures };
}
// Recency and lexical evidence are separate signals. Keep the actual newest
// events alongside matches so a channel-local old match cannot replace "just now".
function select(rows, query, limit = 16) {
  const words =
    String(query || '')
      .toLowerCase()
      .match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{2,}/g) || [];
  const tokens = [
    ...new Set(
      words.flatMap((w) =>
        /^[\u4e00-\u9fff]+$/.test(w) && w.length > 4
          ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2))
          : [w]
      )
    ),
  ].slice(0, 80);
  return rows
    .map((row) => {
      const text = JSON.stringify([row.text, row.files, row.task]).toLowerCase();
      const hits = tokens.filter((w) => text.includes(w));
      return { ...row, retrieval: { matched: hits, at: row.at } };
    })
    .filter((row) => !tokens.length || row.retrieval.matched.length)
    .sort((a, b) => b.retrieval.matched.length - a.retrieval.matched.length || b.at - a.at)
    .slice(0, limit)
    .sort((a, b) => a.at - b.at);
}
function query(context, text, options = {}) {
  const facts = read(context, options);
  let historical = [];
  if (context.isPrivate) {
    try {
      historical = options.historySearch
        ? options.historySearch(text)
        : require('./identity-context.cjs').search(context, text, {
            profiles: facts.profiles,
            ...(options.root ? { root: options.root } : {}),
          });
    } catch (error) {
      facts.failures.push({ source: 'historical-search', code: String(error.code || error.name) });
    }
  }
  const candidates = [
    ...new Map(
      [...historical, ...facts.timeline].map((r) => [
        r.source
          ? JSON.stringify([r.source.store, r.source.id, r.source.thread])
          : JSON.stringify([r.at, r.role, r.text]),
        r,
      ])
    ).values(),
  ];
  const events = select(candidates, text);
  const sharedMemory = options.sharedMemory
    ? options.sharedMemory(text)
    : require('./memory-vault').recallMemory(text);
  return {
    scope: context.isPrivate ? 'verified-user-private-timeline' : 'current-public-context',
    events,
    latestEvents: facts.timeline.slice(-8),
    privateNotes: facts.notes,
    sources: {
      events: events.map((e) => e.source).filter(Boolean),
      notes: facts.notes
        ? {
            kind: 'private-correction',
            store: 'chat.sqlite/notes',
            priority: 'newer-explicit-correction-before-old-inference',
          }
        : null,
      sharedMemory: {
        kind: 'derived-memory',
        store: 'memory-vault',
        evidence: 'summary-not-original-message',
      },
    },
    sharedMemory,
    failures: facts.failures,
    note: require('../prompt/templates.cjs').render('context/fact-priority.txt'),
  };
}
module.exports = { read, select, query };
