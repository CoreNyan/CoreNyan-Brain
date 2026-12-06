'use strict';

/**
 * Brain -> Gateway 唯一统一工具调用客户端 (gateway:tool:request -> gateway:tool:response)
 * Brain 自身不再持有任何外部工具实现或独立旁路 RPC；
 * 所有工具调用全部经此出口发往 corenyan-gateway/src/tools/ 执行。
 */

const shared = require('../../shared.cjs');
const { redisClient } = require('../../client/redis');
const apiRecords = require('../../client/api-records.cjs');
const { enrichAvatarResult } = require('../media/avatar-vision.cjs');

const client = shared.createRpcClient({
  bus: redisClient,
  requestChannel: shared.channel('gateway:tool:request'),
  responseChannel: shared.channel('gateway:tool:response'),
  timeoutMs: shared.config().rpc.timeoutMs,
});

const toolRegistry = () => require(shared.ROOT + '/tool-registry.json');

const entries = () =>
  Object.entries(toolRegistry()).filter(([, spec]) => shared.enabled(spec.module));

async function call(name, args, context, options = {}) {
  const { onAvatar, ...rpcOptions } = options || {};
  const result = await apiRecords.tool(name, args, context, () =>
    client.call(name, args, context, rpcOptions)
  );
  if (name === 'get_qq_avatar') {
    return await enrichAvatarResult(result, {
      question: Array.isArray(args) ? args[2] : undefined,
      onAvatar,
    });
  }
  return result;
}

module.exports = {
  call,
  names: () => entries().map(([name]) => name),
  help: () =>
    entries()
      .map(
        ([name, spec]) =>
          name +
          (spec.parameters ? '(' + spec.parameters.join(', ') + ')' : '') +
          (spec.description ? ' — ' + spec.description : '') +
          (spec.ownerOnly ? ' [owner only; Gateway workspace]' : '')
      )
      .join('\n'),
};
