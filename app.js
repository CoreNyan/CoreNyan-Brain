'use strict';

/**
 * CoreNyan 认知中枢启动入口 (corenyan-brain)
 * 负责装配 Redis 神经总线、多渠道防抖流水线、心跳生理状态机、长效记忆与后台同步。
 */

// 1. 共享契约与进程告警策略（必须最先安装）
const shared = require('./src/shared.cjs');
const __lang = shared.language('corenyan-brain');
const __channel = shared.channel;
require('./src/utils/warning-policy.cjs').installWarningPolicy();

// 2. 基础设施：日志、配置、Redis 总线
const { log } = require('./src/utils/logger');
require('./src/config');
const { redisClient } = require('./src/client/redis');

// 3. 核心业务流水线与渠道运行时
const { messageBufferManager } = require('./src/core/pipeline/buffer');
const { dispatchMessagePipeline } = require('./src/core/pipeline/dispatcher');
const qqInboxService = require('./src/core/agent/qq-inbox.cjs');
const stateService = require('./src/core/state-service.cjs');
const channelsRuntime = require('./src/channels/runtime.cjs');
const platformEvents = require('./src/channels/platform-events.cjs');
const chatRuntime = require('./src/chat/runtime.cjs');

// 4. 好感度、风控治理、心跳与记忆子系统
const { initIdentityResolver } = require('./src/core/affection/identity');
const { moderationState, initModerationState } = require('./src/core/moderation/state');
const { initFloodReviewer } = require('./src/core/moderation/flood');
const { initFloodReminder } = require('./src/core/moderation/flood-reminder');
const { warningSender, RESPONSE: WARNING_RESPONSE } = require('./src/core/moderation/warnings');
const {
  questionRepetition,
  RECEIPT: CHAT_RECEIPT,
} = require('./src/core/affection/question-repetition');
const heartbeat = require('./src/core/heartbeat/index.cjs');
const thoughtObserver = require('./src/core/memory/thought-observer.cjs');
const memoryConsolidation = require('./src/core/memory/consolidation.cjs');
const CloudSyncManager = require('./sync-manager');

// ============================================================================
// 一、初始化各业务子模块并注册 Redis 响应监听（在 connect 前完成订阅）
// ============================================================================

initModerationState(redisClient);
initFloodReviewer(redisClient);
initFloodReminder(redisClient);

redisClient.subscribe(WARNING_RESPONSE, (packet) => warningSender.receive(packet));
redisClient.subscribe(CHAT_RECEIPT, (packet) => questionRepetition.receive(packet));

// 身份解析器需在 Redis 连接前先挂好监听，连接就绪后再启动周期同步
const identityResolver = initIdentityResolver({
  redisClient,
  syncIntervalMs: 300000,
  autoStart: false,
});

// ============================================================================
// 二、装配消息防抖汇总器与 QQ / MC / 多渠道入站流水线
// ============================================================================

messageBufferManager.setFlushHandler(async (channelKey, packets) => {
  const ids = packets.map((p) => p.durableDeliveryId).filter(Boolean);
  qqInbox.begin(ids);
  try {
    await dispatchMessagePipeline(
      channelKey,
      packets,
      messageBufferManager.channelBuffers,
      messageBufferManager.channelTimers
    );
    for (const id of ids) {
      qqInbox.finish(id, 'done', { processed: true });
    }
  } catch (error) {
    for (const id of ids) {
      qqInbox.finish(id, error.code === 'TURN_SUPERSEDED' ? 'pending' : 'unknown', {
        code: error.code || error.message,
      });
    }
    throw error;
  }
});

const qqInbox = qqInboxService.start({
  bus: redisClient,
  buffer: messageBufferManager,
  observe: (packet) => moderationState.observe(packet),
  enabled: () => shared.enabled('qq'),
  logger: log,
});

redisClient.subscribe(__channel('agent:mc:inbound'), (packet) => {
  if (shared.enabled('freecore')) {
    messageBufferManager.handleInboundPacket({ ...packet, platform: 'mc' });
  }
});

stateService.init(redisClient);
channelsRuntime.start(redisClient);
platformEvents.start(redisClient);

// 注册 Brain -> Gateway 工具调用 RPC 通道
require('./src/core/agent/gateway.cjs');

// ============================================================================
// 三、Redis 连接就绪后的生命周期回调与后台任务启动
// ============================================================================

redisClient.onConnected(() => {
  if (shared.enabled('chat') || shared.enabled('qq')) {
    chatRuntime.start();
  }
  identityResolver.start();
  void identityResolver.syncKnownProfiles();
  memoryConsolidation.start();
});

redisClient.onConnected(() => heartbeat.start());
redisClient.onConnected(() => thoughtObserver.start());

// 连接主干神经网络总线
log('==================================================');
log(__lang('m_00e79a32f57c'));
log('==================================================');
redisClient.connect();

// 记忆库异步备份到 GitHub（网络不可用时绝不阻塞主对话）
const cloudSync = new CloudSyncManager({ logger: (...args) => log(...args) });
cloudSync.start();
process.once('exit', () => cloudSync.stop());
