'use strict';
const BOT_QQ = '3055581141';
const id = (value) => (/^[1-9]\d{4,11}$/.test(String(value ?? '')) ? String(value) : null);
function audience(packet = {}) {
  const event = !!(packet.isNotice || packet.is_notice || packet.isEvent || packet.is_event);
  const qq = packet.isQq || packet.platform === 'qq';
  const privateChat = !!(
    packet.isPrivate ||
    packet.is_private ||
    packet.channel === 'qq_private' ||
    packet.channel === 'mc_private'
  );
  // Only the current body can address the bot; displayed quoted text/names are not calls.
  const body = String(packet.current_text ?? packet.message ?? '')
    .replace(/^\[回复 @[\s\S]*?\]\s*/, '')
    .trim();
  if (event || !qq || privateChat) {
    return {
      other: false,
      explicit:
        privateChat ||
        !!(
          packet.isAt ||
          packet.is_at ||
          packet.isExplicit ||
          packet.is_explicit ||
          packet.is_mentioned
        ),
      body,
    };
  }
  const bot = id(packet.bot_uin) || BOT_QQ;
  const structured = Array.isArray(packet.mention_ids);
  const targets = new Set(
    structured
      ? packet.mention_ids.map(String)
      : [
          ...body.matchAll(/\[CQ:at,qq=([^,\]]+)(?:,[^\]]*)?\]|[@＠]\s*([1-9]\d{4,11})(?!\d)/gi),
        ].map((m) => m[1] || m[2])
  );
  const replied = id(packet.reply_user_id);
  const botTarget = targets.has(bot);
  const others = [...targets].some((t) => t !== bot && t !== 'all');
  const named =
    /^(?:[@＠]\s*)?(?:小可小可|小可|可可|CoreNyan)(?![A-Za-z0-9_])|[@＠]\s*(?:小可|可可|CoreNyan)(?=[\s，,。！？!?：:]|$)/i.test(
      body
    );
  const flags = !!(
    packet.isAt ||
    packet.is_at ||
    packet.isExplicit ||
    packet.is_explicit ||
    packet.is_mentioned
  );
  const explicit = botTarget || (!others && (named || (!structured && flags)));
  const other =
    !explicit &&
    (others ||
      (replied && replied !== bot) ||
      (packet.reply_message_id && !replied) ||
      (!structured && /[@＠][^\s@＠，,。！？!?\[\]]+/.test(body)));
  return { other: !!other, explicit: explicit || (!other && replied === bot), body };
}
module.exports = { audience, BOT_QQ };
