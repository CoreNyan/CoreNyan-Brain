'use strict';

/**
 * Brain 对外 Redis RPC 状态服务 (brain:request -> brain:response)
 * Gateway 所有需要读取/修改 Brain 权威状态的操作（心跳、聊天、记忆、SIT 绑定、绘图、表情、识图等）
 * 均通过此唯一路由入口进入 Brain，并按操作类型自动区分只读与持久化写请求。
 */

// 1. Node 内置模块与共享契约
const path = require('node:path');
const shared = require('../shared.cjs');
const chatContract = require(shared.ROOT + '/chat-contract.cjs');
const channelContract = require(shared.ROOT + '/channel-contract.cjs');

// 2. 无副作用核心子模块
const promptGateway = require('./prompt/gateway.cjs');
const templates = require('./prompt/templates.cjs');
const heartbeat = require('./heartbeat/index.cjs');
const recentThoughts = require('./memory/recent-thoughts.cjs');
const contextProvider = require('./memory/context-provider.cjs');
const privateNotes = require('./memory/private-notes.cjs');
const identityContext = require('./memory/identity-context.cjs');
const memoryOperations = require('./memory/operations.cjs');
const workingMemory = require('./memory/working-memory');
const memoryVault = require('./memory/memory-vault');
const peopleRecall = require('./memory/people-recall.cjs');
const affectionRecognition = require('./affection/recognition.cjs');
const affection = require('./affection');
const skills = require('./skills');
const agentRuntime = require('./agent/runtime.cjs');
const emojiEtiquette = require('./agent/emoji-etiquette.cjs');
const sitState = require('./sit/state.cjs');
const drawingReference = require('./media/drawing-reference.cjs');
const characterAppearance = require('./media/character-appearance.cjs');
const emojiMedia = require('./media/emoji.cjs');
const mediaSafety = require('../safety/media.cjs');
const modelRoute = require('../config/model-route.cjs');

// 3. 延迟加载模块（依赖全局模型配置或按需触发的媒体/渠道运行时）
const getConfig = () => require('../config').getConfig();
const getLlm = () => require('../client/llm');
const getMediaReview = () => require('./media/review.cjs');
const getPainter = () => require('./media/painter');
const getVision = () => require('../utils/qq/vision');
const getHeyboxCreator = () => require('./cognition/heybox-creator.js');
const getChatRuntime = () => require('../chat/runtime.cjs');
const getChannelsRuntime = () => require('../channels/runtime.cjs');

const HEARTBEAT_OPS = new Set([
  'heartbeat_state',
  'eat_pudding',
  'schedule_task',
  'list_scheduled_tasks',
  'cancel_scheduled_task',
]);

const WRITE_OPS = new Set([
  'heartbeat_state',
  'eat_pudding',
  'schedule_task',
  'cancel_scheduled_task',
  'chat.message.edit',
  'chat.message.withdraw',
  'chat.message.retry',
  'chat.clear',
  'chat.notify',
  'chat.primary',
  'channel.delivered',
  'record_thought',
  'record_memory',
  'write_knowledge',
  'append_knowledge',
  'rewind',
  'draw_image',
]);

// 将经 JSON 传输序列化后的 Buffer 对象还原为真正的 Node Buffer
function revive(value) {
  if (value?.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data);
  }
  if (Array.isArray(value)) {
    return value.map(revive);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v)]));
  }
  return value;
}

// ============================================================================
// 一、RPC 操作统一分发路由
// ============================================================================

async function execute(operation, args, context = {}) {
  args = revive(args);
  context = revive(context);

  // --- 提示词渲染与生理心跳 ---
  if (operation === 'prompt.render') {
    return promptGateway.render(args[0], args[1]);
  }
  if (HEARTBEAT_OPS.has(operation)) {
    return heartbeat.execute(operation, args, context);
  }

  // --- 视频/图像多模态路由与自画像参考 ---
  if (operation === 'media.review') {
    return getMediaReview().review(args[0], args[1]);
  }
  if (operation === 'video.route') {
    const cfg = getConfig();
    if (!cfg.video_llm?.enabled) {
      throw Error('VIDEO_MODEL_NOT_CONFIGURED');
    }
    return modelRoute
      .expandModelRoute([
        { ...cfg.video_llm, preset_id: cfg.model_presets?.video },
        ...(cfg.model_fallbacks?.video || []),
      ])
      .filter((p) => p.enabled !== false);
  }
  if (operation === 'video.character') {
    const intent = drawingReference.needsCoreNyanReference({
      prompt: args[0],
      mode: args[1],
      userMessage: context.userMessage || '',
    });
    if (!intent) {
      return { required: false };
    }
    const painter = getPainter();
    const uri = await painter.getCoreNyanReferenceDataUri(
      painter.getPainterConfig().character_reference_path
    );
    if (!uri) {
      throw Error('SELF_REFERENCE_UNAVAILABLE');
    }
    const bytes = Buffer.from(uri.split(',')[1], 'base64');
    return {
      required: true,
      image_base64: bytes.toString('base64'),
      appearance: characterAppearance.read(),
      media_sig: mediaSafety.signMedia(bytes, getConfig().redis?.password),
    };
  }

  // --- 最近思绪、CHAT 与多渠道投递回执 ---
  if (operation === 'record_thought') {
    return recentThoughts.append(args[0], context);
  }
  if (operation.startsWith('chat.')) {
    return getChatRuntime().execute(operation.slice(5), args, context);
  }
  if (operation === 'channel.delivered') {
    return getChannelsRuntime().start().delivered(context, args[0]);
  }

  // --- 跨渠道历史检索、回溯与私聊记忆 ---
  if (
    ['chat', 'telegram'].includes(context.platform) &&
    ['rewind', 'search_history', 'search_chat', 'search_memory'].includes(operation)
  ) {
    if (context.platform === 'chat') {
      chatContract.principal(context);
    } else {
      channelContract.validate(context);
    }
    const query = operation === 'rewind' ? context.userMessage || '' : String(args[0] || '');
    const recollection = await affectionRecognition.prepare(context, query);
    if (recollection?.memories?.length) {
      const facts = contextProvider.read(context);
      const current =
        context.platform === 'telegram'
          ? getChannelsRuntime().start().recent(context)
          : facts.timeline;
      return {
        scope: 'current-context-with-selected-recollections',
        events: current.slice(
          -Math.min(32, Math.max(3, operation === 'rewind' ? Number(args[0]) || 10 : 16))
        ),
        recollections: recollection.memories,
      };
    }
  }

  if (
    ['telegram', 'bilibili'].includes(context.platform) &&
    ['rewind', 'search_history', 'search_chat'].includes(operation)
  ) {
    const rows = getChannelsRuntime().start().recent(context);
    return {
      scope: 'current-channel',
      events:
        operation === 'rewind'
          ? rows.slice(-Math.min(32, Math.max(3, Number(args[0]) || 10)))
          : rows.filter((r) => r.text.toLowerCase().includes(String(args[0] || '').toLowerCase())),
    };
  }

  if (['rewind', 'search_history', 'search_chat'].includes(operation) && context.isPrivate) {
    if (context.platform === 'chat') {
      chatContract.principal(context);
    }
    const timeline = contextProvider.read(context).timeline;
    if (timeline.length) {
      const query = String(args[0] || '').toLowerCase();
      const selected =
        operation === 'rewind'
          ? timeline.slice(-Math.min(32, Math.max(3, Number(args[0]) || 10)))
          : timeline.filter((r) => JSON.stringify(r).toLowerCase().includes(query));
      if (selected.length) {
        return {
          scope: 'verified-user-private-timeline',
          order: 'oldest-to-newest',
          events: selected,
          latestEvents: timeline.slice(-8),
          note:
            templates.catalog('memory-context').timeline +
            templates.render('context/recall-guidance.txt'),
        };
      }
    }
  }

  if (operation === 'search_memory' && context.isPrivate) {
    if (context.platform === 'chat') {
      chatContract.principal(context);
    }
    return contextProvider.query(context, String(args[0] || ''));
  }

  if (
    (context.platform === 'qq' || channelContract.extensions.has(context.platform)) &&
    context.isPrivate
  ) {
    if (operation === 'record_memory') {
      return privateNotes.append(context, args[0], args[1]);
    }
    if (operation === 'read_memory') {
      return identityContext.notes(context);
    }
  }

  if (context.platform === 'chat') {
    chatContract.principal(context);
    if (['record_memory', 'search_memory', 'read_memory'].includes(operation)) {
      return getChatRuntime().execute('memory', [{ args: [operation, ...args] }], context);
    }
    if (['search_history', 'search_chat'].includes(operation)) {
      return getChatRuntime().execute('search', [{ query: args[0] }], context);
    }
    if (operation === 'rewind') {
      return getChatRuntime().execute('rewind', [{ count: args[0] }], context);
    }
  }

  // --- SIT 校园电费、共享知识库与通用记忆/好感度查询 ---
  if (operation.startsWith('sit.')) {
    if (!shared.enabled('sit')) {
      throw Error('MODULE_DISABLED: sit');
    }
    return sitState.execute(operation.slice(4), args[0] || {}, context);
  }
  if (['record_memory', 'search_memory', 'read_memory'].includes(operation)) {
    return memoryOperations.executeMemoryOperation(operation, args, context);
  }
  if (['write_knowledge', 'append_knowledge', 'read_knowledge'].includes(operation)) {
    return skills.handleKnowledgeTool(operation, args, {
      structured: context.knowledgeResultFormat === 'json',
    });
  }
  if (operation === 'rewind') {
    return workingMemory.rewindHistory(
      context.convKey,
      Math.min(100, Math.max(1, Number(args[0]) || 10))
    );
  }
  if (operation === 'resume_task') {
    return agentRuntime.resume(args[0], context.convKey);
  }
  if (['search_history', 'search_chat', 'search_member', 'who_is'].includes(operation)) {
    const query = String(args[0] || '');
    const limit = Math.min(50, Math.max(1, Number(args[1]) || 10));
    const memory = memoryVault.recallMemory(query);
    const profiles = peopleRecall
      .selectProfiles(query, affection.listProfiles(), limit)
      .map((p) => ({
        name: p.name,
        nickname: p.nickname,
        affection: p.affection,
        impression: p.impression,
      }));
    return JSON.stringify({
      memory,
      profiles,
      history: workingMemory.searchHistory(query, limit, context.convKey),
    });
  }
  if (operation === 'affection.lookup') {
    const name = String(args[0]).toLowerCase();
    return (
      affection
        .listProfiles()
        .find(
          (p) =>
            String(p.identities?.accountId) === String(args[1] || '') ||
            [p.name, ...(p.identities?.playerNames || [])].some(
              (n) => String(n).toLowerCase() === name
            )
        ) || null
    );
  }

  // --- 视觉、绘图、通用推理、小黑盒与表情包资产 ---
  if (operation === 'describe_image') {
    return getVision().describeImage(args[0], args[1], args[2] || {});
  }
  if (operation === 'draw_image') {
    const result = await getPainter().generateArtwork(args, context);
    const { imageBuffer, ...wire } = result;
    if (imageBuffer) {
      wire.media_sig = mediaSafety.signMedia(imageBuffer, getConfig().redis?.password);
    }
    return wire;
  }
  if (operation === 'cognition.complete') {
    const messages = Array.isArray(args[0])
      ? args[0]
      : [
          {
            role: 'user',
            content: promptGateway.render(args[0].template, args[0].values),
          },
        ];
    return getLlm().completeLlm(messages, 1, {
      purpose: 'gateway-cognition',
      timeout: 90000,
    });
  }
  if (operation === 'heybox.create') {
    if (!shared.enabled('heybox')) {
      throw Error('MODULE_DISABLED: heybox');
    }
    if (!['generatePostDraft', 'generateCommentDraft'].includes(args[0])) {
      throw Error('UNKNOWN_COGNITION_OPERATION');
    }
    return getHeyboxCreator()[args[0]](...args.slice(1));
  }
  if (operation === 'asset.emoji.list') {
    const list = await emojiMedia.list(args[0] || {});
    const recentEmojis = emojiEtiquette.recent(context);
    return {
      ...list,
      recentEmojis,
      emojis: list.emojis.map((emoji) => ({
        ...emoji,
        recentlyUsed: recentEmojis.includes(emoji.name),
      })),
    };
  }
  if (operation === 'asset.emoji') {
    const { name, bytes } = await emojiMedia.asset(args[0]);
    emojiEtiquette.prepared(context, name);
    return {
      static_emoji: name,
      image_base64: bytes.toString('base64'),
      media_sig: mediaSafety.signMedia(bytes, getConfig().redis?.password),
    };
  }

  throw Error('UNKNOWN_BRAIN_OPERATION');
}

// ============================================================================
// 二、Redis RPC 服务挂载入口
// ============================================================================

function init(bus) {
  shared.serveRpc({
    bus,
    requestChannel: shared.channel('brain:request'),
    responseChannel: shared.channel('brain:response'),
    execute,
    storage: path.resolve(__dirname, '../../.state-requests'),
    isWrite: (op) =>
      WRITE_OPS.has(op) || (op.startsWith('sit.') && !['sit.list', 'sit.snapshot'].includes(op)),
    ...shared.config().rpc,
  });
}

module.exports = { init, execute };
