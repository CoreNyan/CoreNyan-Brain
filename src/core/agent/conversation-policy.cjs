'use strict';
const language = require('../prompt/templates.cjs').catalog('conversation-policy');
function parse(text) {
  const raw = String(text)
    .trim()
    .replace(/^```(?:json)?\s*|\s*```$/g, '');
  let p;
  try {
    p = JSON.parse(raw);
  } catch (error) {
    // Older composed planners emitted the physiology assessment as a second
    // object. Accept only that exact split, never discard the task or override it.
    let depth = 0;
    let quoted = false;
    let escaped = false;
    let end = -1;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (quoted) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          quoted = false;
        }
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}' && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    if (end < 0) {
      throw error;
    }
    p = JSON.parse(raw.slice(0, end));
    const assessment = JSON.parse(raw.slice(end));
    if (
      !assessment ||
      Array.isArray(assessment) ||
      typeof assessment !== 'object' ||
      Object.keys(assessment).some(
        (k) =>
          !['wakeForNeed', 'moodDelta', 'moodEvidence', 'moodEvidenceNote'].includes(k) ||
          Object.hasOwn(p, k)
      )
    ) {
      throw error;
    }
    p = { ...p, ...assessment };
  }
  if (
    !p ||
    !['conversation', 'support', 'task', 'safety'].includes(p.mode) ||
    typeof p.allowArtifacts !== 'boolean' ||
    typeof p.allowSearch !== 'boolean' ||
    typeof p.guidance !== 'string'
  ) {
    throw Error('CONVERSATION_PLAN_INVALID');
  }
  return {
    ...p,
    goal: typeof p.goal === 'string' ? p.goal.slice(0, 600) : '',
    readingAll: p.readingAll === true,
    responseNeedsSources: p.responseNeedsSources !== false,
    guidance: p.guidance.slice(0, 1000),
  };
}
// A response may span many delivered bubbles. Keep user turns, not just the
// last N bubbles, so a clarification cannot erase the request it clarifies.
function recentTurns(history, count = 6) {
  const turns = [];
  for (const m of history.filter(
    (m) =>
      ['user', 'assistant'].includes(m.role) &&
      !['queued', 'running', 'withdrawn'].includes(m.status)
  )) {
    if (m.role === 'user' || !turns.length) {
      turns.push([]);
    }
    turns.at(-1).push(m);
  }
  return turns.slice(-count).flatMap((turn) => {
    const user = turn
      .filter((m) => m.role === 'user')
      .map((m) => ({ role: m.role, text: String(m.content ?? m.text ?? '').slice(0, 2400) }));
    const replies = turn
      .filter((m) => m.role === 'assistant')
      .map((m) => String(m.content ?? m.text ?? ''));
    const text = replies.join('\n');
    return [
      ...user,
      ...(text
        ? [
            {
              role: 'assistant',
              text:
                text.length > 3600
                  ? text.slice(0, 2400) + '\n[中段略]\n' + text.slice(-1200)
                  : text,
            },
          ]
        : []),
    ];
  });
}
async function plan(
  {
    input,
    history = [],
    attachments = [],
    participation = null,
    temporalContext = require('./conversation-time.cjs').snapshot(),
  },
  complete
) {
  try {
    const r = await complete([
      {
        role: 'system',
        content: require('./conversation-time.cjs').withTime(
          require('../prompt/templates.cjs').render('chat/planner.txt') +
            (participation
              ? '\n' + require('../prompt/templates.cjs').render('channels/participation.txt')
              : ''),
          temporalContext
        ),
      },
      {
        role: 'user',
        content: JSON.stringify({
          input,
          history: recentTurns(history),
          attachments,
          ...(participation ? { participation } : {}),
        }),
      },
    ]);
    if (r?.status !== 'ok') {
      return null;
    }
    const p = parse(r.text);
    // Routing controls tools; it must not invent a coaching goal for a chat.
    return isSocial(p) ? { ...p, goal: '', guidance: '' } : p;
  } catch {
    return null;
  } // Optional intent analysis must not interrupt the main conversation.
}
function permits(p, name) {
  if (!p) {
    return true;
  }
  if (
    !p.allowArtifacts &&
    /^(?:project_patch|document_create|document_edit|document_export|send_file|text_write|archive_create|image_transform|attachments_process|pdf_process|video_trim|video_concat|video_to_gif|gif_to_video|generate_video|draw_image|edit_animation)$/.test(
      name
    )
  ) {
    return false;
  }
  if (!p.allowSearch && /^(?:web_search|search_web|web_fetch)$/.test(name)) {
    return false;
  }
  return true;
}
function isSocial(p) {
  return !!p && ['conversation', 'support'].includes(p.mode) && p.allowArtifacts === false;
}
function guidance(p) {
  return isSocial(p) ? language.socialGuidance : language.guidance;
}
function instruction(p) {
  return !p || isSocial(p)
    ? ''
    : require('../prompt/templates.cjs').render('chat/task-scope.txt', {
        scope: JSON.stringify({
          goal: p.goal,
          allowArtifacts: p.allowArtifacts,
          allowSearch: p.allowSearch,
          readingAll: p.readingAll,
        }),
      });
}
function voice(instruction) {
  let style = '';
  try {
    style = require('../affection/warning-reply').readPersonaStyle();
  } catch {}
  return require('../prompt/templates.cjs').render('chat/voice.txt', {
    'doc-persona-style.md': style,
    instruction,
  });
}
function dialogue({ input = '', history = [], plan = null } = {}) {
  const recentDialogue = recentTurns(history, 4);
  return {
    currentInput: String(input).slice(0, 5000),
    recentDialogue,
    goal: plan?.goal || '',
    mode: plan?.mode || null,
    responseNeedsSources: plan?.responseNeedsSources !== false,
  };
}
function withDialogue(messages, frame) {
  if (!frame || isSocial({ mode: frame.mode, allowArtifacts: false })) {
    return messages;
  }
  // Request-only reminder: never persist as a new user message or replace history.
  return messages; // The current input, history and task scope are already present.
}
module.exports = {
  isSocial,
  guidance,
  parse,
  plan,
  permits,
  instruction,
  dialogue,
  withDialogue,
  voice,
  recentTurns,
};
