'use strict';

/**
 * 自主心跳任务执行器 (Heartbeat Task Runner)
 * 负责执行 LifeHeartbeat / PhysiologyHeartbeat / TimeHeartbeat：
 * 结合最近跨平台活动与静默时段策略，决定是否主动发言、查阅信息或调整睡眠状态。
 */

// 1. 共享契约与工具注册表
const shared = require('../../shared.cjs');
const toolRegistry = require(shared.ROOT + '/tool-registry.json');
const channelContract = require(shared.ROOT + '/channel-contract.cjs');
const messageParts = require(shared.ROOT + '/message-parts.cjs');

// 2. 核心心跳、对话上下文、记忆与推理模块
const life = require('./index.cjs');
const scope = require('../agent/turn-context.cjs');
const contextProvider = require('../memory/context-provider.cjs');
const workingMemory = require('../memory/working-memory');
const memoryVault = require('../memory/memory-vault');
const memoryConsolidation = require('../memory/consolidation.cjs');
const thoughtObserver = require('../memory/thought-observer.cjs');
const templates = require('../prompt/templates.cjs');
const taskState = require('../../chat/task-state.cjs');
const turnRunner = require('../agent/turn-runner.cjs');
const shortReply = require('../pipeline/short-reply');
const sanitizer = require('../pipeline/sanitizer');
const conversationTime = require('../agent/conversation-time.cjs');
const toolContract = require('../agent/tool-contract.cjs');
const skills = require('../skills');

// 3. 延迟加载模块（避免循环依赖或离线单测加载时触发全局模型配置初始化）
const getGateway = () => require('../agent/gateway.cjs');
const getLlm = () => require('../../client/llm');
const getPrompt = () => require('../prompt');
const getChannelsRuntime = () => require('../../channels/runtime.cjs');
const getChatRuntime = () => require('../../chat/runtime.cjs');

// 允许在自主浏览（Life/Time Heartbeat）时计入“已体验行为”的只读工具集合
const AUTONOMOUS_READ_TOOLS = new Set([
  'bili_feed',
  'bili_search',
  'bili_get_video',
  'bili_get_subtitles',
  'bili_get_dynamic',
  'bili_get_user',
  'bili_watch_video',
  'bili_video_evidence',
  'bili_download_video',
  'video_probe',
  'video_frames',
  'audio_transcribe',
  'describe_image',
  'web_search',
  'search_web',
  'web_fetch',
]);

// ============================================================================
// 一、心跳任务主执行入口
// ============================================================================

async function run(event) {
  return scope.run(async () => {
    const c = {
      ...event.context,
      isPrivate: event.context.platform === 'chat' || event.context.isPrivate,
      source: 'heartbeat',
      userMessage: event.payload.task,
    };
    if (!shared.enabled(c.platform === 'mc' ? 'freecore' : c.platform)) {
      throw Error('MODULE_DISABLED');
    }

    const gateway = getGateway();
    const llm = getLlm();
    const names = (
      ['telegram', 'bilibili'].includes(c.platform)
        ? getChannelsRuntime().capabilities(c)
        : gateway.names()
    ).filter(
      (n) =>
        (c.platform !== 'chat' ||
          toolRegistry[n]?.handler !== 'qq' ||
          ['send_message', 'send_emoji'].includes(n)) &&
        (c.platform === 'telegram' ||
          toolRegistry[n]?.module !== 'telegram' ||
          n === 'telegram_status')
    );

    const history = ['telegram', 'bilibili'].includes(c.platform)
      ? getChannelsRuntime()
          .start()
          .recent(c)
          .map((m) => ({ role: m.role, content: m.text, created: m.created }))
      : c.platform === 'chat'
        ? getChatRuntime()
            .start()
            .store.recent(c)
            .map((m) => ({ role: m.role, content: m.text, created: m.created }))
        : workingMemory.getHistory(c.convKey);

    const memory = contextProvider.read(c);
    const now = Date.now();
    const db = life.live().db;
    const summary = activitySummary({ db, context: c, history, memory, event, now });
    const effectiveNames = summary.policy.proactiveAllowed
      ? names
      : names.filter((n) => n !== 'send_message' && n !== 'send_channel_message');

    const facts = scope.create({
      context: c,
      history,
      ...memory,
      input: [{ id: event.id, at: event.due }],
      capabilities: effectiveNames,
      receivedAt: event.due,
    });
    scope.bind(facts);
    facts.task({ goal: event.payload.task, mode: 'task', status: 'running' });

    const messages = buildMessages({
      event,
      context: c,
      history,
      facts,
      memory,
      names: effectiveNames,
      now,
      summary,
    });

    const previous = event.journal.evidence();
    if (previous.length) {
      messages.push({
        role: 'user',
        content: templates.render('heartbeat/resume-label.txt') + JSON.stringify(previous),
      });
    }

    const budget = taskState.createTurnBudget();
    const needsDecision = () =>
      event.payload.kind === 'PhysiologyHeartbeat' &&
      !(life.live().state.snapshot().lastDecision?.at >= event.created);
    const fresh = () => {
      if (life.busy()) {
        throw Error('HEARTBEAT_YIELDED_TO_CONVERSATION');
      }
    };

    const result = await turnRunner.runTurn({
      messages,
      budget,
      fresh,
      implicitSpeech: false,
      journal: event.journal,
      toolNames: effectiveNames,
      toolHelp: gateway.help(),
      generate: (m, opts) =>
        llm.completeLlmResult(m, 1, {
          ...opts,
          purpose: 'heartbeat',
          agentTools: true,
          timeout: 90000,
        }),
      execute: (call) => gateway.call(call.name, call.args, c, { id: call.id }),
      ensureArtifact: ({ phase }) =>
        phase === 'final' && needsDecision()
          ? templates.render('heartbeat/state-decision-required.txt')
          : null,
      record: (call, value, receipt) => {
        if (
          ['telegram', 'bilibili'].includes(c.platform) &&
          call.name === 'send_message' &&
          receipt.status === 'confirmed'
        ) {
          const parts = shortReply.splitShortBubbles(String(call.args[0]));
          for (const [i, part] of (parts.length ? parts : [String(call.args[0])]).entries()) {
            getChannelsRuntime()
              .start()
              .append(c, part, i ? messageParts.partId(call.id, i) : call.id);
          }
        }
        if (
          c.platform === 'qq' &&
          call.name === 'send_message' &&
          receipt.status === 'confirmed' &&
          (call.args.length === 1 ||
            String(call.args[1]) === String(c.isPrivate ? c.userId : c.groupId))
        ) {
          workingMemory.appendHistory(
            c.convKey,
            null,
            String(call.args.length === 1 ? call.args[0] : call.args[2]),
            { kind: 'chat' }
          );
        }
      },
      clean: (text) => sanitizer.cleanOutgoingMessage(text),
      beforeGenerate() {
        messages[0].content = messages[0].content.replace(
          /\n<life-state>[\s\S]*?<\/life-state>/,
          '\n<life-state>' + life.contextText() + '</life-state>'
        );
      },
    });

    const summaryText = result.parts.join('\n').slice(0, 2000);
    return {
      kind: event.payload.kind,
      summary: summaryText,
      delivered: result.delivered,
      blocked: result.blocked === true || needsDecision(),
      receipts: event.journal.receipts().map(({ name, status }) => ({ name, status })),
    };
  });
}

// ============================================================================
// 二、跨平台活跃度统计与主动打扰冷却策略
// ============================================================================

function ownerRecentActivity(db, fallback = []) {
  try {
    const items = [];
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get()) {
      for (const r of db
        .prepare(
          "SELECT role,text,created at FROM messages WHERE role IN ('user','assistant') AND status='done' ORDER BY created DESC LIMIT 12"
        )
        .all()) {
        items.push({
          platform: 'chat',
          role: r.role,
          text: String(r.text || '').slice(0, 600),
          at: r.at,
        });
      }
    }
    if (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_messages'").get()
    ) {
      for (const r of db
        .prepare(
          "SELECT role,text,created at FROM channel_messages WHERE role IN ('user','assistant') AND status IN ('done','observed') ORDER BY created DESC LIMIT 12"
        )
        .all()) {
        items.push({
          platform: 'telegram',
          role: r.role,
          text: String(r.text || '').slice(0, 600),
          at: r.at,
        });
      }
    }
    if (items.length) {
      return items.sort((a, b) => a.at - b.at).slice(-12);
    }
  } catch {}
  return fallback.slice(-8);
}

function lastDeliveredAt(db, recent = []) {
  let ts = Math.max(
    0,
    ...(recent || [])
      .filter((r) => r.result?.delivered === true && Number.isFinite(r.created))
      .map((r) => r.created)
  );
  if (!ts) {
    ts = null;
  }
  try {
    const row = db
      ?.prepare?.(
        "SELECT created FROM agent_events WHERE source LIKE 'heartbeat-%' AND status='done' AND json_extract(result,'$.delivered')=1 ORDER BY created DESC LIMIT 1"
      )
      ?.get?.();
    if (Number.isFinite(row?.created) && (!ts || row.created > ts)) {
      ts = row.created;
    }
  } catch {}
  return Number.isFinite(ts) ? ts : null;
}

function proactivePolicy({
  kind,
  now,
  lastUserCreated,
  lastDeliveredCreated,
  time = conversationTime,
}) {
  const localNow = time.local(now);
  const hour = localNow ? Number(localNow.slice(11, 13)) : 12;
  const quietHours = hour >= 0 && hour < 8;
  const unansweredProactive = Boolean(
    lastDeliveredCreated && (!lastUserCreated || lastUserCreated < lastDeliveredCreated)
  );
  const userRecentMinutes = Number.isFinite(lastUserCreated)
    ? Math.max(0, (now - lastUserCreated) / 60000)
    : Infinity;
  const proactiveGapMinutes = Number.isFinite(lastDeliveredCreated)
    ? Math.max(0, (now - lastDeliveredCreated) / 60000)
    : Infinity;

  let proactiveBlockReason = null;
  if (kind === 'TimeHeartbeat') {
    proactiveBlockReason = null;
  } else if (quietHours && userRecentMinutes > 20) {
    proactiveBlockReason = 'quiet_hours';
  } else if (kind === 'LifeHeartbeat') {
    if (unansweredProactive) {
      proactiveBlockReason = 'unanswered_proactive';
    } else if (userRecentMinutes < 30) {
      proactiveBlockReason = 'recent_conversation';
    } else if (proactiveGapMinutes < 150) {
      proactiveBlockReason = 'proactive_cooldown';
    }
  }

  return {
    quietHours,
    unansweredProactive,
    proactiveAllowed: !proactiveBlockReason,
    proactiveBlockReason,
  };
}

function activitySummary({
  db,
  context: c,
  history = [],
  memory = {},
  event,
  now = Date.now(),
  time = conversationTime,
}) {
  const crossRecent =
    c.isOwner || c.role === 'owner'
      ? ownerRecentActivity(db, memory.timeline || [])
      : (memory.timeline || []).slice(-8);
  const mergedForLast = [
    ...history.map((m) => ({ role: m.role, created: m.created })),
    ...crossRecent
      .filter((m) => Number.isFinite(m.at))
      .map((m) => ({ role: m.role, created: m.at })),
  ].sort((a, b) => (a.created || 0) - (b.created || 0));
  const lastUser = [...mergedForLast]
    .reverse()
    .find((m) => m.role === 'user' && Number.isFinite(m.created));
  const lastAssistant = [...mergedForLast]
    .reverse()
    .find((m) => m.role === 'assistant' && Number.isFinite(m.created));
  const lastDeliveredCreated = lastDeliveredAt(db, event.recent || []);
  const policy = proactivePolicy({
    kind: event.payload?.kind,
    now,
    lastUserCreated: lastUser?.created,
    lastDeliveredCreated,
    time,
  });
  return { crossRecent, lastUser, lastAssistant, lastDeliveredCreated, policy };
}

// ============================================================================
// 三、提示词拼装与心跳完成后的记忆/思绪沉淀
// ============================================================================

function buildMessages({
  event,
  context: c,
  history,
  facts,
  memory,
  names,
  now = Date.now(),
  summary,
}) {
  const time = conversationTime;
  const system = getPrompt().renderSystemPrompt({
    conversationContext: c,
    nickname: c.username || c.nickname,
    speakers: c.username || c.nickname,
    currentChannelDesc: c.platform + ' ' + (c.isPrivate ? '私聊' : '群聊'),
    temporalContext: facts.snapshot().time,
    memContext: memoryVault.recallMemory(event.payload.task),
    consolidatedDialogue: event.payload.task,
  });

  const db = life.live().db;
  const { crossRecent, lastUser, lastAssistant, lastDeliveredCreated, policy } =
    summary || activitySummary({ db, context: c, history, memory, event, now, time });
  const ago = (ts) =>
    Number.isFinite(ts)
      ? { at: time.local(ts), minutesAgo: Math.max(0, Math.round((now - ts) / 60000)) }
      : null;

  return [
    {
      role: 'system',
      content: templates.render('heartbeat/task.txt', {
        system,
        tools: toolContract.catalog(names),
      }),
    },
    ...history
      .filter((m) => ['user', 'assistant'].includes(m.role))
      .slice(-30)
      .map((m) => ({
        role: m.role,
        content: time.stamp(String(m.content ?? m.text ?? ''), m.created),
      })),
    {
      role: 'user',
      content: JSON.stringify({
        kind: event.payload.kind,
        task: event.payload.task,
        bilibiliEnabled: names.some((n) => n.startsWith('bili_')),
        webSearchEnabled: names.includes('web_search') || names.includes('search_web'),
        lastUserMessageAt: ago(lastUser?.created),
        lastAssistantMessageAt: ago(lastAssistant?.created),
        lastProactiveAt: ago(lastDeliveredCreated),
        quietHours: policy.quietHours,
        unansweredProactive: policy.unansweredProactive,
        proactiveAllowed: policy.proactiveAllowed,
        proactiveBlockReason: policy.proactiveBlockReason,
        recentHeartbeats: event.recent,
        privateNotes: memory.notes,
        recentActivity: crossRecent,
        lastStateDecisionAt: life.live().state.snapshot().lastDecision?.at || null,
        skills: skills.recallSkills(event.payload.task, { discoveryOnly: true }),
        pendingTasks: db
          .prepare(
            "SELECT source,status,created FROM agent_events WHERE owner=? AND thread=? AND status IN ('pending','deciding') AND id<>? ORDER BY created DESC LIMIT 8"
          )
          .all(
            ['telegram', 'bilibili'].includes(c.platform)
              ? channelContract.owner(c)
              : String(c.accountId || c.userId),
            String(c.threadId || c.convKey),
            event.id
          ),
      }),
    },
  ];
}

function completed(event, result) {
  const c = {
    ...event.context,
    isPrivate: event.context.platform === 'chat' || event.context.isPrivate,
  };
  const rows = event.journal.evidence();
  const kind = event.payload?.kind;

  if (kind === 'PhysiologyHeartbeat' && !result?.delivered) {
    const beforeMode = event.payload?.lifeMode;
    const afterMode = life.live().state.snapshot().mode;
    const nonStateWrite = rows.some(
      (r) => !r.read_only && r.name !== 'heartbeat_state' && r.status === 'confirmed'
    );
    if (!nonStateWrite && beforeMode && beforeMode === afterMode) {
      return;
    }
  }

  const hasWrite = rows.some((r) => !r.read_only && r.status === 'confirmed');
  const hasSurf =
    ['LifeHeartbeat', 'TimeHeartbeat'].includes(kind) &&
    rows.some((r) => AUTONOMOUS_READ_TOOLS.has(r.name) && r.status === 'confirmed');
  if (!hasWrite && !hasSurf) {
    return;
  }

  const wroteThought = rows.some((r) => r.name === 'record_thought' && r.status === 'confirmed');
  const delivered = result?.delivered === true;
  const summaryText = String(result?.summary || '');
  const deliveryFields = delivered
    ? { delivered: true, reply: summaryText }
    : { delivered: false, reply: '', ...(summaryText ? { internalNote: summaryText } : {}) };
  const evidence = rows.map((r) => ({ tool: r.name, status: r.status, result: r.result }));

  memoryConsolidation.observe(
    event.id,
    { request: event.payload.task, ...deliveryFields, evidence, publication: 'heartbeat' },
    c
  );
  if (!wroteThought) {
    void thoughtObserver.observe(
      {
        id: event.id,
        at: event.created,
        channel: c.platform,
        status: 'completed',
        kind: event.payload.kind,
        request: event.payload.task,
        ...deliveryFields,
        evidence,
      },
      c
    );
  }
}

module.exports = { run, buildMessages, completed, proactivePolicy };
