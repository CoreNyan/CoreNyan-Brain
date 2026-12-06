'use strict';
const { modelIds, MAX_MODELS } = require('./model-route.cjs');
// Pure plan. Caller must back up and validate revisions before applying it.
function planConsolidation(config, presets) {
  const preferred = [
    ...Object.values(config.model_presets || {}),
    ...Object.values(config.model_preset_fallbacks || {}).flat(),
  ];
  const order = (p) => {
    const i = preferred.indexOf(p.id);
    return i < 0 ? preferred.length : i;
  };
  const groups = new Map();
  const aliases = {};
  const outputs = [];
  for (const p of [...presets].sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id))) {
    const u = new URL(p.settings.base_url);
    u.pathname = u.pathname.replace(/\/+$/, '') || '/';
    const key = JSON.stringify([p.kind, u.href, p.settings.api_key]);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(p);
  }
  for (const group of groups.values()) {
    const first = group[0];
    const ids = [...new Set(group.flatMap((p) => modelIds(p.settings)))];
    if (ids.length > MAX_MODELS) {
      throw Error('模型数量超过上限：' + first.id);
    }
    const settings = { ...first.settings, model: ids[0], fallback_models: ids.slice(1) };
    delete settings.fallback_model;
    for (const p of group) {
      aliases[p.id] = first.id;
    }
    outputs.push({
      id: first.id,
      preset: { version: 1, kind: first.kind, name: first.name, settings },
    });
  }
  const next = structuredClone(config);
  for (const kind of ['text', 'vision', 'image']) {
    next.model_presets[kind] = aliases[config.model_presets[kind]];
    next.model_preset_fallbacks[kind] = [
      ...new Set((config.model_preset_fallbacks[kind] || []).map((id) => aliases[id])),
    ].filter((id) => id !== next.model_presets[kind]);
  }
  if (Object.values(next.model_presets).some((id) => !id)) {
    throw Error('主预设引用丢失');
  }
  return {
    config: next,
    outputs,
    aliases,
    removed: presets.map((p) => p.id).filter((id) => aliases[id] !== id),
  };
}
module.exports = { planConsolidation };
