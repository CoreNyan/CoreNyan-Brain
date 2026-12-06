const __prompt = require('../prompt/templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
const { qqPrivateRequest } = require('./authorized-forward');
function deliveryContext(packet, capability) {
  if (!packet?.isPrivate) {
    return '';
  }
  const cross = qqPrivateRequest(packet.message);
  if (!cross) {
    return __prompt('m_704185b2970b');
  }
  if (capability) {
    return '';
  }
  const b = packet.conversationBinding || {};
  const linked =
    b.status === 'bound' &&
    b.verified === true &&
    b.source === 'account' &&
    b.qqBindingStatus === 'oauth-only';
  return (
    require('../prompt/templates.cjs').render('chat/qq-recipient-missing.txt') +
    (linked ? __lang('m_0445c671161a') : '') +
    require('../prompt/templates.cjs').render('chat/qq-recipient-guidance.txt')
  );
}
function deliveryIssue(reply, packet) {
  if (!packet?.isPrivate) {
    return '';
  }
  const text = String(reply || '');
  const request = qqPrivateRequest(packet.message);
  if (/QQ互联|数字QQ|oauth|openid|qqBindingStatus|qqDelivery/i.test(text)) {
    return 'DELIVERY_IMPLEMENTATION_EXPOSED';
  }
  if (
    !/怎么.{0,4}绑|如何.{0,4}绑|绑定教程|QQ.{0,4}绑定|绑定.{0,4}QQ/i.test(
      String(packet.message || '')
    ) &&
    /(?:(?:你|自己|还|没有|没|未|先).{0,6}(?:没绑|未绑|绑定QQ|绑QQ)|QQ.{0,5}(?:没绑|未绑))/i.test(
      text
    )
  ) {
    return 'UNSUPPORTED_BINDING_CLAIM';
  }
  if (
    request &&
    /(?:不能|没法|无法|不支持|不可以).{0,8}(?:发.{0,3}QQ|QQ.{0,3}私)|只有游戏|只能在游戏|发不了.{0,3}QQ|动不了外部/i.test(
      text
    )
  ) {
    return 'FALSE_GLOBAL_QQ_INCAPABILITY';
  }
  if (
    !request &&
    !/绑定|账号|QQ/i.test(String(packet.message || '')) &&
    /QQ.{0,8}(?:绑定|号码|私信)|绑定.{0,6}QQ/.test(text)
  ) {
    return 'UNRELATED_QQ_REQUIREMENT';
  }
  return '';
}
module.exports = { deliveryContext, deliveryIssue };
