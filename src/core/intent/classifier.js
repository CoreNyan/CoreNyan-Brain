// 严格限定为求助、提问向的关键词，排除系统事件、陈述与普通名词触发
const SERVER_QUERY_REGEX =
  /(?:怎么|如何|怎样|教我|在哪|哪里|什么是|什么叫做|群文件|入服|进服|加服|客户端|资源包|材质包|整合包|光影|白名单|封禁|解封|封号|解禁|规则|群规|服规|指令|命令|菜单|按键|快捷键|签到|打卡|积分|H币|金币|经济|市场|收购|出售|交易|拍卖|商店|商城|点券|充值|赞助|vip|VIP|赞助者|权限|头衔|称号|领地|圈地|地皮|领地插件|地皮插件|传送|tpa|tp|back|spawn|warp|自杀|复活|保留物品|背包保留|假人|防假人|放假人|挂机|副会长|会长|公会|卡服|延迟|卡顿|tps|mspt|掉线|重连|崩溃|报错|崩溃日志|闪退|java版|基岩版|互通|手机能玩|电脑能玩|什么版本|哪个版本|连接超时|timed out|could not connect|登不上|进不去|登入|注册|改名|皮肤站|外置登录|yggdrasil)/i;

function isServerHelpQuery(_text, _isEventOrNotice = false) {
  // FreeCore 已暂时关服休整，不再将服务器问题判定为强制求助
  return false;
}

function isExplicitlyAddressed(text, hasAtFlag = false) {
  if (hasAtFlag) {
    return true;
  }
  if (!text) {
    return false;
  }
  // 兼容 QQ 的 [CQ:at,qq=3055581141]、@小可、@CoreNyan 等
  return /\[CQ:at,qq=3055581141\]|([@＠]\s*(?:CoreNyan|小可|可可|傲娇机器人))|(?:^|\s)(?:小可|可可|CoreNyan)(?:[，,。？！!\s]|$)/i.test(
    text
  );
}

function isMentioningCoreNyan(text) {
  if (!text) {
    return false;
  }
  return /\[CQ:at,qq=3055581141\]|CoreNyan|小可|可可|傲娇bot/i.test(text);
}

function shouldPassToBrain(message, isOwner, isExplicit) {
  if (isOwner || isExplicit) {
    return true;
  }
  if (!message || message.trim() === '') {
    return false;
  }
  const cleanMsg = message.trim();
  if (/^[0-9\s]+$/.test(cleanMsg)) {
    return false;
  }
  if (/^ip[?？]?$/i.test(cleanMsg)) {
    return true;
  } // Players mean the public join address, not two-letter noise.
  if (/^[a-zA-Z\s]{1,2}$/.test(cleanMsg)) {
    return false;
  }
  if (/^[\p{Emoji}\s]+$/u.test(cleanMsg)) {
    return false;
  }
  if (cleanMsg === '+' || cleanMsg === '1' || cleanMsg === '收到' || cleanMsg === '好的') {
    return false;
  }
  if (cleanMsg.length <= 1) {
    return false;
  }
  return true;
}

module.exports = {
  SERVER_QUERY_REGEX,
  isServerHelpQuery,
  isExplicitlyAddressed,
  isMentioningCoreNyan,
  shouldPassToBrain,
};
