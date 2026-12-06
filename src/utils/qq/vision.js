const __prompt = require('../../core/prompt/templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { log } = require('../logger');
const { getConfig } = require('../../config');
const { httpsAgent } = require('../../client/llm');
const { sharp } = require('./emoji');

function downloadBuffer(url, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    try {
      const cleanUrl = String(url || '')
        .trim()
        .replace(/&amp;/g, '&');
      const req = https.get(cleanUrl, { agent: httpsAgent, timeout: timeoutMs }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return downloadBuffer(res.headers.location, timeoutMs).then(resolve).catch(reject);
        }
        const contentType = res.headers['content-type'] || '';
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (
            contentType.includes('json') ||
            (buf.length > 0 && buf[0] === 0x7b && buf.toString('utf8').includes('retcode'))
          ) {
            return reject(
              new Error(__lang('m_28da66f612bd', [buf.slice(0, 100).toString('utf8')]))
            );
          }
          resolve(buf);
        });
      });
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(__lang('m_2f3f9afbf3ef', [Math.round(timeoutMs / 1000)])));
      });
      req.on('error', reject);
    } catch (e) {
      reject(e);
    }
  });
}

async function describeImage(imageUrl, question, options = {}) {
  const failure = (message) => {
    if (options.throwOnFailure) {
      throw new Error('AVATAR_VISION_UNAVAILABLE');
    }
    return message;
  };
  const config = getConfig();
  if (!imageUrl && !Buffer.isBuffer(options.imageBuffer)) {
    return failure(__lang('m_054b44d8dce5'));
  }
  imageUrl = String(imageUrl || '')
    .replace(/^(imageUrl|imgUrl|url)\s*[:=]\s*/i, '')
    .trim();
  imageUrl = imageUrl.replace(/&amp;/g, '&');

  try {
    log(__lang('m_9bcd58868c46', [imageUrl.slice(0, 70)]));
    const rawBuf = Buffer.isBuffer(options.imageBuffer)
      ? options.imageBuffer
      : await downloadBuffer(imageUrl);
    if (!rawBuf || rawBuf.length === 0) {
      return failure(__lang('m_6876c7a4b843'));
    }

    let base64Img = '';
    if (sharp) {
      try {
        const jpgBuf = await sharp(rawBuf, { animated: false, failOn: 'none' })
          .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: { r: 255, g: 255, b: 255 } })
          .jpeg({ quality: 88 })
          .toBuffer();
        base64Img = `data:image/jpeg;base64,${jpgBuf.toString('base64')}`;
      } catch (imgErr) {
        log(__lang('m_041331ad261e'), imgErr.message);
        base64Img = `data:image/jpeg;base64,${rawBuf.toString('base64')}`;
      }
    } else {
      base64Img = `data:image/jpeg;base64,${rawBuf.toString('base64')}`;
    }

    let systemVisionPrompt = '';
    const visionPromptPath = path.resolve(
      __dirname,
      '../../../',
      config.prompt?.vision_prompt_template || 'prompts/vision-prompt.txt'
    );
    if (fs.existsSync(visionPromptPath)) {
      systemVisionPrompt = fs.readFileSync(visionPromptPath, 'utf8').trim();
    } else {
      systemVisionPrompt = __prompt('m_7961ed0919b5');
    }

    systemVisionPrompt = require('../../core/prompt/templates.cjs').render('vision/request.txt', {
      vision: require('../../core/prompt/templates.cjs').expand(systemVisionPrompt),
    });
    const result = await require('../../client/llm').completeLlmResult(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: __prompt('m_b98fdedb5012', [systemVisionPrompt, question]) },
            { type: 'image_url', image_url: { url: base64Img } },
          ],
        },
      ],
      1,
      { kind: 'vision', purpose: 'vision', stream: false, thinking: false, totalTimeoutMs: 120000 }
    );
    return result.status === 'ok' ? result.text : failure(__lang('m_c41a24794abb'));
  } catch (err) {
    log('[VISION]ERROR:', err.message);
    return failure(__lang('m_28e005644300', [err.message]));
  }
}

module.exports = {
  downloadBuffer,
  describeImage,
};
