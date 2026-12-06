const shared = require('../shared.cjs');
const log = shared.createLogger({
  root: require('path').resolve(__dirname, '../..'),
  service: 'Brain',
  policy: () => shared.config().logs,
});
module.exports = {
  log,
  COLORS: { reset: '\x1b[0m', red: '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[92m' },
};
