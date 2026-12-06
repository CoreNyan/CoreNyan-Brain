'use strict';
function start(bus) {
  const shared = require('../shared.cjs');
  return require(shared.ROOT + '/durable-link.cjs').createDurableLink({
    file: require('node:path').resolve(__dirname, '../../data/platform-inbox.sqlite'),
    bus,
    channel: shared.channel('agent:platform:events'),
    enabled: () => shared.enabled('brain'),
    consume: (payload, id) => {
      if (payload.platform !== 'bilibili' || !shared.enabled('bilibili')) {
        return { retry: true };
      }
      const c = payload.context;
      const events = require('../core/agent/event-runtime.cjs').live();
      events.enqueue({
        source: 'heartbeat-platform',
        sourceId: id,
        type: 'business-alert',
        context: c,
        payload: {
          kind: 'PlatformEvent',
          platform: 'bilibili',
          task: require('../core/prompt/templates.cjs').render('channels/platform-event.txt', {
            event: JSON.stringify({
              subscription: payload.subscriptionId,
              source: payload.source,
              target: payload.target,
              items: payload.items,
            }),
          }),
        },
      });
      return { status: 'done' };
    },
  });
}
module.exports = { start };
