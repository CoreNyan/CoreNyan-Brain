const shared = require('../../shared.cjs');
const { log } = require('../../utils/logger');
const redisClient = new shared.RedisBus({
  getConfig: require('../../config').getConfig,
  logger: log,
});
const publish = redisClient.publish.bind(redisClient);
let deliveryLink;
const link = () =>
  (deliveryLink ||= require(shared.ROOT + '/durable-link.cjs').createDurableLink({
    file: require('node:path').resolve(__dirname, '../../../data/qq-outbox.sqlite'),
    bus: redisClient,
    channel: shared.channel('agent:qq:durable-outbound'),
    enabled: () => shared.enabled('qq'),
    logger: log,
  }));
redisClient.onConnected(() => {
  if (shared.enabled('qq')) {
    link();
  }
});
redisClient.publish = (channel, message) => {
  if (message?.static_emoji && message.image_base64) {
    message = {
      ...message,
      media_sig: require('../../safety/media.cjs').signMedia(
        Buffer.from(message.image_base64, 'base64'),
        require('../../config').getConfig().redis?.password
      ),
    };
  }
  if (!shared.enabled('freecore') && /:agent:(?:mc:|tool:)/.test(channel)) {
    return false;
  }
  if (!shared.enabled('heybox') && /:heybox:/.test(channel)) {
    return false;
  }
  if (/:agent:(?:qq:outbound|mc:(?:broadcast|private))$/.test(channel)) {
    const rejected = shared.safety.reason(message);
    if (rejected) {
      log('[BLOCKED] code=' + rejected);
      return false;
    }
  }
  if (
    channel === shared.channel('agent:qq:outbound') &&
    message &&
    typeof message === 'object' &&
    ['group', 'private'].includes(message.target_type) &&
    !message.message_kind &&
    !message.card_type
  ) {
    try {
      return link().enqueue(message, message.delivery_id) !== false;
    } catch (e) {
      log('[Delivery] enqueue failed ' + e.message);
      return false;
    }
  }
  return publish(channel, message);
};
module.exports = { redisClient };
redisClient.deliverQQ = async (message) => {
  const queue = link();
  const id = queue.enqueue(message, message.delivery_id);
  if (!id) {
    return { ok: false, status: 'failed', error: 'MODULE_DISABLED' };
  }
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    const row = queue.db.prepare('SELECT status,result FROM outbox WHERE id=?').get(id);
    if (row?.status === 'done') {
      return { ok: true, status: 'sent', id, ...JSON.parse(row.result || '{}') };
    }
    if (['failed', 'unknown'].includes(row?.status)) {
      return {
        ok: false,
        status: row.status,
        id,
        error: JSON.parse(row.result || '{}').code || 'DELIVERY_NOT_CONFIRMED',
      };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { ok: false, status: 'unknown', id, error: 'DELIVERY_PENDING_NO_RESUBMIT' };
};
