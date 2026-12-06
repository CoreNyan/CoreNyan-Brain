'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { audience } = require('../intent/audience');
// A bounded projection of the local handbook, not hardcoded answers or a web search.
function communityRequest(packet = {}) {
  if (
    packet.isEvent ||
    packet.is_event ||
    packet.isNotice ||
    packet.is_notice ||
    audience(packet).other
  ) {
    return null;
  }
  const text = audience(packet).body;
  const addressKinds = require('../intent/join-address').joinAddressKinds(text);
  if (addressKinds) {
    return {
      messageId: String(packet.message_id || ''),
      senderId: String(packet.userId || packet.sender_uuid || ''),
      kinds: addressKinds,
    };
  }
  if (
    /(?:^|[^A-Za-z])(?:technical|tech)(?=$|[^A-Za-z])/i.test(text) &&
    /什么服|哪个服|叫什么|中文|名字|名称|是啥服/.test(text)
  ) {
    return {
      messageId: String(packet.message_id || ''),
      senderId: String(packet.userId || packet.sender_uuid || ''),
      kinds: ['technicalName'],
    };
  }
  if (!/官网|网址|网站|个人主页|个人中心|皮肤站|文档/.test(text)) {
    return null;
  }
  const bare = text.replace(/\[CQ:at,[^\]]*\]|[@＠]?\s*(?:小可|可可|CoreNyan)/gi, '').trim();
  if (
    !/什么|是啥|在哪|哪里|多少|怎么|咋|地址|网址|链接|发|给|来着/.test(text) &&
    !/^(?:服务器)?(?:官网|个人主页|个人中心|皮肤站|文档)(?:[，,、\s]+(?:个人主页|个人中心|皮肤站|官网|文档))*[？?！!。]*$/.test(
      bare
    )
  ) {
    return null;
  }
  if (
    !/freecore|本服|这个服|本群/i.test(text) &&
    /Minecraft|微软|正版官网|网易|HMCL|PCL|别服|其他服|那个服|另一个|其他网站/i.test(text)
  ) {
    return null;
  }
  const kinds = [];
  if (/官网|网站/.test(text)) {
    kinds.push('website');
  }
  if (/个人主页|个人中心|皮肤站/.test(text)) {
    kinds.push('account');
  }
  if (/文档/.test(text)) {
    kinds.push('docs');
  }
  if (!kinds.length) {
    kinds.push('website');
  }
  return {
    messageId: String(packet.message_id || ''),
    senderId: String(packet.userId || packet.sender_uuid || ''),
    kinds,
  };
}
function entryFacts(_packets = []) {
  // FreeCore 已暂时关服休整，禁用强制逼迫小可输出进服 IP 与官网链接的校验投影（避免小可说“关服啦”却被系统判为 KNOWN_COMMUNITY_LINK_OMITTED 拦截报错！）
  return [];
}
function entryContext(facts = []) {
  if (!facts.length) {
    return '';
  }
  return (
    require('../prompt/templates.cjs').render('context/community-label.txt') +
    JSON.stringify(facts) +
    require('../prompt/templates.cjs').render('context/community-guidance.txt')
  );
}
function entryReplyIssue(reply, facts = []) {
  if (!facts.length) {
    return '';
  }
  const text = String(reply || '');
  if (
    facts.some((f) => f.request.kinds.some((k) => k === 'java' || k === 'bedrock')) &&
    /ipconfig|ifconfig|ip addr|curl|哪个\s*IP|哪种\s*IP|公网出口|内网地址|IP.{0,6}隐私/i.test(text)
  ) {
    return 'WRONG_JOIN_ADDRESS_INTERPRETATION';
  }
  if (
    /(?:哪个|哪一个|什么)(?:服|服务器|官网|网站)|名字.{0,4}(?:发|给)|(?:没存|不知道|不清楚).{0,6}(?:官网|网址)|官网.{0,8}(?:没存|不知道|不清楚)/.test(
      text
    )
  ) {
    return 'UNNECESSARY_COMMUNITY_CLARIFICATION';
  }
  for (const f of facts) {
    for (const url of Object.values(f.entries)) {
      if (!text.includes(url.replace(/^https:\/\//, ''))) {
        return 'KNOWN_COMMUNITY_LINK_OMITTED';
      }
    }
  }
  return '';
}
module.exports = { communityRequest, entryFacts, entryContext, entryReplyIssue };
