const __lang = require('../../shared.cjs').language('corenyan-brain');
const fs = require('fs');
const path = require('path');
const { log } = require('../logger');

// 安全引入 sharp，解决跨项目硬编码路径依赖
let sharp = null;
try {
  sharp = require('sharp');
} catch (e1) {
  try {
    sharp = require('C:/MCSManager/daemon/data/InstanceData/FreeCore-QQBot/node_modules/sharp');
  } catch (e2) {
    log(__lang('m_af7b19e08b1c'));
  }
}

const EMOJI_DIR = path.resolve(__dirname, '../../../images/emoji');

function listAvailableEmojis() {
  try {
    if (!fs.existsSync(EMOJI_DIR)) {
      return [];
    }
    return fs.readdirSync(EMOJI_DIR).filter((file) => {
      const ext = path.extname(file).toLowerCase();
      return ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext);
    });
  } catch (e) {
    log('[SEND]ERROR_EMOJI:', e.message);
    return [];
  }
}

async function resizeEmojiBuffer(buffer, maxDim = 280) {
  if (!sharp) {
    return buffer;
  }
  try {
    const image = sharp(buffer, { animated: true });
    const meta = await image.metadata();
    if (meta.width > maxDim || meta.height > maxDim) {
      log(__lang('m_e73676d864a0', [meta.width, meta.height, maxDim]));
      let pipeline = sharp(buffer, { animated: true }).resize({
        width: maxDim,
        height: maxDim,
        fit: 'inside',
        withoutEnlargement: true,
      });
      if (meta.format === 'gif') {
        return await pipeline.gif().toBuffer();
      } else if (meta.format === 'png') {
        return await pipeline.png({ compressionLevel: 8 }).toBuffer();
      } else if (meta.format === 'webp') {
        return await pipeline.webp({ quality: 85 }).toBuffer();
      } else {
        return await pipeline.jpeg({ quality: 85 }).toBuffer();
      }
    }
    return buffer;
  } catch (e) {
    log(__lang('m_7dafbee98672'), e.message);
    return buffer;
  }
}

async function selectAppropriateEmoji(userMsg, botReply) {
  const available = listAvailableEmojis();
  if (available.length === 0) {
    return null;
  }

  try {
    const lowerBot = `${userMsg || ''} ${botReply || ''}`.toLowerCase();
    if (/生气|炸毛|死定了|咬你|大笨蛋|讨厌|滚|闭嘴|ai|人机|机器人|\(¬_¬\)/.test(lowerBot)) {
      const angry = available.filter(
        (f) => f.includes('生闷气') || f.includes('无语') || f.includes('嗷呜')
      );
      if (angry.length > 0) {
        return angry[Math.floor(Math.random() * angry.length)];
      }
    }
    if (/害羞|才、才没有|才没有|夸我|⁄ ⁄•⁄ω⁄•⁄ ⁄|\(\*\/ω＼\*\)/.test(lowerBot)) {
      const shy = available.filter((f) => f.includes('害羞') || f.includes('偷看'));
      if (shy.length > 0) {
        return shy[Math.floor(Math.random() * shy.length)];
      }
    }
    if (/困|晚安|睡觉|半夜|凌晨/.test(lowerBot)) {
      const sleepy = available.filter((f) => f.includes('困') || f.includes('发呆'));
      if (sleepy.length > 0) {
        return sleepy[Math.floor(Math.random() * sleepy.length)];
      }
    }
    if (/报错|崩了|掉了|虚空|摔死|苦力怕/.test(lowerBot)) {
      const shock = available.filter(
        (f) => f.includes('惊魂') || f.includes('崩溃') || f.includes('吃薯片')
      );
      if (shock.length > 0) {
        return shock[Math.floor(Math.random() * shock.length)];
      }
    }
    if (/开心|哈哈|布丁|好耶|厉害|搞定|✧|♡|\(◍•ᴗ•◍\)|\(๑•̀ㅂ•́\)و✧/.test(lowerBot)) {
      const happy = available.filter(
        (f) => f.includes('开心') || f.includes('愉快') || f.includes('厉害啊')
      );
      if (happy.length > 0) {
        return happy[Math.floor(Math.random() * happy.length)];
      }
    }
    return available[Math.floor(Math.random() * available.length)];
  } catch (e) {
    return null;
  }
}

module.exports = {
  sharp,
  EMOJI_DIR,
  listAvailableEmojis,
  resizeEmojiBuffer,
  selectAppropriateEmoji,
};
