'use strict';

/**
 * 多渠道对话运行时 (Telegram / 通用注册频道)
 * 负责：入站消息持久化与防抖合并、并发轮次打断（TURN_SUPERSEDED）、
 * 对话意图规划、工具循环执行、气泡拆分投递以及记忆/思绪观察沉淀。
 */

// 1. Node 内置模块
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

// 2. 共享契约与工具注册表
const shared = require('../shared.cjs');
const contract = require(shared.ROOT + '/channel-contract.cjs');
const chatContract = require(shared.ROOT + '/chat-contract.cjs');
const toolRegistry = require(shared.ROOT + '/tool-registry.json');
const { createDurableLink } = require(shared.ROOT + '/durable-link.cjs');

// 3. 核心调度、记忆、提示词与生理模块
const { log } = require('../utils/logger');
const turnContext = require('../core/agent/turn-context.cjs');
const heartbeat = require('../core/heartbeat/index.cjs');
const templates = require('../core/prompt/templates.cjs');
const eventRuntime = require('../core/agent/event-runtime.cjs');
const contextProvider = require('../core/memory/context-provider.cjs');
const conversationPolicy = require('../core/agent/conversation-policy.cjs');
const continuity = require('../core/memory/continuity.cjs');
const taskState = require('../chat/task-state.cjs');
const artifactProgress = require('../core/agent/artifact-progress.cjs');
const readingProgress = require('../core/agent/reading-progress.cjs');
const turnRunner = require('../core/agent/turn-runner.cjs');
const emojiExpression = require('../core/agent/emoji-expression.cjs');
const sanitizer = require('../core/pipeline/sanitizer');
const experienceEvidence = require('../core/memory/experience-evidence.cjs');
const shortReply = require('../core/pipeline/short-reply');
const toolContract = require('../core/agent/tool-contract.cjs');
const thoughtObserver = require('../core/memory/thought-observer.cjs');
const memoryConsolidation = require('../core/memory/consolidation.cjs');
const conversationTime = require('../core/agent/conversation-time.cjs');
const memoryVault = require('../core/memory/memory-vault');
const skills = require('../core/skills');
const affectionRecognition = require('../core/affection/recognition.cjs');
const agentRuntime = require('../core/agent/runtime.cjs');

// 4. 延迟加载模块（避免离线单测在 require 本文件时触发全局模型配置初始化）
const getGateway = () => require('../core/agent/gateway.cjs');
const getLlm = () => require('../client/llm');
const getPrompt = () => require('../core/prompt');

// ============================================================================
// 一、渠道收件箱与防抖调度器（SQLite 持久化 + 轮次打断）
// ============================================================================

function create({
  file,
  bus,
  recognize = () => null,
  run = runConversation,
  enabled = (c) => shared.enabled(c.platform) && shared.enabled('brain'),
  logger = () => {},
  quietMs = 800,
}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS channel_messages (
      scope TEXT,
      id TEXT,
      event_id TEXT,
      context TEXT,
      role TEXT,
      text TEXT,
      files TEXT,
      created INTEGER,
      status TEXT,
      PRIMARY KEY(scope, id)
    );
    UPDATE channel_messages SET status='unknown' WHERE status='running';
  `);

  const timers = new Map();
  const active = new Map();
  let closed = false;

  function recent(c) {
    return db
      .prepare(
        'SELECT * FROM channel_messages WHERE scope=? ORDER BY created DESC,rowid DESC LIMIT 60'
      )
      .all(contract.key(c))
      .reverse()
      .map((r) => ({ ...r, files: JSON.parse(r.files) }));
  }

  function append(c, text, id, files = []) {
    db.prepare(
      "INSERT OR IGNORE INTO channel_messages VALUES(?,?,?,?,'assistant',?,?,?,'done')"
    ).run(contract.key(c), id, id, JSON.stringify(c), text, JSON.stringify(files), Date.now());
  }

  function delivered(c, { id, text, at = Date.now() }) {
    contract.validate(c);
    if (!enabled(c)) {
      throw Error('MODULE_DISABLED');
    }
    if (
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(String(id)) ||
      typeof text !== 'string' ||
      !text ||
      text.length > chatContract.CHAT.maxText ||
      !Number.isSafeInteger(at) ||
      at <= 0 ||
      at > Date.now()
    ) {
      throw Error('CHANNEL_DELIVERY_INVALID');
    }
    const key = contract.key(c);
    const old = db
      .prepare('SELECT role,text FROM channel_messages WHERE scope=? AND id=?')
      .get(key, id);
    if (old && (old.role !== 'assistant' || old.text !== text)) {
      throw Error('CHANNEL_DELIVERY_CONFLICT');
    }
    if (!old) {
      db.prepare("INSERT INTO channel_messages VALUES(?,?,?,?,'assistant',?,'[]',?,'done')").run(
        key,
        id,
        id,
        JSON.stringify(c),
        text,
        at
      );
    }
    return { ok: true, duplicate: !!old };
  }

  function schedule(c) {
    if (closed) {
      return;
    }
    const key = contract.key(c);
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        void flush(c);
      }, quietMs)
    );
  }

  async function flush(c) {
    const key = contract.key(c);
    if (active.has(key) || !enabled(c) || closed) {
      return;
    }
    if (active.size >= 2) {
      schedule(c);
      return;
    }
    const rows = db
      .prepare(
        "SELECT * FROM channel_messages WHERE scope=? AND status='queued' ORDER BY created,rowid LIMIT 32"
      )
      .all(key)
      .map((r) => ({ ...r, files: JSON.parse(r.files) }));
    if (!rows.length) {
      return;
    }

    c = JSON.parse(rows.at(-1).context);
    const state = { superseded: false, committed: false };
    active.set(key, state);

    for (const row of rows) {
      db.prepare("UPDATE channel_messages SET status='running' WHERE scope=? AND id=?").run(
        key,
        row.id
      );
    }

    try {
      await run(
        c,
        rows,
        recent(c).filter((r) => !rows.some((x) => x.id === r.id)),
        {
          append,
          recognize,
          fresh() {
            if (!enabled(c)) {
              throw Error('MODULE_DISABLED');
            }
            if (state.superseded && !state.committed) {
              throw Error('TURN_SUPERSEDED');
            }
          },
          commit() {
            state.committed = true;
          },
        }
      );
      for (const row of rows) {
        db.prepare(
          "UPDATE channel_messages SET status='done' WHERE scope=? AND id=? AND event_id=?"
        ).run(key, row.id, row.event_id);
      }
    } catch (e) {
      const status =
        e.message === 'TURN_SUPERSEDED'
          ? 'queued'
          : /UNKNOWN/.test(e.message)
            ? 'unknown'
            : 'failed';
      for (const row of rows) {
        db.prepare(
          'UPDATE channel_messages SET status=? WHERE scope=? AND id=? AND event_id=?'
        ).run(status, key, row.id, row.event_id);
      }
      logger('[CHANNEL] ' + c.platform + ' ' + e.message);
    } finally {
      active.delete(key);
      if (recent(c).some((r) => r.status === 'queued')) {
        schedule(c);
      }
    }
  }

  function accept({ context: c, message: m }) {
    contract.validate(c);
    if (!enabled(c)) {
      return { retry: true };
    }
    c = { ...c, convKey: contract.key(c) };
    const key = contract.key(c);

    // 同一媒体组（多图连发）继承显式触发标记
    if (
      m.mediaGroupId &&
      db
        .prepare(
          "SELECT context FROM channel_messages WHERE scope=? AND status IN ('queued','running')"
        )
        .all(key)
        .some((r) => JSON.parse(r.context).mediaGroupId === m.mediaGroupId)
    ) {
      m = { ...m, explicit: true };
    }

    const old = db
      .prepare('SELECT event_id FROM channel_messages WHERE scope=? AND id=?')
      .get(key, m.id);
    if (old?.event_id === m.eventId) {
      return { status: 'done' };
    }

    db.prepare(
      "INSERT INTO channel_messages VALUES(?,?,?,?,'user',?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET event_id=excluded.event_id,context=excluded.context,text=excluded.text,files=excluded.files,status=excluded.status"
    ).run(
      key,
      m.id,
      m.eventId,
      JSON.stringify({
        ...c,
        missingAttachments: m.missingAttachments || [],
        mediaGroupId: m.mediaGroupId || null,
        explicit: m.explicit === true,
      }),
      m.text,
      JSON.stringify(m.files || []),
      m.at,
      m.explicit ? 'queued' : 'observed'
    );

    const running = active.get(key);
    if (running && !running.committed) {
      running.superseded = true;
    }

    if (m.explicit || (!c.isPrivate && agentRuntime.policy().enabled)) {
      if (!m.explicit) {
        db.prepare("UPDATE channel_messages SET status='queued' WHERE scope=? AND id=?").run(
          key,
          m.id
        );
      }
      schedule(c);
    }
    return { status: 'done', persisted: true };
  }

  const link = bus
    ? createDurableLink({
        file: path.join(path.dirname(file), 'channels-inbox.sqlite'),
        bus,
        channel: shared.channel('agent:channels:inbound'),
        consume: accept,
        enabled: () => shared.enabled('brain'),
        logger,
      })
    : null;

  for (const row of db
    .prepare("SELECT DISTINCT context FROM channel_messages WHERE status='queued'")
    .all()) {
    schedule(JSON.parse(row.context));
  }

  return {
    accept,
    recent,
    append,
    delivered,
    flush,
    db,
    close() {
      closed = true;
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      link?.close();
      db.close();
    },
  };
}

// ============================================================================
// 二、单轮对话执行主干（规划 -> 社交识别 -> 模型推理/工具执行 -> 投递 -> 记忆沉淀）
// ============================================================================

async function runConversation(c, batch, history, hooks) {
  const leave = heartbeat.enter();
  try {
    return await turnContext.run(async () => {
      const gateway = getGateway();
      const llm = getLlm();
      const events = eventRuntime.live();
      const event = events.enqueue({
        source: 'channel-conversation',
        sourceId: JSON.stringify([c.convKey, batch.map((r) => r.event_id)]),
        type: 'message',
        context: c,
        payload: { messageIds: batch.map((r) => r.id) },
      });
      if (!events.transition(event.id, 'pending', 'deciding')) {
        return;
      }

      const journal = events.journal(event.id);
      const input = batch.map((r) => r.text).join('\n');
      c = {
        ...c,
        userMessage: input,
        attachments: batch.flatMap((r) => r.files),
        currentAttachments: batch.flatMap((r) => r.files),
      };

      const names = capabilities(c);
      const memory = contextProvider.read(c);
      const facts = turnContext.create({
        context: c,
        input: batch.map((r) => ({ id: r.id, at: r.created, text: r.text })),
        history,
        ...memory,
        capabilities: names,
        receivedAt: batch[0].created,
        previousAt: history.at(-1)?.created,
      });
      turnContext.bind(facts);

      try {
        // 1) 意图与群聊参与度规划
        const plan = await conversationPolicy.plan(
          {
            input,
            history: history.map((r) => ({ role: r.role, content: historyText(r, c) })),
            temporalContext: facts.snapshot().time,
            attachments: c.attachments,
            participation: !c.isPrivate
              ? {
                  platform: c.platform,
                  audience: continuity.audience(c),
                  explicit: batch.some((r) => JSON.parse(r.context).explicit === true),
                  speakers: batch.map((r) => {
                    const speaker = JSON.parse(r.context);
                    return { id: speaker.userId, name: speaker.nickname };
                  }),
                }
              : null,
          },
          (m) =>
            llm.completeLlmResult(m, 0, {
              purpose: 'conversation-policy',
              thinking: false,
              maxTokens: 1000,
            })
        );
        facts.task({ goal: plan?.goal || input, mode: plan?.mode, status: 'running' });

        if (!c.isPrivate && plan?.shouldReply === false) {
          events.transition(event.id, 'deciding', 'skipped', {
            reason: 'group-participation',
            detail: plan.participationReason || '',
          });
          return;
        }
        if (heartbeat.assess(plan, event.id, input)) {
          events.transition(event.id, 'deciding', 'skipped', { reason: 'dormancy-casual-chat' });
          return;
        }

        // 2) 社交关系识别与提示词构建
        const socialRecognition = await hooks.recognize(
          c,
          batch
            .filter((row) => JSON.parse(row.context).userId === c.userId)
            .map((row) => row.text)
            .join('\n')
        );
        hooks.fresh();

        const messages = buildMessages(c, {
          socialRecognition,
          input,
          history,
          names,
          facts,
          plan,
        });

        // 3) 执行主推理与工具调用循环
        const budget = taskState.createTurnBudget();
        const artifacts = artifactProgress.create(input, plan);
        const reading = readingProgress.createReadingProgress();
        const replies = [];

        const result = await turnRunner.runTurn({
          messages,
          budget,
          journal,
          toolNames: names,
          toolHelp: gateway.help(),
          fresh: hooks.fresh,
          taskMode: plan?.mode === 'task',
          selectEmoji: emojiExpression.createSelection({
            complete: (m) =>
              llm.completeLlmResult(m, 0, {
                purpose: 'emoji-expression',
                totalTimeoutMs: 12000,
                maxTokens: 160,
                thinking: false,
              }),
            context: c,
            plan,
            evidence: () => journal.evidence(),
          }),
          generate: (m, options) =>
            llm.completeLlmResult(m, 1, {
              ...options,
              purpose: 'channel-conversation',
              agentTools: true,
            }),
          execute: (call) => {
            if (!toolRegistry[call.name]?.readOnly) {
              hooks.commit();
            }
            return gateway.call(call.name, call.args, c, { id: call.id });
          },
          ensureArtifact: ({ phase }) =>
            phase === 'reading'
              ? plan?.readingAll
                ? reading.instruction()
                : null
              : artifacts.instruction(),
          permits: (call) => names.includes(call.name) && conversationPolicy.permits(plan, call.name),
          clean: (text) => sanitizer.cleanOutgoingMessage(text),
          record(call, value, receipt) {
            artifacts.record(call, value);
            reading.record(call, value);
            if (call.name === 'send_message' && receipt.status === 'confirmed') {
              const text = String(call.args.length === 1 ? call.args[0] : call.args[2]);
              replies.push(text);
              hooks.append(c, text, call.id);
            }
            if (
              ['draw_image', 'send_file'].includes(call.name) &&
              receipt.status === 'confirmed' &&
              value?.status === 'sent' &&
              value.file
            ) {
              hooks.append(
                c,
                JSON.stringify(
                  experienceEvidence.facts([
                    { name: call.name, status: receipt.status, result: value },
                  ])[0]
                ),
                call.id,
                [value.file]
              );
            }
          },
        });

        // 4) 拆分短气泡并逐条投递到 Gateway
        const single = shortReply.preferSingleReply([{ message: input }]);
        for (const text of result.parts) {
          for (const part of single ? [text] : shortReply.splitShortBubbles(text)) {
            hooks.fresh();
            hooks.commit();
            const call = toolContract.create('send_message', [part]);
            journal.reserve(call);
            let value;
            try {
              value = await gateway.call(call.name, call.args, c, { id: call.id });
              journal.record(call, value);
            } catch (e) {
              journal.interrupted(call);
              throw e;
            }
            if (value?.ok !== true) {
              throw Error(
                value?.status === 'unknown' ? 'CHANNEL_DELIVERY_UNKNOWN' : 'CHANNEL_DELIVERY_FAILED'
              );
            }
            hooks.append(c, part, call.id);
          }
        }

        // 5) 标记完成并写入最近思绪与长期记忆沉淀
        events.transition(event.id, 'deciding', 'done');
        const reply = [...replies, ...result.parts];
        const evidence = journal.evidence();
        void thoughtObserver.observe(
          {
            id: event.id,
            at: event.created,
            channel: c.platform,
            status: 'completed',
            user: c.nickname,
            request: input.slice(0, 1600),
            reply: reply.map((t) => t.slice(0, 1600)).slice(-8),
            evidence,
          },
          c
        );
        memoryConsolidation.observe(
          event.id,
          {
            request: input,
            reply,
            evidence,
            conversation: history,
            attachments: c.attachments,
            publication: 'confirmed',
          },
          c
        );
      } catch (e) {
        events.transition(
          event.id,
          'deciding',
          journal.receipts().some((r) => !r.read_only && ['reserved', 'unknown'].includes(r.status))
            ? 'unknown'
            : 'failed',
          { code: e.message }
        );
        throw e;
      }
    });
  } finally {
    leave();
  }
}

// ============================================================================
// 三、上下文拼装与渠道权限过滤辅助函数
// ============================================================================

function historyText(row, c) {
  return conversationTime.stamp(
    (row.role === 'user' && !c.isPrivate
      ? '[' + JSON.parse(row.context || '{}').nickname + '] '
      : '') +
      row.text +
      (row.files?.length
        ? '\n' +
          JSON.stringify({
            files: row.files.map((f) => ({ id: f.id, name: f.name, mime: f.mime })),
          })
        : ''),
    row.created
  );
}

function capabilities(c) {
  return getGateway()
    .names()
    .filter((name) => {
      const spec = toolRegistry[name];
      return (
        (!spec.ownerOnly || contract.isOwner(c, shared.config())) &&
        (!['write_knowledge', 'append_knowledge'].includes(name) ||
          contract.isOwner(c, shared.config())) &&
        (!['qq', 'profile'].includes(spec.handler) || ['send_message', 'send_emoji'].includes(name)) &&
        (spec.module !== 'telegram' || c.platform === 'telegram')
      );
    });
}

function buildMessages(
  c,
  { socialRecognition, input, history = [], names = capabilities(c), facts, plan = null }
) {
  const system = getPrompt().renderSystemPrompt({
    socialRecognition,
    recollectionsInHistory: true,
    conversationContext: c,
    conversationPlan: plan,
    nickname: c.nickname,
    speakers: c.nickname,
    currentChannelDesc: c.platform + ' ' + (c.isPrivate ? '私聊' : '群聊'),
    temporalContext: facts?.snapshot().time,
    consolidatedDialogue: input,
    memContext: memoryVault.recallMemory(input),
  });
  const attachments = c.attachments || [];
  const missingAttachments = c.missingAttachments || [];
  const recalledSkills = skills.recallSkills(input, { discoveryOnly: true });
  const userContent =
    !attachments.length && !missingAttachments.length && !recalledSkills
      ? input
      : input +
        '\n' +
        JSON.stringify({
          ...(attachments.length ? { attachments } : {}),
          ...(missingAttachments.length ? { missingAttachments } : {}),
          ...(recalledSkills ? { skills: recalledSkills } : {}),
        });

  return [
    {
      role: 'system',
      content: templates.render('channels/request-system.txt', {
        system,
        tools: toolContract.catalog(names),
      }),
    },
    ...continuity.withHistory(
      history
        .filter((r) => ['user', 'assistant'].includes(r.role))
        .slice(-30)
        .map((r) => ({ role: r.role, content: historyText(r, c) })),
      socialRecognition?.memories
    ),
    { role: 'user', content: userContent },
  ];
}

// ============================================================================
// 四、服务单例启动入口
// ============================================================================

let instance;

function start(bus) {
  return (instance ||= create({
    file: path.resolve(__dirname, '../../data/chat.sqlite'),
    bus,
    recognize: affectionRecognition.prepare,
    logger: log,
  }));
}

module.exports = { create, start, buildMessages, capabilities };
