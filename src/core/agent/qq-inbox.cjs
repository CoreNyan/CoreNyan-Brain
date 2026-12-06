'use strict';
function start({ bus, buffer, observe, enabled, logger }) {
  const shared = require('../../shared.cjs');
  const link = require(shared.ROOT + '/durable-link.cjs').createDurableLink({
    file: require('node:path').resolve(__dirname, '../../../data/qq-inbox.sqlite'),
    bus,
    channel: shared.channel('agent:qq:durable-inbound'),
    enabled,
    logger,
    consume: async (packet, id) => {
      observe(packet);
      if (['moderation_snapshot', 'moderation_action'].includes(packet?.notice_type)) {
        return { status: 'done', ignored: true };
      }
      if (!packet.is_notice && !packet.is_event) {
        require('../../chat/runtime.cjs').qqFollowup({ ...packet, platform: 'qq' });
      }
      buffer.handleInboundPacket({ ...packet, platform: 'qq', durableDeliveryId: id });
      const queued = [...buffer.channelBuffers.values()].some((rows) =>
        rows.some((p) => p.durableDeliveryId === id)
      );
      return queued ? { deferred: true } : { status: 'done', ignored: true };
    },
  });
  return link;
}
module.exports = { start };
