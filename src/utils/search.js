module.exports = {
  searchWeb: (q) => require('../core/agent/gateway.cjs').call('web_search', [q], {}),
};
