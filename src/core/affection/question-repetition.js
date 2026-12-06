const __channel = require('../../shared.cjs').channel;
('use strict');
const { randomUUID } = require('node:crypto');
const language = require('../prompt/templates.cjs').catalog('question-repetition');
const RECEIPT = __channel('agent:qq:chat:receipt');
function transport(packet, conversationId) {
  const user = String(packet?.userId || packet?.user_id || '');
  if (!packet?.isQq || !/^[1-9]\d{4,11}$/.test(user) || !conversationId) {
    return null;
  }
  return `${conversationId}:qq:${user}`;
}
function emergency(text) {
  return /盗号|被盗|正在(?:被|遭)|紧急|物品(?:丢失|被偷)|财产损失|账号.{0,8}(?:泄露|入侵)/u.test(
    text
  );
}
function protectedFollowup(packet) {
  return (
    emergency(packet.message || '') ||
    !!(packet.imageUrls?.length || packet.image_urls?.length) ||
    /没(?:看|收)到|(?:还是|仍然|照做|试了).{0,8}(?:不行|失败|报错)|不理解|没(?:听|看)懂|什么意思|举个例|能.{0,3}解释|错误(?:是|变成)|补充|更正/u.test(
      packet.message || ''
    )
  );
}
function createQuestionRepetition({ store, complete, now = Date.now, logger = () => {} }) {
  const records = new Map();
  const pending = new Map();
  let active = 0;
  function record(packet, conversationId) {
    const key = transport(packet, conversationId);
    if (
      !key ||
      !packet.relationshipProfile?.key ||
      packet.isNotice ||
      packet.is_notice ||
      packet.isEvent ||
      packet.is_event
    ) {
      return null;
    }
    let r = records.get(key);
    if (!r || r.profileKey !== packet.relationshipProfile.key) {
      r = {
        profileKey: packet.relationshipProfile.key,
        questions: [],
        answers: [],
        findings: (store.getProfile(packet.relationshipProfile.key)?.behavior?.recentEvidence || [])
          .filter(
            (e) =>
              e.type === 'repeated_answered_question' &&
              e.actorKey === key &&
              e.at >= now() - language.restrictionMs
          )
          .slice(-8)
          .map((e) => ({
            id: e.id,
            at: e.at,
            topic: e.topic,
            answerId: e.answerId,
            reason: e.text,
          })),
        seen: new Map(),
        busy: false,
        lastCheck: 0,
      };
    }
    const at = now();
    r.questions = r.questions.filter((q) => q.at >= at - language.windowMs).slice(-23);
    r.answers = r.answers.filter((a) => a.deliveredAt >= at - language.windowMs).slice(-11);
    r.findings = r.findings.filter((f) => f.at >= at - language.restrictionMs).slice(-15);
    for (const [id, time] of r.seen) {
      if (time < at - language.restrictionMs) {
        r.seen.delete(id);
      }
    }
    const wireId = String(packet.message_id || packet.relationshipEventId || '');
    if (!wireId || r.seen.has(wireId)) {
      return null;
    }
    r.seen.set(wireId, at);
    while (r.seen.size > 512) {
      r.seen.delete(r.seen.keys().next().value);
    }
    const receivedAt =
      Number.isFinite(packet.timestamp) &&
      packet.timestamp <= at &&
      packet.timestamp >= at - language.windowMs
        ? packet.timestamp
        : at;
    const q = {
      id: packet.relationshipEventId,
      text: String(packet.message || '').slice(0, 1200),
      at: receivedAt,
      protected: protectedFollowup(packet),
      addressed: !!(
        packet.isPrivate ||
        packet.isAt ||
        packet.is_at ||
        packet.is_mentioned ||
        packet.isExplicit ||
        packet.essentialHelp ||
        require('../intent/classifier').isExplicitlyAddressed(packet.message)
      ),
    };
    r.questions.push(q);
    records.delete(key);
    records.set(key, r);
    while (records.size > 2000) {
      records.delete(records.keys().next().value);
    }
    return { r, q, key };
  }
  function trackReply(packet, conversationId, text) {
    const key = transport(packet, conversationId);
    const r = records.get(key);
    if (packet?.repeatedQuestion?.confirmed) {
      return null;
    }
    for (const [id, entry] of pending) {
      if (entry.expiresAt < now()) {
        pending.delete(id);
      }
    }
    if (
      !r ||
      !r.questions.some((q) => q.id === packet.relationshipEventId) ||
      pending.size >= 256
    ) {
      return null;
    }
    const id = randomUUID();
    pending.set(id, {
      key,
      profileKey: r.profileKey,
      questionId: packet.relationshipEventId,
      text: String(text).slice(0, 1200),
      sentAt: now(),
      expiresAt: now() + 15000,
    });
    return id;
  }
  function receive(packet) {
    const entry = pending.get(packet?.id);
    if (!entry) {
      return false;
    }
    pending.delete(packet.id);
    const r = records.get(entry.key);
    if (packet.user_id !== entry.key.split(':qq:').at(-1)) {
      return false;
    }
    if (
      !r ||
      r.profileKey !== entry.profileKey ||
      packet.success !== true ||
      entry.expiresAt < now() ||
      !/^-?[1-9]\d*$/.test(String(packet.message_id || ''))
    ) {
      return false;
    }
    const grouped = r.answers.find(
      (a) => a.questionId === entry.questionId && now() - a.deliveredAt < 15000
    );
    if (grouped) {
      grouped.text = `${grouped.text}\n${entry.text}`.slice(0, 2400);
      grouped.deliveredAt = now();
    } else {
      r.answers.push({
        id: packet.id,
        questionId: entry.questionId,
        text: entry.text,
        sentAt: entry.sentAt,
        deliveredAt: now(),
      });
    }
    r.answers = r.answers.slice(-12);
    return true;
  }
  async function observe(packet, conversationId) {
    if (require('../intent/audience').audience(packet).other) {
      return false;
    }
    const item = record(packet, conversationId);
    if (!item) {
      return false;
    }
    const { r, q, key } = item;
    if (
      q.protected ||
      !q.addressed ||
      r.busy ||
      (!r.findings.length && (r.answers.length === 0 || r.questions.length < 3)) ||
      now() - r.lastCheck < 3000
    ) {
      return false;
    }
    const anchored = r.answers.some(
      (a) => r.questions.filter((x) => !x.protected && x.at > a.deliveredAt).length >= 2
    );
    if (!anchored && !r.findings.length) {
      return false;
    }
    if (active >= 2) {
      return false;
    }
    active++;
    r.busy = true;
    r.lastCheck = now();
    const snapshot = {
      currentId: q.id,
      questions: r.questions.slice(-16),
      deliveredAnswers: r.answers.slice(-6),
      recentFindings: r.findings.slice(-4),
    };
    try {
      const result = await complete(
        [
          { role: 'system', content: language.contract },
          { role: 'user', content: JSON.stringify(snapshot) },
        ],
        1,
        {
          purpose: 'question-repetition',
          maxTokens: 650,
          thinking: false,
          temperature: 0.1,
          timeout: 15000,
          totalTimeoutMs: 15000,
        }
      );
      if (
        result?.status !== 'ok' ||
        records.get(key) !== r ||
        store.getProfile(r.profileKey)?.key !== packet.relationshipProfile.key ||
        JSON.stringify(store.getProfile(r.profileKey)?.identities) !==
          JSON.stringify(packet.relationshipProfile.identities)
      ) {
        return false;
      }
      let d;
      try {
        d = JSON.parse(result.text);
      } catch {
        return false;
      }
      const fields = [
        'decision',
        'topic',
        'question_ids',
        'answer_id',
        'finding_id',
        'impression',
        'reason',
      ];
      if (
        !d ||
        Array.isArray(d) ||
        Object.keys(d).length !== fields.length ||
        fields.some((k) => !Object.hasOwn(d, k)) ||
        !['allow', 'abuse'].includes(d.decision) ||
        typeof d.topic !== 'string' ||
        d.topic.length > 40 ||
        typeof d.impression !== 'string' ||
        d.impression.length > 100 ||
        typeof d.reason !== 'string' ||
        d.reason.length > 160 ||
        typeof d.answer_id !== 'string' ||
        typeof d.finding_id !== 'string' ||
        !Array.isArray(d.question_ids) ||
        d.question_ids.length > 16
      ) {
        return false;
      }
      if (
        d.decision !== 'abuse' ||
        !d.topic.trim() ||
        !d.impression.trim() ||
        /[\r\n<>\[\]]/.test(d.impression) ||
        !d.question_ids.includes(q.id)
      ) {
        return false;
      }
      const selected = d.question_ids.map((id) => snapshot.questions.find((x) => x.id === id));
      if (
        selected.some((x) => !x || x.protected) ||
        new Set(d.question_ids).size !== d.question_ids.length
      ) {
        return false;
      }
      const finding = snapshot.recentFindings.find(
        (f) => f.id === d.finding_id && f.at >= now() - language.restrictionMs
      );
      const answer = snapshot.deliveredAnswers.find((a) => a.id === d.answer_id);
      if (
        !finding &&
        (!answer ||
          selected.length < 3 ||
          !selected.some((x) => x.id === answer.questionId) ||
          selected.filter((x) => x.at > answer.deliveredAt).length < 2)
      ) {
        return false;
      }
      // Mutations and silence only happen after strict grounded semantic evidence.
      const applied = store.recordRepeatedQuestion(r.profileKey, {
        eventId: q.id,
        userText: q.text,
        conversationId,
        topic: d.topic,
        impression: d.impression,
        actorKey: key,
        answerId: finding?.answerId || answer.id,
        questionIds: d.question_ids,
      });
      if (!applied || applied.ignored || applied.duplicate) {
        return false;
      }
      if (!finding) {
        r.findings.push({
          id: randomUUID(),
          at: now(),
          topic: d.topic,
          answerId: answer.id,
          reason: d.reason,
        });
      }
      packet.repeatedQuestion = {
        confirmed: true,
        topic: d.topic,
        reason: d.reason,
        suppressedIds: finding
          ? [q.id]
          : selected.filter((x) => x.at > answer.deliveredAt).map((x) => x.id),
      };
      packet.essentialHelp = false;
      logger(
        `[RECEIVE] user=${key} topic=${JSON.stringify(d.topic)} delta=${applied.delta}; optional silence after delivered answer.`
      );
      return true;
    } catch {
      return false;
    } finally {
      r.busy = false;
      active--;
    }
  }
  return { observe, trackReply, receive };
}
let active;
function service() {
  if (!active) {
    active = createQuestionRepetition({
      store: require('./index'),
      complete: (...args) => require('../../client/llm').completeLlmResult(...args),
      logger: require('../../utils/logger').log,
    });
  }
  return active;
}
const questionRepetition = {
  observe: (...args) => service().observe(...args),
  trackReply: (...args) => service().trackReply(...args),
  receive: (...args) => service().receive(...args),
};
module.exports = {
  createQuestionRepetition,
  questionRepetition,
  RECEIPT,
  emergency,
  protectedFollowup,
};
