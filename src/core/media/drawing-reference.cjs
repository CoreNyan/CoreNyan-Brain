'use strict';
// Inputs originate from current sender packets or a verified profile RPC in this turn.
function resolveDrawingReference(
  explicitUrl,
  { packets = [], lastPacket, userId, toolImageReferences = [] } = {}
) {
  const sender = String(lastPacket?.userId || userId || '');
  const assets = new Map();
  for (const packet of packets.filter((p) => String(p.userId || '') === sender)) {
    const urls = [
      ...(packet.image_urls || packet.imageUrls || []),
      ...[...String(packet.message || '').matchAll(/\[图片:([^\]]+)\]/g)].map((m) => m[1]),
    ];
    for (const url of urls) {
      const asset = packet.image_assets?.find((a) => a.url === url && typeof a.base64 === 'string');
      assets.set(url, { url, imageBuffer: asset ? Buffer.from(asset.base64, 'base64') : null });
    }
  }
  for (const asset of toolImageReferences) {
    if (
      asset.requesterId === sender &&
      asset.url &&
      Buffer.isBuffer(asset.imageBuffer) &&
      asset.imageBuffer.length
    ) {
      assets.set(asset.url, asset);
    }
  }
  const ref = explicitUrl ? assets.get(explicitUrl) : [...assets.values()].at(-1);
  return {
    userImageUrl: ref?.url || '',
    userImageBuffer: ref?.imageBuffer || null,
    invalidExplicitReference: !!explicitUrl && !ref,
  };
}

function needsCoreNyanReference({ prompt = '', mode = 'free', userMessage = '' } = {}) {
  if (mode === 'self' || mode === 'replace_self') {
    return true;
  }
  const explicit = /小可|可可|corenyan|本姑娘|你自己|自拍|自画像/i;
  if (explicit.test(prompt) || explicit.test(userMessage)) {
    return true;
  }
  return /你的?(?:QQ)?头像|你(?:的)?(?:形象|角色|立绘)|(?:和|跟|与|同)你(?:一起|一同|正在|在|争|抢|打|吃|玩|站|坐|合照)|你(?:和|跟|与)|把你画|画(?:一张|个|幅)?你/i.test(
    userMessage
  );
}
module.exports = { resolveDrawingReference, needsCoreNyanReference };
