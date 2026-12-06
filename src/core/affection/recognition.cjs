'use strict';
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const templates = require('../prompt/templates.cjs');
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const digest = (value) => createHash('sha256').update(value).digest('hex');
function words(text) {
  return [
    ...new Set(
      [
        ...segmenter.segment(
          String(text || '')
            .normalize('NFKC')
            .toLowerCase()
            .slice(0, 1800)
        ),
      ]
        .filter(
          (part) => part.isWordLike && part.segment.length >= 2 && !/^\d+$/.test(part.segment)
        )
        .map((part) => part.segment)
    ),
  ].slice(0, 96);
}
function actor(platform, id, bot = '') {
  return digest(JSON.stringify([platform, String(bot), String(id)]));
}
function open(file) {
  const db = new DatabaseSync(file);
  db.exec(
    `PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS social_seen(actor TEXT PRIMARY KEY,platform TEXT NOT NULL,display TEXT,signals TEXT NOT NULL,updated INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS social_recency ON social_seen(updated); CREATE TABLE IF NOT EXISTS social_guesses(subject TEXT NOT NULL,other TEXT NOT NULL,judgment TEXT NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(subject,other));`
  );
  return db;
}
const profileSignals = new WeakMap();
function profileCards(profiles) {
  const cards = [];
  for (const profile of profiles) {
    const evidence = profile.behavior?.recentEvidence || [];
    let signals = profileSignals.get(evidence);
    if (!signals) {
      signals = new Set(
        evidence
          .filter((item) => item.role === 'user')
          .slice(-5)
          .flatMap((item) => words(item.text).map(digest))
      );
      profileSignals.set(evidence, signals);
    }
    const display = String(profile.nickname || profile.name || '').slice(0, 80);
    for (const [platform, ids] of [
      ['chat', profile.chatAccountIds],
      ['qq', profile.identities?.qq],
      ['mc', profile.identities?.playerNames],
    ]) {
      for (const id of ids || []) {
        cards.push({
          actor: actor(platform, id),
          platform,
          display,
          signals,
          affection: profile.affection,
        });
      }
    }
  }
  return cards;
}
async function observe(
  db,
  c,
  text,
  { profiles = [], judge, now = Date.now(), recollect = false, history = [] } = {}
) {
  const platform = c.platform;
  const identifier = platform === 'chat' ? c.accountId : c.userId;
  if (
    !identifier ||
    !['chat', 'telegram', 'qq', 'mc'].includes(platform) ||
    (platform === 'telegram' && (!c.transportAccountId || c.authenticated !== true)) ||
    (platform === 'chat' && c.authenticated !== true)
  ) {
    return null;
  }
  const subject = actor(platform, identifier, c.transportAccountId || '');
  const display = String(c.nickname || c.username || '')
    .normalize('NFKC')
    .slice(0, 80);
  const tokens = words(text);
  const current = db.prepare('SELECT signals FROM social_seen WHERE actor=?').get(subject);
  const signals = [
    ...new Set([...tokens.map(digest), ...JSON.parse(current?.signals || '[]')]),
  ].slice(0, 192);
  db.prepare('INSERT OR REPLACE INTO social_seen VALUES(?,?,?,?,?)').run(
    subject,
    platform,
    display,
    JSON.stringify(signals),
    now
  );
  const known = new Map(profileCards(profiles).map((card) => [card.actor, card]));
  const wordHashes = new Map(tokens.map((token) => [token, digest(token)]));
  for (const row of db
    .prepare('SELECT * FROM social_seen WHERE platform<>? ORDER BY updated DESC LIMIT 96')
    .all(platform)) {
    const card = known.get(row.actor);
    known.set(row.actor, {
      ...row,
      affection: card?.affection,
      signals: new Set([...JSON.parse(row.signals), ...(card?.signals || [])]),
    });
  }
  const prior = new Map(
    db
      .prepare(
        'SELECT CASE WHEN subject=? THEN other ELSE subject END candidate,judgment FROM social_guesses WHERE (subject=? OR other=?) AND updated>=?'
      )
      .all(subject, subject, subject, now - 90 * 86400000)
      .map((row) => [row.candidate, row.judgment])
  );
  const lower = String(text).normalize('NFKC').toLowerCase();
  const candidates = [...known.values()]
    .filter((card) => card.platform !== platform)
    .map((card) => {
      const name = card.display?.normalize('NFKC').toLowerCase();
      const sameName = !!name && name === display.toLowerCase();
      const mentioned = !!name && name.length >= 2 && lower.includes(name);
      const overlap = tokens
        .filter((token) => card.signals.has(wordHashes.get(token)))
        .slice(0, 10);
      const previous = prior.get(card.actor) || null;
      return {
        card,
        seen: { platform: card.platform, sameName, mentioned, overlap, previous },
        rank: (sameName ? 5 : 0) + (mentioned ? 6 : 0) + overlap.length + (previous ? 4 : 0),
      };
    })
    .filter((item) => item.rank)
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 6);
  const continuity = require('../memory/continuity.cjs');
  const material = recollect
    ? continuity.material(
        db,
        c,
        candidates.map((item) => item.card),
        { now, query: text }
      )
    : [];
  if (!candidates.length && !material.length) {
    return null;
  }
  const decision = await judge({
    speaker: display,
    text: String(text).slice(0, 1200),
    platform,
    currentTime: require('../agent/conversation-time.cjs').local(now),
    candidates: candidates.map(({ seen }, index) => ({ index, ...seen })),
    ...(recollect
      ? {
          audience: continuity.audience(c),
          currentExchange: history
            .filter(
              (r) =>
                ['user', 'assistant'].includes(r.role) &&
                !['queued', 'withdrawn', 'failed', 'interrupted', 'stopped'].includes(r.status)
            )
            .slice(-8)
            .map((r) => ({
              role: r.role,
              text: String(r.text ?? r.content ?? '').slice(0, 1400),
              at: r.at ?? r.created ?? null,
            })),
          recentExchanges: material,
        }
      : {}),
  });
  const memories = continuity.released(decision, material);
  const recollection = memories.length ? { memories } : null;
  if (
    !decision ||
    !Number.isInteger(decision.index) ||
    !candidates[decision.index] ||
    !['same', 'maybe', 'different', 'unknown'].includes(decision.judgment)
  ) {
    return recollection;
  }
  const { card, seen } = candidates[decision.index];
  const pair = [subject, card.actor].sort();
  if (card.actor !== subject) {
    db.prepare(
      'INSERT INTO social_guesses VALUES(?,?,?,?) ON CONFLICT(subject,other) DO UPDATE SET judgment=excluded.judgment,updated=excluded.updated WHERE excluded.updated>=social_guesses.updated'
    ).run(...pair, decision.judgment, now);
  }
  if (!['same', 'maybe'].includes(decision.judgment)) {
    return recollection;
  }
  const familiarity = Number.isFinite(card.affection)
    ? card.affection > 0
      ? 'positive'
      : card.affection < 0
        ? 'reserved'
        : 'neutral'
    : null;
  return {
    judgment: decision.judgment,
    platform: card.platform,
    sameName: seen.sameName,
    mentioned: seen.mentioned,
    sharedWords: seen.overlap,
    familiarity,
    ...(recollection || {}),
  };
}
let database;
async function prepare(c, text) {
  try {
    if (!text || !c) {
      return null;
    }
    database ||= open(path.resolve(__dirname, '../../../data/chat.sqlite'));
    const facts = require('../agent/turn-context.cjs').current();
    const history =
      facts?.actor.platform === c.platform &&
      facts.actor.id === String(c.platform === 'chat' ? c.accountId : c.userId) &&
      facts.conversation.id === String(c.threadId || c.convKey || '')
        ? facts.history.channel
        : [];
    return await observe(database, c, text, {
      history,
      profiles: require('./index').listProfiles(),
      recollect: true,
      judge: async (input) => {
        const result = await require('../../client/llm').completeLlm(
          [
            { role: 'system', content: templates.render('relationship/recognition.txt') },
            { role: 'user', content: JSON.stringify(input) },
          ],
          0,
          {
            purpose: 'relationship-recognition',
            maxTokens: 1000,
            timeout: 12000,
            totalTimeoutMs: 12000,
            thinking: false,
            temperature: 0.1,
          }
        );
        try {
          return JSON.parse(
            String(result)
              .trim()
              .replace(/^```(?:json)?\s*|\s*```$/g, '')
          );
        } catch {
          return null;
        }
      },
    });
  } catch (error) {
    require('../../utils/logger').log(
      '[AFFECTION] recognition unavailable: ' + (error.code || error.name)
    );
    return null;
  }
}
// SIT consumes revisable recognition; permissions and account records do not.
function recognizedProfile(platform, id, bot = '', options = {}) {
  const db =
    options.db || (database ||= open(path.resolve(__dirname, '../../../data/chat.sqlite')));
  const profiles = options.profiles || require('./index').listProfiles();
  const now = options.now ?? Date.now();
  const subject = actor(platform, id, bot);
  const cards = new Map();
  for (const p of profiles) {
    for (const card of profileCards([p])) {
      cards.set(card.actor, p);
    }
  }
  const latest = new Map();
  for (const row of db
    .prepare(
      'SELECT CASE WHEN subject=? THEN other ELSE subject END candidate,judgment,updated FROM social_guesses WHERE (subject=? OR other=?) AND updated>=? ORDER BY updated DESC'
    )
    .all(subject, subject, subject, now - 90 * 86400000)) {
    const p = cards.get(row.candidate);
    if (p && !latest.has(p.key)) {
      latest.set(p.key, { profile: p, judgment: row.judgment });
    }
  }
  const same = [...latest.values()].filter((v) => v.judgment === 'same');
  return same.length === 1 ? same[0].profile : null;
}
module.exports = { open, observe, prepare, recognizedProfile };
