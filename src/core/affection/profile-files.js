'use strict';
const fsDefault = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const FORMAT = 'corenyan-player-relationships';
const MARKER = '.store.json';
const JOURNAL = '.transaction.json';
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const fail = (code, message, cause) =>
  Object.assign(new Error(message, cause ? { cause } : undefined), { code });
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
const pretty = (value) => JSON.stringify(value, null, 2) + '\n';
function filenameFor(key) {
  if (/^account:[1-9]\d*$/.test(key)) {
    return `account-${key.slice(8)}.json`;
  }
  if (/^QQ_[1-9]\d{4,15}$/.test(key)) {
    return `qq-${key.slice(3)}.json`;
  }
  const slug =
    String(key)
      .replace(/[^A-Za-z0-9_-]/g, '-')
      .slice(0, 64) || 'player';
  return `player-${slug}-${digest(key)}.json`;
}
const validFilename = (name) =>
  typeof name === 'string' &&
  /^(?:account-\d+|qq-\d+|player-[A-Za-z0-9_-]+-[a-f0-9]{12})\.json$/.test(name);
function serializeProfiles(data) {
  const groups = new Map();
  for (const [alias, profile] of Object.entries(data)) {
    if (!profile || typeof profile.key !== 'string' || !own(data, profile.key)) {
      throw fail('AFFECTION_INVALID_DATA', 'Player profile has no canonical storage key');
    }
    const key = profile.key;
    if (!groups.has(key)) {
      groups.set(key, { version: 1, aliases: [], profile: data[key] });
    }
    groups.get(key).aliases.push(alias);
  }
  const files = new Map();
  for (const [key, entry] of groups) {
    entry.aliases.sort();
    const file = filenameFor(key);
    if (files.has(file)) {
      throw fail('AFFECTION_INVALID_DATA', 'Player filenames collide');
    }
    files.set(file, pretty(entry));
  }
  return files;
}
function createProfileFiles({ directoryPath, fs = fsDefault } = {}) {
  const directory = path.resolve(directoryPath);
  let baseline;
  let poisoned = false;
  const child = (name) => {
    if (path.basename(name) !== name || path.dirname(path.resolve(directory, name)) !== directory) {
      throw fail('AFFECTION_INVALID_PATH', 'Invalid player-file path');
    }
    return path.join(directory, name);
  };
  function read(name) {
    const file = child(name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw fail('AFFECTION_LOAD_FAILED', 'Player storage contains a nonregular file');
      }
      return fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') {
        return null;
      }
      throw e;
    }
  }
  function atomic(name, payload) {
    const target = child(name);
    const temporary = child(`.${name}.${process.pid}.${crypto.randomUUID()}.tmp`);
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, target);
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* preserve error */
        }
      }
      // Both paths are validated direct children; never remove arbitrary paths.
      try {
        fs.unlinkSync(temporary);
      } catch (e) {
        if (e.code !== 'ENOENT') {
          throw e;
        }
      }
    }
  }
  function locked(task) {
    const lock = child('.writer.lock');
    let fd;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (e) {
      throw fail(
        'AFFECTION_LOCKED',
        'Player directory lock unavailable; inspect stale locks manually',
        e
      );
    }
    try {
      return task();
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  }
  function inspect() {
    const marker = read(MARKER);
    let meta;
    try {
      meta = JSON.parse(marker);
    } catch (e) {
      throw fail(
        'AFFECTION_LOAD_FAILED',
        'Missing/invalid player directory marker; never treat as empty',
        e
      );
    }
    if (
      meta?.format !== FORMAT ||
      meta.version !== 1 ||
      !Array.isArray(meta.files) ||
      meta.files.some((file) => !validFilename(file)) ||
      new Set(meta.files).size !== meta.files.length
    ) {
      throw fail('AFFECTION_LOAD_FAILED', 'Unsupported player directory format');
    }
    const files = new Map([[MARKER, marker]]);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      if (!validFilename(entry.name) || !entry.isFile() || entry.isSymbolicLink()) {
        throw fail('AFFECTION_LOAD_FAILED', 'Unexpected entry in player directory: ' + entry.name);
      }
      files.set(entry.name, read(entry.name));
    }
    if (files.size - 1 !== meta.files.length || meta.files.some((file) => !files.has(file))) {
      throw fail(
        'AFFECTION_LOAD_FAILED',
        'Player file missing or unregistered; never silently discard a player'
      );
    }
    return files;
  }
  function check(expected) {
    const disk = inspect();
    if (
      disk.size !== expected.size ||
      [...expected].some(([file, raw]) => disk.get(file) !== raw)
    ) {
      throw fail('AFFECTION_CONFLICT', 'Player files changed externally; reload before writing');
    }
  }
  function recover() {
    const raw = read(JOURNAL);
    if (raw === null) {
      return;
    }
    let journal;
    try {
      journal = JSON.parse(raw);
    } catch (e) {
      throw fail('AFFECTION_LOAD_FAILED', 'Invalid player transaction; writes disabled', e);
    }
    if (
      journal?.version !== 1 ||
      !Array.isArray(journal.operations) ||
      journal.operations.length > 10000
    ) {
      throw fail('AFFECTION_LOAD_FAILED', 'Invalid player transaction schema');
    }
    const names = new Set();
    for (const op of journal.operations) {
      if (
        !op ||
        !(validFilename(op.file) || op.file === MARKER) ||
        names.has(op.file) ||
        !(op.before === null || typeof op.before === 'string') ||
        !(op.after === null || typeof op.after === 'string')
      ) {
        throw fail('AFFECTION_LOAD_FAILED', 'Unsafe player transaction operation');
      }
      names.add(op.file);
      const disk = read(op.file);
      if (disk !== op.before && disk !== op.after) {
        throw fail(
          'AFFECTION_CONFLICT',
          'Player file changed outside pending transaction; manual recovery required'
        );
      }
    }
    for (const op of journal.operations) {
      if (read(op.file) === op.after) {
        continue;
      }
      if (op.after === null) {
        fs.unlinkSync(child(op.file));
      } else {
        atomic(op.file, op.after);
      }
    }
    fs.unlinkSync(child(JOURNAL));
  }
  function decode(files) {
    const data = Object.create(null);
    const canonical = new Set();
    for (const [file, raw] of files) {
      if (file === MARKER) {
        continue;
      }
      let entry;
      try {
        entry = JSON.parse(raw);
      } catch (e) {
        throw fail('AFFECTION_LOAD_FAILED', 'Invalid player JSON: ' + file, e);
      }
      const profile = entry?.profile;
      if (
        entry?.version !== 1 ||
        !Array.isArray(entry.aliases) ||
        !profile ||
        typeof profile !== 'object' ||
        Array.isArray(profile) ||
        typeof profile.key !== 'string' ||
        profile.canonicalKey !== profile.key ||
        filenameFor(profile.key) !== file ||
        !entry.aliases.includes(profile.key) ||
        canonical.has(profile.key)
      ) {
        throw fail('AFFECTION_LOAD_FAILED', 'Invalid player profile envelope: ' + file);
      }
      canonical.add(profile.key);
      for (const alias of entry.aliases) {
        if (
          typeof alias !== 'string' ||
          !alias ||
          alias.length > 160 ||
          ['__proto__', 'constructor', 'prototype'].includes(alias) ||
          own(data, alias)
        ) {
          throw fail('AFFECTION_LOAD_FAILED', 'Invalid/duplicate player alias: ' + file);
        }
        data[alias] = profile;
      }
    }
    return data;
  }
  function load() {
    try {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw fail('AFFECTION_LOAD_FAILED', 'Player directory must be a real directory');
      }
    } catch (e) {
      if (e.code === 'ENOENT') {
        throw fail(
          'AFFECTION_DIRECTORY_MISSING',
          'Player directory not initialized; run explicit migration',
          e
        );
      }
      throw e;
    }
    return locked(() => {
      recover();
      const disk = inspect();
      const data = decode(disk);
      baseline = disk;
      return data;
    });
  }
  function write(data) {
    if (!baseline || poisoned) {
      throw fail(
        'AFFECTION_RECOVERY_REQUIRED',
        'Reload/recover player directory before further writes'
      );
    }
    locked(() => {
      if (read(JOURNAL) !== null) {
        throw fail('AFFECTION_RECOVERY_REQUIRED', 'Pending player transaction requires recovery');
      }
      check(baseline);
      const files = serializeProfiles(data);
      files.set(MARKER, pretty({ format: FORMAT, version: 1, files: [...files.keys()].sort() }));
      const names = new Set([...baseline.keys(), ...files.keys()]);
      const operations = [...names]
        .filter((file) => baseline.get(file) !== files.get(file))
        .map((file) => ({
          file,
          before: baseline.get(file) ?? null,
          after: files.get(file) ?? null,
        }));
      if (!operations.length) {
        return;
      }
      check(baseline);
      try {
        atomic(JOURNAL, pretty({ version: 1, id: crypto.randomUUID(), operations }));
        // Journal is a durable redo decision. Any interruption after this
        // point is recovered before the next load; memory never publishes a half-merge.
        recover();
        baseline = files;
      } catch (e) {
        poisoned = true;
        throw fail(
          'AFFECTION_RECOVERY_REQUIRED',
          'Player transaction interrupted; reload to recover committed changes',
          e
        );
      }
    });
  }
  function initialize(data) {
    const parent = path.dirname(directory);
    fs.mkdirSync(parent, { recursive: true });
    if (fs.existsSync(directory)) {
      throw fail('AFFECTION_CONFLICT', 'Player directory already exists; never overwrite it');
    }
    const staging = path.join(
      parent,
      `.${path.basename(directory)}.staging-${crypto.randomUUID()}`
    );
    fs.mkdirSync(staging, { mode: 0o700 });
    const files = serializeProfiles(data);
    files.set(MARKER, pretty({ format: FORMAT, version: 1, files: [...files.keys()].sort() }));
    try {
      for (const [file, raw] of files) {
        const target = path.join(staging, file);
        const fd = fs.openSync(target, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, raw, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }
      if (fs.existsSync(directory)) {
        throw fail('AFFECTION_CONFLICT', 'Player directory appeared during migration');
      }
      fs.renameSync(staging, directory);
    } catch (e) {
      // A failed staging directory is kept as evidence, never recursively removed.
      throw fail(
        'AFFECTION_MIGRATION_FAILED',
        'Player initialization failed; original source preserved, inspect ' + staging,
        e
      );
    }
    return load();
  }
  return { load, write, initialize, directory };
}
module.exports = { createProfileFiles, filenameFor, serializeProfiles };
