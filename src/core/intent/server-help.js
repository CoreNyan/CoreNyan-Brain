const __prompt = require('../prompt/templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
const { audience } = require('./audience');
const TOPICS = Object.freeze({
  land: ['residence.md'],
  worlds: ['world-persistence.md'],
  chat: ['entry-guide.md'],
  entry: ['entry-guide.md'],
  other: [],
});
const PROMPT = __prompt('m_851cf85110cd');
async function classifyHelp(_packets, _opts = {}) {
  // FreeCore 暂时关服休整：禁用自动把普通群消息识别为“必须回答的服务器求助 (essentialHelp)”的决策逻辑，不再到处追着帮玩家答疑。
  return false;
}
function groundingQuestion(packet) {
  const i = packet.serverHelpIntent;
  return i?.topic === 'land'
    ? `${i.operation === 'create' ? __lang('m_86839076c101') : __lang('m_aa6a118e230c')}：${packet.message}`
    : String(packet.message || '');
}
module.exports = { classifyHelp, groundingQuestion, TOPICS, PROMPT };
