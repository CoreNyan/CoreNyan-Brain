'use strict';

const { isExplicitlyAddressed } = require('./classifier');
const { audience } = require('./audience');
const { affectionPolicy, language, interpolate } = require('../affection/policy');

function lookupRelationship(context, packet, targetId) {
  if (packet.relationshipProfile !== undefined) {
    return packet.relationshipProfile;
  }
  if (packet.bond || packet.relationship) {
    return packet.bond || packet.relationship;
  }
  const mapping = context.relationships || context.targetProfiles;
  if (mapping) {
    for (const key of [targetId, packet.boundMcName, packet.userId, packet.nickname]) {
      const value =
        mapping instanceof Map ? mapping.get(key) || mapping.get(String(key)) : mapping[key];
      if (value) {
        return value.profile || value.bond || value;
      }
    }
  }
  if (packet.is_event || packet.isEvent || packet.isNotice || packet.is_notice) {
    return null;
  }
  return context.bond || context.relationship || null;
}

function packetTargetId(packet) {
  if (packet.relationshipTargetId !== undefined) {
    return packet.relationshipTargetId;
  }
  // Events must provide their actual subject, never fall back to the narrator.
  if (packet.is_event || packet.isEvent || packet.isNotice || packet.is_notice) {
    return packet.targetId || packet.targetPlayer || packet.targetName || null;
  }
  return packet.targetId || packet.boundMcName || packet.userId || packet.nickname || null;
}

function createAttentionJudge({ policy = affectionPolicy, complete, logger = () => {} } = {}) {
  return async function judge(context = {}) {
    const packets =
      Array.isArray(context.packets) && context.packets.length
        ? context.packets
        : [
            {
              message: context.message || '',
              nickname: context.nickname,
              isPrivate: context.isPrivate,
            },
          ];
    if (require('../agent/runtime.cjs').policy().enabled) {
      const { relationshipFacts, isBoundaryRequest } = require('../affection/policy');
      const eligiblePackets = packets.filter((packet) => {
        const profile = lookupRelationship(context, packet, packetTargetId(packet));
        return (
          !relationshipFacts(profile).doNotDisturb &&
          !isBoundaryRequest(packet.message) &&
          !require('../affection/harassment').decision(profile?.behavior?.harassment, Date.now())
            .active
        );
      });
      return {
        shouldReply: eligiblePackets.length > 0,
        reason: 'EVENT_AGENT_DECISION',
        eligiblePackets,
      };
    }
    // Discover help before optional-social sampling; the semantic pass cannot grant identity or routing rights.
    await require('./server-help').classifyHelp(packets, {
      complete,
      conversationId: context.conversationId,
    });
    const sampledTargets = new Map();
    const evaluated = packets.map((packet) => {
      const message = String(packet.message || '');
      const event = !!(packet.is_event || packet.isEvent || packet.isNotice || packet.is_notice);
      const targetId = packetTargetId(packet);
      const recipient = audience(packet);
      const explicit =
        recipient.explicit ||
        (!(packet.isQq || packet.platform === 'qq') && isExplicitlyAddressed(message));
      if (recipient.other) {
        return {
          packet,
          explicit: false,
          event,
          decision: {
            targetId,
            allowed: false,
            shouldReply: false,
            reason: 'DIRECTED_ELSEWHERE',
            probability: 0,
            kind: event ? 'event' : 'chat',
          },
        };
      }
      const decision = policy.evaluate({
        targetId,
        profile: lookupRelationship(context, packet, targetId),
        kind: event ? 'event' : 'chat',
        message,
        isPrivate: !!(packet.isPrivate || context.isPrivate),
        isExplicit: explicit,
        // Only an explicit upstream essential-help assertion is trusted. The
        // legacy classifier's bare 'how' keywords are not a help exception.
        isHelp: packet.essentialHelp === true,
        repeatedQuestion: packet.repeatedQuestion,
        sample: false,
      });
      // A burst from one target gets one optional-social draw, not a new
      // probability roll for each packet in the debounce batch.
      if (
        decision.allowed &&
        !decision.essentialHelp &&
        !(decision.kind === 'chat' && decision.isExplicit)
      ) {
        const key = `${decision.kind}:${decision.targetId || ''}`;
        let sampled = sampledTargets.get(key);
        if (!sampled) {
          sampled = policy.evaluate({
            targetId,
            profile: lookupRelationship(context, packet, targetId),
            kind: decision.kind,
            message,
            isExplicit: false,
            isPrivate: false,
          });
          sampledTargets.set(key, sampled);
        }
        if (!sampled.allowed) {
          Object.assign(decision, {
            allowed: false,
            shouldReply: false,
            reason: sampled.reason,
            probability: 0,
          });
        }
      }
      return { packet, decision, explicit, event };
    });
    const eligible = evaluated.filter((item) => item.decision.allowed);
    const relationshipPolicies = evaluated.map((item) => item.decision);
    const response = (shouldReply, reason, chosen) => ({
      shouldReply,
      reason,
      relationship: (chosen || eligible[0] || evaluated[0]).decision,
      selectedPacket: (chosen || eligible[0] || evaluated[0]).packet,
      relationshipPolicies,
      eligiblePackets: eligible.map((item) => item.packet),
    });
    if (!eligible.length) {
      logger('[Attention] Relationship policy denied all targets.');
      return response(false, evaluated[0].decision.reason);
    }
    const help = eligible.find((item) => item.decision.essentialHelp);
    if (help) {
      return response(true, 'SERVER_HELP_QUERY', help);
    }
    const direct = eligible.find(
      (item) => !item.event && (item.explicit || item.packet.isPrivate || context.isPrivate)
    );
    if (direct) {
      return response(
        true,
        context.isPrivate || direct.packet.isPrivate ? 'PRIVATE_CHAT' : 'EXPLICIT_MENTION',
        direct
      );
    }
    const event = eligible.find((item) => item.event);
    if (event) {
      return response(true, 'RELATIONSHIP_EVENT', event);
    }

    // Every relationship/consent/probability gate has already run before LLM.
    const dialogue = JSON.stringify(
      eligible.map(({ packet }) => ({ speaker: packet.nickname, message: packet.message }))
    );
    const judgePrompt = interpolate(language.prompt.attentionJudge, { dialogue });
    const run = complete || require('../../client/llm').completeLlmResult;
    const timeout = require('../../client/llm/timeouts').llmTimeouts(
      require('../../config').getConfig()
    ).attention;
    const decision = await run([{ role: 'user', content: judgePrompt }], 1, {
      timeout,
      totalTimeoutMs: timeout,
      maxTokens: 256,
      thinking: false,
      temperature: 0,
      purpose: 'attention',
    });
    if (decision && typeof decision === 'object' && decision.status !== 'ok') {
      return response(false, `ATTENTION_SERVICE_${String(decision.status).toUpperCase()}`);
    }
    const clean = String(typeof decision === 'object' ? decision?.text || '' : decision || '')
      .trim()
      .toUpperCase();
    if (clean === 'CLOSED_CHAT') {
      return response(false, 'CLOSED_CHAT');
    }
    if (clean === 'INTERACTION') {
      return response(true, 'INTERACTION');
    }
    if (clean === 'OPEN_TOPIC') {
      return response(true, 'OPEN_TOPIC_DICE_HIT');
    }
    return response(false, 'INVALID_ATTENTION_DECISION');
  };
}

function calculatePokeChance(userId, profile = null) {
  return affectionPolicy.evaluate({ targetId: userId, profile, kind: 'proactive', sample: false })
    .probability;
}

const judgeShouldReply = createAttentionJudge();
module.exports = { calculatePokeChance, judgeShouldReply, createAttentionJudge, packetTargetId };
