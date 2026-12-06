'use strict';

const fsDefault = require('fs');
const path = require('path');
const crypto = require('crypto');
const language = require('../../../lang/affection-store.json');
const harassment = require('./harassment');
const LIMITS = Object.freeze({ ...language.limits });
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const patterns = Object.fromEntries(
  Object.entries(language.patterns).map(([key, value]) => [key, new RegExp(value, 'iu')])
);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));
const text = (value, max = 600) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const number = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const clamp = (value, low, high) => Math.max(low, Math.min(high, number(value)));
const round = (value) => Math.round(value * 10000) / 10000;
const unique = (list) => [...new Set(list)];
const qqList = (value) =>
  unique(
    (Array.isArray(value) ? value : [value])
      .map((x) => String(x == null ? '' : x).trim())
      .filter((x) => /^[1-9]\d{4,15}$/.test(x))
  );
const safeKey = (value) => {
  const key = text(value, 160);
  return key && !['__proto__', 'constructor', 'prototype'].includes(key) ? key : null;
};
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}
function error(code, message, cause) {
  const result = new Error(message, cause ? { cause } : undefined);
  result.code = code;
  return result;
}
function emptyBehavior() {
  return {
    styles: [],
    topics: [],
    explicitBoundaries: [],
    confirmedIgnoredCount: 0,
    confirmedTeasingCount: 0,
    weakIgnoredCount: 0,
    boundary: { doNotDisturb: false },
    recentEvidence: [],
    pendingOutgoing: [],
    lastEvidenceAt: 0,
  };
}
function normalizeProfile(key, raw) {
  const profile = clone(raw);
  const identities = object(raw.identities) ? raw.identities : {};
  const verified =
    identities.verified === true &&
    identities.source === 'account' &&
    Boolean(safeKey(identities.accountId));
  profile.schemaVersion = 2;
  profile.name = text(raw.name, 160) || key;
  profile.affection = clamp(raw.affection, LIMITS.scoreMin, LIMITS.scoreMax);
  if (Number.isFinite(Number(raw.affection)) && Number(raw.affection) !== profile.affection) {
    profile.migration = {
      ...(object(raw.migration) ? raw.migration : {}),
      legacyAffection: Number(raw.affection),
      reason: 'clamped-to-v2-range',
    };
  }
  profile.nickname = raw.nickname == null ? null : text(raw.nickname, 120);
  profile.impression = text(raw.impression) || '';
  profile.tone = text(raw.tone, 200);
  const rawQQ = qqList([
    ...(Array.isArray(raw.qq) ? raw.qq : [raw.qq]),
    ...(Array.isArray(identities.qq) ? identities.qq : []),
  ]);
  const qqIdentityKey = /^QQ_/i.test(key) || key.startsWith('isolated:qq:');
  // Legacy MC.qq values are unverified hints, not authentication. Keep them
  // readable for Account reconciliation, but do not route QQ to a MC score.
  const qq = verified || qqIdentityKey ? rawQQ : [];
  if (!verified && !qqIdentityKey && rawQQ.length) {
    profile.migration = { ...(profile.migration || {}), legacyQQ: rawQQ };
  }
  profile.qq =
    !verified && !qqIdentityKey && rawQQ.length
      ? clone(raw.qq)
      : qq.length > 1 || Array.isArray(raw.qq)
        ? qq.map(Number)
        : qq.length
          ? Number(qq[0])
          : null;
  // QQ display names and nicknames must never turn into Minecraft identities.
  const legacyMC =
    !qq.length &&
    !/^QQ_/i.test(key) &&
    !key.startsWith('account:') &&
    /^[A-Za-z0-9_]{1,16}$/.test(key)
      ? [key]
      : [];
  profile.identities = {
    qq,
    playerNames: unique(
      (Array.isArray(identities.playerNames) ? identities.playerNames : legacyMC)
        .map((x) => text(x, 160))
        .filter(Boolean)
    ),
  };
  if (raw.uuid) {
    profile.identities.playerUuid = text(raw.uuid, 160);
  }
  if (identities.playerUuid) {
    profile.identities.playerUuid = text(identities.playerUuid, 160);
  }
  if (verified) {
    Object.assign(profile.identities, {
      accountId: String(identities.accountId),
      source: 'account',
      verified: true,
    });
  }
  profile.canonicalKey = verified && safeKey(raw.canonicalKey) ? raw.canonicalKey : key;
  profile.key = profile.canonicalKey;
  profile.id = profile.canonicalKey;
  const sourceBehavior = object(raw.behavior) ? raw.behavior : {};
  profile.behavior = { ...emptyBehavior(), ...sourceBehavior };
  for (const field of [
    'styles',
    'topics',
    'explicitBoundaries',
    'recentEvidence',
    'pendingOutgoing',
  ]) {
    profile.behavior[field] = Array.isArray(sourceBehavior[field])
      ? sourceBehavior[field].filter(object).map(clone)
      : [];
  }
  for (const field of [
    'confirmedIgnoredCount',
    'confirmedTeasingCount',
    'weakIgnoredCount',
    'lastEvidenceAt',
  ]) {
    profile.behavior[field] = Math.max(0, number(sourceBehavior[field]));
  }
  profile.behavior.harassment = harassment.normalizeState(sourceBehavior.harassment);
  profile.behavior.boundary = object(sourceBehavior.boundary)
    ? { ...sourceBehavior.boundary, doNotDisturb: sourceBehavior.boundary.doNotDisturb === true }
    : { doNotDisturb: false };
  const relationship = object(raw.relationship) ? raw.relationship : {};
  profile.relationship = {
    weight: clamp(relationship.weight == null ? 1 : relationship.weight, 1, 10000),
    lastAssessmentAt: Math.max(0, number(relationship.lastAssessmentAt)),
    lastImpressionAt: Math.max(0, number(relationship.lastImpressionAt)),
    lastAssessmentEventId: text(relationship.lastAssessmentEventId, 200),
    changes: Array.isArray(relationship.changes)
      ? relationship.changes
          .filter((x) => object(x) && Number.isFinite(x.at) && Number.isFinite(x.delta))
          .slice(-1024)
          .map(clone)
      : [],
    impressions: unique(
      (Array.isArray(relationship.impressions) && relationship.impressions.length
        ? relationship.impressions
        : [profile.impression]
      )
        .map((x) => text(x))
        .filter(Boolean)
    ).slice(-16),
  };
  return profile;
}
function normalizeData(input) {
  if (!object(input)) {
    throw error('AFFECTION_INVALID_DATA', 'Affection database must be a profile dictionary');
  }
  const result = Object.create(null);
  for (const [key, raw] of Object.entries(input)) {
    if (!safeKey(key) || !object(raw)) {
      throw error('AFFECTION_INVALID_DATA', `Invalid affection profile: ${key}`);
    }
    result[key] = normalizeProfile(key, raw);
  }
  // Historical MC-only aliases with an identical non-custom UUID are the same
  // game identity, not a QQ binding. Never use UUID grouping to bridge platforms.
  const mcUUIDs = new Map();
  for (const key of Object.keys(result)) {
    const p = result[key];
    const uuid = text(p.identities.playerUuid, 160).toLowerCase();
    if (
      p.identities.verified ||
      p.identities.qq.length ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(uuid)
    ) {
      continue;
    }
    const first = mcUUIDs.get(uuid);
    if (!first) {
      mcUUIDs.set(uuid, p);
      continue;
    }
    first.identities.playerNames = unique([
      ...first.identities.playerNames,
      ...p.identities.playerNames,
    ]);
    first.relationship.impressions = unique([
      ...first.relationship.impressions,
      ...p.relationship.impressions,
    ]).slice(-16);
    first.migration = {
      ...(first.migration || {}),
      mcUuidAliases: unique([...(first.migration?.mcUuidAliases || []), first.key, key]),
    };
    result[key] = first;
  }
  // Only aliases minted by a verified account binding may bridge QQ and MC.
  for (const key of Object.keys(result)) {
    const p = result[key];
    const canonical = result[p.canonicalKey];
    if (key !== p.canonicalKey && canonical === p) {
      continue;
    }
    if (
      key !== p.canonicalKey &&
      canonical &&
      canonical.identities.verified &&
      p.identities.verified &&
      canonical.identities.accountId === p.identities.accountId &&
      canonical.canonicalKey === p.canonicalKey
    ) {
      result[key] = canonical;
    } else if (!canonical || !p.identities.verified) {
      p.canonicalKey = key;
      p.key = key;
      p.id = key;
    }
  }
  return result;
}

/**
 * A synchronous, transaction-first store. Construction only reads and normalizes.
 * Returned profiles are frozen snapshots. Mutations write a same-directory temporary
 * file, fsync it and atomically rename before publishing the new in-memory state.
 * A corrupt load or changed on-disk baseline is never replaced with an empty file.
 * Supply data and no filePath for an isolated in-memory store; fs can be injected.
 */
function createAffectionStore({
  filePath = null,
  directoryPath = null,
  data,
  now = Date.now,
  fs = fsDefault,
} = {}) {
  if (filePath && directoryPath) {
    throw error('AFFECTION_INVALID_CONFIG', 'Choose a player directory or legacy file, not both');
  }
  const directory = directoryPath
    ? require('./profile-files').createProfileFiles({ directoryPath, fs })
    : null;
  if (directory && data !== undefined) {
    throw error('AFFECTION_INVALID_CONFIG', 'Directory stores must load committed player files');
  }
  const absolutePath = filePath ? path.resolve(filePath) : null;
  let baseline = null;
  if (absolutePath) {
    try {
      baseline = fs.readFileSync(absolutePath, 'utf8');
    } catch (cause) {
      if (cause.code !== 'ENOENT') {
        throw error('AFFECTION_LOAD_FAILED', 'Cannot read affection database', cause);
      }
    }
  }
  let initial = directory ? directory.load() : data;
  if (initial === undefined) {
    try {
      initial = baseline === null ? {} : JSON.parse(baseline.replace(/^\uFEFF/, ''));
    } catch (cause) {
      throw error('AFFECTION_LOAD_FAILED', 'Invalid affection database; writes disabled', cause);
    }
  }
  let state = normalizeData(initial);
  const affections = Object.create(null);
  function publish(next) {
    state = next;
    for (const key of Object.keys(affections)) {
      delete affections[key];
    }
    for (const [key, profile] of Object.entries(state)) {
      const behavior = profile.behavior;
      if (!Object.isFrozen(behavior)) {
        for (const [field, marker] of [
          ['confirmedIgnoredRecentCount', 'confirmedIgnored'],
          ['confirmedTeasingRecentCount', 'confirmedTeasing'],
          ['weakIgnoredRecentCount', 'weakIgnored'],
        ]) {
          Object.defineProperty(behavior, field, {
            enumerable: false,
            configurable: false,
            get: () =>
              (behavior.eventLedger || []).filter(
                (e) =>
                  e[marker] === true &&
                  (marker !== 'confirmedTeasing' || e.hostileTeasing === true) &&
                  e.at >= Number(now()) - 30 * DAY &&
                  e.at <= Number(now())
              ).length,
          });
        }
      }
      affections[key] = deepFreeze(profile);
    }
  }
  publish(state);
  const timestamp = () => {
    const at = Number(now());
    if (!Number.isFinite(at)) {
      throw error('AFFECTION_INVALID_CLOCK', 'Clock must return milliseconds');
    }
    return at;
  };
  function writeAtomic(next) {
    if (directory) {
      return directory.write(next);
    }
    if (!absolutePath) {
      return;
    }
    const lockPath = `${absolutePath}.lock`;
    let lock;
    try {
      lock = fs.openSync(lockPath, 'wx', 0o600);
    } catch (cause) {
      throw error(
        'AFFECTION_LOCKED',
        'Affection writer lock unavailable; inspect stale locks manually',
        cause
      );
    }
    const temporary = `${absolutePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    let fd;
    try {
      let disk = null;
      try {
        disk = fs.readFileSync(absolutePath, 'utf8');
      } catch (cause) {
        if (cause.code !== 'ENOENT') {
          throw error('AFFECTION_READ_FAILED', 'Cannot verify affection database', cause);
        }
      }
      if (disk !== baseline) {
        throw error(
          'AFFECTION_CONFLICT',
          'Affection database changed externally; reload before writing'
        );
      }
      const payload = JSON.stringify(next, null, 2) + '\n';
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      let beforeRename = null;
      try {
        beforeRename = fs.readFileSync(absolutePath, 'utf8');
      } catch (cause) {
        if (cause.code !== 'ENOENT') {
          throw error('AFFECTION_READ_FAILED', 'Cannot recheck affection database', cause);
        }
      }
      if (beforeRename !== baseline) {
        throw error(
          'AFFECTION_CONFLICT',
          'Affection database changed during write; original preserved'
        );
      }
      fs.renameSync(temporary, absolutePath);
      baseline = payload;
    } catch (cause) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch (_) {
          /* preserve original error */
        }
      }
      try {
        fs.unlinkSync(temporary);
      } catch (_) {
        /* only this transaction's temporary file */
      }
      if (cause.code === 'AFFECTION_CONFLICT' || cause.code === 'AFFECTION_READ_FAILED') {
        throw cause;
      }
      throw error(
        'AFFECTION_WRITE_FAILED',
        'Atomic affection write failed; memory unchanged',
        cause
      );
    } finally {
      try {
        fs.closeSync(lock);
      } catch (_) {
        /* no data mutation */
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (_) {
        /* failure leaves a fail-closed stale lock */
      }
    }
  }
  function transaction(mutator) {
    const next = normalizeData(state);
    const result = mutator(next);
    writeAtomic(next);
    publish(next);
    return result;
  }
  function canonicalKey(key, source = state) {
    key = safeKey(key);
    if (!key || !own(source, key)) {
      return null;
    }
    return source[key].canonicalKey;
  }
  function getProfile(key) {
    const canonical = canonicalKey(key);
    return canonical ? state[canonical] : null;
  }
  function matchingQQ(qq, source = state) {
    const target = qqList(qq)[0];
    if (!target) {
      return null;
    }
    const direct = source[`QQ_${target}`];
    if (direct && direct.identities.qq.includes(target)) {
      return direct;
    }
    return Object.values(source).find((p) => p.identities.qq.includes(target)) || null;
  }
  function matchingMC(name, source = state) {
    const target = text(name, 160).toLowerCase();
    if (!target) {
      return null;
    }
    return (
      Object.values(source).find(
        (p) => !p.isolatedFor && p.identities.playerNames.some((n) => n.toLowerCase() === target)
      ) || null
    );
  }
  function createProfile(key, qq, playerNames) {
    transaction((next) => {
      next[key] = normalizeProfile(key, {
        name: playerNames[0] || key,
        qq: qq ? Number(qq) : null,
        affection: 0,
        nickname: null,
        impression: language.newProfileImpression,
        identities: { qq: qq ? [qq] : [], playerNames },
      });
    });
    return getProfile(key);
  }
  function isolatedProfile(platform, identifier, create) {
    const key = `isolated:${platform}:${identifier}`;
    if (state[key]) {
      return state[key];
    }
    if (!create) {
      return null;
    }
    transaction((next) => {
      next[key] = normalizeProfile(key, {
        name: platform === 'qq' ? `QQ_${identifier}` : identifier,
        affection: 0,
        nickname: null,
        impression: language.newProfileImpression,
        isolatedFor: { platform, identifier },
        identities: {
          qq: platform === 'qq' ? [identifier] : [],
          playerNames: platform === 'mc' ? [identifier] : [],
        },
      });
    });
    return getProfile(key);
  }
  function getQQProfile(qq, { create = false, isolated = false } = {}) {
    const target = qqList(qq)[0];
    if (!target) {
      return null;
    }
    // QQ transport identity remains stable even when Account lookup is unavailable.
    // Binding verification and permissions still come from the current resolver result.
    return matchingQQ(target) || (create ? createProfile(`QQ_${target}`, target, []) : null);
  }
  function getChatProfile(id, name, { create = false, linkedQQ = '' } = {}) {
    if (!/^[a-f0-9-]{36}$/.test(String(id))) {
      return null;
    }
    const key = 'chat:' + id;
    const linked = Object.values(state).find((p) => (p.chatAccountIds || []).includes(id));
    const qq = qqList(linkedQQ)[0];
    if (linked) {
      if (qq && !linked.identities.qq.includes(qq)) {
        throw error('CHAT_IDENTITY_CONFLICT', 'This account is already linked to another identity');
      }
      return linked;
    }
    if (qq && create) {
      transaction((next) => {
        const target = matchingQQ(qq, next);
        if (target && (target.chatAccountIds || []).some((x) => x !== id)) {
          throw error('CHAT_IDENTITY_CONFLICT', 'QQ identity belongs to another account');
        }
        if (!target) {
          next['QQ_' + qq] = normalizeProfile('QQ_' + qq, {
            name: text(name, 80) || 'QQ_' + qq,
            qq: Number(qq),
            affection: 0,
            impression: language.newProfileImpression,
          });
        }
        if (next[key]) {
          // Only the authenticated account association may bridge transports.
          next[key].identities.qq = [qq];
          next[key].qq = Number(qq);
          next[key].chatAccountIds = [id];
          require('./deduplicate.cjs').mergeQQDuplicates(next, timestamp(), {
            onlyQQ: qq,
            authoritativeKey: target?.key || null,
          });
        }
        const canonical = matchingQQ(qq, next);
        canonical.chatAccountIds = unique([...(canonical.chatAccountIds || []), id]);
      });
      return Object.values(state).find((p) => (p.chatAccountIds || []).includes(id));
    }
    if (!state[key] && create) {
      transaction((next) => {
        next[key] = normalizeProfile(key, {
          name: text(name, 80) || key,
          affection: 0,
          impression: language.newProfileImpression,
          chatAccountId: id,
          identities: { qq: [], playerNames: [] },
        });
      });
    }
    if (state[key] && create && text(name, 80) && state[key].name !== text(name, 80)) {
      transaction((next) => {
        next[key].name = text(name, 80);
      });
    }
    return getProfile(key);
  }
  /** Offline operator repair of the legacy timestamp-based CHAT association.
   * Uses the preserved transaction archive, never caller-provided scores/prose.
   * Not exported through the conversational tool API.
   */
  function repairChatAssociation({ accountId, qq, archiveAt } = {}) {
    const current = matchingQQ(qq);
    const chatKey = 'chat:' + accountId;
    if (!current || (current.chatAccountIds || []).includes(accountId) !== true) {
      throw error('AFFECTION_REPAIR_INVALID', 'Association does not match');
    }
    const marker = chatKey + ':' + archiveAt;
    const priorRepair = current.migration?.chatAssociationRepairs?.find((r) => r.id === marker);
    if (priorRepair?.portraitRestored === true) {
      return { profile: current, duplicate: true };
    }
    const archive = current.migration?.qqDuplicateArchives?.find(
      (a) => a.at === archiveAt && a.qq === String(qq)
    );
    const original = archive?.profiles?.find((p) => p.key === current.key);
    const donor = archive?.profiles?.find((p) => p.key === chatKey);
    if (
      archive?.scorePolicy !== 'latest-assessed-score-no-sum' ||
      !original ||
      !donor ||
      archive.profiles.length !== 2
    ) {
      throw error(
        'AFFECTION_REPAIR_INVALID',
        'Expected archived association is missing or ambiguous'
      );
    }
    const latest = [original, donor].sort(
      (a, b) =>
        b.relationship.lastAssessmentAt - a.relationship.lastAssessmentAt ||
        b.behavior.lastEvidenceAt - a.behavior.lastEvidenceAt ||
        b.relationship.weight - a.relationship.weight
    )[0];
    if (latest.key !== chatKey) {
      throw error('AFFECTION_REPAIR_INVALID', 'Archive does not contain this regression');
    }
    transaction((next) => {
      const p = next[current.key];
      const before = {
        affection: p.affection,
        impression: p.impression,
        lastAssessmentAt: p.relationship.lastAssessmentAt,
        lastImpressionAt: p.relationship.lastImpressionAt,
      };
      // Later assessments used the corrupt portrait as their input. Restore
      // its archived baseline; keep their messages/history and real deltas.
      if (!priorRepair) {
        p.affection = round(
          clamp(
            p.affection + original.affection - donor.affection,
            LIMITS.scoreMin,
            LIMITS.scoreMax
          )
        );
      }
      p.impression = original.impression;
      p.relationship.lastImpressionAt = timestamp();
      if (p.relationship.lastAssessmentAt <= donor.relationship.lastAssessmentAt) {
        p.relationship.lastAssessmentAt = original.relationship.lastAssessmentAt;
        p.relationship.lastAssessmentEventId = original.relationship.lastAssessmentEventId;
      }
      p.migration.chatAssociationRepairs = [
        ...(p.migration.chatAssociationRepairs || []).filter((r) => r.id !== marker),
        {
          id: marker,
          at: timestamp(),
          policy: 'restore-existing-identity-baseline-preserve-new-events',
          before: priorRepair?.before || before,
          portraitBeforeRestoration: before.impression,
          portraitRestored: true,
          restoredFrom: original.key,
          archiveAt,
        },
      ];
    });
    return { profile: getProfile(current.key), duplicate: false };
  }
  function getMCProfile(name, { create = false, isolated = false } = {}) {
    const target = safeKey(name);
    if (
      !target ||
      /^QQ_/i.test(target) ||
      target.startsWith('account:') ||
      target.startsWith('isolated:')
    ) {
      return null;
    }
    if (isolated) {
      return isolatedProfile('mc', target.toLowerCase(), create);
    }
    const match = matchingMC(target);
    if (match || !create) {
      return match;
    }
    // Do not overwrite a non-MC profile whose display key happens to collide.
    return createProfile(own(state, target) ? `MC_${target}` : target, null, [target]);
  }
  function prune(profile, at) {
    const behavior = profile.behavior;
    behavior.recentEvidence = behavior.recentEvidence
      .filter((e) => number(e.at) >= at - LIMITS.evidenceRetentionDays * DAY)
      .slice(-LIMITS.recentEvidenceCount);
    behavior.eventLedger = (Array.isArray(behavior.eventLedger) ? behavior.eventLedger : [])
      .filter((e) => object(e) && number(e.at) >= at - 30 * DAY)
      .slice(-8192);
    behavior.pendingOutgoing = behavior.pendingOutgoing
      .filter((e) => number(e.at) >= at - DAY)
      .slice(-LIMITS.pendingOutgoingCount);
    profile.relationship.changes = profile.relationship.changes
      .filter((e) => e.at >= at - DAY)
      .slice(-1024);
  }
  function eventIdentity(phase, eventId, fingerprint) {
    return `${phase}:${text(String(eventId || fingerprint), 200)}`;
  }
  function evidence(profile, entry) {
    profile.behavior.eventLedger = [
      ...(Array.isArray(profile.behavior.eventLedger) ? profile.behavior.eventLedger : []),
      {
        id: entry.id,
        fingerprint: entry.fingerprint || '',
        at: entry.at,
        role: entry.role,
        type: entry.type,
        confirmedIgnored: entry.confirmedIgnored === true,
        confirmedTeasing: entry.confirmedTeasing === true,
        hostileTeasing: entry.hostileTeasing === true,
        weakIgnored: entry.weakIgnored === true,
      },
    ].slice(-8192);
    profile.behavior.recentEvidence.push(entry);
    profile.behavior.recentEvidence = profile.behavior.recentEvidence.slice(
      -LIMITS.recentEvidenceCount
    );
    profile.behavior.lastEvidenceAt = Math.max(profile.behavior.lastEvidenceAt, entry.at);
  }
  function habit(profile, type, value, at, id) {
    const key = type === 'style' ? 'styles' : 'topics';
    value = text(value, 100);
    if (!value) {
      return;
    }
    let entry = profile.behavior[key].find((x) => x.value === value);
    if (!entry) {
      entry = { value, count: 0, weight: 0, lastEvidenceAt: at };
      profile.behavior[key].push(entry);
    }
    const elapsed = Math.max(0, at - number(entry.lastEvidenceAt, at));
    entry.weight = round(
      number(entry.weight) * Math.pow(0.5, elapsed / (LIMITS.evidenceHalfLifeDays * DAY)) + 1
    );
    entry.count = Math.max(0, number(entry.count)) + 1;
    entry.lastEvidenceAt = at;
    entry.lastEventId = id;
    profile.behavior[key] = profile.behavior[key]
      .sort((a, b) => number(b.lastEvidenceAt) - number(a.lastEvidenceAt))
      .slice(0, LIMITS.habitCount);
  }
  function boundedDelta(profile, requested, category, at) {
    const cap = category === 'rejection' ? LIMITS.rejectionPerTurn : LIMITS.ordinaryPerTurn;
    let delta = clamp(requested, -cap, category === 'rejection' ? 0 : cap);
    const changes = profile.relationship.changes;
    const used = (span, filter) =>
      changes
        .filter((e) => e.at >= at - span && (!filter || e.category === filter))
        .reduce((sum, e) => sum + Math.abs(e.delta), 0);
    const ten = category === 'rejection' ? LIMITS.rejectionTenMinutes : LIMITS.ordinaryTenMinutes;
    const daily = category === 'rejection' ? LIMITS.rejectionDaily : LIMITS.ordinaryDaily;
    const remaining = Math.max(
      0,
      Math.min(
        ten - used(10 * MINUTE, category),
        daily - used(DAY, category),
        LIMITS.globalDaily - used(DAY)
      )
    );
    delta = Math.sign(delta) * Math.min(Math.abs(delta), remaining);
    if (Math.abs(delta) < LIMITS.minimumDelta - 1e-8) {
      return 0;
    }
    return round(
      clamp(profile.affection + delta, LIMITS.scoreMin, LIMITS.scoreMax) - profile.affection
    );
  }
  /** Distinct transport events, not distinct text: retries never count as new harassment. */
  function observeHarassment(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const eventId = text(String(input.eventId || ''), 200);
    const at = timestamp();
    if (!current || !eventId) {
      return { profile: current, action: null };
    }
    const snapshot = harassment.stateAt(current.behavior.harassment, at);
    if (snapshot.events.some((e) => e.id === eventId)) {
      return { profile: current, duplicate: true, ...harassment.decision(snapshot, at) };
    }
    // Semantic disinterest requires three recent directed turns from this
    // same person/channel; an isolated unfamiliar topic is never evidence.
    const recordedTurn = current.behavior.recentEvidence.find(
      (e) =>
        e.id === `inbound:${eventId}` &&
        e.role === 'user' &&
        e.text === text(input.userText, 1200) &&
        e.addressed === true &&
        e.conversationId === text(input.conversationId, 160)
    );
    const recentDirected = current.behavior.recentEvidence.filter(
      (e) =>
        e.role === 'user' &&
        e.type === 'interaction' &&
        e.addressed === true &&
        !e.essentialHelp &&
        !e.hasImage &&
        e.conversationId === text(input.conversationId, 160) &&
        e.at >= at - harassment.WINDOW_MS &&
        e.at <= at
    );
    const finding = harassment.classify({
      ...input,
      semanticDisinterest:
        input.semanticDisinterest === true && !!recordedTurn && recentDirected.length >= 3,
    });
    if (!finding) {
      return { profile: current, ...harassment.decision(snapshot, at) };
    }
    let delta = 0;
    transaction((next) => {
      const p = next[current.key];
      const state = harassment.stateAt(p.behavior.harassment, at);
      state.events = [
        ...state.events,
        { id: eventId, at, kind: finding.kind, conversationId: text(input.conversationId, 160) },
      ].slice(-512);
      state.lastBadAt = at;
      const recent = state.events.filter((e) => e.at >= at - harassment.WINDOW_MS && e.at <= at);
      const disinterest = finding.kind === 'repeated_uninteresting_bait';
      const uninterestingCount = recent.filter(
        (e) => e.kind === 'repeated_uninteresting_bait'
      ).length;
      const harassmentCount = recent.length - uninterestingCount;
      const activate =
        state.active ||
        harassmentCount >= harassment.THRESHOLD ||
        uninterestingCount >= harassment.DISINTEREST_THRESHOLD;
      // Mild loss of interest starts only after repetition; it is not
      // labelled abuse and cannot turn one innocent joke into a penalty.
      if (activate || (disinterest && uninterestingCount >= 2)) {
        if (activate) {
          state.active = true;
          state.suppressedUntil = at + harassment.QUIET_RESET_MS;
        }
        const id = `harassment:${eventId}`;
        const used = p.relationship.changes
          .filter((e) => e.id === `inbound:${eventId}` || e.turnId === `inbound:${eventId}`)
          .reduce((sum, e) => sum + Math.abs(e.delta), 0);
        delta = boundedDelta(
          p,
          -Math.min(disinterest ? 0.05 : 0.1, Math.max(0, LIMITS.ordinaryPerTurn - used)),
          'ordinary',
          at
        );
        if (delta) {
          p.affection = round(p.affection + delta);
          p.relationship.changes.push({ id, at, delta, category: 'ordinary' });
        }
        state.lastNegativeAt = at;
        p.relationship.lastImpressionAt = at;
        evidence(p, {
          id,
          at,
          role: 'user',
          type: 'harassment',
          text: text(input.userText, 1200),
          delta,
          conversationId: text(input.conversationId, 160),
          weight: 1,
        });
      }
      p.behavior.harassment = state;
    });
    const profile = getProfile(current.key);
    return { profile, delta, finding, ...harassment.decision(profile.behavior.harassment, at) };
  }
  /** Service failure is delivery evidence, never a player's rejection or offense. */
  function recordResponseOutcome(profileKey, input = {}) {
    const current = getProfile(profileKey);
    if (!current || !input.eventId || !input.conversationId) {
      return false;
    }
    transaction((next) => {
      const p = next[current.key];
      if (input.status === 'published') {
        p.behavior.lastDeliveryFailure = null;
      } else {
        const prior = p.behavior.lastDeliveryFailure;
        const at = timestamp();
        const conversationId = text(input.conversationId, 160);
        const firstAt =
          prior?.conversationId === conversationId && at - (prior.firstAt || prior.at) <= 600000
            ? prior.firstAt || prior.at
            : at;
        p.behavior.lastDeliveryFailure = {
          at,
          firstAt,
          eventId: text(input.eventId, 200),
          conversationId,
          code: text(input.code || input.status, 80),
        };
      }
    });
    return true;
  }
  /** Explicit operator correction, restricted to proven empty-ping false positives. */
  function correctFailedDeliveryPings(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const ids = new Set(
      Array.isArray(input.eventIds) ? input.eventIds.map((id) => text(id, 200)).filter(Boolean) : []
    );
    if (!current || !ids.size || !text(input.reason, 600)) {
      return false;
    }
    const affected = current.behavior.harassment.events.filter((e) => ids.has(e.id));
    if (affected.some((e) => e.kind !== 'repeated_empty_mention')) {
      throw error(
        'AFFECTION_INVALID_CORRECTION',
        'Only evidenced failed-delivery empty pings may be corrected'
      );
    }
    if (!affected.length) {
      return false;
    }
    transaction((next) => {
      const p = next[current.key];
      const state = p.behavior.harassment;
      const changed = p.relationship.changes.filter(
        (e) =>
          ids.has(String(e.id).replace(/^harassment:/, '')) &&
          String(e.id).startsWith('harassment:')
      );
      const refund = round(-changed.reduce((sum, e) => sum + e.delta, 0));
      p.affection = round(clamp(p.affection + refund, LIMITS.scoreMin, LIMITS.scoreMax));
      p.relationship.changes = p.relationship.changes.filter(
        (e) => !changed.some((old) => old.id === e.id)
      );
      p.behavior.recentEvidence = p.behavior.recentEvidence.filter(
        (e) => !(e.type === 'harassment' && ids.has(String(e.id).replace(/^harassment:/, '')))
      );
      p.behavior.eventLedger = p.behavior.eventLedger.filter(
        (e) => !(e.type === 'harassment' && ids.has(String(e.id).replace(/^harassment:/, '')))
      );
      for (const field of ['events', 'warningAttempts', 'warningEvents']) {
        state[field] = state[field].filter((e) => !ids.has(e.id));
      }
      state.warningsSent = Math.min(harassment.MAX_WARNINGS, state.warningEvents.length);
      const recent = state.events.filter(
        (e) => e.at >= timestamp() - harassment.WINDOW_MS && e.at <= timestamp()
      );
      state.active =
        recent.filter((e) => e.kind !== 'repeated_uninteresting_bait').length >=
          harassment.THRESHOLD ||
        recent.filter((e) => e.kind === 'repeated_uninteresting_bait').length >=
          harassment.DISINTEREST_THRESHOLD;
      if (!state.active) {
        state.suppressedUntil = 0;
        state.lastBadAt = Math.max(0, ...state.events.map((e) => e.at));
      }
      if (!p.relationship.changes.some((e) => String(e.id).startsWith('harassment:'))) {
        p.relationship.impressions = p.relationship.impressions.filter(
          (value) => value !== language.harassment.impression
        );
        p.impression = p.relationship.impressions.at(-1) || '';
      }
      p.behavior.deliveryCorrections = [
        ...(p.behavior.deliveryCorrections || []),
        {
          at: timestamp(),
          eventIds: affected.map((e) => e.id),
          refund,
          reason: text(input.reason, 600),
        },
      ].slice(-32);
    });
    return true;
  }
  /** Reserve before transport: an unknown acknowledgement must never permit unlimited retries. */
  function reserveWarningAttempt(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const eventId = text(String(input.eventId || ''), 200);
    const at = timestamp();
    if (!current || !eventId) {
      return false;
    }
    const snapshot = harassment.stateAt(current.behavior.harassment, at);
    if (
      !snapshot.active ||
      harassment.decision(snapshot, at).warningAttempts >= harassment.MAX_WARNINGS ||
      snapshot.warningAttempts.some((e) => e.id === eventId) ||
      !snapshot.events.some((e) => e.id === eventId)
    ) {
      return false;
    }
    transaction((next) => {
      const state = harassment.stateAt(next[current.key].behavior.harassment, at);
      state.warningAttempts.push({ id: eventId, at, status: 'reserved' });
      next[current.key].behavior.harassment = state;
    });
    return true;
  }
  /** Only confirmed transport acknowledgements mark a previously reserved warning as sent. */
  function markWarningSent(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const eventId = text(String(input.eventId || ''), 200);
    const at = timestamp();
    if (!current || !eventId) {
      return false;
    }
    const snapshot = harassment.stateAt(current.behavior.harassment, at);
    if (
      !snapshot.active ||
      snapshot.warningsSent >= harassment.MAX_WARNINGS ||
      snapshot.warningEvents.some((e) => e.id === eventId) ||
      !snapshot.warningAttempts.some((e) => e.id === eventId && e.status === 'reserved')
    ) {
      return false;
    }
    transaction((next) => {
      const state = harassment.stateAt(next[current.key].behavior.harassment, at);
      const attempt = state.warningAttempts.find((e) => e.id === eventId);
      attempt.status = 'sent';
      state.warningsSent++;
      state.warningEvents = [...state.warningEvents, { id: eventId, at }].slice(-64);
      next[current.key].behavior.harassment = state;
    });
    return true;
  }
  /** Observe only this player's speech. Assistant wording is context, never player reward/punishment evidence. */
  function observeInteraction(profileKey, input = {}) {
    if (input.phase === 'assessment') {
      return applyAssessment(profileKey, input);
    }
    if (input.phase === 'outbound') {
      return recordOutgoing(profileKey, { ...input, text: input.assistantText || input.text });
    }
    const current = getProfile(profileKey);
    if (!current) {
      return null;
    }
    const userText = text(input.userText, 1200);
    if (!userText) {
      return { profile: current, delta: 0, ignored: true };
    }
    const at = timestamp();
    const fingerprint = hash(`user:${userText.replace(/\s+/g, ' ').toLowerCase()}`);
    const id = eventIdentity('inbound', input.eventId, fingerprint);
    const duplicate =
      [...current.behavior.recentEvidence, ...(current.behavior.eventLedger || [])].some(
        (e) =>
          e.id === id || (e.fingerprint === fingerprint && e.role === 'user' && e.at >= at - DAY)
      ) || current.relationship.changes.some((e) => e.id === id || e.fingerprint === fingerprint);
    if (duplicate) {
      return { profile: current, delta: 0, duplicate: true };
    }
    let delta = 0;
    transaction((next) => {
      const p = next[current.key];
      prune(p, at);
      const directed = input.addressed === true;
      const rejection = directed && patterns.rejection.test(userText);
      const reconcile = directed && !rejection && patterns.reconcile.test(userText);
      const insulting = directed && patterns.insult.test(userText);
      const grateful = directed && patterns.gratitude.test(userText);
      const confirmedHostileTeasing =
        directed &&
        ((insulting && patterns.teasing.test(userText)) ||
          (p.affection < 0 && patterns.hostileTeasing.test(userText)));
      // An optional structured delta is still evidence-gated and hard-clamped.
      const cooperativeHelp =
        directed &&
        input.help === true &&
        input.helpDirection === 'provided' &&
        text(input.helpEvidence) &&
        userText.includes(text(input.helpEvidence));
      const isGameEvent = input.isEvent === true;
      const isAdvancement = isGameEvent && /(?:达成进度|完成了进度挑战|挑战成功)/.test(userText);
      const warmDirectedChat =
        directed &&
        !rejection &&
        !insulting &&
        !confirmedHostileTeasing &&
        !patterns.explicitIgnore.test(userText) &&
        userText.length >= 2;
      let requested = rejection
        ? -0.35
        : insulting
          ? -0.15
          : grateful
            ? 0.1
            : cooperativeHelp
              ? 0.14
              : reconcile
                ? 0.06
                : isAdvancement
                  ? 0.04
                  : isGameEvent
                    ? 0.02
                    : warmDirectedChat
                      ? 0.03
                      : 0;
      const supplied = input.deltaAff ?? input.delta;
      if (requested !== 0 && Number.isFinite(supplied)) {
        requested = Math.sign(requested) * Math.abs(supplied);
      }
      const category = rejection ? 'rejection' : 'ordinary';
      delta = boundedDelta(p, requested, category, at);
      if (delta) {
        p.affection = round(p.affection + delta);
        p.relationship.changes.push({ id, fingerprint, at, delta, category });
        p.relationship.weight = Math.min(10000, p.relationship.weight + 0.1);
      }
      if (rejection) {
        p.behavior.boundary = { doNotDisturb: true, at, evidence: userText, eventId: id };
        p.behavior.explicitBoundaries.push({ value: userText, at, id });
        p.behavior.explicitBoundaries = p.behavior.explicitBoundaries.slice(-32);
      } else if (reconcile) {
        p.behavior.boundary = { doNotDisturb: false, at, evidence: userText, eventId: id };
      }
      if (directed && patterns.explicitIgnore.test(userText)) {
        p.behavior.confirmedIgnoredCount++;
      }
      if (confirmedHostileTeasing) {
        p.behavior.confirmedTeasingCount++;
      }
      habit(
        p,
        'style',
        isGameEvent
          ? 'gameplay-active'
          : patterns.question.test(userText)
            ? 'questioning'
            : patterns.playful.test(userText)
              ? 'playful'
              : userText.length <= 20
                ? 'concise'
                : 'detailed',
        at,
        id
      );
      for (const topic of Array.isArray(input.topics) ? input.topics.slice(0, 8) : []) {
        habit(p, 'topic', topic, at, id);
      }
      for (const style of Array.isArray(input.styles) ? input.styles.slice(0, 4) : []) {
        habit(p, 'style', style, at, id);
      }
      // A real incoming turn is a response opportunity, not proof of ignoring.
      const conversation = text(input.conversationId, 160);
      if (directed && conversation) {
        p.behavior.pendingOutgoing.forEach((e) => {
          if (e.conversationId === conversation && e.at <= at && at - e.at <= 10 * MINUTE) {
            e.responded = true;
          }
        });
      }
      evidence(p, {
        id,
        fingerprint,
        at,
        role: 'user',
        type: rejection ? 'explicit_boundary' : isGameEvent ? 'game_event' : 'interaction',
        text: userText,
        assistantContext: text(input.assistantText, 600),
        conversationId: text(input.conversationId, 160),
        weight: isGameEvent ? 0.6 : 1,
        delta,
        addressed: directed,
        essentialHelp: input.help === true,
        hasImage: input.hasImage === true,
        isEvent: isGameEvent,
        confirmedIgnored: directed && patterns.explicitIgnore.test(userText),
        confirmedTeasing: confirmedHostileTeasing,
        hostileTeasing: confirmedHostileTeasing,
      });
    });
    return { profile: getProfile(current.key), delta };
  }
  /** Apply a bounded semantic assessment whose exact evidence belongs to this player's input. */
  function applyAssessment(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const assessment = object(input.assessment) ? input.assessment : input;
    const userText = text(input.userText, 1200);
    const rawQuote = text(assessment.evidence, 300);
    const quote =
      rawQuote && userText.includes(rawQuote)
        ? rawQuote
        : rawQuote && userText.replace(/\s+/g, '').includes(rawQuote.replace(/\s+/g, ''))
          ? userText.slice(0, 120)
          : !rawQuote && text(assessment.impression, 200)
            ? userText.slice(0, 120)
            : '';
    const eventId = text(String(input.eventId || ''), 200);
    const engaged = input.addressed === true || input.repliedByAssistant === true;
    if (!current || !engaged || !eventId || !userText || !quote) {
      return { profile: current, delta: 0, ignored: true };
    }
    const at = timestamp();
    const id = eventIdentity('assessment', eventId, '');
    const fingerprint = hash(
      `assessment:${eventId}:${userText.replace(/\s+/g, ' ').toLowerCase()}`
    );
    if (
      [...current.behavior.recentEvidence, ...(current.behavior.eventLedger || [])].some(
        (e) => e.id === id
      ) ||
      current.relationship.changes.some((e) => e.id === id)
    ) {
      return { profile: current, delta: 0, duplicate: true };
    }
    const priorId = eventIdentity('inbound', eventId, '');
    const priorObservation = current.behavior.recentEvidence.find(
      (e) => e.id === priorId && e.role === 'user'
    );
    // Require the same recorded user turn; a model response cannot retarget a fresh key or old text.
    if (!priorObservation || priorObservation.text !== userText) {
      return { profile: current, delta: 0, ignored: true };
    }
    if (
      priorObservation.at <
      Math.max(current.relationship.lastAssessmentAt, current.relationship.lastImpressionAt)
    ) {
      return { profile: current, delta: 0, ignored: true, stale: true };
    }
    let delta = 0;
    transaction((next) => {
      const p = next[current.key];
      prune(p, at);
      const already = p.relationship.changes.filter(
        (e) => e.id === priorId || e.id === `harassment:${eventId}`
      );
      const used = already.reduce((sum, e) => sum + Math.abs(e.delta), 0);
      const rejection = priorObservation.type === 'explicit_boundary';
      let requested =
        assessment.uninterested === true
          ? 0
          : clamp(assessment.delta, -LIMITS.ordinaryPerTurn, LIMITS.ordinaryPerTurn);
      if (
        rejection ||
        already.some((e) => e.delta && Math.sign(e.delta) !== Math.sign(requested))
      ) {
        requested = 0;
      }
      requested =
        Math.sign(requested) *
        Math.min(Math.abs(requested), Math.max(0, LIMITS.ordinaryPerTurn - used));
      delta = boundedDelta(p, requested, 'ordinary', at);
      if (delta) {
        p.affection = round(p.affection + delta);
        p.relationship.changes.push({
          id,
          at,
          fingerprint,
          delta,
          category: 'ordinary',
          turnId: priorId,
        });
        p.relationship.weight = Math.min(10000, p.relationship.weight + 0.1);
      }
      p.relationship.lastAssessmentAt = priorObservation.at;
      p.relationship.lastAssessmentEventId = eventId;
      const rawImp =
        assessment.uninterested === true
          ? ''
          : text(assessment.impression, 200)
              .replace(/<[^>]*>/g, '')
              .trim();
      const isDiagnosticLog =
        /^(?:本轮|本次|当前发言|该玩家本轮)|(?:回应时可|建议减少|无友善或攻击|属正常求助|属中性提问|属中性闲聊|属角色扮演|属于中性闲聊|属于普通提问|Saya\s*不|保持普通交流|没有明显情绪倾向|意图不明)/u.test(
          rawImp
        );
      const impression = isDiagnosticLog ? '' : rawImp;
      if (impression && !/[\r\n]/.test(impression)) {
        p.relationship.lastImpressionAt = priorObservation.at;
        p.relationship.impressions = unique([
          ...p.relationship.impressions.filter(
            (x) => !/^(?:刚认识的新玩家|刚认识的普通玩家|新近活跃的同伴)$/.test(x)
          ),
          impression,
        ]).slice(-16);
        p.impression = impression;
      }
      for (const topic of Array.isArray(assessment.topics) ? assessment.topics.slice(0, 5) : []) {
        habit(p, 'topic', topic, at, id);
      }
      for (const style of Array.isArray(assessment.styles) ? assessment.styles.slice(0, 4) : []) {
        habit(p, 'style', style, at, id);
      }
      const confirmedIgnored =
        (assessment.confirmedIgnored === true || assessment.ignored === true) &&
        patterns.explicitIgnore.test(quote) &&
        !priorObservation.confirmedIgnored;
      const confirmedTeasing =
        (assessment.confirmedTeasing === true || assessment.teasing === true) &&
        Number.isFinite(assessment.delta) &&
        assessment.delta < 0 &&
        !priorObservation.confirmedTeasing;
      if (confirmedIgnored) {
        p.behavior.confirmedIgnoredCount++;
      }
      if (confirmedTeasing) {
        p.behavior.confirmedTeasingCount++;
      }
      evidence(p, {
        id,
        fingerprint,
        at,
        role: 'user',
        type: 'assessment',
        text: quote,
        assistantContext: text(input.assistantText, 600),
        weight: 0.75,
        delta,
        turnId: priorId,
        confirmedIgnored,
        confirmedTeasing,
        hostileTeasing: confirmedTeasing,
      });
    });
    if (
      assessment.uninterested === true &&
      !priorObservation.essentialHelp &&
      !priorObservation.hasImage
    ) {
      observeHarassment(current.key, {
        eventId,
        userText,
        conversationId: input.conversationId,
        addressed: true,
        semanticDisinterest: true,
      });
    }
    return { profile: getProfile(current.key), delta };
  }
  /** Semantic same-topic abuse requires independently acknowledged answer evidence from the repetition service. */
  function recordRepeatedQuestion(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const at = timestamp();
    const eventId = text(input.eventId, 200);
    const userText = text(input.userText, 1200);
    const conversationId = text(input.conversationId, 160);
    const impression = text(input.impression, 100);
    const topic = text(input.topic, 40);
    if (
      !current ||
      !eventId ||
      !userText ||
      !conversationId ||
      !topic ||
      !impression ||
      !text(input.answerId, 100) ||
      !Array.isArray(input.questionIds) ||
      !input.questionIds.includes(eventId)
    ) {
      return { ignored: true };
    }
    const id = `repeated-question:${eventId}`;
    if ((current.behavior.eventLedger || []).some((e) => e.id === id)) {
      return { duplicate: true };
    }
    let delta = 0;
    transaction((next) => {
      const p = next[current.key];
      prune(p, at);
      const used = p.relationship.changes
        .filter(
          (e) =>
            e.id === `inbound:${eventId}` ||
            e.turnId === `inbound:${eventId}` ||
            e.id === `harassment:${eventId}`
        )
        .reduce((sum, e) => sum + Math.abs(e.delta), 0);
      delta = boundedDelta(
        p,
        -Math.min(0.1, Math.max(0, LIMITS.ordinaryPerTurn - used)),
        'ordinary',
        at
      );
      if (delta) {
        p.affection = round(p.affection + delta);
        p.relationship.changes.push({
          id,
          at,
          delta,
          category: 'ordinary',
          turnId: `inbound:${eventId}`,
        });
      }
      p.relationship.lastImpressionAt = at;
      evidence(p, {
        id,
        at,
        role: 'user',
        type: 'repeated_answered_question',
        text: userText,
        conversationId,
        topic,
        actorKey: text(input.actorKey, 240),
        answerId: input.answerId,
        questionIds: input.questionIds.slice(0, 16),
        delta,
        weight: 1,
      });
    });
    return { profile: getProfile(current.key), delta };
  }
  /** Record an actually emitted reply, including whether it requested a response. Awards a gentle familiarity bonus when replying to an unaddressed/event turn that had no inbound delta. */
  function recordOutgoing(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const outgoing = text(input.text || input.assistantText, 1200);
    if (!current || !outgoing) {
      return current;
    }
    const at = timestamp();
    const fingerprint = hash(`assistant:${outgoing}`);
    const id = eventIdentity('outbound', input.eventId, fingerprint);
    if (
      [...current.behavior.recentEvidence, ...(current.behavior.eventLedger || [])].some(
        (e) => e.id === id
      )
    ) {
      return current;
    }
    transaction((next) => {
      const p = next[current.key];
      prune(p, at);
      const priorId = input.eventId ? eventIdentity('inbound', input.eventId, '') : '';
      const hasInboundDelta =
        priorId &&
        p.relationship.changes.some(
          (e) => e.id === priorId || e.turnId === priorId || e.id === `harassment:${input.eventId}`
        );
      let outDelta = 0;
      if (input.addressed === true && !hasInboundDelta && !p.behavior.harassment?.active) {
        outDelta = boundedDelta(p, 0.03, 'ordinary', at);
        if (outDelta) {
          p.affection = round(p.affection + outDelta);
          p.relationship.changes.push({
            id,
            fingerprint,
            at,
            delta: outDelta,
            category: 'ordinary',
            turnId: priorId || id,
          });
          p.relationship.weight = Math.min(10000, p.relationship.weight + 0.05);
        }
      }
      evidence(p, {
        id,
        fingerprint,
        at,
        role: 'assistant',
        type: 'outgoing',
        text: outgoing,
        weight: 0.5,
        delta: outDelta,
        conversationId: text(input.conversationId, 160),
        expectsResponse: input.expectsResponse === true,
        addressed: input.addressed === true,
      });
      if (input.expectsResponse === true && input.addressed === true) {
        p.behavior.pendingOutgoing.push({
          id,
          at,
          conversationId: text(input.conversationId, 160),
          responded: false,
          weakRecorded: false,
        });
      }
      p.behavior.pendingOutgoing = p.behavior.pendingOutgoing.slice(-LIMITS.pendingOutgoingCount);
    });
    return getProfile(current.key);
  }
  /** Weak opportunity evidence only; two separate explicitly-other-directed active turns, never silence/offline. */
  function observeActiveOpportunity(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const conversation = text(input.conversationId, 160);
    const proof = text(input.userText, 1200);
    const eventId = text(String(input.eventId || ''), 200);
    if (
      !current ||
      !conversation ||
      !proof ||
      !eventId ||
      input.directedElsewhere !== true ||
      input.addressed === true
    ) {
      return current;
    }
    const at = timestamp();
    const candidates = current.behavior.pendingOutgoing.filter(
      (e) =>
        e.conversationId === conversation &&
        !e.responded &&
        !e.weakRecorded &&
        e.at <= at &&
        at - e.at <= 10 * MINUTE
    );
    if (
      !candidates.length ||
      candidates.every((e) => (e.opportunityEvents || []).includes(eventId))
    ) {
      return current;
    }
    transaction((next) => {
      const p = next[current.key];
      prune(p, at);
      for (const pending of p.behavior.pendingOutgoing) {
        if (
          pending.conversationId !== conversation ||
          pending.responded ||
          pending.weakRecorded ||
          pending.at > at ||
          at - pending.at > 10 * MINUTE
        ) {
          continue;
        }
        pending.opportunityEvents = unique([...(pending.opportunityEvents || []), eventId]).slice(
          -8
        );
        pending.opportunityCount = pending.opportunityEvents.length;
        pending.lastOpportunityAt = at;
        if (pending.opportunityCount >= 2 && at - pending.at >= 2 * MINUTE) {
          pending.weakRecorded = true;
          p.behavior.weakIgnoredCount++;
          evidence(p, {
            id: `weak-opportunity:${pending.id}`,
            at,
            role: 'user',
            type: 'weak_ignored',
            text: proof,
            conversationId: conversation,
            pendingEventId: pending.id,
            weight: 0.2,
            weakIgnored: true,
          });
        }
      }
    });
    return getProfile(current.key);
  }
  /** Explicit user evidence only. Weak ignore additionally requires an actual pending reply and active opportunity. */
  function recordBehavior(profileKey, input = {}) {
    const current = getProfile(profileKey);
    const proof = text(input.evidence || input.userText, 1200);
    const type = text(input.type, 40);
    if (!current || !proof || input.source === 'assistant') {
      return current;
    }
    const at = timestamp();
    const fingerprint = hash(
      `behavior:${type}:${proof.replace(/\s+/g, ' ').toLowerCase()}:${text(input.value)}`
    );
    const id = eventIdentity(`behavior:${type}`, input.eventId, fingerprint);
    if (
      [...current.behavior.recentEvidence, ...(current.behavior.eventLedger || [])].some(
        (e) => e.id === id || (e.fingerprint === fingerprint && e.at >= at - DAY)
      )
    ) {
      return current;
    }
    if (type === 'ignored' && input.explicit !== true) {
      const pending = current.behavior.pendingOutgoing.find(
        (e) =>
          (e.id === input.pendingEventId || e.id === `outbound:${input.pendingEventId}`) &&
          !e.responded &&
          !e.weakRecorded &&
          at - e.at <= DAY
      );
      if (input.activeOpportunity !== true || !pending || !text(input.activeEvidence || proof)) {
        return current;
      }
    }
    if (type === 'ignored' && input.explicit === true && !patterns.explicitIgnore.test(proof)) {
      return current;
    }
    if (type === 'explicit_boundary' && !patterns.rejection.test(proof)) {
      return current;
    }
    if (type === 'reconcile' && !patterns.reconcile.test(proof)) {
      return current;
    }
    if (
      type === 'teasing' &&
      !(
        (patterns.teasing.test(proof) && patterns.insult.test(proof)) ||
        (current.affection < 0 && patterns.hostileTeasing.test(proof))
      )
    ) {
      return current;
    }
    if (
      ![
        'style',
        'topic',
        'ignored',
        'teasing',
        'explicit_boundary',
        'reconcile',
        'impression',
        'nickname',
        'tone',
      ].includes(type)
    ) {
      return current;
    }
    transaction((next) => {
      const p = next[current.key];
      prune(p, at);
      if (type === 'style' || type === 'topic') {
        habit(p, type, input.value, at, id);
      } else if (type === 'ignored') {
        if (input.explicit === true) {
          p.behavior.confirmedIgnoredCount++;
        } else {
          p.behavior.weakIgnoredCount++;
          const pending = p.behavior.pendingOutgoing.find(
            (e) => e.id === input.pendingEventId || e.id === `outbound:${input.pendingEventId}`
          );
          if (pending) {
            pending.weakRecorded = true;
          }
        }
      } else if (type === 'teasing') {
        p.behavior.confirmedTeasingCount++;
      } else if (type === 'explicit_boundary') {
        p.behavior.boundary = { doNotDisturb: true, at, evidence: proof, eventId: id };
        p.behavior.explicitBoundaries = [
          ...p.behavior.explicitBoundaries,
          { value: proof, at, id },
        ].slice(-32);
      } else if (type === 'reconcile') {
        p.behavior.boundary = { doNotDisturb: false, at, evidence: proof, eventId: id };
      } else if (text(input.value)) {
        p[type] = text(input.value, type === 'nickname' ? 120 : type === 'tone' ? 200 : 600);
        if (type === 'impression') {
          p.relationship.impressions = unique([...p.relationship.impressions, p.impression]).slice(
            -16
          );
        }
      }
      evidence(p, {
        id,
        fingerprint,
        at,
        role: 'user',
        type,
        text: proof,
        weight: type === 'ignored' && input.explicit !== true ? 0.2 : 1,
        confirmedIgnored: type === 'ignored' && input.explicit === true,
        confirmedTeasing: type === 'teasing',
        hostileTeasing: type === 'teasing',
        weakIgnored: type === 'ignored' && input.explicit !== true,
      });
    });
    return getProfile(current.key);
  }
  function getBehavior(profileKey) {
    const p = getProfile(profileKey);
    if (!p) {
      return null;
    }
    const behavior = clone(p.behavior);
    for (const field of [
      'confirmedIgnoredRecentCount',
      'confirmedTeasingRecentCount',
      'weakIgnoredRecentCount',
    ]) {
      behavior[field] = p.behavior[field];
    }
    const at = timestamp();
    const decay = (weight, then) =>
      round(
        number(weight) *
          Math.pow(0.5, Math.max(0, at - number(then, at)) / (LIMITS.evidenceHalfLifeDays * DAY))
      );
    behavior.recentEvidence = behavior.recentEvidence
      .filter((e) => e.at >= at - LIMITS.evidenceRetentionDays * DAY)
      .map((e) => ({ ...e, decayedWeight: decay(e.weight, e.at) }));
    for (const field of ['styles', 'topics']) {
      behavior[field] = behavior[field].map((e) => ({
        ...e,
        decayedWeight: decay(e.weight, e.lastEvidenceAt),
      }));
    }
    if (Number.isFinite(behavior.boundary.until) && behavior.boundary.until <= at) {
      behavior.boundary.doNotDisturb = false;
    }
    return deepFreeze(behavior);
  }
  /** Only an authenticated account-service binding may union identities. Names/nicknames never establish trust. */
  function mergeVerifiedBinding(binding = {}) {
    const accountId = safeKey(String(binding.accountId || ''));
    const qq = qqList(binding.qq);
    const names = [
      ...new Map(
        (Array.isArray(binding.playerNames) ? binding.playerNames : [])
          .map((x) => safeKey(x))
          .filter((x) => x && !/^QQ_/i.test(x) && !x.startsWith('account:'))
          .map((n) => [n.toLowerCase(), n])
      ).values(),
    ];
    const authoritative = binding.authoritative === true;
    const target = `account:${accountId}`;
    if (
      binding.source !== 'account' ||
      binding.verified !== true ||
      !accountId ||
      (!qq.length && !names.length && !(authoritative && state[target]))
    ) {
      throw error('AFFECTION_UNVERIFIED_BINDING', 'A verified account-service binding is required');
    }
    const matches = unique(
      [
        state[target],
        ...Object.values(state).filter((p) => p.identities.qq.some((q) => qq.includes(q))),
        ...names.map((n) => matchingMC(n)),
      ].filter(Boolean)
    );
    if (matches.some((p) => p.identities.verified && p.identities.accountId !== accountId)) {
      throw error(
        'AFFECTION_BINDING_CONFLICT',
        'Identity already belongs to another verified account'
      );
    }
    const aliases = unique([
      target,
      ...matches.flatMap((p) => Object.keys(state).filter((k) => state[k] === p)),
      ...qq.map((q) => `QQ_${q}`),
      ...names,
    ]);
    if (aliases.some((k) => own(state, k) && !matches.includes(state[k]))) {
      throw error('AFFECTION_BINDING_CONFLICT', 'Binding alias collides with an unrelated profile');
    }
    const known = state[target];
    const uuid = text(binding.playerUuid, 160);
    const sameSet = (left, right) =>
      left.length === right.length && left.every((x) => right.includes(x));
    const exactIdentities =
      known &&
      sameSet(qq, known.identities.qq) &&
      sameSet(
        names.map((n) => n.toLowerCase()),
        known.identities.playerNames.map((n) => n.toLowerCase())
      );
    if (
      known &&
      matches.length === 1 &&
      (!authoritative || exactIdentities) &&
      qq.every((q) => known.identities.qq.includes(q)) &&
      names.every((n) =>
        known.identities.playerNames.some((x) => x.toLowerCase() === n.toLowerCase())
      ) &&
      (!uuid || uuid === known.identities.playerUuid) &&
      aliases.every((k) => state[k] === known)
    ) {
      return known;
    }
    transaction((next) => {
      const parts = matches.map((p) => next[p.key]);
      const base =
        parts.find((p) => p.key === target) ||
        parts
          .slice()
          .sort(
            (a, b) => b.relationship.weight - a.relationship.weight || a.key.localeCompare(b.key)
          )[0] ||
        normalizeProfile(target, {
          name: names[0] || `QQ_${qq[0]}`,
          affection: 0,
          impression: language.newProfileImpression,
        });
      const merged = clone(base);
      delete merged.isolatedFor;
      // A freshly detached/empty role is an identity route, not an extra
      // independent relationship vote that should dilute an account score.
      const scoreParts = known
        ? parts.filter(
            (p) =>
              p.key === target ||
              p.affection !== 0 ||
              p.behavior.recentEvidence.length > 0 ||
              p.relationship.changes.length > 0
          )
        : parts;
      const totalWeight = scoreParts.reduce((sum, p) => sum + p.relationship.weight, 0);
      merged.affection = totalWeight
        ? round(
            scoreParts.reduce((sum, p) => sum + p.affection * p.relationship.weight, 0) /
              totalWeight
          )
        : 0;
      merged.relationship.weight = totalWeight || 1;
      merged.key = target;
      merged.id = target;
      merged.canonicalKey = target;
      merged.identities = {
        accountId,
        source: 'account',
        verified: true,
        qq: authoritative ? qq : unique([...parts.flatMap((p) => p.identities.qq), ...qq]),
        playerNames: authoritative
          ? names
          : unique([...parts.flatMap((p) => p.identities.playerNames), ...names]),
      };
      if (uuid || base.identities.playerUuid) {
        merged.identities.playerUuid = uuid || base.identities.playerUuid;
        merged.uuid = merged.identities.playerUuid;
      }
      merged.qq =
        merged.identities.qq.length === 1
          ? Number(merged.identities.qq[0])
          : merged.identities.qq.map(Number);
      merged.name = merged.identities.playerNames[0] || base.name;
      merged.relationship.impressions = unique(
        parts.flatMap((p) => p.relationship.impressions)
      ).slice(-16);
      merged.impression =
        parts
          .slice()
          .sort((a, b) => b.relationship.lastImpressionAt - a.relationship.lastImpressionAt)
          .find((p) => p.impression)?.impression || merged.impression;
      merged.chatAccountIds = unique(parts.flatMap((p) => p.chatAccountIds || []));
      const unionEntries = (entries, identity) =>
        [...new Map(entries.map((e) => [identity(e), e])).values()].sort(
          (a, b) => number(a.at) - number(b.at)
        );
      merged.relationship.changes = unionEntries(
        parts.flatMap((p) => p.relationship.changes),
        (e) => e.id || `${e.at}:${e.delta}`
      ).slice(-1024);
      const behaviors = parts.map((p) => p.behavior);
      merged.behavior.recentEvidence = unionEntries(
        behaviors.flatMap((b) => b.recentEvidence),
        (e) => e.id || hash(JSON.stringify(e))
      ).slice(-LIMITS.recentEvidenceCount);
      merged.behavior.eventLedger = unionEntries(
        behaviors.flatMap((b) => b.eventLedger || []),
        (e) => e.id
      ).slice(-8192);
      merged.relationship.lastAssessmentAt = Math.max(
        0,
        ...parts.map((p) => p.relationship.lastAssessmentAt)
      );
      merged.relationship.lastImpressionAt = Math.max(
        0,
        ...parts.map((p) => p.relationship.lastImpressionAt)
      );
      merged.behavior.explicitBoundaries = unionEntries(
        behaviors.flatMap((b) => b.explicitBoundaries),
        (e) => e.id || e.value
      ).slice(-32);
      merged.behavior.pendingOutgoing = unionEntries(
        behaviors.flatMap((b) => b.pendingOutgoing),
        (e) => e.id
      ).slice(-LIMITS.pendingOutgoingCount);
      for (const field of ['styles', 'topics']) {
        const union = new Map();
        for (const entry of behaviors.flatMap((b) => b[field])) {
          const prior = union.get(entry.value);
          // Same habit observations may already occur in both historical copies: use maxima, never blindly sum.
          union.set(
            entry.value,
            prior
              ? {
                  ...prior,
                  count: Math.max(number(prior.count), number(entry.count)),
                  weight: Math.max(number(prior.weight), number(entry.weight)),
                  lastEvidenceAt: Math.max(
                    number(prior.lastEvidenceAt),
                    number(entry.lastEvidenceAt)
                  ),
                }
              : clone(entry)
          );
        }
        merged.behavior[field] = [...union.values()].slice(-LIMITS.habitCount);
      }
      for (const field of [
        'confirmedIgnoredCount',
        'confirmedTeasingCount',
        'weakIgnoredCount',
        'lastEvidenceAt',
      ]) {
        merged.behavior[field] = Math.max(0, ...behaviors.map((b) => b[field]));
      }
      const harassmentParts = behaviors.map((b) => harassment.stateAt(b.harassment, timestamp()));
      const warningEvents = unionEntries(
        harassmentParts.flatMap((b) => b.warningEvents),
        (e) => e.id
      ).slice(-64);
      const warningAttempts = unionEntries(
        harassmentParts.flatMap((b) => b.warningAttempts),
        (e) => e.id
      )
        .map((e) => ({
          ...e,
          status: warningEvents.some((sent) => sent.id === e.id) ? 'sent' : e.status,
        }))
        .slice(-64);
      merged.behavior.harassment = harassment.normalizeState({
        warningAttempts,
        events: unionEntries(
          harassmentParts.flatMap((b) => b.events),
          (e) => e.id
        ).slice(-512),
        warningEvents,
        warningsSent: Math.min(
          harassment.MAX_WARNINGS,
          Math.max(
            warningEvents.filter((e) => e.at >= timestamp() - harassment.QUIET_RESET_MS).length,
            ...harassmentParts.map((b) => b.warningsSent)
          )
        ),
        active: harassmentParts.some((b) => b.active),
        lastBadAt: Math.max(0, ...harassmentParts.map((b) => b.lastBadAt)),
        lastNegativeAt: Math.max(0, ...harassmentParts.map((b) => b.lastNegativeAt)),
        suppressedUntil: Math.max(0, ...harassmentParts.map((b) => b.suppressedUntil)),
      });
      const boundaries = behaviors
        .map((b) => b.boundary)
        .filter((b) => number(b.at) > 0)
        .sort((a, b) => number(b.at) - number(a.at));
      merged.behavior.boundary = boundaries[0] || { doNotDisturb: false };
      for (const alias of aliases) {
        next[alias] = merged;
      }
      if (authoritative) {
        const removedQQ = unique(parts.flatMap((p) => p.identities.qq)).filter(
          (q) => !qq.includes(q)
        );
        const removedNames = unique(parts.flatMap((p) => p.identities.playerNames)).filter(
          (n) => !names.some((x) => x.toLowerCase() === n.toLowerCase())
        );
        if (removedQQ.length || removedNames.length) {
          merged.bindingHistory = [
            ...(Array.isArray(merged.bindingHistory) ? merged.bindingHistory : []),
            {
              at: timestamp(),
              accountId,
              qq: removedQQ,
              playerNames: removedNames,
              action: 'authoritative-detach',
            },
          ].slice(-32);
        }
        for (const q of removedQQ) {
          const alias = `QQ_${q}`;
          next[alias] = normalizeProfile(alias, {
            name: alias,
            qq: Number(q),
            affection: 0,
            nickname: null,
            impression: language.newProfileImpression,
            identities: { qq: [q], playerNames: [] },
            detachedFrom: target,
          });
        }
        for (const name of removedNames) {
          const fresh = normalizeProfile(name, {
            name,
            qq: null,
            affection: 0,
            nickname: null,
            impression: language.newProfileImpression,
            identities: { qq: [], playerNames: [name] },
            detachedFrom: target,
          });
          for (const alias of Object.keys(next)) {
            if (next[alias] === merged && alias.toLowerCase() === name.toLowerCase()) {
              next[alias] = fresh;
            }
          }
          next[name] = fresh;
        }
        // Historical display aliases that are no longer any active
        // Account role must not retain a route to the canonical account.
        for (const alias of aliases) {
          if (
            alias === target ||
            next[alias] !== merged ||
            names.some((n) => n.toLowerCase() === alias.toLowerCase()) ||
            qq.some((q) => alias === `QQ_${q}`)
          ) {
            continue;
          }
          delete next[alias];
        }
        // Reinstall exact authoritative aliases (including a case-only rename).
        for (const q of qq) {
          next[`QQ_${q}`] = merged;
        }
        for (const name of names) {
          next[name] = merged;
        }
        next[target] = merged;
      }
    });
    return getProfile(target);
  }
  /** Detach only present identity routes. Historical account relationship remains on its canonical archive. */
  function clearVerifiedBinding(binding = {}) {
    if (binding.source !== 'account' || binding.verified !== true) {
      throw error(
        'AFFECTION_UNVERIFIED_BINDING',
        'A verified account-service unbinding is required'
      );
    }
    const qq = qqList(binding.qq);
    const name = safeKey(binding.mcName);
    const accountId = safeKey(String(binding.accountId || ''));
    const selected = unique(
      [
        ...qq.map((q) => matchingQQ(q)),
        ...(name ? [matchingMC(name)] : []),
        ...(accountId && !qq.length && !name ? [state[`account:${accountId}`]] : []),
      ].filter(Boolean)
    );
    if (
      selected.some(
        (p) => accountId && p.identities.verified && p.identities.accountId !== accountId
      )
    ) {
      throw error(
        'AFFECTION_BINDING_CONFLICT',
        'Unbinding account does not match current identity'
      );
    }
    if (!selected.length || selected.every((p) => !p.identities.verified)) {
      return null;
    }
    const at = timestamp();
    transaction((next) => {
      for (const old of selected) {
        if (!old.identities.verified) {
          continue;
        }
        const p = next[old.key];
        const detachQQ = qq.length
          ? p.identities.qq.filter((q) => qq.includes(q))
          : !name
            ? [...p.identities.qq]
            : [];
        const detachMC = name
          ? p.identities.playerNames.filter((n) => n.toLowerCase() === name.toLowerCase())
          : !qq.length
            ? [...p.identities.playerNames]
            : [];
        p.bindingHistory = [
          ...(Array.isArray(p.bindingHistory) ? p.bindingHistory : []),
          {
            at,
            accountId: p.identities.accountId,
            qq: detachQQ,
            playerNames: detachMC,
            action: 'detach',
          },
        ].slice(-32);
        p.identities.qq = p.identities.qq.filter((q) => !detachQQ.includes(q));
        p.identities.playerNames = p.identities.playerNames.filter((n) => !detachMC.includes(n));
        p.qq =
          p.identities.qq.length === 1 ? Number(p.identities.qq[0]) : p.identities.qq.map(Number);
        for (const q of detachQQ) {
          const alias = `QQ_${q}`;
          const fresh = normalizeProfile(alias, {
            name: alias,
            qq: Number(q),
            affection: 0,
            impression: language.newProfileImpression,
            identities: { qq: [q], playerNames: [] },
            detachedFrom: p.key,
          });
          next[alias] = fresh;
        }
        for (const mc of detachMC) {
          const fresh = normalizeProfile(mc, {
            name: mc,
            qq: null,
            affection: 0,
            impression: language.newProfileImpression,
            identities: { qq: [], playerNames: [mc] },
            detachedFrom: p.key,
          });
          for (const alias of Object.keys(next)) {
            if (next[alias] === p && alias.toLowerCase() === mc.toLowerCase()) {
              next[alias] = fresh;
            }
          }
          next[mc] = fresh;
        }
      }
    });
    return qq.length ? getQQProfile(qq[0]) : name ? getMCProfile(name) : null;
  }
  /** Operator-only import of a static legacy DISPLAY record. Never creates an identity alias or Account proof. */
  function reconcileLegacyDisplay({ legacyKey, qq, evidence } = {}) {
    const targetQQ = qqList(qq)[0];
    const current = targetQQ && matchingQQ(targetQQ);
    const legacy = getProfile(legacyKey);
    if (!current || !text(evidence, 600)) {
      throw error(
        'AFFECTION_RECONCILE_INVALID',
        'Existing QQ profile and operator evidence required'
      );
    }
    if (!legacy) {
      if (current.migration?.legacyDisplayProfiles?.some((p) => p.key === legacyKey)) {
        return current;
      }
      throw error('AFFECTION_RECONCILE_MISSING', 'Legacy profile missing');
    }
    const b = legacy.behavior;
    if (
      current === legacy ||
      legacy.identities.verified ||
      legacy.identities.qq.length ||
      qqList(legacy.qq).length ||
      legacy.migration?.legacyQQ?.length ||
      legacy.identities.playerNames.length ||
      !/^custom-/.test(legacy.identities.playerUuid || '') ||
      b.recentEvidence.length ||
      b.confirmedIgnoredCount ||
      b.confirmedTeasingCount ||
      b.weakIgnoredCount ||
      b.harassment.events.length ||
      b.harassment.warningEvents.length ||
      legacy.relationship.changes.length
    ) {
      throw error(
        'AFFECTION_RECONCILE_UNSAFE',
        'Only an unbound static legacy display record can be imported'
      );
    }
    transaction((next) => {
      const into = next[current.key];
      const old = next[legacy.key];
      const weight = into.relationship.weight + old.relationship.weight;
      into.affection = round(
        (into.affection * into.relationship.weight + old.affection * old.relationship.weight) /
          weight
      );
      into.relationship.weight = weight;
      into.relationship.impressions = unique([
        ...old.relationship.impressions,
        ...into.relationship.impressions,
      ]).slice(-16);
      into.migration = {
        ...(into.migration || {}),
        legacyDisplayProfiles: [
          ...(into.migration?.legacyDisplayProfiles || []),
          {
            key: legacy.key,
            at: timestamp(),
            source: 'operator-confirmed-display-history',
            evidence: text(evidence, 600),
            profile: clone(old),
          },
        ],
      };
      for (const key of Object.keys(next)) {
        if (next[key] === old) {
          delete next[key];
        }
      }
      // Do NOT install old.name as a game identity or key alias. Nicknames grant no privileges.
    });
    return getProfile(current.key);
  }
  function deduplicateQQProfiles() {
    let report = [];
    transaction((next) => {
      report = require('./deduplicate.cjs').mergeQQDuplicates(next, timestamp());
    });
    return report;
  }
  function listProfiles() {
    return unique(Object.values(state));
  }
  function findMentionedPlayers(content) {
    const input = text(content, 20000);
    return unique(Object.values(state)).filter((p) =>
      [p.name, p.nickname, ...p.identities.playerNames, ...p.identities.qq].some(
        (value) => typeof value === 'string' && value.length >= 2 && input.includes(value)
      )
    );
  }
  function getPlayerBond(mcName, qq) {
    return qq != null ? getQQProfile(qq) : getMCProfile(mcName);
  }
  function ensurePlayerProfile(mcName, qq = null) {
    return qq != null ? getQQProfile(qq, { create: true }) : getMCProfile(mcName, { create: true });
  }
  // Deprecated model-tag compatibility: no implicit global "current speaker" state.
  function updatePlayerBond(
    key,
    deltaAff = 0,
    newNick = '',
    newImp = '',
    newTone = '',
    context = {}
  ) {
    const p = getProfile(key) || getMCProfile(key);
    const speaker = getProfile(context.speakerKey);
    if (!p || !speaker || p.key !== speaker.key || !text(context.userText)) {
      return false;
    }
    const result = observeInteraction(p.key, {
      ...context,
      deltaAff,
      addressed: context.addressed === true,
    });
    if (result && !result.duplicate) {
      for (const [type, value] of [
        ['nickname', newNick],
        ['impression', newImp],
        ['tone', newTone],
      ]) {
        if (value) {
          recordBehavior(p.key, {
            type,
            value,
            evidence: context.userText,
            eventId: context.eventId,
          });
        }
      }
    }
    return Boolean(result);
  }
  function saveAffection() {
    transaction(() => {});
    return true;
  }
  /** Synthesize impression and baseline familiarity from verified stored history/evidence for profiles stuck on initial placeholder. */
  function backfillSummary(
    profileKey,
    { impression = '', delta = 0, evidenceText = '', eventId = '' } = {}
  ) {
    const current = getProfile(profileKey);
    if (!current) {
      return null;
    }
    const cleanImp = text(impression, 200)
      .replace(/<[^>]*>/g, '')
      .trim();
    const at = timestamp();
    const id = eventIdentity('backfill', eventId || `${current.key}:${at}`, '');
    if ((current.behavior.eventLedger || []).some((e) => e.id === id)) {
      return { profile: current, duplicate: true };
    }
    let appliedDelta = 0;
    transaction((next) => {
      const p = next[current.key];
      prune(p, at);
      if (Number.isFinite(delta) && delta !== 0) {
        appliedDelta = round(
          clamp(p.affection + clamp(delta, -1, 1.5), LIMITS.scoreMin, LIMITS.scoreMax) - p.affection
        );
        if (appliedDelta) {
          p.affection = round(p.affection + appliedDelta);
          p.relationship.changes.push({ id, at, delta: appliedDelta, category: 'ordinary' });
          p.relationship.weight = Math.min(10000, p.relationship.weight + 0.2);
        }
      }
      if (cleanImp && !/[\r\n]/.test(cleanImp)) {
        p.relationship.lastImpressionAt = at;
        p.relationship.lastAssessmentAt = Math.max(p.relationship.lastAssessmentAt, at);
        p.relationship.impressions = unique([
          ...p.relationship.impressions.filter(
            (x) =>
              !/^(?:刚认识的新玩家|刚认识的普通玩家|新近活跃的同伴)$|(?:属于中性闲聊|属于普通提问|无明显情绪倾向)/.test(
                x
              )
          ),
          cleanImp,
        ]).slice(-16);
        p.impression = cleanImp;
      }
      if (text(evidenceText, 300)) {
        evidence(p, {
          id,
          at,
          role: 'user',
          type: 'assessment',
          text: text(evidenceText, 300),
          weight: 0.5,
          delta: appliedDelta,
        });
      }
    });
    return { profile: getProfile(current.key), delta: appliedDelta };
  }
  return {
    affections,
    limits: LIMITS,
    getChatProfile,
    repairChatAssociation,
    getProfile,
    resolveProfileKey: canonicalKey,
    getQQProfile,
    getMCProfile,
    getPlayerBond,
    deduplicateQQProfiles,
    ensurePlayerProfile,
    observeInteraction,
    observeHarassment,
    recordRepeatedQuestion,
    recordResponseOutcome,
    correctFailedDeliveryPings,
    reserveWarningAttempt,
    markWarningSent,
    applyAssessment,
    recordOutgoing,
    recordBehavior,
    observeActiveOpportunity,
    getBehavior,
    mergeVerifiedBinding,
    clearVerifiedBinding,
    listProfiles,
    findMentionedPlayers,
    updatePlayerBond,
    saveAffection,
    reconcileLegacyDisplay,
    backfillSummary,
  };
}

module.exports = { createAffectionStore, LIMITS };
