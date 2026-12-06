'use strict';
const { randomUUID } = require('node:crypto');
const store = require('./index');
const { resolveIdentity } = require('./identity');
const { isExplicitlyAddressed, isMentioningCoreNyan } = require('../intent/classifier');
const { isEssentialHelp, formatRelationshipPolicy, affectionPolicy } = require('./policy');
const language = require('../prompt/templates.cjs').catalog('affection-pipeline');
const harassment = require('./harassment');
const { accountFacts } = require('../pipeline/conversation-identity');

function isEvent(packet) {
  return !!(packet.is_event || packet.isEvent || packet.isNotice || packet.is_notice);
}
function addressed(packet) {
  const recipient = require('../intent/audience').audience(packet);
  return (
    !isEvent(packet) &&
    !recipient.other &&
    !!(
      packet.isPrivate ||
      recipient.explicit ||
      (!(packet.isQq || packet.platform === 'qq') && isExplicitlyAddressed(packet.message))
    )
  );
}
function createRelationshipPipeline({
  affectionStore = store,
  resolve = resolveIdentity,
  observer,
  policy = affectionPolicy,
  repetition,
  now = Date.now,
} = {}) {
  async function prepare(packets, conversationId) {
    const identities = new Map();
    for (const packet of packets) {
      packet.relationshipEventId ||= `${packet.platform}:${conversationId}:${packet.message_id || packet.event_id || randomUUID()}`;
      const event = isEvent(packet);
      const input =
        packet.isQq || packet.platform === 'qq'
          ? {
              platform: 'qq',
              userId: event
                ? packet.target_user_id || packet.subject_user_id || packet.user_id
                : (packet.userId ?? packet.user_id),
            }
          : {
              platform: 'mc',
              mcName: event
                ? packet.target_mc_name ||
                  packet.target_player ||
                  packet.subject_name ||
                  packet.sender_name
                : packet.mcName || packet.sender_name || packet.nickname,
              uuid: event
                ? packet.target_uuid || packet.subject_uuid || packet.sender_uuid
                : packet.sender_uuid,
            };
      if (event && input.platform === 'mc' && input.mcName) {
        packet.relationshipSubjectName = input.mcName;
      }
      if (event && !input.userId && !input.mcName && !input.uuid) {
        packet.relationshipTargetId = null;
        packet.relationshipProfile = null;
        packet.essentialHelp = false;
        continue;
      }
      const token = JSON.stringify(input);
      if (!identities.has(token)) {
        identities.set(
          token,
          Promise.resolve(resolve(input)).catch(() => ({ status: 'unavailable', profile: null }))
        );
      }
      const identity = await identities.get(token);
      packet.conversationBinding = { status: identity.status || 'unknown' };
      if (
        identity.status === 'bound' &&
        identity.verified === true &&
        identity.binding?.source === 'account' &&
        identity.binding?.verified === true
      ) {
        packet.conversationBinding = {
          status: 'bound',
          source: 'account',
          verified: true,
          accountId: String(identity.binding.accountId || ''),
          qq: identity.binding.qq || null,
          qqBindingStatus: identity.binding.qqBindingStatus || 'unknown',
          players: (identity.binding.players || []).map((player) => player.name),
        };
      }
      // Resolve role independently from display names and relationship impressions.
      const wasOwner = packet.isOwner === true;
      if (!event) {
        packet.isOwner = accountFacts(packet).role === 'owner';
      }
      if (wasOwner && !packet.isOwner) {
        packet.isAdmin = false;
      }
      // Never use user-supplied bound_* enrichment as proof, including on outages.
      let profile = identity.profile;
      if (!profile && identity.status === 'unbound') {
        profile =
          input.platform === 'qq'
            ? affectionStore.getQQProfile(input.userId, { create: true })
            : affectionStore.getMCProfile(input.mcName, { create: true });
      }
      if (!profile && identity.status !== 'invalid') {
        profile =
          input.platform === 'qq'
            ? affectionStore.getQQProfile(input.userId, { create: true, isolated: true })
            : affectionStore.getMCProfile(input.mcName, { create: true, isolated: true });
      }
      packet.boundMcName =
        identity.status === 'bound' && identity.binding?.players?.length === 1
          ? identity.binding.players[0].name
          : undefined;
      packet.boundQq =
        identity.status === 'bound' && identity.binding?.qq ? identity.binding.qq : undefined;
      packet.relationshipTargetId =
        profile?.key ||
        (input.platform === 'qq' ? `qq:${input.userId}` : `mc:${input.uuid || input.mcName}`);
      packet.essentialHelp =
        !require('../intent/audience').audience(packet).other &&
        isEssentialHelp(packet.message, isEvent(packet));
      const directEssentialHelp = packet.essentialHelp;
      if (profile && !isEvent(packet)) {
        // A screenshot followed by a short mention is a normal split help turn,
        // not empty-ping harassment. Only this same identity/conversation qualifies.
        const recentEvidence = profile.behavior?.recentEvidence || [];
        const recentHelp = [...recentEvidence]
          .reverse()
          .find(
            (e) =>
              e.role === 'user' &&
              e.conversationId === conversationId &&
              (e.essentialHelp || e.hasImage) &&
              e.at <= Number(now()) &&
              Number(now()) - e.at <= 120000
          );
        const awaitingHelpReply =
          recentHelp &&
          !recentEvidence.some(
            (e) =>
              e.role === 'assistant' && e.conversationId === conversationId && e.at > recentHelp.at
          );
        const hasImage = !!(
          packet.imageUrls?.length ||
          packet.image_urls?.length ||
          /\[图片:/.test(packet.message)
        );
        const followupText = String(packet.message || '')
          .replace(/\[CQ:at,qq=3055581141(?:,[^\]]*)?\]|[@＠]\s*(?:CoreNyan|小可|可可)/giu, '')
          .trim();
        const helpContinuation =
          addressed(packet) &&
          recentHelp &&
          /^(?:这个呢|那这个呢|还是不行|仍然不行|然后呢|接下来呢|刚才那个|你看到了吗|看一下|这个怎么弄|补充一下[：:]?.{0,60})[?？!！。\s]*$/u.test(
            followupText
          );
        if (
          helpContinuation ||
          (awaitingHelpReply &&
            addressed(packet) &&
            harassment.classify({ userText: packet.message, actualMention: !!packet.isAt })
              ?.kind === 'repeated_empty_mention')
        ) {
          packet.essentialHelp = true;
        }
        const directedElsewhere = require('../intent/audience').audience(packet).other;
        if (directedElsewhere) {
          affectionStore.observeActiveOpportunity?.(profile.key, {
            userText: packet.message,
            eventId: packet.relationshipEventId,
            conversationId,
            directedElsewhere: true,
          });
        }
        const observation = affectionStore.observeInteraction(profile.key, {
          phase: 'inbound',
          eventId: packet.relationshipEventId,
          userText: packet.message,
          addressed: addressed(packet),
          help: packet.essentialHelp,
          hasImage,
          conversationId,
        });
        profile = observation?.profile || affectionStore.getProfile(profile.key) || profile;
        packet.relationshipProfile = profile;
        await (repetition || require('./question-repetition').questionRepetition).observe(
          packet,
          conversationId
        );
        profile = affectionStore.getProfile(profile.key) || profile;
        const lastFailure = profile.behavior?.lastDeliveryFailure;
        const failedDeliveryFollowup =
          lastFailure &&
          lastFailure.conversationId === conversationId &&
          Number(now()) >= lastFailure.at &&
          Number(now()) - (lastFailure.firstAt || lastFailure.at) <= 600000 &&
          harassment.classify({
            userText: packet.message,
            actualMention: !!packet.isAt,
            isPrivate: packet.isPrivate,
          })?.kind === 'repeated_empty_mention';
        packet.failedDeliveryFollowup = !!failedDeliveryFollowup;
        const harassmentObservation = affectionStore.observeHarassment?.(profile.key, {
          eventId: packet.relationshipEventId,
          userText: packet.message,
          conversationId,
          actualMention: !!(packet.isAt || packet.is_at || packet.is_mentioned),
          addressed: addressed(packet),
          isPrivate: packet.isPrivate,
          essentialHelp: packet.essentialHelp || hasImage || failedDeliveryFollowup,
          helpContinuation,
        });
        profile =
          harassmentObservation?.profile || affectionStore.getProfile(profile.key) || profile;
        packet.harassmentFinding = harassmentObservation?.finding || null;
        packet.harassmentDuplicate = harassmentObservation?.duplicate === true;
        // The bounded semantic observer is independent of chat output tags and cannot choose a target.
        const observationGate = policy.evaluate({
          profile,
          targetId: profile.key,
          kind: 'chat',
          message: packet.message,
          isHelp: packet.essentialHelp,
          isExplicit: addressed(packet),
          isPrivate: packet.isPrivate,
          sample: false,
        });
        if (
          !packet.repeatedQuestion?.confirmed &&
          !failedDeliveryFollowup &&
          addressed(packet) &&
          (observationGate.allowed ||
            (observationGate.reason === 'HARASSMENT_WARNING_REQUIRED' && !packet.harassmentFinding))
        ) {
          const observe = observer || require('./observer');
          const recentAssistant = (profile.behavior?.recentEvidence || [])
            .filter((e) => e.role === 'assistant' && e.conversationId === conversationId)
            .slice(-2)
            .map((e) => e.text)
            .join('\n');
          try {
            // Semantic observations are queued without delaying help or chat delivery.
            // Immediate consent boundaries were persisted synchronously above.
            const repeatedDirected =
              !packet.essentialHelp &&
              !hasImage &&
              !packet.harassmentFinding &&
              (profile.behavior?.recentEvidence || []).filter(
                (e) =>
                  e.role === 'user' &&
                  e.type === 'interaction' &&
                  e.addressed === true &&
                  !e.essentialHelp &&
                  !e.hasImage &&
                  e.conversationId === conversationId &&
                  e.at >= Number(now()) - harassment.WINDOW_MS &&
                  e.at <= Number(now())
              ).length >= 3;
            packet.observerQueued = true;
            const job = Promise.resolve(
              observe.observeTurn({
                profileKey: profile.key,
                userText: packet.message,
                assistantText: recentAssistant,
                eventId: packet.relationshipEventId,
                conversationId,
                addressed: true,
                isHelp: packet.essentialHelp,
                disinterestCheck: repeatedDirected,
              })
            ).catch(() => {});
            // Only repeated, non-help social turns wait for the bounded
            // existing observer. Ordinary chat/help keeps its no-wait path.
            if (repeatedDirected) {
              await job;
              profile = affectionStore.getProfile(profile.key) || profile;
              if (
                profile.behavior?.harassment?.events.some(
                  (e) => e.id === packet.relationshipEventId
                )
              ) {
                packet.harassmentFinding = { kind: 'repeated_uninteresting_bait' };
              }
            }
          } catch {
            /* Observation cannot break assistance. */
          }
        }
      } else if (
        profile &&
        isEvent(packet) &&
        (packet.isMc || packet.platform === 'mc') &&
        packet.message
      ) {
        const observation = affectionStore.observeInteraction?.(profile.key, {
          phase: 'inbound',
          eventId: packet.relationshipEventId,
          userText: packet.message,
          addressed: false,
          isEvent: true,
          conversationId,
        });
        profile = observation?.profile || affectionStore.getProfile(profile.key) || profile;
      }
      packet.relationshipProfile = profile || null;
    }
    const repeatedIds = new Set(packets.flatMap((p) => p.repeatedQuestion?.suppressedIds || []));
    for (const packet of packets) {
      if (repeatedIds.has(packet.relationshipEventId)) {
        packet.repeatedQuestion ||= { confirmed: true };
        packet.essentialHelp = false;
      }
    }
    // Earlier packets may hold snapshots from before a later packet crossed the
    // threshold. Refresh all targets before attention; never let those bypass it.
    for (const packet of packets) {
      const profile =
        packet.relationshipProfile && affectionStore.getProfile(packet.relationshipProfile.key);
      if (profile) {
        packet.relationshipProfile = profile;
      }
      const gate = harassment.decision(profile?.behavior?.harassment, Number(now()));
      packet.harassmentAction = packet.essentialHelp || isEvent(packet) ? null : gate.action;
      packet.harassmentWarning =
        packet.harassmentAction === 'warn' &&
        packet.harassmentFinding &&
        !packet.harassmentDuplicate
          ? {
              profileKey: profile.key,
              eventId: packet.relationshipEventId,
              warningNumber: gate.warningAttempts + 1,
              evidence: String(packet.message || '').slice(0, 300),
            }
          : null;
    }
    return packets;
  }
  function reserveWarningAttempt(packetOrInput) {
    const input = packetOrInput?.harassmentWarning || packetOrInput;
    return (
      input &&
      affectionStore.reserveWarningAttempt?.(input.profileKey, { eventId: input.eventId }) === true
    );
  }
  function markWarningSent(packetOrInput) {
    const input = packetOrInput?.harassmentWarning || packetOrInput;
    return (
      input &&
      affectionStore.markWarningSent?.(input.profileKey, { eventId: input.eventId }) === true
    );
  }
  function recordResponseOutcome(packets, conversationId, status, code) {
    const seen = new Set();
    for (const packet of packets) {
      const key = packet.relationshipProfile?.key;
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      affectionStore.recordResponseOutcome?.(key, {
        eventId: packet.relationshipEventId,
        conversationId,
        status,
        code,
      });
    }
  }
  function context(packets, decisions = []) {
    const profiles = new Map(
      packets
        .filter((p) => p.relationshipProfile)
        .map((p) => [p.relationshipTargetId, p.relationshipProfile])
    );
    const owners = new Set(
      packets.filter((p) => accountFacts(p).role === 'owner').map((p) => p.relationshipTargetId)
    );
    const records = [...profiles.values()].slice(0, 10).map((p) => {
      const behavior = affectionStore.getBehavior?.(p.key) || p.behavior || {};
      const habits = (list) =>
        (Array.isArray(list) ? list : []).slice(0, 5).map((h) => ({
          value: String(h.value || '').slice(0, 100),
          weight: Number(h.decayedWeight ?? h.weight) || 0,
        }));
      return {
        key: p.key,
        name: String(p.name || '').slice(0, 80),
        nickname: String(p.nickname || '').slice(0, 120),
        affection: p.affection,
        impression: String(p.impression || '')
          .slice(0, 600)
          .split(/[；;。]/u)
          .filter(
            (part) => !owners.has(p.key) || !/刚认识|新玩家|初次|不认识|身份不明|初识/u.test(part)
          )
          .join('；'),
        tone: String(p.tone || '').slice(0, 200),
        behavior: {
          styles: habits(behavior.styles),
          topics: habits(behavior.topics),
          confirmedIgnoredCount: behavior.confirmedIgnoredCount,
          confirmedTeasingCount: behavior.confirmedTeasingCount,
          boundary: behavior.boundary
            ? { doNotDisturb: behavior.boundary.doNotDisturb, until: behavior.boundary.until }
            : undefined,
        },
      };
    });
    return `${language.profileSafety}\n${language.profileHeading}\n${JSON.stringify(records)}\n${language.allowedTargetsHeading}\n${JSON.stringify([...profiles.keys()])}\n${decisions
      .filter((d) => d.allowed)
      .map(formatRelationshipPolicy)
      .join('\n')}\n${packets.some(isEvent) ? language.eventSafety : ''}`;
  }
  function recordSent(packets, decisions, assistantText, conversationId) {
    const seen = new Set();
    for (const packet of packets) {
      const key = packet.relationshipProfile?.key;
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      const decision = decisions.find(
        (d) => d.targetId === packet.relationshipTargetId && d.allowed
      );
      if (decision) {
        policy.recordInteraction(decision);
      }
      const wasAddressedOrEvent = addressed(packet) || isEvent(packet) || Boolean(decision);
      affectionStore.recordOutgoing?.(key, {
        eventId: packet.relationshipEventId,
        text: assistantText,
        addressed: wasAddressedOrEvent,
        expectsResponse: /[?？]/.test(assistantText),
        conversationId,
      });
      if (
        !packet.observerQueued &&
        packet.message &&
        packet.relationshipEventId &&
        !packet.repeatedQuestion?.confirmed
      ) {
        packet.observerQueued = true;
        try {
          const observe = observer || require('./observer');
          Promise.resolve(
            observe.observeTurn({
              profileKey: key,
              userText: packet.message,
              assistantText,
              eventId: packet.relationshipEventId,
              conversationId,
              addressed: addressed(packet),
              repliedByAssistant: true,
              isHelp: packet.essentialHelp,
            })
          ).catch(() => {});
        } catch {
          /* Post-reply observation cannot break delivery. */
        }
      }
    }
  }
  return {
    prepare,
    context,
    recordSent,
    recordResponseOutcome,
    reserveWarningAttempt,
    markWarningSent,
  };
}
const relationshipPipeline = createRelationshipPipeline();
module.exports = { createRelationshipPipeline, relationshipPipeline, isRelationshipEvent: isEvent };
