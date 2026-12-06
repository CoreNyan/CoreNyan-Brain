'use strict';
const clone = (x) => JSON.parse(JSON.stringify(x));
const unique = (a) => [...new Set(a)];
const qqs = (p) =>
  unique(
    [...(Array.isArray(p.qq) ? p.qq : [p.qq]), ...(p.identities?.qq || [])]
      .filter((x) => /^[1-9]\d{4,15}$/.test(String(x)))
      .map(String)
  );
function mergeQQDuplicates(data, at = Date.now(), { onlyQQ = null, authoritativeKey = null } = {}) {
  const records = [...new Map(Object.values(data).map((p) => [p.key, p])).values()];
  const groups = new Map();
  const report = [];
  for (const p of records) {
    for (const q of qqs(p)) {
      if (!groups.has(q)) {
        groups.set(q, []);
      }
      groups.get(q).push(p);
    }
  }
  const touched = new Set();
  for (const [q, parts] of groups) {
    if (onlyQQ !== null && q !== String(onlyQQ)) {
      continue;
    }
    if (parts.length < 2 || parts.some((p) => touched.has(p.key))) {
      continue;
    }
    const verified = parts.filter(
      (p) => p.identities?.verified && p.identities?.source === 'account'
    );
    if (new Set(verified.map((p) => p.identities.accountId)).size > 1) {
      throw Error('CONFLICTING_VERIFIED_ACCOUNTS:' + q);
    }
    if (parts.some((p) => qqs(p).some((id) => id !== q)) && verified.length === 0) {
      throw Error('AMBIGUOUS_MULTI_QQ:' + q);
    }
    const target = verified[0]?.key || 'QQ_' + q;
    const ordered = [...parts].sort(
      (a, b) =>
        (b.relationship?.lastAssessmentAt || 0) - (a.relationship?.lastAssessmentAt || 0) ||
        (b.behavior?.lastEvidenceAt || 0) - (a.behavior?.lastEvidenceAt || 0) ||
        (b.relationship?.weight || 0) - (a.relationship?.weight || 0)
    );
    const authority = authoritativeKey ? parts.find((p) => p.key === authoritativeKey) : null;
    if (authoritativeKey && !authority) {
      throw Error('MISSING_AUTHORITATIVE_PROFILE:' + authoritativeKey);
    }
    const merged = clone(authority || verified[0] || ordered[0]);
    const latest = authority || ordered[0];
    // Preserve the latest assessed score; repeated copies must not sum points or dilute a recent penalty.
    merged.affection = latest.affection;
    merged.relationship = {
      ...merged.relationship,
      weight: Math.max(...parts.map((p) => p.relationship?.weight || 1)),
    };
    const union = (items) =>
      [...new Map(items.map((e) => [e.id || JSON.stringify(e), e])).values()].sort(
        (a, b) => (a.at || 0) - (b.at || 0)
      );
    merged.relationship.impressions = unique(
      parts.flatMap((p) => p.relationship?.impressions || [p.impression]).filter(Boolean)
    );
    merged.impression = latest.impression || merged.impression || '';
    merged.chatAccountIds = unique(
      parts.flatMap((p) => [...(p.chatAccountIds || []), p.chatAccountId].filter(Boolean))
    );
    merged.relationship.changes = union(parts.flatMap((p) => p.relationship?.changes || []));
    merged.relationship.lastAssessmentAt = authority
      ? authority.relationship.lastAssessmentAt
      : Math.max(...parts.map((p) => p.relationship?.lastAssessmentAt || 0));
    merged.relationship.lastImpressionAt = authority
      ? authority.relationship.lastImpressionAt
      : Math.max(...parts.map((p) => p.relationship?.lastImpressionAt || 0));
    const behaviors = parts.map((p) => p.behavior || {});
    merged.behavior ||= {};
    for (const field of [
      'recentEvidence',
      'eventLedger',
      'explicitBoundaries',
      'pendingOutgoing',
    ]) {
      merged.behavior[field] = union(behaviors.flatMap((b) => b[field] || []));
    }
    for (const field of ['styles', 'topics']) {
      const values = new Map();
      for (const e of behaviors.flatMap((b) => b[field] || [])) {
        const old = values.get(e.value);
        values.set(
          e.value,
          old
            ? {
                ...old,
                count: Math.max(old.count || 0, e.count || 0),
                weight: Math.max(old.weight || 0, e.weight || 0),
                lastEvidenceAt: Math.max(old.lastEvidenceAt || 0, e.lastEvidenceAt || 0),
              }
            : clone(e)
        );
      }
      merged.behavior[field] = [...values.values()];
    }
    for (const field of [
      'confirmedIgnoredCount',
      'confirmedTeasingCount',
      'weakIgnoredCount',
      'lastEvidenceAt',
    ]) {
      merged.behavior[field] = Math.max(...behaviors.map((b) => b[field] || 0));
    }
    const hs = behaviors.map((b) => b.harassment || {});
    merged.behavior.harassment = {
      ...merged.behavior.harassment,
      events: union(hs.flatMap((h) => h.events || [])),
      warningEvents: union(hs.flatMap((h) => h.warningEvents || [])),
      warningAttempts: union(hs.flatMap((h) => h.warningAttempts || [])),
      active: hs.some((h) => h.active),
      warningsSent: Math.max(...hs.map((h) => h.warningsSent || 0)),
      lastBadAt: Math.max(...hs.map((h) => h.lastBadAt || 0)),
      suppressedUntil: Math.max(...hs.map((h) => h.suppressedUntil || 0)),
      lastNegativeAt: Math.max(...hs.map((h) => h.lastNegativeAt || 0)),
    };
    merged.behavior.boundary = behaviors
      .map((b) => b.boundary || {})
      .sort((a, b) => (b.at || 0) - (a.at || 0))[0] || { doNotDisturb: false };
    merged.migration = {
      ...merged.migration,
      qqDuplicateArchives: [
        ...(merged.migration?.qqDuplicateArchives || []),
        {
          at,
          qq: q,
          scorePolicy: authority
            ? 'existing-identity-authoritative'
            : 'latest-assessed-score-no-sum',
          profiles: parts.map(clone),
        },
      ],
    };
    delete merged.isolatedFor;
    merged.key = merged.id = merged.canonicalKey = target;
    if (!verified.length) {
      merged.identities = { qq: [q], playerNames: [] };
      merged.qq = Number(q);
      merged.name =
        authority?.name ||
        ordered.find((p) => p.name && !p.name.startsWith('QQ_') && !p.name.startsWith('isolated:'))
          ?.name ||
        'QQ_' + q;
    }
    const keys = new Set(parts.map((p) => p.key));
    for (const [alias, p] of Object.entries(data)) {
      if (keys.has(p.key)) {
        // Retain verified aliases only; legacy Minecraft hints are archived, not converted into account proof.
        if (verified.length && p.key === verified[0].key) {
          data[alias] = merged;
        } else {
          delete data[alias];
        }
      }
    }
    data[target] = merged;
    data['QQ_' + q] = merged;
    for (const p of parts) {
      touched.add(p.key);
    }
    report.push({ qq: q, from: parts.map((p) => p.key), target, score: merged.affection });
  }
  return report;
}
module.exports = { mergeQQDuplicates, qqs };
