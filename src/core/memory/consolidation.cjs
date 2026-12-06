'use strict';
const policy = require('../prompt/templates.cjs').catalog('memory-consolidation');
const evidenceInput = require('./consolidation-evidence.cjs');
const SOURCE = 'memory-consolidation';
const hash = (text) =>
  require('node:crypto')
    .createHash('sha256')
    .update(String(text || ''))
    .digest('hex');
const clip = (value, n = 16000) => {
  const s = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return s.length > n ? s.slice(0, n / 2) + '\n[中间内容省略]\n' + s.slice(-n / 2) : s;
};
function parse(result) {
  if (result?.status !== 'ok') {
    throw Error(result?.code || 'CONSOLIDATION_MODEL_UNAVAILABLE');
  }
  return JSON.parse(
    result.text
      .trim()
      .replace(/^```(?:json)?\s*/, '')
      .replace(/\s*```$/, '')
  );
}
function createConsolidator({
  events,
  complete,
  call,
  recall,
  catalog,
  snapshot,
  diary = null,
  persona = () => '',
  enabled = () => true,
  canWriteSkill = () => false,
  valid = () => true,
  safe = () => true,
  sanitize = (text) => text,
  logger = () => {},
}) {
  let busy = false;
  let timer;
  async function decide(messages) {
    const result = await complete(messages);
    try {
      return parse(result);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      // A syntax-only retry happens before writes; it never judges a delivered reply.
      try {
        return parse(
          await complete([
            ...messages,
            { role: 'assistant', content: result.text },
            { role: 'user', content: policy.formatInstruction },
          ])
        );
      } catch (retryError) {
        if (retryError instanceof SyntaxError) {
          throw Error('INVALID_CONSOLIDATION_JSON');
        }
        throw retryError;
      }
    }
  }
  async function process(event) {
    if (!events.transition(event.id, 'pending', 'deciding')) {
      return;
    }
    const c = event.context;
    const journal = events.journal(event.id);
    let writes = 0;
    let redactions = 0;
    const permitted = () => {
      if (!enabled(c) || !valid(event)) {
        throw Error('CONSOLIDATION_SOURCE_UNAVAILABLE');
      }
    };
    function privateEntry(entry) {
      if (entry == null) {
        return null;
      }
      if (
        typeof entry.title !== 'string' ||
        !entry.title.trim() ||
        entry.title.length > 120 ||
        typeof entry.content !== 'string' ||
        !entry.content.trim() ||
        entry.content.length > 6000
      ) {
        throw Error('INVALID_MEMORY');
      }
      const clean = (value) => {
        if (safe(value)) {
          return value;
        }
        redactions++;
        return sanitize(value)
          .split('\n')
          .filter((line) => line.trim() !== '[REDACTED_SENSITIVE_LINE]')
          .join('\n')
          .trim();
      };
      const cleaned = { title: clean(entry.title), content: clean(entry.content) };
      if (!cleaned.title || !cleaned.content) {
        return null;
      }
      if (!safe(cleaned.title) || !safe(cleaned.content)) {
        throw Error('CONSOLIDATION_CONTENT_REJECTED');
      }
      return cleaned;
    }
    async function write(name, args) {
      permitted();
      if (!args.every((v) => typeof v === 'string' && safe(v))) {
        throw Error('CONSOLIDATION_CONTENT_REJECTED');
      }
      const tool = require('../agent/tool-contract.cjs').create(name, args);
      journal.reserve(tool);
      let value;
      try {
        value = await call(name, args, { ...c, knowledgeResultFormat: 'json' }, { id: tool.id });
      } catch (error) {
        journal.interrupted(tool);
        throw error;
      }
      const receipt = journal.record(tool, value);
      if (receipt.status !== 'confirmed') {
        throw Error(
          receipt.status === 'failed' ? 'CONSOLIDATION_WRITE_FAILED' : 'CONSOLIDATION_WRITE_UNKNOWN'
        );
      }
      writes++;
    }
    try {
      permitted();
      // An interrupted write is not permission to start it again with a new ID.
      if (journal.receipts().some((r) => !r.read_only)) {
        events.transition(event.id, 'deciding', 'unknown', {
          code: 'CONSOLIDATION_PREVIOUS_WRITE',
        });
        return;
      }
      const source = events.get(event.source_id);
      const fromJournal =
        event.payload.evidenceSource || typeof event.payload.evidence === 'string';
      if (
        fromJournal &&
        (!source || source.owner !== event.owner || source.thread !== event.thread)
      ) {
        throw Error('CONSOLIDATION_SOURCE_UNAVAILABLE');
      }
      const evidence = fromJournal
        ? events.journal(source.id).evidence()
        : event.payload.evidence || [];
      const chunks = evidenceInput.batches(Array.isArray(evidence) ? evidence : []);
      const localTime = require('../agent/conversation-time.cjs').local(event.created);
      const skillAllowed = canWriteSkill(c);
      const input = {
        ...event.payload,
        evidence: undefined,
        at: new Date(event.created).toISOString(),
        ...(localTime ? { localTime, timeZone: 'Asia/Shanghai' } : {}),
        privacy: event.privacy,
        canWriteSkill: skillAllowed,
        existingMemory: await recall(c, event.payload.request),
        skills: skillAllowed ? catalog() : [],
      };
      const memoryValues = { 'doc-persona-style.md': persona() };
      const memoryInstruction = require('../prompt/templates.cjs').render(
        'memory/write.txt',
        memoryValues
      );
      let proposal;
      if (chunks.length === 1) {
        proposal = await decide([
          { role: 'system', content: memoryInstruction },
          { role: 'user', content: JSON.stringify({ ...input, evidence: chunks[0] }) },
        ]);
      } else {
        const extracts = [];
        for (let i = 0; i < chunks.length; i++) {
          permitted();
          extracts.push(
            await decide([
              { role: 'system', content: policy.batchInstruction },
              {
                role: 'user',
                content: JSON.stringify({
                  ...input,
                  part: i + 1,
                  parts: chunks.length,
                  evidence: chunks[i],
                }),
              },
            ])
          );
        }
        permitted();
        proposal = await decide([
          {
            role: 'system',
            content: require('../prompt/templates.cjs').render('memory/merge.txt', memoryValues),
          },
          { role: 'user', content: JSON.stringify({ ...input, extracts }) },
        ]);
      }
      if (!proposal || !Object.hasOwn(proposal, 'memory') || !Object.hasOwn(proposal, 'skill')) {
        throw Error('INVALID_CONSOLIDATION_RESULT');
      }
      const memory = privateEntry(proposal.memory);
      if (proposal.diary != null && diary && event.privacy === 'private') {
        permitted();
        const entry = privateEntry(proposal.diary);
        if (entry) {
          await diary(event, entry);
          writes++;
        }
      }
      if (memory !== null) {
        if (
          typeof memory.title !== 'string' ||
          !memory.title.trim() ||
          memory.title.length > 120 ||
          typeof memory.content !== 'string' ||
          !memory.content.trim() ||
          memory.content.length > 6000
        ) {
          throw Error('INVALID_MEMORY');
        }
        await write('record_memory', [memory.title, memory.content]);
      }
      const skill = proposal.skill;
      if (skill !== null) {
        if (!skillAllowed) {
          throw Error('CONSOLIDATION_SKILL_NOT_ALLOWED');
        }
        if (
          typeof skill.fileName !== 'string' ||
          !skill.fileName.trim() ||
          skill.fileName.length > 120 ||
          /[\\/]/.test(skill.fileName) ||
          skill.fileName.includes('..') ||
          typeof skill.content !== 'string' ||
          !skill.content.trim() ||
          skill.content.length > 10000
        ) {
          throw Error('INVALID_SKILL');
        }
        const before = snapshot(skill.fileName); // Reject protected files and read the whole ordinary document.
        const refined = await decide([
          { role: 'system', content: policy.skillInstruction },
          {
            role: 'user',
            content: JSON.stringify({
              at: input.at,
              request: event.payload.request,
              evidence: chunks,
              proposal: skill,
              existing: before,
            }),
          },
        ]);
        if (!Object.hasOwn(refined, 'content')) {
          throw Error('INVALID_SKILL_RESULT');
        }
        if (refined.content !== null) {
          if (
            typeof refined.content !== 'string' ||
            !refined.content.trim() ||
            refined.content.length > 10000
          ) {
            throw Error('INVALID_SKILL_RESULT');
          }
          if (snapshot(skill.fileName) !== before) {
            throw Error('CONSOLIDATION_SKILL_CHANGED');
          }
          await write('append_knowledge', [skill.fileName, refined.content]);
        }
      }
      events.transition(event.id, 'deciding', 'done', {
        decision: writes ? 'record' : 'skip',
        writes,
        redactions,
        reason: String(proposal.reason || '').slice(0, 240),
      });
      logger(
        '[MEMORY-CONSOLIDATION] ' +
          JSON.stringify({ event: event.id, decision: writes ? 'record' : 'skip', writes })
      );
    } catch (error) {
      const unknown = journal
        .receipts()
        .some((r) => !r.read_only && ['reserved', 'unknown', 'unconfirmed'].includes(r.status));
      const code =
        String(error.code || error.message)
          .replace(/[^A-Z_0-9]/g, '')
          .slice(0, 90) || 'CONSOLIDATION_FAILED';
      events.transition(event.id, 'deciding', unknown ? 'unknown' : 'failed', { code, writes });
      logger('[MEMORY-CONSOLIDATION] ' + JSON.stringify({ event: event.id, code, writes }));
    }
  }
  async function tick() {
    if (busy) {
      return;
    }
    busy = true;
    try {
      for (const event of events.due(SOURCE, 4)) {
        await process(event);
      }
    } catch (error) {
      logger('[MEMORY-CONSOLIDATION] queue unavailable ' + String(error.code || error.name));
    } finally {
      busy = false;
    }
  }
  function enqueue(sourceId, event, context) {
    if (!enabled(context)) {
      return null;
    }
    const source = events.get(sourceId);
    const evidence = source ? { evidenceSource: sourceId } : { evidence: event.evidence || [] };
    const payload = {
      requestHash: hash(event.request),
      request: String(event.request || ''),
      reply: clip(event.reply, 10000),
      ...(typeof event.delivered === 'boolean' ? { delivered: event.delivered } : {}),
      ...(event.internalNote ? { internalNote: clip(event.internalNote, 4000) } : {}),
      ...evidence,
      conversation: evidenceInput.context(event.conversation),
      attachments: (event.attachments || []).map((f) => ({ id: f.id, name: f.name, mime: f.mime })),
      messageIds: event.messageIds || [],
      publication: event.publication || 'completed',
    };
    const row = events.enqueue({
      source: SOURCE,
      sourceId,
      type: 'task-completed',
      context,
      payload,
    });
    void tick();
    return row;
  }
  return {
    enqueue,
    tick,
    start() {
      events.recover(SOURCE);
      void tick();
      timer = setInterval(() => void tick(), 10000);
      timer.unref?.();
    },
    close() {
      clearInterval(timer);
    },
  };
}
let instance;
function start() {
  if (instance) {
    return instance;
  }
  const shared = require('../../shared.cjs');
  const skills = require('../skills');
  const { DatabaseSync } = require('node:sqlite');
  const diaryDb = new DatabaseSync(
    require('node:path').resolve(__dirname, '../../../data/chat.sqlite')
  );
  diaryDb.exec('PRAGMA busy_timeout=5000');
  const diary = require('./private-diary.cjs').createDiary(diaryDb);
  diary.rebuild();
  const enabled = (c) =>
    policy.enabled &&
    shared.enabled('brain') &&
    shared.enabled(c.platform === 'mc' ? 'freecore' : c.platform);
  instance = createConsolidator({
    events: require('../agent/event-runtime.cjs').live(),
    enabled,
    complete: (messages) =>
      require('../../client/llm').completeLlmResult(messages, 1, {
        purpose: 'memory-consolidation',
        totalTimeoutMs: policy.timeoutMs,
        maxTokens: policy.maxTokens,
        thinking: false,
        temperature: 0.2,
      }),
    call: (...args) => require('../agent/gateway.cjs').call(...args),
    recall: (c, q) => ({
      privateNotes: c.isPrivate ? require('./identity-context.cjs').notes(c) : '',
      recentDiary: diary.recent(c),
      sharedMemory: require('./memory-vault').recallMemory(q, { limit: 3, snippetChars: 1200 }),
    }),
    catalog: () => skills.knowledgeCatalog().filter((e) => !skills.isProtected(e.file)),
    snapshot: skills.knowledgeSnapshot,
    diary: diary.append,
    persona: () => require('../affection/warning-reply').readPersonaStyle(),
    canWriteSkill: (c) =>
      require(shared.ROOT + '/channel-contract.cjs').isOwner(c, shared.config()),
    valid: (event) => {
      if (event.payload.publication === 'heartbeat') {
        const source = require('../agent/event-runtime.cjs').live().get(event.source_id);
        return (
          !!source &&
          source.source.startsWith('heartbeat-') &&
          source.status === 'done' &&
          source.owner === event.owner &&
          source.thread === event.thread &&
          hash(source.payload.task) === event.payload.requestHash
        );
      }
      if (event.context.platform !== 'chat') {
        return true;
      }
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(
        require('node:path').resolve(__dirname, '../../../data/chat.sqlite'),
        { readOnly: true }
      );
      try {
        const rows = event.payload.messageIds.map((id) =>
          db
            .prepare(
              "SELECT m.text FROM messages m JOIN threads t ON t.id=m.thread WHERE m.id=? AND t.owner=? AND m.thread=? AND m.status='done'"
            )
            .get(id, event.context.accountId, event.context.threadId)
        );
        return (
          rows.length > 0 &&
          rows.every(Boolean) &&
          hash(rows.map((r) => r.text).join('\n')) === event.payload.requestHash
        );
      } finally {
        db.close();
      }
    },
    safe: (text) => !shared.safety.reason(text),
    sanitize: shared.safety.scrub,
    logger: require('../../utils/logger').log,
  });
  instance.start();
  return instance;
}
function observe(id, event, context) {
  try {
    return start().enqueue(id, event, context);
  } catch (error) {
    require('../../utils/logger').log(
      '[MEMORY-CONSOLIDATION] enqueue failed ' + String(error.code || error.name)
    );
    return null;
  }
}
module.exports = { createConsolidator, start, observe };
