'use strict';
const path = require('node:path');
const { createConfigReader } = require('./model-presets.cjs');
const reader = createConfigReader(path.resolve(__dirname, '../..'), {
  onLoad(config) {
    if (process.env.REDIS_HOST && config.redis) {
      config.redis.host = process.env.REDIS_HOST;
    }
    if (process.env.REDIS_PORT && config.redis) {
      config.redis.port = Number(process.env.REDIS_PORT);
    }
    if (process.env.REDIS_PASSWORD && config.redis) {
      config.redis.password = process.env.REDIS_PASSWORD;
    }
    require('../safety/index.cjs').registerSecrets(config);
  },
  onError(message) {
    console.error('[Config] ' + message + '；保留上一份有效配置');
  },
});
reader.getConfig();
module.exports = { getConfig: reader.getConfig, configPath: reader.store.configPath };
