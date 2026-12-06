'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '../../../images/emoji');
function createLibrary({ root = ROOT } = {}) {
  async function entries() {
    try {
      return (await fs.readdir(root, { withFileTypes: true }))
        .filter((f) => f.isFile() && /\.(png|jpe?g|gif|webp)$/i.test(f.name))
        .map((f) => f.name)
        .sort();
    } catch (e) {
      if (e.code === 'ENOENT') {
        return [];
      }
      throw e;
    }
  }
  async function list(options = {}) {
    if (
      !options ||
      typeof options !== 'object' ||
      Array.isArray(options) ||
      Object.keys(options).some((k) => !['query', 'offset'].includes(k))
    ) {
      throw Error('INVALID_EMOJI_QUERY');
    }
    const { query = '', offset = 0 } = options;
    if (
      typeof query !== 'string' ||
      query.length > 100 ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      throw Error('INVALID_EMOJI_QUERY');
    }
    const all = (await entries()).filter((n) => n.toLowerCase().includes(query.toLowerCase()));
    const end = offset + 60;
    return {
      ok: true,
      emojis: all.slice(offset, end).map((name) => ({ name, label: path.parse(name).name })),
      total: all.length,
      nextOffset: end < all.length ? end : null,
    };
  }
  async function asset(name) {
    if (
      typeof name !== 'string' ||
      !name ||
      name.length > 240 ||
      path.basename(name) !== name ||
      /[\\/\x00]/.test(name)
    ) {
      throw Error('EMOJI_NAME_REQUIRED');
    }
    const all = await entries();
    const matches = all.filter((n) => n === name || path.parse(n).name === name);
    if (matches.length !== 1) {
      throw Error(matches.length ? 'EMOJI_NAME_AMBIGUOUS' : 'EMOJI_NOT_FOUND');
    }
    const file = path.join(root, matches[0]);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 128 || stat.size > 8388608) {
      throw Error('EMOJI_SIZE_OR_FILE_INVALID');
    }
    const bytes = await fs.readFile(file);
    if (bytes.length > 8388608) {
      throw Error('EMOJI_SIZE_OR_FILE_INVALID');
    }
    return { name: matches[0], bytes };
  }
  return { list, asset };
}
// Small, bounded directory snapshot for generation; image bytes still use async IO.
let snapshotAt = 0;
let snapshot = [];
function catalog() {
  if (Date.now() - snapshotAt < 5000) {
    return [...snapshot];
  }
  try {
    snapshot = require('node:fs')
      .readdirSync(ROOT, { withFileTypes: true })
      .filter((f) => f.isFile() && /\.(png|jpe?g|gif|webp)$/i.test(f.name))
      .map((f) => f.name)
      .sort()
      .slice(0, 60);
    snapshotAt = Date.now();
  } catch {
    snapshot = [];
  }
  return [...snapshot];
}
module.exports = { createLibrary, catalog, ...createLibrary() };
