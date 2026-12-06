'use strict';

/**
 * 头像视觉后处理辅助模块 (Brain 认知层，非外部工具)
 * 当 Gateway 的 get_qq_avatar 工具返回头像字节后：
 * 1. 剥离 raw base64，防止大段编码污染模型上下文；
 * 2. 若调用方提供 onAvatar 回调且图片未超限，登记为本轮画图参考图；
 * 3. 调用 Brain 视觉模型解析头像画面描述。
 */

const shared = require('../../shared.cjs');
const protocol = require(shared.ROOT + '/profile-protocol.cjs');
const __prompt = require('../prompt/templates.cjs').legacy;

// 延迟加载视觉模块，避免离线单测在加载本文件时触发全局配置初始化
const getVision = () => require('../../utils/qq/vision');

async function enrichAvatarResult(result, { question, onAvatar, describe } = {}) {
  if (!result || typeof result !== 'object' || !result.ok || !result.avatar?.base64) {
    return result;
  }

  const { base64, ...avatar } = result.avatar;
  const next = { ...result, avatar };
  const imageBuffer = Buffer.from(base64, 'base64');

  if (onAvatar && imageBuffer.length && imageBuffer.length <= protocol.maxAvatarBytes) {
    onAvatar({ ...avatar, imageBuffer });
    avatar.referenceAvailable = true;
  }

  const describeFn =
    describe === undefined
      ? (...args) => getVision().describeImage(...args)
      : describe;

  if (describeFn) {
    try {
      avatar.description = await describeFn(
        avatar.url,
        String(question || __prompt('m_01285f59b4e1')),
        { imageBuffer, throwOnFailure: true }
      );
    } catch {
      avatar.visionError = 'AVATAR_VISION_UNAVAILABLE';
    }
  }

  return next;
}

module.exports = { enrichAvatarResult };
