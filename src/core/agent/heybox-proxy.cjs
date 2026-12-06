const call = (...a) =>
  require('./gateway.cjs')
    .call(...a)
    .catch((e) => e.message);
const isHeyBoxControl = (s, priv) =>
  /^\/heybox(?:\s|$)/i.test(String(s)) ||
  (priv && /^(?:批准|拒绝|修改|确认).*hb_\d+/.test(String(s)));
module.exports = {
  isHeyBoxControl,
  handleHeyBoxCommand: (text, ctx = {}) =>
    isHeyBoxControl(text, ctx.isPrivate)
      ? call('heybox_command', [text], ctx)
      : Promise.resolve(null),
  handleHeyBoxTool: (name, args, ctx) => call(name, args, ctx),
};
