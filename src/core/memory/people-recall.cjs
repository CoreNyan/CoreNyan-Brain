'use strict';
const policy = require('../../../config/people-recall.json');
const language = require('../prompt/templates.cjs').catalog('people-recall');
const intent = (query) => new RegExp(policy.overviewPattern, 'iu').test(String(query || ''));
const clean = (value) =>
  String(value || '')
    .replace(/[\r\n\t]/g, ' ')
    .slice(0, policy.maxNameLength);
function selectProfiles(query, profiles, limit = policy.maxProfiles) {
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (!q) {
    return [];
  }
  const broad = intent(q);
  const seen = new Set();
  return profiles
    .filter((p) => {
      // CHAT identities and notes belong to individual admin accounts, not the public roster.
      if (String(p.key || '').startsWith('chat:')) {
        return false;
      }
      const names = [
        p.name,
        p.nickname,
        ...(p.identities?.playerNames || []),
        ...(p.identities?.qq || []),
      ].filter(Boolean);
      if (
        !broad &&
        !names.some(
          (n) =>
            String(n).toLowerCase().includes(q) ||
            (String(n).length >= 2 && q.includes(String(n).toLowerCase()))
        )
      ) {
        return false;
      }
      const identity = p.key || p.name;
      if (!identity || seen.has(identity)) {
        return false;
      }
      seen.add(identity);
      return true;
    })
    .sort(
      (a, b) =>
        Math.abs(Number(b.affection) || 0) - Math.abs(Number(a.affection) || 0) ||
        String(a.key).localeCompare(String(b.key))
    )
    .slice(0, Math.min(policy.maxProfiles, Math.max(1, Number(limit) || policy.maxProfiles)));
}
function overview(query, { profiles, available = true } = {}) {
  if (!intent(query)) {
    return '';
  }
  if (!profiles) {
    const store = require('../affection');
    available = store.getStoreStatus().available;
    profiles = available ? store.listProfiles() : [];
  }
  if (!available) {
    return language.unavailable;
  }
  // Only established game display names enter the cross-channel overview. Never
  // expose QQ IDs, per-admin identities, scores, private text or behavioral evidence.
  const publicProfiles = profiles.filter(
    (p) => !String(p.key || '').startsWith('chat:') && p.identities?.playerNames?.length
  );
  const selected = selectProfiles(query, publicProfiles);
  const names = selected.map((p) => ({ name: clean(p.identities.playerNames[0] || p.name) }));
  return (
    language.heading +
    '\n' +
    JSON.stringify({ known: publicProfiles.length, shown: names.length, people: names }) +
    '\n' +
    language.boundary
  );
}
module.exports = { intent, selectProfiles, overview };
