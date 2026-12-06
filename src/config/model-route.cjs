'use strict';
const MAX_MODELS = 16;
function modelIds(settings) {
  return [
    ...new Set(
      [settings.model, ...(settings.fallback_models || []), settings.fallback_model]
        .filter((v) => typeof v === 'string' && v.trim())
        .map((v) => v.trim())
    ),
  ];
}
function expandModelRoute(presets) {
  return presets.flatMap((p) =>
    modelIds(p).map((model) => ({ ...p, model, fallback_model: '', fallback_models: [] }))
  );
}
module.exports = { MAX_MODELS, modelIds, expandModelRoute };
