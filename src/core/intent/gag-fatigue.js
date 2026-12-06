const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');

// Tracks repetitive childish/low-value gags (e.g., pudding/food emoji spam, "给你吃布丁",
// "清仓大甩卖", calling "机器人/人机/bot", begging for money, empty pokes/question marks)
// so CoreNyan engages once like treating a kid, then brushes off or ignores repeats!

const SENDER_WINDOW_MS = 30 * 60 * 1000; // 30 minutes per user per gag category
const CHANNEL_WINDOW_MS = 10 * 60 * 1000; // 10 minutes across the whole group for viral copycat gags

const senderGagLedger = new Map(); // `${convKey}:${senderId}:${category}` -> { count, repliedCount, firstAt, lastAt }
const channelGagLedger = new Map(); // `${convKey}:${category}` -> { count, repliedCount, firstAt, lastAt }

// Compress repeated emojis or characters (e.g., 200x 🍮 -> 🍮🍮🍮) to avoid prompt bloat & over-excitement
function compressRepeatedChars(text) {
  if (typeof text !== 'string' || !text) {
    return '';
  }
  // Collapse 4+ identical astral emojis / grapheme clusters or BMP characters down to 3
  return text
    .replace(
      /(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*\1(?:\s*\1){2,}/gu,
      '$1$1$1'
    )
    .replace(/(.)\1{5,}/gu, '$1$1$1');
}

function stripAddressing(raw) {
  return String(raw || '')
    .replace(/^\[回复 @[\s\S]*?\]\s*/u, '')
    .replace(/\[CQ:at,[^\]]*\]/giu, '')
    .replace(
      /[@＠]\s*(?:【小可】CoreNyan|小可小可|CoreNyan|小可|可可|傲娇机器人|3055581141)\b/giu,
      ''
    )
    .replace(/^(?:小可小可|小可|可可|CoreNyan)[，,。！？!?~～：:\s]*/iu, '')
    .trim();
}

function classifyLowValueGag(packet) {
  if (!packet || packet.isEvent || packet.is_event || packet.isNotice || packet.is_notice) {
    return null;
  }
  if (packet.essentialHelp === true) {
    return null;
  }
  if (
    packet.imageUrls?.length ||
    packet.image_urls?.length ||
    /\[图片:/.test(String(packet.message || ''))
  ) {
    return null;
  }

  const raw = String(packet.current_text ?? packet.message ?? '');
  // Never classify genuine server/gameplay questions as low-value gags
  if (
    /(?:怎么|如何|为什么|为啥|在哪|哪里|多少|能不能|可以吗|报错|进不去|连不上|崩了|卡死|圈地|领地|认领|区块|刷新|重置|私聊|私信|假人|公会|皮肤|正版|离线|绑定|地址|端口|种子|指令|命令|客户端|整合包|白名单)/i.test(
      raw
    ) &&
    !/(?:清仓大甩卖|汉堡|布丁|烤鸡|皮蛋粥)/u.test(raw)
  ) {
    return null;
  }

  const body = stripAddressing(raw);
  const emojiMatches = [...body.matchAll(/\p{Extended_Pictographic}/gu)];
  const nonEmojiText = body.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D|\s/gu, '');

  // 1. Pudding / food feeding / persona snack bait (🍮, 布丁, 烤鸡, 皮蛋粥, 汉堡甩卖, 请你吃/喂你吃/送你吃)
  if (
    /🍮|布丁|烤鸡|皮蛋瘦?肉?粥/u.test(body) ||
    /(?:清仓大甩卖|甩卖).{0,20}(?:汉堡|🍔|布丁|🍮)/u.test(body) ||
    /(?:送你|给你|喂你|请你|赏你).{0,10}(?:吃|喝)?[🍮🍔🍰🍓🍬🍭🍗🍖🍕]{1,}/u.test(body)
  ) {
    return { category: 'food_gag', label: __lang('m_0f925e8dd9d1') };
  }

  // 2. Pure emoji wall / repeated emoji spam (e.g., >= 5 emojis with very little meaningful text)
  if (emojiMatches.length >= 5 && nonEmojiText.length <= 16) {
    return { category: 'emoji_spam', label: __lang('m_a76c8fc7abd4') };
  }

  // 3. Robot / AI / bot / 人机 teasing
  if (
    /(?:^|[^a-zA-Z])(?:ai|bot)(?:$|[^a-zA-Z])|机器人|人机|人工智障|大模型|程序/iu.test(body) &&
    body.length <= 30
  ) {
    return { category: 'bot_tease', label: __lang('m_a9ff88b0c114') };
  }

  // 4. Begging for money / H-coins / items ("给我钱", "V我50", "爆金币", "发红包")
  if (
    /(?:给我|送我|发我|赏我|借我|v我|V我).{0,6}(?:点|些|一?点)?(?:钱|金币|h币|hb|红包|钻石|50)|爆金币/iu.test(
      body
    ) &&
    body.length <= 28
  ) {
    return { category: 'beg_money', label: __lang('m_a0a2b37e27d5') };
  }

  // 5. Bare punctuation / empty poke / meaningless single-word bait ("？", "。。。", "666", "略略略", "哈哈哈")
  if (/^(?:[?？!！。.~～…6哈嘿呵哼切略哇喔哦啊诶]+)$/u.test(body)) {
    return { category: 'empty_tease', label: __lang('m_4a53a797adf4') };
  }

  return null;
}

function pruneMap(map, now, windowMs) {
  if (map.size <= 512) {
    return;
  }
  for (const [k, v] of map) {
    if (now - v.lastAt > windowMs) {
      map.delete(k);
    }
  }
}

function evaluatePacketGag(packet, convKey, now = Date.now()) {
  const gag = classifyLowValueGag(packet);
  if (!gag || !convKey) {
    return null;
  }

  const senderId = String(
    packet.userId ||
      packet.user_id ||
      packet.sender_uuid ||
      packet.mcName ||
      packet.nickname ||
      'anon'
  );
  const sKey = `${convKey}:${senderId}:${gag.category}`;
  const cKey = `${convKey}:${gag.category}`;

  pruneMap(senderGagLedger, now, SENDER_WINDOW_MS);
  pruneMap(channelGagLedger, now, CHANNEL_WINDOW_MS);

  let sRec = senderGagLedger.get(sKey);
  if (!sRec || now - sRec.lastAt > SENDER_WINDOW_MS) {
    sRec = { count: 0, repliedCount: 0, firstAt: now, lastAt: now };
  }
  sRec.count += 1;
  sRec.lastAt = now;
  senderGagLedger.set(sKey, sRec);

  let cRec = channelGagLedger.get(cKey);
  if (!cRec || now - cRec.lastAt > CHANNEL_WINDOW_MS) {
    cRec = { count: 0, repliedCount: 0, firstAt: now, lastAt: now };
  }
  cRec.count += 1;
  cRec.lastAt = now;
  channelGagLedger.set(cKey, cRec);

  // Effective prior replies: if THIS user already got a reply on this gag within 30m,
  // OR the group already played this exact gag >= 2 times within 10m, CoreNyan gets bored!
  const priorRepliedForSender = sRec.repliedCount;
  const priorRepliedInChannel = cRec.repliedCount;

  let action = 'brief_once'; // 1st time: play along / brush off in 1 short sentence like treating a kid
  if (
    priorRepliedForSender >= 1 ||
    (sRec.count >= 2 && priorRepliedInChannel >= 1) ||
    priorRepliedInChannel >= 2
  ) {
    action = 'ignore'; // 2nd+ time: bored, stop indulging and stay silent!
  }

  return {
    ...gag,
    senderKey: sKey,
    channelKey: cKey,
    senderCount: sRec.count,
    channelCount: cRec.count,
    priorRepliedForSender,
    priorRepliedInChannel,
    action,
  };
}

function markGagReplied(packets, convKey, now = Date.now()) {
  if (!Array.isArray(packets) || !convKey) {
    return;
  }
  const seenSenderKeys = new Set();
  const seenChannelKeys = new Set();
  for (const p of packets) {
    const info = p?.gagFatigue;
    if (!info) {
      continue;
    }
    if (info.senderKey && !seenSenderKeys.has(info.senderKey)) {
      seenSenderKeys.add(info.senderKey);
      const sRec = senderGagLedger.get(info.senderKey);
      if (sRec) {
        sRec.repliedCount += 1;
        sRec.lastAt = now;
      }
    }
    if (info.channelKey && !seenChannelKeys.has(info.channelKey)) {
      seenChannelKeys.add(info.channelKey);
      const cRec = channelGagLedger.get(info.channelKey);
      if (cRec) {
        cRec.repliedCount += 1;
        cRec.lastAt = now;
      }
    }
  }
}

function resetGagLedgersForTest() {
  senderGagLedger.clear();
  channelGagLedger.clear();
}

module.exports = {
  compressRepeatedChars,
  classifyLowValueGag,
  evaluatePacketGag,
  markGagReplied,
  resetGagLedgersForTest,
};
