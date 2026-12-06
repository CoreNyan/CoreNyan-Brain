const prompts = require('../prompt/templates.cjs');
const __prompt = require('../prompt/templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { log } = require('../../utils/logger');
const { getConfig } = require('../../config');
const { httpsAgent } = require('../../client/llm');
const { sharp } = require('../../utils/qq/emoji');
const { downloadBuffer } = require('../../utils/qq/vision');

const CORENYAN_ROOT = path.resolve(__dirname, '../../../');
const DEFAULT_REF_IMAGE = path.join(CORENYAN_ROOT, 'images/CoreNyan.png');
const GENERATED_DIR = path.join(CORENYAN_ROOT, 'images/generated');

const appearance = require('./character-appearance.cjs');

// 兴趣白名单正则：自己（小可/CoreNyan）、FreeCore服务器/群友/服主/生电生存建筑、布丁/下午茶、MC挖矿/方块冒险
const INTEREST_ALLOW_REGEX =
  /小可|可可|corenyan|你自己|本姑娘|自拍|立绘|头像|表情包|换脸|换成你|替换成你|变成你|如果.{0,6}是你|freecore|自由核心|服务器|主城|贸易中心|生电|生存|红石|机器|建筑|领地|公会|服主|lynnh|nurlme|村民拾八|rice|群友|玩家|布丁|pudding|甜点|下午茶|奶茶|冰饮|薯片|挖矿|矿洞|钻石|下界|末地|鞘翅|苦力怕|僵尸|骷髅|凋灵|末影龙|村民|铁傀儡|猫猫|小猫|mc|minecraft|我的世界|像素|方块/i;

// 明显无聊/违禁/不感兴趣或把小可当纯免费苦力画无关题材的黑名单
const INTEREST_DENY_REGEX =
  /色情|裸体|nsfw|r18|涩图|黄图|擦边|血腥|猎奇|政治|涉政|赌博|做题|写作业|高数|试卷|发票|证件|公章|二维码|条形码|帮我抠图|去水印|证件照|汽车广告|房地产|股票走势/i;

// 频次状态存储
const userDrawTimestamps = new Map(); // userKey -> number[]
const groupDrawTimestamps = new Map(); // groupKey -> number[]

function getPainterConfig(overrideConfig) {
  const cfg = overrideConfig || getConfig() || {};
  const imgCfg = cfg.image_llm || {};
  const llmCfg = cfg.llm || {};
  return {
    preset_id: imgCfg.preset_id || cfg.model_presets?.image,
    fallback_models: imgCfg.fallback_models || [],
    retry: imgCfg.retry,
    fallback_presets: cfg.model_fallbacks?.image || [],
    enabled: imgCfg.enabled !== false,
    base_url: String(
      imgCfg.base_url || llmCfg.base_url || 'https://moyuu.cc/v1/chat/completions'
    ).trim(),
    api_key: String(imgCfg.api_key ?? (cfg.model_presets ? '' : llmCfg.api_key) ?? '').trim(),
    model: String(imgCfg.model || 'gpt-image-2.5-web').trim(),
    fallback_model: String(
      imgCfg.fallback_model || (cfg.model_presets ? '' : 'gpt-image-2.6-web')
    ).trim(),
    api_mode: String(imgCfg.api_mode || 'auto')
      .trim()
      .toLowerCase(), // 'auto' | 'chat' | 'images' | 'workbuddy'
    size: String(imgCfg.size || 'auto')
      .trim()
      .toLowerCase(),
    timeout_ms: Number(imgCfg.timeout_ms) || 55000,
    character_reference_path: imgCfg.character_reference_path
      ? path.resolve(CORENYAN_ROOT, imgCfg.character_reference_path)
      : DEFAULT_REF_IMAGE,
    non_owner_cooldown_seconds: Number.isFinite(Number(imgCfg.non_owner_cooldown_seconds))
      ? Number(imgCfg.non_owner_cooldown_seconds)
      : 300,
    non_owner_hourly_limit: Number.isFinite(Number(imgCfg.non_owner_hourly_limit))
      ? Number(imgCfg.non_owner_hourly_limit)
      : 2,
    group_cooldown_seconds: Number.isFinite(Number(imgCfg.group_cooldown_seconds))
      ? Number(imgCfg.group_cooldown_seconds)
      : 120,
  };
}

/**
 * 检查小可是否对该绘画主题感兴趣
 */
function checkInterestTopic(promptText = '', mode = 'free', userMessage = '') {
  const combined = `${promptText} ${userMessage}`.trim();
  if (!combined) {
    return { interested: false, reason: 'EMPTY_PROMPT' };
  }
  if (INTEREST_DENY_REGEX.test(combined)) {
    return {
      interested: false,
      reason: 'DISLIKED_TOPIC',
      tsundereHint: __lang('m_b7ccc61355c3'),
    };
  }
  // 如果是例图替换成小可自己（replace_self），天然属于画小可自己，直接视为感兴趣
  if (
    mode === 'replace_self' ||
    /replace_self|换成小可|换成自己|替换成小可|替换成自己/i.test(mode)
  ) {
    return { interested: true, reason: 'SELF_REPLACEMENT' };
  }
  if (INTEREST_ALLOW_REGEX.test(combined)) {
    return { interested: true, reason: 'MATCHED_INTEREST' };
  }
  return {
    interested: false,
    reason: 'OUT_OF_INTEREST',
    tsundereHint: __lang('m_b188b4d33661'),
  };
}

/**
 * 检查使用频率限制（非 Owner 不能随意高频指挥小可画图）
 */
function checkRateLimit({
  userKey,
  groupKey,
  isOwner = false,
  isSpontaneous = false,
  now = Date.now(),
  painterConfig,
} = {}) {
  const policy = require('../agent/runtime.cjs').policy();
  if (policy.enabled && !policy.drawingRateLimitsEnabled) {
    return { allowed: true, reason: 'MODEL_DECIDES' };
  }
  const cfg = painterConfig || getPainterConfig();
  const CORENYAN_APPEARANCE_PROMPT = appearance.read();
  if (isOwner) {
    return { allowed: true, reason: 'OWNER_EXEMPT' };
  }
  const uKey = String(userKey || 'anonymous');
  const gKey = groupKey ? String(groupKey) : '';
  const hourAgo = now - 3600 * 1000;

  const userHistory = (userDrawTimestamps.get(uKey) || []).filter((ts) => ts > hourAgo);
  userDrawTimestamps.set(uKey, userHistory);

  const cooldownMs = Math.max(0, cfg.non_owner_cooldown_seconds * 1000);
  if (userHistory.length > 0) {
    const lastUserAt = userHistory[userHistory.length - 1];
    if (now - lastUserAt < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - (now - lastUserAt)) / 1000);
      return {
        allowed: false,
        reason: 'USER_COOLDOWN',
        waitSeconds: waitSec,
        tsundereHint: __lang('m_6c46ce4824d6', [Math.ceil(waitSec / 60)]),
      };
    }
  }

  if (userHistory.length >= cfg.non_owner_hourly_limit) {
    return {
      allowed: false,
      reason: 'USER_HOURLY_LIMIT',
      tsundereHint: __lang('m_b1a6d6fb4f4c'),
    };
  }

  if (gKey && !isSpontaneous) {
    const groupHistory = (groupDrawTimestamps.get(gKey) || []).filter((ts) => ts > hourAgo);
    groupDrawTimestamps.set(gKey, groupHistory);
    const grpCooldownMs = Math.max(0, cfg.group_cooldown_seconds * 1000);
    if (groupHistory.length > 0 && now - groupHistory[groupHistory.length - 1] < grpCooldownMs) {
      const waitSec = Math.ceil(
        (grpCooldownMs - (now - groupHistory[groupHistory.length - 1])) / 1000
      );
      return {
        allowed: false,
        reason: 'GROUP_COOLDOWN',
        waitSeconds: waitSec,
        tsundereHint: __lang('m_0f02a54406ee', [waitSec]),
      };
    }
  }

  return { allowed: true, reason: 'OK' };
}

function recordDrawUsage({ userKey, groupKey, now = Date.now() } = {}) {
  const hourAgo = now - 3600 * 1000;
  if (userKey) {
    const uKey = String(userKey);
    const list = (userDrawTimestamps.get(uKey) || []).filter((ts) => ts > hourAgo);
    list.push(now);
    userDrawTimestamps.set(uKey, list);
  }
  if (groupKey) {
    const gKey = String(groupKey);
    const list = (groupDrawTimestamps.get(gKey) || []).filter((ts) => ts > hourAgo);
    list.push(now);
    groupDrawTimestamps.set(gKey, list);
  }
}

function resetRateLimitsForTest() {
  userDrawTimestamps.clear();
  groupDrawTimestamps.clear();
}

/**
 * 将图片 Buffer 压缩转换为 data:image/jpeg;base64,... 供多模态模型参考
 */
async function bufferToDataUri(buf, maxDim = 768) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return null;
  }
  if (sharp) {
    try {
      const out = await sharp(buf, { animated: false, failOn: 'none' })
        .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .jpeg({ quality: 88 })
        .toBuffer();
      return `data:image/jpeg;base64,${out.toString('base64')}`;
    } catch (_) {}
  }
  return `data:image/png;base64,${buf.toString('base64')}`;
}

/**
 * 加载小可自身立绘参考图 (CoreNyan.png)
 */
let cachedSelfRefDataUri = null;
let cachedSelfRefPath = null;
async function getCoreNyanReferenceDataUri(customPath) {
  const targetPath = customPath || DEFAULT_REF_IMAGE;
  if (cachedSelfRefDataUri && cachedSelfRefPath === targetPath) {
    return cachedSelfRefDataUri;
  }
  try {
    if (!fs.existsSync(targetPath)) {
      return null;
    }
    const raw = fs.readFileSync(targetPath);
    cachedSelfRefDataUri = await bufferToDataUri(raw, 768);
    cachedSelfRefPath = targetPath;
    return cachedSelfRefDataUri;
  } catch (e) {
    log(__lang('m_cd2477bc348f'), e.message);
    return null;
  }
}

/**
 * 从模型响应 JSON 或文本中提取图片 Buffer 或 URL
 */
async function extractImageFromApiResponse(parsed, fetchFn = downloadBuffer) {
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  // 1. OpenAI /v1/images/generations 标准格式: { data: [ { b64_json } | { url } ] }
  if (Array.isArray(parsed.data) && parsed.data.length > 0) {
    const item = parsed.data[0];
    if (typeof item.b64_json === 'string' && item.b64_json.length > 64) {
      return Buffer.from(item.b64_json.replace(/^data:image\/[^;]+;base64,/i, ''), 'base64');
    }
    if (typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
      return await fetchFn(item.url);
    }
  }

  // 2. OpenAI / Gemini Chat Completions 格式: choices[0].message
  const msg = parsed.choices?.[0]?.message;
  if (msg) {
    // 2a. message.images / message.attachments / multipart content parts
    const parts = [
      ...(Array.isArray(msg.content) ? msg.content : []),
      ...(Array.isArray(msg.images) ? msg.images : []),
      ...(Array.isArray(msg.parts) ? msg.parts : []),
    ];
    for (const part of parts) {
      if (!part || typeof part !== 'object') {
        continue;
      }
      if (part.inline_data?.data) {
        return Buffer.from(part.inline_data.data, 'base64');
      }
      if (part.inlineData?.data) {
        return Buffer.from(part.inlineData.data, 'base64');
      }
      if (typeof part.b64_json === 'string') {
        return Buffer.from(part.b64_json, 'base64');
      }
      const imgUrl = part.image_url?.url || part.url || '';
      if (typeof imgUrl === 'string') {
        const b64Match = imgUrl.match(
          /^data:image\/[a-zA-Z0-9.+_-]+;base64,([A-Za-z0-9+/=\r\n]+)$/
        );
        if (b64Match) {
          return Buffer.from(b64Match[1], 'base64');
        }
        if (/^https?:\/\//i.test(imgUrl)) {
          return await fetchFn(imgUrl);
        }
      }
    }

    // 2b. message.content 字符串中包含 data:image/...;base64,... 或 markdown 图片链接
    const textContent = typeof msg.content === 'string' ? msg.content : '';
    if (textContent) {
      const dataUriMatch = textContent.match(
        /data:image\/[a-zA-Z0-9.+_-]+;base64,([A-Za-z0-9+/=\r\n]{100,})/
      );
      if (dataUriMatch) {
        return Buffer.from(dataUriMatch[1].replace(/\s+/g, ''), 'base64');
      }
      const mdUrlMatch =
        textContent.match(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i) ||
        textContent.match(/(https?:\/\/[^\s"'<>]+\.(?:png|jpe?g|webp)(?:\?[^\s"'<>]*)?)/i);
      if (mdUrlMatch && mdUrlMatch[1]) {
        return await fetchFn(mdUrlMatch[1]);
      }
    }
  }

  // 3. Gemini native candidates[0].content.parts
  const candParts = parsed.candidates?.[0]?.content?.parts;
  if (Array.isArray(candParts)) {
    for (const p of candParts) {
      const b64 = p?.inlineData?.data || p?.inline_data?.data;
      if (typeof b64 === 'string' && b64.length > 64) {
        return Buffer.from(b64, 'base64');
      }
    }
  }

  return null;
}

/**
 * 发送 HTTP/HTTPS JSON 请求
 */
function postJson(urlStr, apiKey, payload, timeoutMs = 55000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let hardTimer = null;
    const finish = (err, val) => {
      if (settled) {
        return;
      }
      settled = true;
      if (hardTimer) {
        clearTimeout(hardTimer);
      }
      if (err) {
        reject(err);
      } else {
        resolve(val);
      }
    };
    try {
      const urlObj = new URL(urlStr);
      const isHttps = urlObj.protocol === 'https:';
      const client = isHttps ? https : http;
      const bodyStr = JSON.stringify(payload);
      const req = require('../../client/api-records.cjs').request(client, {
        purpose: 'image-generation',
        model: payload.model,
      })(
        {
          hostname: urlObj.hostname,
          port: urlObj.port || (isHttps ? 443 : 80),
          path: urlObj.pathname + urlObj.search,
          method: 'POST',
          agent: isHttps ? httpsAgent : undefined,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            'Content-Length': Buffer.byteLength(bodyStr),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = JSON.parse(raw);
            } catch (_) {}
            finish(null, { statusCode: res.statusCode, json, raw });
          });
          res.on('error', (e) => finish(e));
        }
      );
      hardTimer = setTimeout(() => {
        req.destroy();
        finish(new Error(`IMAGE_API_TIMEOUT (${timeoutMs}ms)`));
      }, timeoutMs);
      if (hardTimer.unref) {
        hardTimer.unref();
      }
      req.on('timeout', () => {
        req.destroy();
        finish(new Error(`IMAGE_API_TIMEOUT (${timeoutMs}ms)`));
      });
      req.on('error', (e) => finish(e));
      req.write(bodyStr);
      req.end();
    } catch (err) {
      finish(err);
    }
  });
}

/**
 * 在 replace_self（把例图中的人��成小可）模式下，先用视觉模型提取群友例图的【画风/上色/笔触】与【构图/姿势/背景/镜头描述】，
 * 严禁把群友例图像素直接传给生图模型做图生图（防止生图模型偷懒直接保留原图角色只加一只手），
 * 同时严格锁定原图的艺术画风（防止被小可参考立绘的淡彩草图画风带偏）！
 */
async function extractSceneFromUserImage(userImageBuffer) {
  if (!Buffer.isBuffer(userImageBuffer) || userImageBuffer.length === 0) {
    return '';
  }
  try {
    const cfg = getConfig() || {};
    const vision = cfg.vision_llm || { ...cfg.llm, model: cfg.llm?.vision_model || cfg.llm?.model };
    const dataUri = await bufferToDataUri(userImageBuffer, 640);
    if (!dataUri) {
      return '';
    }
    const visionModel = vision.model;
    const promptText = prompts.render('image/scene-extract.txt');
    const payload = {
      model: visionModel,
      temperature: 0.2,
      max_tokens: 600,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: promptText },
            { type: 'image_url', image_url: { url: dataUri } },
          ],
        },
      ],
    };
    for (const candidate of require('../../config/model-route.cjs').expandModelRoute([
      vision,
      ...(cfg.model_fallbacks?.vision || []),
    ])) {
      if (!candidate.base_url || !candidate.api_key) {
        continue;
      }
      try {
        const res = await postJson(
          candidate.base_url,
          candidate.api_key,
          { ...payload, model: candidate.model },
          candidate.timeout_ms || 25000
        );
        const content = (res.json?.choices?.[0]?.message?.content || '').trim();
        if (content && !content.includes('抱歉') && !content.includes('无法识别')) {
          return content;
        }
        if (
          !require('../../config/preset-fallback.cjs').mayFallback({
            ok: false,
            code: 'API_ERROR',
            error: JSON.stringify(res.json?.error || {}),
          })
        ) {
          break;
        }
      } catch (error) {
        log(__lang('m_893309320871'), candidate.preset_id || candidate.model);
      }
    }
  } catch (e) {
    log(__lang('m_4e08d5236e32'), e.message);
  }
  return '';
}

/**
 * 调用配置的图片生成模型生成图像
 */
async function callImageModelSingle({
  prompt,
  mode = 'free',
  includeSelfReference = false,
  userImageBuffer = null,
  userImageUrl = '',
  continuityImageBuffer = null,
  painterConfig,
  requestFn = postJson,
  fetchFn = downloadBuffer,
  sceneExtractorFn = extractSceneFromUserImage,
} = {}) {
  const cfg = painterConfig || getPainterConfig();
  const CORENYAN_APPEARANCE_PROMPT = appearance.read();
  if (!cfg.enabled) {
    return { ok: false, code: 'DISABLED', error: __lang('m_53228116fe5c') };
  }
  if (!cfg.api_key) {
    return { ok: false, code: 'NO_API_KEY', error: __lang('m_fec50e0028f2') };
  }

  const needsSelfRef =
    includeSelfReference ||
    require('./drawing-reference.cjs').needsCoreNyanReference({ prompt, mode });
  const selfRefUri = needsSelfRef
    ? await getCoreNyanReferenceDataUri(cfg.character_reference_path)
    : null;
  if (needsSelfRef && !selfRefUri) {
    return { ok: false, code: 'SELF_REFERENCE_UNAVAILABLE', error: __lang('m_458e618c19a3') };
  }

  let rawUserBuf =
    Buffer.isBuffer(userImageBuffer) && userImageBuffer.length > 0 ? userImageBuffer : null;
  if (!rawUserBuf && userImageUrl && /^https?:\/\//i.test(userImageUrl)) {
    try {
      const dl = await fetchFn(userImageUrl);
      if (dl && dl.length > 0) {
        rawUserBuf = dl;
      }
    } catch (e) {
      log(__lang('m_389c0c30fe7a'), e.message);
    }
  }
  if (userImageUrl && !rawUserBuf) {
    return { ok: false, code: 'REFERENCE_DOWNLOAD_FAILED', error: __lang('m_31ddd77cb49a') };
  }
  const userImgUri = rawUserBuf ? await bufferToDataUri(rawUserBuf, 640) : null;

  const continuityUri = Buffer.isBuffer(continuityImageBuffer)
    ? await bufferToDataUri(continuityImageBuffer, 640)
    : null;
  const continuityRule = continuityUri
    ? require('../prompt/templates.cjs').render('image/animation-continuity.txt')
    : '';
  let extractedSceneDesc = '';
  if (mode === 'replace_self' && rawUserBuf && typeof sceneExtractorFn === 'function') {
    extractedSceneDesc = await sceneExtractorFn(rawUserBuf);
  }

  const fullInstruction = prompts.render('image/draw.txt', {
    continuity: continuityRule,
    style: prompts.render(
      mode === 'replace_self' ? 'image/style-preserve.txt' : 'image/style-new.txt'
    ),
    source: userImgUri ? prompts.render('image/source-reference.txt') : '',
    appearance: needsSelfRef ? CORENYAN_APPEARANCE_PROMPT : '',
    reference: selfRefUri ? __prompt('m_7a6c7604343d') : '',
    replacement:
      mode === 'replace_self'
        ? prompts.render('image/replacement.txt', {
            scene: extractedSceneDesc
              ? prompts.render('image/scene.txt', { scene: extractedSceneDesc })
              : '',
          })
        : '',
    request: prompt,
  });

  if (cfg.api_mode === 'workbuddy') {
    return require('./workbuddy-image.cjs').generate({
      config: cfg,
      prompt: fullInstruction,
      images: [userImgUri, selfRefUri, continuityUri].filter(Boolean),
      request: requestFn,
      extract: (json) => extractImageFromApiResponse(json, fetchFn),
    });
  }

  const isGptImageModel = /^gpt-image/i.test(cfg.model);
  const isImagesEndpoint = cfg.api_mode === 'images' || /\/images\/generations/i.test(cfg.base_url);
  const chatUrl = /\/images\/(generations|edits)/i.test(cfg.base_url)
    ? cfg.base_url.replace(/\/images\/(generations|edits).*$/i, '/chat/completions')
    : cfg.base_url;
  const imagesUrl = /\/chat\/completions|\/images\/edits/i.test(cfg.base_url)
    ? cfg.base_url.replace(/(\/chat\/completions|\/images\/edits).*$/i, '/images/generations')
    : cfg.base_url;
  const editsUrl = /\/chat\/completions|\/images\/generations/i.test(cfg.base_url)
    ? cfg.base_url.replace(/(\/chat\/completions|\/images\/generations).*$/i, '/images/edits')
    : cfg.base_url.replace(/\/+$/, '') + '/images/edits';

  // 决定是否尝试 Chat Completions 多模态生图：
  // 注意：gpt-image-2/2.5/2.6-web 在 /v1/chat/completions 下只会返回纯文本寒暄而不吐图片二进制，
  // 只有明确配置了非 gpt-image 的多模态生图模型（或强制 api_mode === 'chat'）时才走 Chat 端点。
  const chatModelToUse =
    isGptImageModel && selfRefUri && cfg.fallback_model && !/^gpt-image/i.test(cfg.fallback_model)
      ? cfg.fallback_model
      : cfg.model;
  const shouldTryChat =
    cfg.api_mode === 'chat' || (!isImagesEndpoint && !/^gpt-image/i.test(chatModelToUse));

  if (shouldTryChat) {
    const contentParts = [{ type: 'text', text: fullInstruction }];
    if (userImgUri) {
      contentParts.push({ type: 'image_url', image_url: { url: userImgUri } });
    }
    if (selfRefUri) {
      contentParts.push({ type: 'image_url', image_url: { url: selfRefUri } });
    }

    if (continuityUri) {
      contentParts.push({ type: 'image_url', image_url: { url: continuityUri } });
    }
    const chatPayload = {
      model: chatModelToUse,
      messages: [{ role: 'user', content: contentParts }],
      max_tokens: 4096,
    };

    try {
      const res = await requestFn(chatUrl, cfg.api_key, chatPayload, cfg.timeout_ms);
      if (res.json && !res.json.error) {
        const imgBuf = await extractImageFromApiResponse(res.json, fetchFn);
        if (imgBuf && imgBuf.length > 128) {
          return { ok: true, buffer: imgBuf, model: chatModelToUse };
        }
      }
      const textPreview =
        typeof res.json?.choices?.[0]?.message?.content === 'string'
          ? res.json.choices[0].message.content.replace(/\s+/g, ' ').slice(0, 120)
          : '';
      const errMsg =
        res.json?.error?.message ||
        (textPreview
          ? __lang('m_d8a4ede58cf7', [res.statusCode, textPreview])
          : `HTTP ${res.statusCode}`);
      log(__lang('m_d63e69aae190', [chatModelToUse, errMsg]));
      const failure = {
        ok: false,
        code: 'API_ERROR',
        category: res.json?.error?.code,
        error: errMsg,
      };
      if (
        cfg.api_mode === 'chat' ||
        !require('../../config/preset-fallback.cjs').mayFallback(failure)
      ) {
        return failure;
      }
    } catch (err) {
      log(__lang('m_be8c22acee6c', [chatModelToUse]), err.message);
      if (cfg.api_mode === 'chat') {
        return { ok: false, code: 'NETWORK_ERROR', error: err.message };
      }
    }
  }

  const imageModelsToTry = [];
  for (const m of [cfg.model, cfg.fallback_model]) {
    if (m && /^gpt-image/i.test(m) && !imageModelsToTry.includes(m)) {
      imageModelsToTry.push(m);
    }
  }
  if (imageModelsToTry.length === 0) {
    imageModelsToTry.push(cfg.model);
  }

  // 优先通道：当有参考图（群友原图 rawUserBuf 或小可立绘 selfRefUri）且使用 gpt-image-* 时，
  // 走 /v1/images/edits JSON 端点（携带 images: [{ image_url }] 数组），实现真正的基于原图替换！
  const editImages = [];
  if (userImgUri) {
    editImages.push({ image_url: userImgUri });
  }
  if (selfRefUri) {
    editImages.push({ image_url: selfRefUri });
  }
  if (continuityUri) {
    editImages.push({ image_url: continuityUri });
  }

  let lastError = { ok: false, code: 'API_ERROR', error: __lang('m_d0d992465815') };

  if (editImages.length > 0 && imageModelsToTry.some((m) => /^gpt-image/i.test(m))) {
    const editsPrompt = prompts.render(
      mode === 'replace_self' && userImgUri
        ? 'image/edits-replace.txt'
        : userImgUri
          ? 'image/edits-source.txt'
          : 'image/edits-self.txt',
      {
        request: prompt,
        scene: extractedSceneDesc
          ? prompts.render('image/original-scene.txt', { scene: extractedSceneDesc })
          : '',
        reference: selfRefUri ? __prompt('m_7d31e4aab8d7') : '',
        appearance: selfRefUri ? CORENYAN_APPEARANCE_PROMPT : '',
      }
    );

    for (const imgModel of imageModelsToTry) {
      if (!/^gpt-image/i.test(imgModel)) {
        continue;
      }
      try {
        // 重要：当 size 为 'auto' 时，严禁在 JSON 中传递 size 字段（chatgpt2api_worker 收到字面量 "auto" 会挂起超时；
        // 省略 size 字段时，后端会自动根据 Image 1 原图的宽高比原样输出 16:9 / 9:16 / 4:3 高清图！）
        const editPayload = {
          model: imgModel,
          prompt: (continuityRule + '\n' + editsPrompt).slice(0, 3800),
          images: editImages,
          n: 1,
        };
        if (cfg.size && cfg.size !== 'auto') {
          editPayload.size = cfg.size;
        }

        log(__lang('m_aa96240fa493', [imgModel, editImages.length, cfg.size || 'auto']));
        const res = await requestFn(editsUrl, cfg.api_key, editPayload, cfg.timeout_ms);
        if (res.json && !res.json.error) {
          const imgBuf = await extractImageFromApiResponse(res.json, fetchFn);
          if (imgBuf && imgBuf.length > 128) {
            return { ok: true, buffer: imgBuf, model: imgModel };
          }
        }
        const errMsg = res.json?.error?.message || `HTTP ${res.statusCode}`;
        lastError = {
          ok: false,
          code: 'API_ERROR',
          category: res.json?.error?.code,
          error: errMsg,
        };
        if (!require('../../config/preset-fallback.cjs').mayFallback(lastError)) {
          return lastError;
        }
        log(__lang('m_e24dd117094c', [imgModel, errMsg]));
      } catch (err) {
        lastError = { ok: false, code: 'NETWORK_ERROR', error: err.message };
        log(__lang('m_951f15057578', [imgModel, err.message]));
      }
    }
  }

  // A requested source image must never silently become text-only generation.
  if (userImgUri || selfRefUri) {
    return { ...lastError, error: '参考图生图未成功：' + lastError.error };
  }

  // 兜底通道：调用 /v1/images/generations 纯文本生图
  // 重要：该接口是纯文本生图，不能挂载图片文件，因此绝不能在 prompt 里出现 "ATTACHED REFERENCE IMAGE" 或 "replace_self"，
  // 否则 gpt-image-*-web 会拒绝出图并反问“请先上传需要替换的目标图和参考图”！
  const cleanUserPrompt = String(prompt || '')
    .replace(
      /将图中角色替换为|把图中角色替换成|把这张梗图里的角色替换成|保留原图构图与动作梗点[，,]?\s*|把图里的人换成/g,
      '画出'
    )
    .trim();
  const imagesPrompt = prompts.render('image/text-only.txt', {
    appearance: needsSelfRef ? CORENYAN_APPEARANCE_PROMPT : '',
    replacement:
      mode === 'replace_self'
        ? prompts.render('image/text-replacement.txt', {
            scene: extractedSceneDesc
              ? prompts.render('image/text-scene.txt', { scene: extractedSceneDesc })
              : '',
          })
        : '',
    request: cleanUserPrompt || prompt,
  });

  for (const imgModel of imageModelsToTry) {
    try {
      const imgPayload = {
        model: imgModel,
        prompt: imagesPrompt.slice(0, 3800),
        n: 1,
      };
      if (cfg.size && cfg.size !== 'auto') {
        imgPayload.size = cfg.size;
      }
      const res = await requestFn(imagesUrl, cfg.api_key, imgPayload, cfg.timeout_ms);
      if (res.json && !res.json.error) {
        const imgBuf = await extractImageFromApiResponse(res.json, fetchFn);
        if (imgBuf && imgBuf.length > 128) {
          return { ok: true, buffer: imgBuf, model: imgModel };
        }
      }
      const errMsg = res.json?.error?.message || `HTTP ${res.statusCode}`;
      lastError = { ok: false, code: 'API_ERROR', category: res.json?.error?.code, error: errMsg };
      if (!require('../../config/preset-fallback.cjs').mayFallback(lastError)) {
        return lastError;
      }
      log(__lang('m_910c05e5a2bd', [imgModel, errMsg]));
    } catch (err) {
      lastError = { ok: false, code: 'NETWORK_ERROR', error: err.message };
      log(__lang('m_7916b3d872c4', [imgModel, err.message]));
    }
  }
  return lastError;
}

async function callImageModel(options = {}) {
  const cfg = options.painterConfig || getPainterConfig();
  if (cfg.enabled === false) {
    return { ok: false, code: 'DISABLED', error: __lang('m_53228116fe5c') };
  }
  const imageRoute = require('./image-route.cjs');
  const route = imageRoute.routeImages(
    require('../../config/model-route.cjs').expandModelRoute([
      cfg,
      ...(cfg.fallback_presets || []).map((settings) =>
        getPainterConfig({ model_presets: {}, image_llm: settings })
      ),
    ]),
    imageRoute.needsReference(options)
  );
  if (!route.length) {
    return {
      ok: false,
      code: 'API_ERROR',
      category: 'IMAGE_CAPABILITY_UNAVAILABLE',
      error: require('../../../lang/workbuddy-image.json').noCompatibleModel,
    };
  }
  let result;
  let cursor = 0;
  const states = route.map(() => ({ count: 0, retries: new Map(), last: null }));
  const limit = require('../../client/llm/retry-policy').createRetryPolicy({
    llm: cfg,
  }).maxAttempts;
  const deadline = Date.now() + cfg.timeout_ms;
  for (let attempt = 0; attempt < limit; attempt++) {
    let i = -1;
    let rule;
    for (let scan = 0; scan < route.length; scan++) {
      const candidate = cursor++ % route.length;
      rule = require('../../client/llm/retry-policy').routeRetry(
        route[candidate],
        states[candidate]
      );
      if (rule.allowed) {
        i = candidate;
        break;
      }
    }
    if (i < 0 || Date.now() >= deadline) {
      break;
    }
    const state = states[i];
    if (state.count) {
      state.retries.set(rule.key, (state.retries.get(rule.key) || 0) + 1);
      await new Promise((r) =>
        setTimeout(r, Math.min(rule.delayMs, Math.max(0, deadline - Date.now())))
      );
    }
    if (Date.now() >= deadline) {
      break;
    }
    result = await callImageModelSingle({
      ...options,
      painterConfig: {
        ...route[i],
        timeout_ms: Math.max(
          1,
          Math.floor((deadline - Date.now()) / Math.min(route.length, limit - attempt))
        ),
      },
    });
    state.count++;
    state.last = result;
    if (result?.ok || !require('../../config/preset-fallback.cjs').mayFallback(result)) {
      return { ...result, presetId: route[i].preset_id };
    }
    if (i + 1 < route.length) {
      log(
        '[MODEL_FALLBACK] image:',
        route[i].preset_id,
        '->',
        route[i + 1].preset_id,
        'reason=',
        result.code
      );
    }
  }
  return result;
}

/**
 * 规范化输出 PNG/JPEG 并登记到 safety/media.cjs 白名单
 */
async function finalizeGeneratedImage(rawBuffer, { persistToDisk = true } = {}) {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length < 128) {
    throw new Error('INVALID_GENERATED_IMAGE_BUFFER');
  }
  let finalBuf = rawBuffer;
  if (sharp) {
    try {
      finalBuf = await sharp(rawBuffer, { animated: false, failOn: 'none' })
        .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
        .png({ compressionLevel: 8 })
        .toBuffer();
    } catch (_) {
      finalBuf = rawBuffer;
    }
  }
  if (persistToDisk) {
    try {
      if (!fs.existsSync(GENERATED_DIR)) {
        fs.mkdirSync(GENERATED_DIR, { recursive: true });
      }
      const filename = `draw_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.png`;
      fs.writeFileSync(path.join(GENERATED_DIR, filename), finalBuf);
      // 只保留最近 40 张生成图，防止磁盘膨胀
      const files = fs
        .readdirSync(GENERATED_DIR)
        .filter((f) => f.startsWith('draw_') && f.endsWith('.png'))
        .sort();
      while (files.length > 40) {
        const old = files.shift();
        try {
          fs.unlinkSync(path.join(GENERATED_DIR, old));
        } catch (_) {}
      }
    } catch (_) {}
  }

  require('../../safety/media.cjs').approve(finalBuf);
  return finalBuf;
}

/**
 * 供 dispatcher.js 工具循环调用的统一入口
 * 支持语法:
 *   [TOOL: draw_image("画面描述", "mode: self | replace_self | free", "可选例图URL")]
 */
async function generateArtwork(parsedArgs = [], context = {}) {
  const prompt = String(parsedArgs[0] || '').trim();
  const rawMode = String(parsedArgs[1] || '')
    .trim()
    .toLowerCase();
  const explicitRefUrl = String(parsedArgs[2] || '').trim();

  const {
    isOwner = false,
    userId = '',
    nickname = '',
    groupId = '',
    isPrivate = false,
    packets = [],
    lastPacket = null,
    painterConfig,
    callModelFn = callImageModel,
    persistToDisk = true,
  } = context;

  const userMessage = packets.map((p) => p.message || '').join('；');
  // 检测是否为玩家直接要求画图，还是小可自己即兴作画
  const isUserCommanded =
    /画|绘|来一张|整一张|生成.{0,4}图|把.{0,8}换成你|把.{0,8}替换成|换脸|p图|改图/i.test(
      userMessage
    );
  const isSpontaneous = !isUserCommanded;

  const { userImageUrl, userImageBuffer, invalidExplicitReference } =
    require('./drawing-reference.cjs').resolveDrawingReference(explicitRefUrl, context);
  if (invalidExplicitReference) {
    return {
      ok: false,
      status: 'UNVERIFIED_REFERENCE_IMAGE',
      toolMessage: __prompt('m_654d2eae680d'),
    };
  }

  const mode =
    rawMode === 'replace_self' ||
    (userImageUrl &&
      /换成你|换成小可|替换成你|替换成小可|变成你|用你的形象/i.test(`${prompt} ${userMessage}`))
      ? 'replace_self'
      : rawMode || 'self';

  // 1. 兴趣范围校验（无论是谁要求，小可只画自己感兴趣的事物：自己、FreeCore、布丁、MC日常等）
  const interest = require('../agent/runtime.cjs').policy().enabled
    ? { interested: true }
    : checkInterestTopic(prompt, mode, userMessage);
  if (!interest.interested) {
    log(__lang('m_553e66b27c66', [interest.reason, prompt.slice(0, 60)]));
    return {
      ok: false,
      status: 'REFUSED_INTEREST',
      toolMessage: __prompt('m_774b4e5854a4', [interest.tsundereHint]),
    };
  }

  // 2. 非 Owner 频次与冷却校验
  const userKey = userId ? `qq:${userId}` : `mc:${nickname || 'unknown'}`;
  const groupKey = !isPrivate && groupId ? `group:${groupId}` : '';
  const rate = checkRateLimit({
    userKey,
    groupKey,
    isOwner,
    isSpontaneous,
    painterConfig,
  });
  if (!rate.allowed) {
    log(__lang('m_7c845bcf26b1', [userKey, rate.reason]));
    return {
      ok: false,
      status: 'REFUSED_RATE_LIMIT',
      toolMessage: __prompt('m_ae38632c2310', [rate.tsundereHint]),
    };
  }

  if (mode === 'replace_self' && !userImageUrl && !userImageBuffer) {
    return {
      ok: false,
      status: 'MISSING_REFERENCE_IMAGE',
      toolMessage: __prompt('m_386ccd0c8938'),
    };
  }

  // 3. 调用图像生成模型
  log(
    __lang('m_f8e903a5d91e', [
      mode,
      isSpontaneous,
      Boolean(userImageUrl || userImageBuffer),
      prompt.slice(0, 80),
    ])
  );
  const senderMessages = packets
    .filter((p) => String(p.userId || '') === String(lastPacket?.userId || userId || ''))
    .map((p) => p.message || '')
    .join('；');
  const includeSelfReference = require('./drawing-reference.cjs').needsCoreNyanReference({
    prompt,
    mode,
    userMessage: senderMessages,
  });
  const drawingPrompt =
    includeSelfReference && mode !== 'replace_self'
      ? prompt + require('../prompt/templates.cjs').render('image/separate-characters.txt')
      : prompt;
  log(__lang('m_35c4960a2264', [Boolean(userImageUrl || userImageBuffer), includeSelfReference]));
  const genResult = await callModelFn({
    prompt: drawingPrompt,
    mode,
    includeSelfReference,
    userImageBuffer,
    continuityImageBuffer: context.animationContinuity,
    userImageUrl,
    painterConfig,
  });

  if (!genResult || !genResult.ok || !Buffer.isBuffer(genResult.buffer)) {
    const errDetail = genResult?.error || __lang('m_d0d992465815');
    log(__lang('m_1276f7ae192a', [genResult?.code, errDetail]));
    const unavailableHint = isOwner
      ? __prompt('m_3be544715dfe', [errDetail])
      : __prompt('m_2099d7575a9e', [errDetail]);
    return {
      ok: false,
      status: 'MODEL_UNAVAILABLE',
      error: genResult?.code || 'IMAGE_GENERATION_FAILED',
      toolMessage: __lang('m_9ecfa3824252', [errDetail, unavailableHint]),
    };
  }

  const finalBuf = await finalizeGeneratedImage(genResult.buffer, { persistToDisk });
  recordDrawUsage({ userKey, groupKey });

  return {
    ok: true,
    status: 'DRAWN',
    imageBuffer: finalBuf,
    imageBase64: finalBuf.toString('base64'),
    mode,
    isSpontaneous,
    toolMessage: __prompt('m_dd4c89f59140'),
  };
}

module.exports = {
  get CORENYAN_APPEARANCE_PROMPT() {
    return appearance.read();
  },
  getPainterConfig,
  checkInterestTopic,
  checkRateLimit,
  recordDrawUsage,
  resetRateLimitsForTest,
  getCoreNyanReferenceDataUri,
  extractSceneFromUserImage,
  extractImageFromApiResponse,
  callImageModel,
  finalizeGeneratedImage,
  generateArtwork,
};
