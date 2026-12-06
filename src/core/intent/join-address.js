'use strict';
// One shared decision for attention and public handbook evidence.
function joinAddressKinds(value) {
  const text = String(value || '')
    .replace(/\[CQ:at,[^\]]*\]|[@＠]?\s*(?:小可|可可|CoreNyan)/gi, '')
    .trim();
  if (!/(?:^|[^A-Za-z])ip(?=$|[^A-Za-z])|服务器地址|进服地址|入服地址|连接地址/i.test(text)) {
    return null;
  }
  if (
    /玩家|他人|别人|他的|她的|你的|我的|查人|公网|内网|IPv[46]|真实IP|数字IP|\bDNS\b|\bping\b|什么意思|啥意思|什么梗|别服|其他服|另一个服/i.test(
      text
    )
  ) {
    return null;
  }
  const asks =
    /多少|什么|是啥|在哪|哪里|给|发|来着|请问|求(?:个|一下)?|谁(?:知道|晓得|清楚|记得|有|能告诉)|(?:有人|有没有人).{0,4}(?:知道|晓得|清楚|记得|有)|(?:你|您)知道.{0,16}[吗么?？]/i.test(
      text
    );
  const bare =
    /^(?:(?:java|基岩(?:版)?|手机版|手机端|bedrock|服务器|本服|这个服)[\s的]*)?(?:ip|服务器地址|进服地址|入服地址|连接地址)(?:呢|来着)?[?？!！。\s]*$/i.test(
      text
    );
  if (!asks && !bare) {
    return null;
  }
  const bedrock = /基岩|手机版|手机端|bedrock|\bpe\b/i.test(text);
  return bedrock ? (/java|两版|两种|都/i.test(text) ? ['java', 'bedrock'] : ['bedrock']) : ['java'];
}
module.exports = { joinAddressKinds };
