'use strict';
// Room ownership is global. Scopes retain only delivery subscriptions/receipts.
function reconcile(data, profile) {
  const before = JSON.stringify(data);
  if (data.version === 1) {
    data.bindings = Object.values(data.scopes).flatMap((s) =>
      s.bindings.map((b) => ({ ...b, identities: [b.qq] }))
    );
    data.version = 2;
  }
  if (data.version !== 2 || !Array.isArray(data.bindings)) {
    throw Error('SIT_STATE_INVALID');
  }
  const merged = [];
  for (const b of data.bindings) {
    const identities = [...new Set([...(b.identities || []), b.qq].filter(Boolean))];
    const keys = [...new Set(identities.map((i) => profile(i, false)?.key).filter(Boolean))];
    // Never guess by nickname or retain an association after identities diverge.
    if (keys.length > 1) {
      throw Error('SIT_IDENTITY_CONFLICT');
    }
    const profileKey = keys[0] || b.profileKey || null;
    const old = merged.find(
      (x) =>
        x.key === b.key &&
        (profileKey
          ? x.profileKey === profileKey
          : x.identities.some((i) => identities.includes(i)))
    );
    if (old) {
      old.identities = [...new Set([...old.identities, ...identities])];
      old.createdAt = Math.min(old.createdAt || Infinity, b.createdAt || Infinity);
    } else {
      merged.push({ ...b, identities, profileKey });
    }
  }
  data.bindings = merged;
  for (const s of Object.values(data.scopes)) {
    s.bindings = s.bindings.map((b) => ({ qq: b.qq, key: b.key }));
  }
  return before !== JSON.stringify(data);
}
function forIdentity(data, actor, profile, recognize = () => null) {
  const key = recognize(actor)?.key || profile(actor, false)?.key;
  return data.bindings.filter((b) =>
    key
      ? (b.identities || [b.qq]).some(
          (i) => (recognize(i)?.key || profile(i, false)?.key || b.profileKey) === key
        )
      : b.identities.includes(actor)
  );
}
function projectScope(data, s, profile, recognize) {
  const bindings = s.bindings.flatMap((ref) => {
    const b = forIdentity(data, ref.qq, profile, recognize).find((b) => b.key === ref.key);
    return b
      ? [
          {
            building: b.building,
            room: b.room,
            key: b.key,
            qq: ref.qq,
            nickname: b.nickname,
            createdAt: b.createdAt,
            profileKey: b.profileKey,
          },
        ]
      : [];
  });
  return { ...s, bindings };
}
module.exports = { reconcile, forIdentity, projectScope };
