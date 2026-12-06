'use strict';
const path = require('node:path');
const runtime = require(
  process.env.CORENYAN_SHARED_ROOT || path.resolve(__dirname, '../../corenyan-gateway/shared')
);
module.exports = {
  ...runtime,
  language(project) {
    if (project !== 'corenyan-brain') {
      throw Error('LANGUAGE_OWNER_MISMATCH');
    }
    return runtime.createLanguage(path.resolve(__dirname, '../lang/runtime.yml'));
  },
};
