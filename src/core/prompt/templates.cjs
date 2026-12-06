'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '../../../prompts');
const SKILLS = path.resolve(__dirname, '../../../skills');
function createTemplates({ root = ROOT, documents = SKILLS } = {}) {
  const catalogs = new Map();
  function inside(base, file) {
    const rel = path.relative(base, file);
    return rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
  }
  function find(name, base) {
    const direct = path.resolve(base, name);
    if (!inside(base, direct)) {
      throw Error('PROMPT_REFERENCE_PATH');
    }
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
      return direct;
    }
    if (name.includes('/') || name.includes('\\')) {
      return null;
    }
    for (const e of fs.readdirSync(base, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) {
        continue;
      }
      const file = path.join(base, e.name);
      if (e.isDirectory()) {
        const found = find(name, file);
        if (found) {
          return found;
        }
      } else if (e.name === name || (!path.extname(name) && e.name === name + '.md')) {
        return file;
      }
    }
    return null;
  }
  function expand(text, values = {}, stack = []) {
    // Resolve references only in trusted templates; interpolated data is never re-parsed.
    return String(text).replace(
      /\{\{([a-zA-Z0-9_]+)\}\}|(?<!\{)\{([^{}\r\n]+)\}(?!\})/g,
      (all, variable, ref) => {
        if (variable) {
          return Object.hasOwn(values, variable) ? String(values[variable] ?? '') : all;
        }
        if (Object.hasOwn(values, ref)) {
          return String(values[ref] ?? '');
        }
        if (!/^[\p{L}\p{N}_./ -]+$/u.test(ref) || /^\d+$/.test(ref)) {
          return all;
        } // JSON and legacy positional fields are literal.
        const file = find(ref, root) || find(ref, documents);
        if (!file) {
          if (/\.(?:md|txt)$/.test(ref)) {
            throw Error('PROMPT_DOCUMENT_MISSING: ' + ref);
          }
          return all;
        }
        return read(file, values, stack);
      }
    );
  }
  function read(file, values, stack) {
    const real = fs.realpathSync(file);
    if (!inside(fs.realpathSync(root), real) && !inside(fs.realpathSync(documents), real)) {
      throw Error('PROMPT_REFERENCE_PATH');
    }
    if (stack.includes(real) || stack.length >= 16) {
      throw Error('PROMPT_REFERENCE_CYCLE');
    }
    return expand(fs.readFileSync(real, 'utf8'), values, [...stack, real]);
  }
  function render(name, values = {}) {
    const file = find(name, root);
    if (!file) {
      throw Error('PROMPT_TEMPLATE_MISSING: ' + name);
    }
    return read(file, values, []);
  }
  function catalog(name) {
    if (catalogs.has(name)) {
      return catalogs.get(name);
    }
    const file = path.resolve(root, 'catalog', name + '.json');
    if (!inside(root, file)) {
      throw Error('PROMPT_REFERENCE_PATH');
    }
    const visit = (value) =>
      typeof value === 'string'
        ? expand(value)
        : Array.isArray(value)
          ? value.map(visit)
          : value && typeof value === 'object'
            ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v)]))
            : value;
    // Reload editable content at access time, including referenced documents.
    let current;
    let until = 0;
    const value = () => {
      if (Date.now() >= until) {
        current = visit(JSON.parse(fs.readFileSync(file, 'utf8')));
        until = Date.now() + 1000;
      }
      return current;
    };
    const proxy = new Proxy(
      {},
      {
        get: (_t, key) => value()[key],
        ownKeys: () => Object.keys(value()),
        getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
      }
    );
    catalogs.set(name, proxy);
    return proxy;
  }
  function legacy(key, args = []) {
    const value = catalog('runtime')[key];
    if (value === undefined) {
      throw Error('PROMPT_KEY_MISSING: ' + key);
    }
    return expand(value, Object.fromEntries(args.map((value, i) => [i, value])));
  }
  return { render, expand, catalog, legacy };
}
module.exports = { ...createTemplates(), createTemplates, ROOT };
