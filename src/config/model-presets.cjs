const __lang = require('../shared.cjs').language('corenyan-brain');
('use strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const DIRECTORY = 'model-presets';
const KINDS = Object.freeze(['text', 'vision', 'image', 'video']);
const ID = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,79}$/u;
const MAX_ID_LENGTH = 320;
const MAX_BYTES = 128 * 1024;
const MAX_ROUTE = 16;
const fallbackIds = (s) => s.fallback_presets ?? (s.fallback_preset ? [s.fallback_preset] : []);
const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status });
};
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const digest = (value) => createHash('sha256').update(value).digest('hex');
function parse(raw, label = 'JSON') {
  try {
    return JSON.parse(raw);
  } catch {
    fail(label + ' 格式不正确');
  }
}
function checkId(id) {
  if (
    typeof id !== 'string' ||
    id.length > MAX_ID_LENGTH ||
    id.split('/').some((part) => !ID.test(part) || /[. ]$/.test(part))
  ) {
    fail(__lang('m_21f68ddae600'));
  }
  return id;
}
function validatePreset(input) {
  if (!object(input) || input.version !== 1 || !KINDS.includes(input.kind)) {
    fail(__lang('m_164b89846da9'));
  }
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100) {
    fail(__lang('m_76b9ad41d2c7'));
  }
  if (!object(input.settings)) {
    fail(__lang('m_7bf0a9f8ceeb'));
  }
  const s = structuredClone(input.settings);
  const allowed = new Set([
    'base_url',
    'api_key',
    'model',
    'fallback_models',
    'fallback_model',
    'fallback_preset',
    'fallback_presets',
    'fast_model',
    'temperature',
    'max_tokens',
    'timeout_ms',
    'fast_timeout_ms',
    'attention_timeout_ms',
    'retry',
    'enabled',
    'api_mode',
    'size',
    'character_reference_path',
    'non_owner_cooldown_seconds',
    'non_owner_hourly_limit',
    'group_cooldown_seconds',
    'seconds',
    'resolution',
    'aspect_ratio',
    'enable_audio',
  ]);
  for (const key of Object.keys(s)) {
    if (!allowed.has(key)) {
      fail('不支持的模型参数：' + key);
    }
  }
  if (typeof s.model !== 'string' || !s.model.trim() || s.model.length > 200) {
    fail(__lang('m_9203cc80ec89'));
  }
  if (s.fallback_models !== undefined) {
    const { MAX_MODELS } = require('./model-route.cjs');
    if (
      !Array.isArray(s.fallback_models) ||
      s.fallback_models.length >= MAX_MODELS ||
      s.fallback_models.some((m) => typeof m !== 'string' || !m.trim() || m.length > 200)
    ) {
      fail('备用模型 ID 必须为最多 15 项的非空文本数组');
    }
    const ids = [s.model, ...s.fallback_models].map((m) => m.trim());
    if (new Set(ids).size !== ids.length) {
      fail('主模型和备用模型 ID 不能重复');
    }
    s.fallback_models = s.fallback_models.map((m) => m.trim());
  }
  s.model = s.model.trim();
  let url;
  try {
    url = new URL(s.base_url);
  } catch {
    fail(__lang('m_0b074d2220b0'));
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    fail(__lang('m_8722e2e73568'));
  }
  if (typeof s.api_key !== 'string' || s.api_key.length > 8192 || /[\r\n]/.test(s.api_key)) {
    fail(__lang('m_f5ff2b508ef1'));
  }
  for (const key of [
    'fast_model',
    'fallback_model',
    'size',
    'character_reference_path',
    'resolution',
    'aspect_ratio',
  ]) {
    if (s[key] !== undefined && (typeof s[key] !== 'string' || s[key].length > 1000)) {
      fail(key + ' 必须是文本');
    }
  }
  // Legacy fast/single-backup IDs join the ordered route, never a hidden priority.
  const models = [s.model, ...(s.fallback_models || [])];
  for (const legacy of [s.fast_model, s.fallback_model]) {
    if (legacy?.trim() && !models.includes(legacy.trim())) {
      models.push(legacy.trim());
    }
  }
  if (
    models.length > require('./model-route.cjs').MAX_MODELS ||
    models.some((id) => id.length > 200)
  ) {
    fail('模型 ID 最多 16 项，每项不超过 200 字符');
  }
  s.fallback_models = models.slice(1);
  delete s.fast_model;
  delete s.fallback_model;
  for (const [key, min, max] of [
    ['seconds', 1, 60],
    ['temperature', 0, 2],
    ['max_tokens', 1, 1000000],
    ['timeout_ms', 100, 900000],
    ['fast_timeout_ms', 100, 900000],
    ['attention_timeout_ms', 100, 900000],
    ['non_owner_cooldown_seconds', 0, 86400],
    ['non_owner_hourly_limit', 0, 100000],
    ['group_cooldown_seconds', 0, 86400],
  ]) {
    if (
      s[key] !== undefined &&
      (!Number.isFinite(s[key]) ||
        s[key] < min ||
        s[key] > max ||
        (key !== 'temperature' && !Number.isInteger(s[key])))
    ) {
      fail(key + ' 数值超出范围');
    }
  }
  if (s.fallback_presets !== undefined) {
    if (!Array.isArray(s.fallback_presets) || s.fallback_presets.length >= MAX_ROUTE) {
      fail(__lang('m_20fa2df1bcb4'));
    }
    s.fallback_presets.forEach(checkId);
    if (new Set(s.fallback_presets).size !== s.fallback_presets.length) {
      fail(__lang('m_53e01285f28a'));
    }
    if (s.fallback_preset) {
      fail(__lang('m_d007240333a9'));
    }
  }
  if (s.fallback_preset !== undefined && s.fallback_preset !== '') {
    checkId(s.fallback_preset);
  }
  if (s.enable_audio !== undefined && typeof s.enable_audio !== 'boolean') {
    fail('enable_audio 必须是布尔值');
  }
  if (s.enabled !== undefined && typeof s.enabled !== 'boolean') {
    fail(__lang('m_9b834cd75c59'));
  }
  if (
    s.api_mode !== undefined &&
    !(
      input.kind === 'video'
        ? ['workbuddy', 'videos']
        : ['auto', 'chat', 'images', ...(input.kind === 'image' ? ['workbuddy'] : [])]
    ).includes(s.api_mode)
  ) {
    fail(__lang('m_8cd3673864df'));
  }
  if (s.retry !== undefined) {
    if (!object(s.retry)) {
      fail(__lang('m_4c50c2186601'));
    }
    for (const [k, v] of Object.entries(s.retry)) {
      if (k === 'retries_by_error') {
        if (!object(v) || Object.values(v).some((n) => !Number.isInteger(n) || n < 0 || n > 20)) {
          fail(__lang('m_5a5dda027e49'));
        }
      } else if (
        !['max_total_attempts', 'delay_ms'].includes(k) ||
        !Number.isInteger(v) ||
        v < 0 ||
        v > (k === 'delay_ms' ? 60000 : 30)
      ) {
        fail(__lang('m_7f7294e66a4a'));
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_BYTES) {
    fail(__lang('m_d35b9e1ef68a'));
  }
  return { version: 1, name: input.name.trim(), kind: input.kind, settings: structuredClone(s) };
}
function createPresetStore(root) {
  root = path.resolve(root);
  const directory = path.join(root, DIRECTORY);
  const configPath = path.join(root, 'config.json');
  function safeFile(id) {
    checkId(id);
    const file = path.join(directory, ...(id + '.json').split('/'));
    let current = directory;
    for (const part of ['', ...(id + '.json').split('/')]) {
      if (part) {
        current = path.join(current, part);
      }
      if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) {
        fail(__lang('m_712cea820788'));
      }
    }
    return file;
  }
  function listIds() {
    const ids = [];
    function walk(dir, prefix = '') {
      if (!fs.existsSync(dir)) {
        return;
      }
      if (fs.lstatSync(dir).isSymbolicLink()) {
        fail(__lang('m_9667bbc1d5bc'));
      }
      for (const entry of fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith('.')) {
          continue;
        }
        const rel = prefix + entry.name;
        if (entry.isSymbolicLink()) {
          if (entry.name.endsWith('.json')) {
            ids.push(rel.slice(0, -5));
          }
          continue;
        }
        if (entry.isDirectory()) {
          walk(path.join(dir, entry.name), rel + '/');
        } else if (entry.isFile() && entry.name.endsWith('.json')) {
          ids.push(rel.slice(0, -5));
        }
      }
    }
    walk(directory);
    return ids;
  }
  const isPresetFile = (target) =>
    target.startsWith(directory + path.sep) && target.endsWith('.json');
  function read(file) {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) {
      fail(__lang('m_15f7bbf7b849'));
    }
    return fs.readFileSync(file, 'utf8');
  }
  function rawConfig() {
    return parse(read(configPath), 'config.json');
  }
  function get(id) {
    const file = safeFile(id);
    if (!fs.existsSync(file)) {
      fail('预设不存在：' + id, 404);
    }
    const raw = read(file);
    return { ...validatePreset(parse(raw, '预设 ' + id)), id, revision: digest(raw) };
  }
  function atomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } finally {
      if (fs.existsSync(tmp)) {
        fs.unlinkSync(tmp);
      }
    }
  }
  function chain(id, kind, override = null) {
    const nodes = new Map();
    const visiting = new Set();
    const checked = new Set();
    function visit(current) {
      if (visiting.has(current)) {
        fail('备用预设存在循环引用：' + current);
      }
      if (checked.has(current)) {
        return;
      }
      const p = override?.id === current ? override : get(current);
      if (p.kind !== kind) {
        fail('备用预设类型必须一致：' + current);
      }
      nodes.set(current, p);
      if (nodes.size > MAX_ROUTE) {
        fail('备用路由最多包含 ' + MAX_ROUTE + ' 份预设');
      }
      visiting.add(current);
      for (const child of fallbackIds(p.settings)) {
        visit(child);
      }
      visiting.delete(current);
      checked.add(current);
    }
    visit(id);
    // Explicit backups run first, in UI order; inherited backups follow, once each.
    const result = [];
    const seen = new Set();
    const queue = [id];
    while (queue.length) {
      const current = queue.shift();
      if (seen.has(current)) {
        continue;
      }
      seen.add(current);
      const p = nodes.get(current);
      result.push(p);
      queue.push(...fallbackIds(p.settings));
    }
    return result;
  }
  function validateGraph(id, next) {
    const override = { ...next, id };
    if (rawConfig().model_preset_fallbacks !== undefined) {
      if ('fallback_preset' in next.settings || 'fallback_presets' in next.settings) {
        fail(__lang('m_a867f653051e'));
      }
      resolve(rawConfig(), override);
      return;
    }
    chain(id, next.kind, override);
    for (const other of listIds()) {
      if (other === id) {
        continue;
      }
      let p;
      try {
        p = get(other);
      } catch {
        continue;
      }
      chain(other, p.kind, override);
    }
  }
  function referencedIds() {
    const raw = rawConfig();
    const ids = new Set(Object.values(raw.model_presets || {}));
    if (raw.model_preset_fallbacks !== undefined) {
      for (const kind of KINDS) {
        for (const id of raw.model_preset_fallbacks[kind] || []) {
          ids.add(id);
        }
      }
      return [...ids];
    }
    for (const id of listIds()) {
      try {
        const p = get(id);
        for (const id of fallbackIds(p.settings)) {
          ids.add(id);
        }
      } catch {}
    }
    return [...ids];
  }
  function resolve(raw = rawConfig(), override = null) {
    if (!object(raw)) {
      fail(__lang('m_cd2e56fcd555'));
    }
    if (!raw.model_presets) {
      return {
        ...raw,
        vision_llm: raw.vision_llm || {
          ...raw.llm,
          model: raw.llm?.vision_model || raw.llm?.model,
        },
      };
    }
    if (
      !object(raw.model_presets) ||
      Object.keys(raw.model_presets).some((k) => !KINDS.includes(k))
    ) {
      fail(__lang('m_7b761dadfdf0'));
    }
    if (raw.llm || raw.image_llm || raw.vision_llm || raw.video_llm) {
      fail(__lang('m_42f89222e4df'));
    }
    const resolved = {};
    const fallbacks = {};
    const routing = raw.model_preset_fallbacks;
    if (
      routing !== undefined &&
      (!object(routing) || Object.keys(routing).some((k) => !KINDS.includes(k)))
    ) {
      fail(__lang('m_cfb74aa33177'));
    }
    const readPreset = (id) => (override?.id === id ? override : get(id));
    for (const kind of KINDS) {
      if (kind === 'video' && !raw.model_presets.video) {
        if ((routing?.video || []).length) {
          fail('请先选择视频主预设');
        }
        fallbacks.video = [];
        continue;
      }
      const preset = readPreset(raw.model_presets[kind]);
      if (preset.kind !== kind) {
        fail(kind + ' 引用的预设类型不匹配');
      }
      let route;
      if (routing !== undefined) {
        const ids = routing[kind];
        if (!Array.isArray(ids) || ids.length >= MAX_ROUTE) {
          fail(kind + ' 备用预设必须为不超过 15 项的数组');
        }
        ids.forEach(checkId);
        if (new Set([preset.id, ...ids]).size !== ids.length + 1) {
          fail(__lang('m_827d7e393855'));
        }
        route = [preset, ...ids.map(readPreset)];
        if (route.some((p) => p.kind !== kind)) {
          fail(kind + ' 备用预设类型不匹配');
        }
      } else {
        route = chain(preset.id, kind, override);
      }
      resolved[kind] = preset.settings;
      fallbacks[kind] = route.slice(1).map((p) => ({ ...p.settings, preset_id: p.id }));
    }
    return {
      ...raw,
      model_fallbacks: fallbacks,
      llm: { ...resolved.text, vision_model: resolved.vision.model },
      vision_llm: resolved.vision,
      image_llm: resolved.image,
      video_llm: resolved.video || { enabled: false },
    };
  }
  function publicPreset(p) {
    const { api_key, ...settings } = p.settings;
    return { ...p, settings, hasApiKey: Boolean(api_key) };
  }
  function catalog() {
    const raw = read(configPath);
    const config = parse(raw, 'config.json');
    const items = [];
    const errors = [];
    if (fs.existsSync(directory)) {
      if (fs.lstatSync(directory).isSymbolicLink()) {
        fail(__lang('m_9667bbc1d5bc'));
      }
      for (const id of listIds()) {
        try {
          items.push(publicPreset(get(id)));
        } catch (e) {
          errors.push({ id, error: e.status ? e.message : __lang('m_fa6bbab53f99') });
        }
      }
    }
    let configError = '';
    let fallbacks = {};
    try {
      const resolved = resolve(config);
      fallbacks = Object.fromEntries(
        KINDS.map((k) => [k, (resolved.model_fallbacks?.[k] || []).map((p) => p.preset_id)])
      );
    } catch (e) {
      configError = e.status ? e.message : __lang('m_3e036cef2cb2');
    }
    return {
      directory: DIRECTORY,
      fallbacks,
      bindings: config.model_presets || {},
      configRevision: digest(raw),
      items,
      errors,
      configError,
    };
  }
  function save({ id, revision, preset }) {
    const file = safeFile(id);
    const old = fs.existsSync(file) ? get(id) : null;
    if (old ? old.revision !== revision : revision != null) {
      fail(__lang('m_853162bc0acc'), 409);
    }
    const input = structuredClone(preset);
    if (!object(input) || !object(input.settings)) {
      fail(__lang('m_2fe275b2afc3'));
    }
    if (!Object.hasOwn(input.settings, 'api_key') || input.settings.api_key === null) {
      input.settings.api_key = old?.settings.api_key || '';
    }
    const next = validatePreset(input);
    const bindings = rawConfig().model_presets || {};
    if (old && old.kind !== next.kind && Object.values(bindings).includes(id)) {
      fail(__lang('m_6bd4142d63f2'));
    }
    validateGraph(id, next);
    atomic(file, next);
    return publicPreset(get(id));
  }
  function rename({ source, target, revision, configRevision }) {
    const original = get(source);
    if (original.revision !== revision) {
      fail('预设已被其他窗口修改，请重新读取后再重命名。', 409);
    }
    if (configRevision !== digest(read(configPath))) {
      fail('模型调用配置已更改，请重新读取后再重命名。', 409);
    }
    moves.move(safeFile(source), safeFile(target));
    return { preset: publicPreset(get(target)), catalog: catalog() };
  }
  function clone({ source, revision }) {
    const original = get(source);
    if (original.revision !== revision) {
      fail('源预设已更改，请重新读取后再克隆。', 409);
    }
    const parts = source.split('/');
    const stem = parts.pop().slice(0, 60);
    const prefix = parts.length ? parts.join('/') + '/' : '';
    let index = 1;
    let id;
    do {
      id = prefix + stem + '-copy' + (index === 1 ? '' : '-' + index);
      index++;
    } while (fs.existsSync(safeFile(id)));
    const preset = {
      version: original.version,
      kind: original.kind,
      name: original.name.slice(0, 96) + ' 副本',
      settings: structuredClone(original.settings),
    };
    delete preset.settings.fallback_preset;
    delete preset.settings.fallback_presets;
    return save({ id, preset });
  }
  function bind({ bindings, revision, kind, primary, fallbacks }) {
    const raw = read(configPath);
    if (revision !== digest(raw)) {
      fail(__lang('m_942c3ccf4f40'), 409);
    }
    const config = parse(raw, 'config.json');
    let next;
    if (kind !== undefined) {
      if (!KINDS.includes(kind)) {
        fail(__lang('m_584ade8ad2f6'));
      }
      const current = resolve(config);
      const routes = Object.fromEntries(
        KINDS.map((k) => [k, (current.model_fallbacks?.[k] || []).map((p) => p.preset_id)])
      );
      next = {
        ...config,
        model_presets: { ...config.model_presets, [kind]: primary },
        model_preset_fallbacks: { ...routes, [kind]: fallbacks },
      };
    } else {
      next = { ...config, model_presets: bindings };
    }
    resolve(next);
    atomic(configPath, next);
    return catalog();
  }
  function remove({ id, revision }) {
    const preset = get(id);
    if (revision !== preset.revision) {
      fail(__lang('m_853ad17082ed'), 409);
    }
    if (referencedIds().includes(id)) {
      fail(__lang('m_f50ead82d642'));
    }
    fs.unlinkSync(safeFile(id));
    return catalog();
  }
  function validateWrite(target, content) {
    target = path.resolve(target);
    if (target === configPath) {
      const next = parse(content, 'config.json');
      if (rawConfig().model_presets && !next.model_presets) {
        fail(__lang('m_43c3a88b1da2'));
      }
      if (
        rawConfig().model_preset_fallbacks !== undefined &&
        next.model_preset_fallbacks === undefined
      ) {
        fail(__lang('m_628fb8b9896a'));
      }
      resolve(next);
      return;
    }
    if (isPresetFile(target)) {
      const id = path.relative(directory, target).split(path.sep).join('/').slice(0, -5);
      safeFile(id);
      const next = validatePreset(parse(content, __lang('m_9a0158b486f8')));
      validateGraph(id, next);
      for (const [kind, active] of Object.entries(rawConfig().model_presets || {})) {
        if (active === id && kind !== next.kind) {
          fail(__lang('m_6bd4142d63f2'));
        }
      }
    }
  }
  function validateCopy(source, target) {
    target = path.resolve(target);
    if (
      target !== configPath &&
      !isPresetFile(target) &&
      !target.startsWith(directory + path.sep) &&
      !directory.startsWith(target + path.sep) &&
      !configPath.startsWith(target + path.sep)
    ) {
      return;
    }
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) {
      fail(__lang('m_efa5a617e067'));
    }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(source)) {
        validateCopy(path.join(source, name), path.join(target, name));
      }
    } else if (target === configPath || isPresetFile(target)) {
      validateWrite(target, read(source));
    }
  }
  function protectRemoval(target) {
    target = path.resolve(target);
    for (const file of [configPath, ...referencedIds().map(safeFile)]) {
      if (file === target || file.startsWith(target + path.sep)) {
        fail(__lang('m_979e3d4b1abb'));
      }
    }
  }
  function migrateRoutes() {
    const raw = rawConfig();
    const resolved = resolve(raw);
    const presets = listIds().map(get);
    const routes = Object.fromEntries(
      KINDS.map((k) => [k, (resolved.model_fallbacks?.[k] || []).map((p) => p.preset_id)])
    );
    if (raw.model_preset_fallbacks === undefined) {
      const next = { ...raw, model_preset_fallbacks: routes };
      resolve(next);
      atomic(configPath, next);
    }
    // Config becomes authoritative first; interrupted cleanup cannot change routing.
    let cleaned = 0;
    for (const p of presets) {
      if (
        !Object.hasOwn(p.settings, 'fallback_preset') &&
        !Object.hasOwn(p.settings, 'fallback_presets')
      ) {
        continue;
      }
      delete p.settings.fallback_preset;
      delete p.settings.fallback_presets;
      atomic(safeFile(p.id), {
        version: p.version,
        kind: p.kind,
        name: p.name,
        settings: p.settings,
      });
      cleaned++;
    }
    return { migrated: raw.model_preset_fallbacks === undefined, cleaned, routes };
  }
  function migrate() {
    const raw = rawConfig();
    if (raw.model_presets) {
      resolve(raw);
      return { migrated: false };
    }
    if (!raw.llm || !raw.image_llm) {
      fail(__lang('m_688bfbb9c667'));
    }
    const text = structuredClone(raw.llm);
    delete text.vision_model;
    const vision = {
      base_url: raw.llm.base_url,
      api_key: raw.llm.api_key,
      model: raw.llm.vision_model || raw.llm.model,
      temperature: 0.1,
      max_tokens: 1200,
      timeout_ms: 25000,
    };
    const image = structuredClone(raw.image_llm);
    image.api_key = image.api_key || raw.llm.api_key;
    image.base_url = image.base_url || raw.llm.base_url;
    const presets = { text, vision, image };
    const bindings = {};
    for (const kind of KINDS) {
      if (!presets[kind]) {
        continue;
      }
      const id = 'default-' + kind;
      const file = safeFile(id);
      const value = validatePreset({
        version: 1,
        name: {
          text: __lang('m_cea003e9865a'),
          vision: __lang('m_2818ebb4e2b3'),
          image: __lang('m_5fe57052b019'),
        }[kind],
        kind,
        settings: presets[kind],
      });
      if (fs.existsSync(file)) {
        if (JSON.stringify(get(id).settings) !== JSON.stringify(value.settings)) {
          fail(__lang('m_180ce238e3d2'));
        }
      } else {
        atomic(file, value);
      }
      bindings[kind] = id;
    }
    const next = { ...raw, model_presets: bindings };
    delete next.llm;
    delete next.image_llm;
    delete next.vision_llm;
    resolve(next);
    atomic(configPath, next);
    return { migrated: true, bindings };
  }
  const moves = require('./preset-move.cjs')({
    directory,
    configPath,
    listIds,
    safeFile,
    rawConfig,
    referencedIds,
    protectRemoval,
    validateCopy,
    atomic,
  });
  return {
    ...moves,
    directory,
    configPath,
    listIds,
    safeFile,
    rawConfig,
    get,
    resolve,
    catalog,
    save,
    clone,
    rename,
    bind,
    remove,
    validateWrite,
    validateCopy,
    protectRemoval,
    migrate,
    migrateRoutes,
  };
}
function createConfigReader(root, { onError = () => {}, onLoad = () => {}, pollMs = 500 } = {}) {
  const store = createPresetStore(root);
  let current = null;
  let stamp = '';
  let checked = 0;
  let error = '';
  function read(force = false) {
    const now = Date.now();
    if (!force && current && now - checked < pollMs) {
      return current;
    }
    checked = now;
    try {
      const raw = fs.readFileSync(store.configPath, 'utf8');
      const config = parse(raw, 'config.json');
      const parts = [raw];
      for (const id of store.listIds()) {
        const f = store.safeFile(id);
        const s = fs.lstatSync(f);
        parts.push(id, s.mtimeMs, s.ctimeMs, s.size);
      }
      const nextStamp = JSON.stringify(parts);
      if (current && nextStamp === stamp) {
        return current;
      }
      const next = store.resolve(config);
      onLoad(next);
      current = next;
      stamp = nextStamp;
      error = '';
    } catch (e) {
      const message = e.status ? e.message : __lang('m_c0e7d9f1ee0a');
      if (message !== error) {
        error = message;
        onError(message);
      }
      if (!current) {
        throw Error(message);
      }
    }
    return current;
  }
  return {
    getConfig: read,
    store,
    get error() {
      return error;
    },
  };
}
module.exports = {
  DIRECTORY,
  KINDS,
  MAX_ROUTE,
  fallbackIds,
  validatePreset,
  createPresetStore,
  createConfigReader,
};
