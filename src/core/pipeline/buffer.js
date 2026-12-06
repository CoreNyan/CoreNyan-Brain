const __lang = require('../../shared.cjs').language('corenyan-brain');
const { log } = require('../../utils/logger');
const { shouldPassToBrain, isExplicitlyAddressed } = require('../intent/classifier');
const { audience } = require('../intent/audience');

const defaults = require('./debounce-policy.json');
const turnScope = require('./turn-scope.cjs');
const senderKeyOf = (p) => String(p.userId || p.user_id || p.sender_uuid || p.mcName || '');
const isConversation = (p) => !p.isNotice && !p.is_notice && !p.isEvent && !p.is_event;
const BARE_AT_ONLY_RE =
  /^(?:\[CQ:at,[^\]]*\]|[@＠]\s*(?:小可小可|小可|可可|CoreNyan|3055581141)|(?:小可小可|小可|可可|CoreNyan))[，,。！？!?~～：:\s]*$/iu;

class MessageBufferManager {
  constructor({
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    policy = defaults,
  } = {}) {
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.policy = policy;
    this.activeTurns = new Map();
    this.channelDueAt = new Map();
    this.channelBuffers = new Map();
    this.channelTimers = new Map();
    this.processingChannels = new Set();
    this.channelStartedAt = new Map();
    this.recentSenderActivity = new Map(); // `${channelKey}:${userId}` -> { lastAt, count }
    this.onFlushHandler = null;
  }

  setFlushHandler(fn) {
    this.onFlushHandler = fn;
  }

  dropPendingSenderMessages(channelKey, userId, reason = 'FLOOD_MUTED') {
    const buf = this.channelBuffers.get(channelKey);
    if (!buf || !buf.length) {
      return 0;
    }
    const targetId = String(userId || '');
    if (!targetId) {
      return 0;
    }
    const before = buf.length;
    const remaining = buf.filter((p) => String(p.userId || p.user_id || '') !== targetId);
    const removed = before - remaining.length;
    if (removed > 0) {
      if (remaining.length === 0) {
        this.channelBuffers.delete(channelKey);
        this.channelStartedAt.delete(channelKey);
        if (this.channelTimers.has(channelKey)) {
          this.clearTimer(this.channelTimers.get(channelKey));
          this.channelTimers.delete(channelKey);
        }
      } else {
        this.channelBuffers.set(channelKey, remaining);
      }
      log(__lang('m_5cc5aac3c46f', [channelKey, targetId, removed, reason]));
    }
    return removed;
  }

  handleInboundPacket(packet) {
    const platform = packet.platform || 'mc';
    const isQq = platform === 'qq';
    const isMc = platform === 'mc';
    const isPrivate =
      packet.is_private ||
      packet.message_type === 'private' ||
      packet.channel === 'qq_private' ||
      packet.channel === 'mc_private';
    const groupId = isPrivate ? 0 : packet.group_id || 0;
    // Minecraft packets carry sender_uuid, not user_id; keep private players isolated.
    const userId = isQq
      ? packet.user_id
      : packet.sender_uuid || packet.user_id || packet.sender_name;
    const mcName = isMc ? packet.sender_name || packet.nickname : null;
    const nickname =
      packet.sender?.nickname ||
      packet.sender?.user_name ||
      packet.nickname ||
      packet.sender_name ||
      __lang('m_e7c31937dbde');
    const { compressRepeatedChars } = require('../intent/gag-fatigue');
    const message = compressRepeatedChars(packet.raw_message || packet.message || '');
    if (packet.current_text) {
      packet = { ...packet, current_text: compressRepeatedChars(packet.current_text) };
    }
    // QQ display names are user-controlled and must never grant owner privileges.
    const isOwner = isQq
      ? require('../../shared.cjs').config().identity.ownerIds.includes(String(userId))
      : false; // MC owner is resolved from authoritative Account binding before attention, never display name.
    const senderRole = packet.sender?.role || packet.role;
    const isAdmin =
      isOwner || !!packet.is_admin || senderRole === 'admin' || senderRole === 'owner';
    // QQ群发图行为规范：纯发图绝不能等同于“呼叫小可”！
    // 只有文本中明确带 @小可 / [CQ:at] 或打出了“小可”名字，才标记为 isAt / isExplicit
    const isAtBot = !!(packet.is_at || packet.is_mentioned || packet.is_explicit);
    const isExplicit =
      isAtBot || (isQq ? audience(packet).explicit : isExplicitlyAddressed(message));

    if (
      !require('../agent/runtime.cjs').policy().enabled &&
      !packet.is_event &&
      !packet.is_notice &&
      !shouldPassToBrain(message, isOwner, isExplicit)
    ) {
      log(__lang('m_acb210a7e941', [message, nickname]));
      return;
    }

    // 自循环安全防护：若来自小可真身发言，严防循环
    if (isMc && (nickname === 'CoreNyan' || nickname === '小可')) {
      return;
    }

    const isGameSystemEvent = !!(packet.is_event || (packet.is_notice && platform === 'mc'));
    const channelKey = isPrivate
      ? `priv_${platform}_${userId}`
      : isQq
        ? `qq_group_${groupId}`
        : isGameSystemEvent
          ? 'mc_event'
          : 'mc_public';

    if (isQq && !isPrivate && groupId && userId && !packet.is_notice && !packet.isNotice) {
      try {
        const { moderationState } = require('../moderation/state');
        const mStat =
          typeof moderationState?.status === 'function'
            ? moderationState.status(groupId, userId)
            : null;
        if (
          mStat &&
          (mStat.status === 'muted' || mStat.status === 'last_known_muted') &&
          Number(mStat.remainingSeconds) > 0
        ) {
          log(__lang('m_847924ba07b3', [channelKey, nickname, userId, message]));
          return;
        }
      } catch {
        /* ignore */
      }
    }

    if (!this.channelBuffers.has(channelKey)) {
      this.channelBuffers.set(channelKey, []);
      this.channelStartedAt.set(channelKey, this.now());
    }
    const buf = this.channelBuffers.get(channelKey);
    const now = this.now();
    const senderKey = `${channelKey}:${String(userId || nickname || '')}`;
    const prevAct = this.recentSenderActivity.get(senderKey);
    const senderBurstCount =
      prevAct && now - prevAct.lastAt <= this.policy.recentBurstMs ? prevAct.count + 1 : 1;
    this.recentSenderActivity.set(senderKey, { lastAt: now, count: senderBurstCount });
    if (this.recentSenderActivity.size > 500) {
      for (const [k, v] of this.recentSenderActivity) {
        if (now - v.lastAt > 60000) {
          this.recentSenderActivity.delete(k);
        }
      }
    }

    const rawBody = String(packet.current_text ?? message ?? '')
      .replace(/^\[回复 @[\s\S]*?\]\s*/, '')
      .trim();
    const isBareAt =
      isExplicit &&
      !(packet.image_urls && packet.image_urls.length > 0) &&
      BARE_AT_ONLY_RE.test(rawBody);
    if (isBareAt) {
      if (this.processingChannels.has(channelKey)) {
        log(__lang('m_ea4da7d2df62', [channelKey, message, nickname]));
        return;
      }
      const prevSameSender = [...buf]
        .reverse()
        .find((p) => !p.isNotice && !p.is_notice && String(p.userId) === String(userId));
      if (prevSameSender) {
        prevSameSender.isAt = true;
        prevSameSender.isExplicit = true;
        if (this.channelTimers.has(channelKey)) {
          this.clearTimer(this.channelTimers.get(channelKey));
        }
        const sameSenderInBuf = buf.filter((p) => String(p.userId) === String(userId)).length;
        const isRapidBurst = sameSenderInBuf >= 2 || senderBurstCount >= 3;
        const targetDebounce = isRapidBurst
          ? this.policy.burstQuietMs
          : this.policy.addressedQuietMs;
        const elapsed = this.now() - (this.channelStartedAt.get(channelKey) ?? this.now());
        const waitMs = Math.max(0, Math.min(targetDebounce, this.policy.maxBatchWaitMs - elapsed));
        this.schedule(channelKey, this.now() + waitMs);
        log(
          __lang('m_ea44b3dc8858', [channelKey, nickname, prevSameSender.message, waitMs / 1000])
        );
        return;
      }
    }
    buf.push({
      ...packet,
      platform,
      isQq,
      isMc,
      isPrivate,
      groupId,
      userId,
      nickname,
      mcName,
      message,
      isOwner,
      isAdmin,
      boundMcName: packet.bound_mc_name,
      boundQq: packet.bound_qq,
      isAt: isAtBot,
      isExplicit,
      isNotice: !!packet.is_notice,
      imageUrls: packet.image_urls || [],
      timestamp: this.now(),
    });
    // Never silently discard earlier fragments of a continuous request.

    if (this.channelTimers.has(channelKey)) {
      this.clearTimer(this.channelTimers.get(channelKey));
    }

    const isImageOnly =
      packet.image_urls &&
      packet.image_urls.length > 0 &&
      !String(message)
        .replace(/\[图片:[^\]]+\]/g, '')
        .trim();
    const hasExplicit = buf.some((p) => p.isExplicit || p.isAt);
    const sameSenderInBuf = buf.filter((p) => String(p.userId) === String(userId)).length;
    const isRapidBurst = sameSenderInBuf >= 2 || senderBurstCount >= 3;
    const explicitWaitMs = isRapidBurst ? this.policy.burstQuietMs : this.policy.addressedQuietMs;
    const normalWaitMs = isPrivate
      ? this.policy.privateQuietMs
      : isImageOnly
        ? this.policy.imageQuietMs
        : hasExplicit
          ? explicitWaitMs
          : this.policy.groupQuietMs;
    // A continuous @ flood must not postpone processing forever by resetting debounce.
    const elapsed = this.now() - (this.channelStartedAt.get(channelKey) ?? this.now());
    let waitMs = Math.max(0, Math.min(normalWaitMs, this.policy.maxBatchWaitMs - elapsed));
    this.schedule(channelKey, this.now() + waitMs);

    log(__lang('m_e2e36ab8dd36', [channelKey, nickname, message, waitMs / 1000]));
  }

  schedule(channelKey, dueAt) {
    if (this.channelTimers.has(channelKey)) {
      this.clearTimer(this.channelTimers.get(channelKey));
    }
    this.channelDueAt.set(channelKey, dueAt);
    this.channelTimers.set(
      channelKey,
      this.setTimer(
        () => {
          this.channelTimers.delete(channelKey);
          void this.flushChannelBuffer(channelKey);
        },
        Math.max(0, dueAt - this.now())
      )
    );
  }

  async flushChannelBuffer(channelKey) {
    // The running turn's finally block schedules new arrivals; no polling timer race.
    if (this.processingChannels.has(channelKey)) {
      return;
    }
    const dueAt = this.channelDueAt.get(channelKey) || 0;
    if (dueAt > this.now()) {
      this.schedule(channelKey, dueAt);
      return;
    }
    const packets = this.channelBuffers.get(channelKey);
    if (!packets?.length) {
      return;
    }
    if (this.channelTimers.has(channelKey)) {
      this.clearTimer(this.channelTimers.get(channelKey));
    }
    this.channelTimers.delete(channelKey);
    this.channelBuffers.delete(channelKey);
    this.channelStartedAt.delete(channelKey);
    this.channelDueAt.delete(channelKey);
    this.processingChannels.add(channelKey);
    const senders = new Set(packets.filter(isConversation).map(senderKeyOf));
    const turn = {
      committed: false,
      fresh: () => {
        if (turn.committed) {
          return;
        }
        const pending = this.channelBuffers.get(channelKey) || [];
        if (pending.some((p) => isConversation(p) && senders.has(senderKeyOf(p)))) {
          throw new turnScope.SupersededTurn();
        }
      },
    };
    this.activeTurns.set(channelKey, turn);
    try {
      if (this.onFlushHandler) {
        await turnScope.run(turn, () => this.onFlushHandler(channelKey, packets));
      }
    } catch (err) {
      if (err.code === 'TURN_SUPERSEDED' && !turn.committed) {
        const pending = this.channelBuffers.get(channelKey) || [];
        this.channelBuffers.set(channelKey, [...packets, ...pending]);
        if (!this.channelStartedAt.has(channelKey)) {
          this.channelStartedAt.set(channelKey, this.now());
        }
        log(
          '[DEBOUNCE] Same sender continued during generation; old candidate discarded and input merged.'
        );
      } else {
        log('[ERROR]:', err.stack || err.message);
      }
    } finally {
      this.activeTurns.delete(channelKey);
      this.processingChannels.delete(channelKey);
      if (this.channelBuffers.get(channelKey)?.length) {
        this.schedule(channelKey, this.channelDueAt.get(channelKey) || this.now());
      }
    }
  }
}
const messageBufferManager = new MessageBufferManager();
module.exports = { messageBufferManager, MessageBufferManager };
