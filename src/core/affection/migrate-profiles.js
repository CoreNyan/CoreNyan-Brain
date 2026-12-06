'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { createAffectionStore } = require('./store');
const { createProfileFiles } = require('./profile-files');
function migrateProfiles({ filePath, directoryPath }) {
  filePath = path.resolve(filePath);
  directoryPath = path.resolve(directoryPath);
  if (fs.existsSync(directoryPath)) {
    throw Error('Destination already exists; refusing to remigrate');
  }
  // Acquire exactly the legacy store's existing lock. The writer must be stopped
  // by the operator so it cannot resume updates after migration completes.
  const lockPath = `${filePath}.lock`;
  const lock = fs.openSync(lockPath, 'wx', 0o600);
  let backup;
  try {
    const before = fs.readFileSync(filePath, 'utf8');
    const legacy = createAffectionStore({ filePath });
    const data = JSON.parse(JSON.stringify(legacy.affections));
    backup = `${filePath}.pre-player-directory-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 8)}.bak`;
    fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL);
    const fd = fs.openSync(backup, 'r+');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.readFileSync(filePath, 'utf8') !== before) {
      throw Error('Legacy data changed during migration; source and backup preserved');
    }
    createProfileFiles({ directoryPath }).initialize(data);
    const migrated = createAffectionStore({ directoryPath });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(migrated.affections)), data);
    if (fs.readFileSync(filePath, 'utf8') !== before) {
      throw Error('Legacy data changed after migration; do not deploy without review');
    }
    const canonical = new Set(Object.values(data).map((p) => p.key));
    return {
      aliases: Object.keys(data).length,
      players: canonical.size,
      directoryPath,
      backup,
      legacyPreserved: true,
      verified: true,
    };
  } finally {
    fs.closeSync(lock);
    // Resolved direct sibling of the exact legacy input; never delete the source.
    fs.unlinkSync(lockPath);
  }
}
if (require.main === module) {
  const [filePath, directoryPath] = process.argv.slice(2);
  if (!filePath || !directoryPath) {
    console.error(
      'Usage: node migrate-profiles.js <legacy-json> <player-directory> (stop writer first)'
    );
    process.exitCode = 1;
  } else {
    try {
      console.log(JSON.stringify(migrateProfiles({ filePath, directoryPath })));
    } catch (e) {
      console.error(e.code || 'MIGRATION_FAILED', e.message);
      process.exitCode = 1;
    }
  }
}
module.exports = { migrateProfiles };
