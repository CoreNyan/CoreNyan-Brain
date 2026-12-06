'use strict';
// Provider-declared capabilities, not a suffix heuristic or an invented model ID.
const WORKBUDDY = Object.freeze({
  'hunyuan-image-alpha': 'generate',
  'hunyuan-image-alpha-edit': 'edit',
});
function needsReference(options) {
  return Boolean(
    options.includeSelfReference ||
    options.userImageUrl ||
    (Buffer.isBuffer(options.userImageBuffer) && options.userImageBuffer.length) ||
    require('./drawing-reference.cjs').needsCoreNyanReference({
      prompt: options.prompt,
      mode: options.mode || 'free',
    })
  );
}
function routeImages(route, reference) {
  const wanted = reference ? 'edit' : 'generate';
  return route.flatMap((config) => {
    if (config.api_mode !== 'workbuddy') {
      return [config];
    }
    let url;
    try {
      url = new URL(config.base_url);
    } catch {
      return [config];
    }
    if (!/\/images\/(?:generations|edits)\/?$/.test(url.pathname)) {
      return [config];
    }
    const capability =
      WORKBUDDY[config.model] || (/\/edits\/?$/.test(url.pathname) ? 'edit' : 'generate');
    if (capability !== wanted) {
      return [];
    }
    url.pathname = url.pathname.replace(
      /\/images\/(?:generations|edits)\/?$/,
      '/images/' + (reference ? 'edits' : 'generations')
    );
    return [{ ...config, base_url: url.href }];
  });
}
module.exports = { routeImages, needsReference };
