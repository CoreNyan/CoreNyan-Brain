'use strict';
function parse(text) {
  let value;
  try {
    value = JSON.parse(
      String(text)
        .trim()
        .replace(/^```(?:json)?\s*|\s*```$/g, '')
    );
  } catch {
    throw Error('MEDIA_REVIEW_INVALID');
  }
  if (
    !value ||
    typeof value.accepted !== 'boolean' ||
    typeof value.reason !== 'string' ||
    value.reason.length > 1000
  ) {
    throw Error('MEDIA_REVIEW_INVALID');
  }
  return { accepted: value.accepted, reason: value.reason };
}
async function review(question, options = {}, deps = {}) {
  if (
    typeof question !== 'string' ||
    !question.trim() ||
    question.length > 10000 ||
    !Buffer.isBuffer(options.imageBuffer) ||
    options.imageBuffer.length > 4 * 1024 * 1024
  ) {
    throw Error('MEDIA_REVIEW_INPUT_INVALID');
  }
  const sharp = deps.sharp || require('sharp');
  const image = await sharp(options.imageBuffer, { limitInputPixels: 16000000 })
    .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' })
    .jpeg({ quality: 90 })
    .toBuffer();
  const complete = deps.complete || require('../../client/llm').completeLlmResult;
  const result = await complete(
    [
      { role: 'system', content: require('../prompt/templates.cjs').render('vision/review.txt') },
      {
        role: 'user',
        content: [
          { type: 'text', text: question },
          {
            type: 'image_url',
            image_url: { url: 'data:image/jpeg;base64,' + image.toString('base64') },
          },
        ],
      },
    ],
    1,
    {
      kind: 'vision',
      purpose: 'media-review',
      stream: false,
      thinking: false,
      totalTimeoutMs: 120000,
    }
  );
  if (result?.status !== 'ok') {
    throw Error('MEDIA_REVIEW_UNAVAILABLE');
  }
  return parse(result.text);
}
module.exports = { review, parse };
