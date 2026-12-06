const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
const fs = require('node:fs');
const path = require('node:path');
const language = require('../prompt/templates.cjs').catalog('relationship-warning');

function parseReply(raw, recentReplies = []) {
  if (typeof raw !== 'string' || raw.length > 2000) {
    return '';
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return '';
  }
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).length !== 1 ||
    typeof data.reply !== 'string'
  ) {
    return '';
  }
  const reply = data.reply.trim();
  if (require('../pipeline/sanitizer').containsInternalContext(reply)) {
    return '';
  }
  if (
    !reply ||
    reply.length > 240 ||
    /[\r\n\x00-\x1f\[\]<>@＠`#]|禁言|封禁|踢出|封号|\.\//u.test(reply)
  ) {
    return '';
  }
  const comparable = (value) => String(value).replace(/[\p{P}\p{S}\s]/gu, '');
  if (recentReplies.some((previous) => comparable(previous) === comparable(reply))) {
    return '';
  }
  return reply;
}
function readPersonaStyle() {
  const config = require('../../config').getConfig();
  const name =
    config.prompt?.persona_style_file ||
    path.join(config.skills?.path || 'skills', 'doc-persona-style.md');
  const file = path.isAbsolute(name) ? name : path.resolve(__dirname, '../../../', name);
  try {
    return require('../prompt/templates.cjs').expand(fs.readFileSync(file, 'utf8').slice(0, 16000));
  } catch {
    return '';
  }
}
function createWarningReplyGenerator({
  complete,
  render,
  readStyle = readPersonaStyle,
  timeoutMs = 6500,
} = {}) {
  async function generate(packet, { conversationId = '' } = {}) {
    if (!packet?.harassmentWarning || packet.essentialHelp) {
      return '';
    }
    const warning = packet.harassmentWarning;
    const profile = packet.relationshipProfile;
    const evidence = (profile?.behavior?.recentEvidence || [])
      .filter((e) => e.conversationId === conversationId)
      .slice(-8);
    const recentReplies = evidence.filter((e) => e.role === 'assistant').map((e) => e.text);
    const stage = warning.warningNumber >= 2 ? language.warningFinal : language.warningFirst;
    const input = {
      intent: stage.intent,
      reason:
        language.reasons[packet.harassmentFinding?.kind] || language.reasons.repeated_empty_mention,
      currentMessage: String(packet.message || '').slice(0, 1200),
      relationship: {
        affection: profile?.affection,
        impression: String(profile?.impression || '').slice(0, 600),
      },
      recentTurns: evidence.map((e) => ({
        role: e.role,
        text: String(e.text || '').slice(0, 300),
      })),
      recentReplies,
    };
    const renderPrompt = render || require('../prompt').renderSystemPrompt;
    const system = renderPrompt({
      personaStyleGuide: readStyle(),
      nickname: packet.nickname || '',
      speakers: packet.nickname || '',
      currentChannelDesc: packet.isQq
        ? packet.isPrivate
          ? __lang('m_44a084bc7298')
          : __lang('m_ffa9185aecef')
        : __lang('m_510d7b3d8b59'),
      currentRealTime: new Date().toLocaleString('zh-CN', { hour12: false }),
      bondContext: JSON.stringify(input.relationship),
      consolidatedDialogue: '',
      memContext: '',
      skillContext: '',
    });
    const run = complete || require('../../client/llm').completeLlm;
    let timer;
    try {
      const raw = await Promise.race([
        Promise.resolve().then(() =>
          run(
            [
              {
                role: 'system',
                content: require('../prompt/templates.cjs').render('relationship/warning.txt', {
                  system,
                }),
              },
              { role: 'user', content: JSON.stringify(input) },
            ],
            1,
            {
              maxTokens: 400,
              timeout: timeoutMs,
              totalTimeoutMs: timeoutMs,
              temperature: 0.85,
              thinking: false,
              purpose: 'relationship-warning',
            }
          )
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
      return parseReply(raw, recentReplies);
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
    }
  }
  return { generate };
}
const warningReplyGenerator = createWarningReplyGenerator();
module.exports = {
  createWarningReplyGenerator,
  warningReplyGenerator,
  parseReply,
  readPersonaStyle,
};
