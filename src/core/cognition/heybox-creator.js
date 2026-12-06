const prompts = require('../prompt/templates.cjs');
('use strict');

const fs = require('fs');
const path = require('path');
const messages = require('../prompt/templates.cjs').catalog('heybox-creation');

const ROOT = path.resolve(__dirname, '../../..');
const DEFAULT_PATHS = {
  persona: path.join(ROOT, 'skills', 'doc-persona-style.md'),
  skills: path.join(ROOT, 'skills'),
  memories: path.join(ROOT, 'memory-vault', '03-daily-logs'),
};
const POST_FIELDS = ['title', 'content', 'tags', 'communities', 'images'];
const OPTIONAL_FIELDS = ['communities', 'images'];
const MAX_MEMORY_FILES = 90;
const MAX_MEMORY_LINES = 12;
const MAX_SKILL_CHARS = 5000;

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function listMarkdownFiles(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listMarkdownFiles(target));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      found.push(target);
    }
  }
  return found;
}

function keywordSet(text) {
  const value = String(text || '').toLowerCase();
  const latin = value.match(/[a-z0-9_-]{2,}/g) || [];
  const han = value.replace(/[^\u4e00-\u9fff]/g, '');
  const grams = [];
  for (let i = 0; i < han.length - 1; i++) {
    grams.push(han.slice(i, i + 2));
  }
  return new Set([...latin, ...grams].filter((word) => !messages.generic_keywords.includes(word)));
}

function recallPublicDailyMemories(
  query,
  { memoryDir = DEFAULT_PATHS.memories, readFile = readText, listFiles = listMarkdownFiles } = {}
) {
  const terms = keywordSet(query);
  const files = listFiles(memoryDir)
    .filter((file) => /^daily-\d{4}-\d{2}-\d{2}\.md$/i.test(path.basename(file)))
    .sort()
    .slice(-MAX_MEMORY_FILES);
  const rows = [];
  for (const file of files) {
    let text;
    try {
      text = readFile(file);
    } catch {
      continue;
    }
    const date = path.basename(file).match(/daily-(\d{4}-\d{2}-\d{2})/i)?.[1] || '';
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!/^[-*]\s/.test(line) || !new RegExp(messages.public_source_pattern, 'i').test(line)) {
        continue;
      }
      // Keep public game/group anecdotes only. Private chats, staff rooms and author profiles are excluded.
      if (new RegExp(messages.private_pattern, 'i').test(line)) {
        continue;
      }
      const clean = line
        .replace(/\s*`?\[元数据:\s*\{[\s\S]*$/, '')
        .replace(/\s*---\s*\{[\s\S]*$/, '')
        .trim();
      if (clean.length < 12) {
        continue;
      }
      let score = 0;
      const lineTerms = keywordSet(clean);
      for (const term of terms) {
        if (lineTerms.has(term)) {
          score += term.length > 2 ? 3 : 1;
        }
      }
      if (score > 0) {
        rows.push({ date, clean, score });
      }
    }
  }
  rows.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date));
  return rows
    .slice(0, MAX_MEMORY_LINES)
    .map((row) => `[${row.date}] ${row.clean}`)
    .join('\n');
}

function recallRelatedSkills(
  query,
  { skillsDir = DEFAULT_PATHS.skills, readFile = readText, listFiles = listMarkdownFiles } = {}
) {
  const terms = keywordSet(query);
  if (!terms.size) {
    return '';
  }
  const ranked = [];
  for (const file of listFiles(skillsDir)) {
    if (
      ['doc-persona-style.md', 'skill-index.md'].includes(path.basename(file).toLowerCase()) ||
      file.split(/[\\/]/).includes('05-work-contracts')
    ) {
      continue;
    }
    let content;
    try {
      content = readFile(file);
    } catch {
      continue;
    }
    const lower = content.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (lower.includes(term)) {
        score += term.length > 2 ? 3 : 1;
      }
    }
    if (score) {
      ranked.push({ file, score, content });
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked
    .slice(0, 3)
    .map((row) => `### ${path.basename(row.file)}\n${row.content.slice(0, 1600)}`)
    .join('\n\n')
    .slice(0, MAX_SKILL_CHARS);
}

function safeFormat(template, values) {
  return template.replace(/\{(\w+)\}/g, (match, key) =>
    values[key] === undefined ? match : String(values[key])
  );
}

function createCreator({
  completeLlm = (...args) => require('../../client/llm').completeLlm(...args),
  readFile = readText,
  loadMessages = () => messages,
  personaPath = DEFAULT_PATHS.persona,
  skillsDir = DEFAULT_PATHS.skills,
  memoryDir = DEFAULT_PATHS.memories,
  recallMemory = recallPublicDailyMemories,
  recallSkills = recallRelatedSkills,
  allowedTags,
  allowedCommunities,
  allowedImages,
} = {}) {
  function getSources(query, context = {}) {
    const persona = readFile(personaPath);
    const memories =
      context.memories !== undefined
        ? String(context.memories || '')
        : recallMemory(query, { memoryDir, readFile });
    const skills =
      context.skills !== undefined
        ? String(context.skills || '')
        : recallSkills(query, { skillsDir, readFile });
    return {
      persona,
      memories: memories || loadMessages().empty_memories,
      skills: skills || loadMessages().empty_skills,
    };
  }

  function selectionPolicy(context = {}) {
    const trusted = context.selectionAllowlist || {};
    return {
      tags: trusted.tags ?? allowedTags ?? [],
      communities: trusted.communities ?? allowedCommunities ?? messages.default_communities,
      images: trusted.images ?? allowedImages ?? [],
    };
  }

  function selectionContext(policy) {
    for (const key of ['tags', 'communities', 'images']) {
      validateStringArray(policy[key], key);
    }
    return prompts.render('heybox/selection-context.txt', {
      label: messages.selection_context_label,
      policy: JSON.stringify(policy),
    });
  }

  function normalizeSelections(draft, policy) {
    const result = { ...draft };
    for (const key of ['tags', 'communities', 'images']) {
      // Normalize BEFORE ticket creation; defaults are trusted fixed selections, not model guesses.
      result[key] =
        policy[key].length === 0
          ? []
          : (draft[key] || []).filter((value) => policy[key].includes(value));
    }
    if (!result.communities.length) {
      result.communities = [...policy.communities];
    }
    assertNoInventedImageReferences(result.content, policy.images);
    return result;
  }

  async function complete(messagesList) {
    const raw = await completeLlm(messagesList, 2, {
      maxTokens: 3000,
      temperature: 0.75,
      timeout: 90000,
    });
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('HEYBOX_DRAFT_EMPTY_RESPONSE');
    }
    return parseStrictObject(raw);
  }

  async function generatePostDraft({ prompt, ticket, context = {} } = {}) {
    const text = String(prompt || '').trim();
    if (!text) {
      throw new Error('HEYBOX_DRAFT_PROMPT_REQUIRED');
    }
    if (ticket) {
      return modifyPost({ prompt: text, ticket, context });
    }
    const lang = loadMessages();
    const policy = selectionPolicy(context);
    if (!policy.tags.length && new RegExp(lang.selection_request_pattern, 'i').test(text)) {
      throw new Error(lang.selection_error);
    }
    const explicitScenario =
      context.mode === 'scenario' || new RegExp(lang.scenario_pattern, 'i').test(text);
    const sources = getSources(text, explicitScenario ? { ...context, memories: '' } : context);
    const scenario = explicitScenario || sources.memories === lang.empty_memories;
    const system = require('../prompt/templates.cjs').render('heybox/post.txt', {
      persona: sources.persona,
      scenario: scenario ? '\n\n' + lang.scenario_system : '',
    });
    const user =
      safeFormat(lang.post_user, {
        prompt: text,
        memories: sources.memories,
        skills: sources.skills,
      }) + selectionContext(policy);
    const draft = normalizeSelections(
      validatePost(
        await complete([
          { role: 'system', content: system },
          { role: 'user', content: user },
        ]),
        false
      ),
      policy
    );
    if (scenario && !`${draft.title}\n${draft.content}`.includes(lang.no_memory_marker)) {
      throw new Error('HEYBOX_DRAFT_SCENARIO_LABEL_REQUIRED');
    }
    return draft;
  }

  function commentSources(context) {
    // A remembered anecdote or skill is not proof of a current public offer.
    // Comments default to their actual thread; operational facts must be supplied explicitly.
    return getSources('', { ...context, memories: '', skills: '' });
  }

  function verifyCommentClaims(content, context = {}) {
    const facts = Array.isArray(context.verifiedFacts)
      ? context.verifiedFacts.filter((x) => typeof x === 'string').join('\n')
      : '';
    const patterns = loadMessages().comment_claim_patterns || [];
    for (const source of patterns) {
      const pattern = new RegExp(source, 'iu');
      if (pattern.test(content) && !pattern.test(facts)) {
        throw new Error('HEYBOX_COMMENT_FACT_NOT_VERIFIED');
      }
    }
    return content;
  }

  async function generateCommentDraft({
    post_id,
    comment_id,
    author,
    content,
    prompt,
    ticket,
    context = {},
  } = {}) {
    const requested = String(prompt || '').trim();
    if (ticket) {
      const original = ticket.args || {};
      const oldContent = String(original.content ?? content ?? '');
      const fields = requestedFields(requested, ticket, ['content'], context);
      if (!fields.includes('content')) {
        throw new Error('HEYBOX_MODIFY_FIELD_NOT_SUPPORTED');
      }
      const oldDraft = { content: oldContent };
      const lang = loadMessages();
      const sources = commentSources(context);
      const system = require('../prompt/templates.cjs').render('heybox/modify.txt', {
        persona: sources.persona,
        selection: '',
      });
      const user =
        safeFormat(lang.modify_user, {
          prompt: requested,
          old_draft: JSON.stringify(original),
          fields: JSON.stringify(fields),
        }) +
        prompts.render('heybox/target-context.txt', {
          label: lang.target_context_label,
          target: JSON.stringify({
            post_id: original.post_id ?? post_id,
            comment_id: original.comment_id ?? comment_id,
            author: original.author ?? author,
            content: original.target_comment ?? content ?? '',
          }),
        }) +
        prompts.render('heybox/sources-context.txt', {
          memoryLabel: lang.memory_context_label,
          memories: sources.memories,
          skillLabel: lang.skill_context_label,
          skills: sources.skills,
        });
      const patch = validatePatch(
        await complete([
          { role: 'system', content: system },
          { role: 'user', content: user },
        ]),
        fields,
        oldDraft
      );
      return { content: verifyCommentClaims(patch.content ?? oldContent, context) };
    }
    const text = String(content || '').trim();
    if (!text) {
      throw new Error('HEYBOX_COMMENT_REQUIRED');
    }
    const lang = loadMessages();
    const sources = commentSources(context);
    const system = require('../prompt/templates.cjs').render('heybox/comment.txt', {
      persona: sources.persona,
      selection: '',
    });
    const user = safeFormat(lang.comment_user, {
      author: String(author || lang.anonymous_author),
      content: text,
      prompt: requested || lang.empty_prompt,
      memories: sources.memories,
      skills: sources.skills,
    });
    const result = await complete([
      { role: 'system', content: system },
      { role: 'user', content: user },
    ]);
    assertKeys(result, ['content']);
    return { content: verifyCommentClaims(assertString(result.content, 'content'), context) };
  }

  async function modifyPost({ prompt, ticket, context = {} }) {
    const original = ticket.args || {};
    if (typeof original.content !== 'string' || !original.content.length) {
      throw new Error('HEYBOX_MODIFY_OLD_DRAFT_REQUIRED');
    }
    const fields = requestedFields(prompt, ticket, POST_FIELDS, context);
    const policy = selectionPolicy(context);
    const oldDraft = {};
    for (const field of POST_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(original, field)) {
        oldDraft[field] = original[field];
      }
    }
    if (!Object.prototype.hasOwnProperty.call(oldDraft, 'title')) {
      oldDraft.title = '';
    }
    if (!Object.prototype.hasOwnProperty.call(oldDraft, 'content')) {
      throw new Error('HEYBOX_MODIFY_OLD_DRAFT_REQUIRED');
    }
    if (!Object.prototype.hasOwnProperty.call(oldDraft, 'tags')) {
      oldDraft.tags = [];
    }
    const lang = loadMessages();
    const sources = getSources(`${prompt}\n${oldDraft.title}\n${oldDraft.content}`, context);
    const system = require('../prompt/templates.cjs').render('heybox/modify.txt', {
      persona: sources.persona,
      selection: '\n\n' + lang.selection_system,
    });
    const user =
      safeFormat(lang.modify_user, {
        prompt,
        old_draft: JSON.stringify(original),
        fields: JSON.stringify(fields),
      }) +
      prompts.render('heybox/sources-context.txt', {
        memoryLabel: lang.memory_context_label,
        memories: sources.memories,
        skillLabel: lang.skill_context_label,
        skills: sources.skills,
      }) +
      selectionContext(policy);
    const patch = validatePatch(
      await complete([
        { role: 'system', content: system },
        { role: 'user', content: user },
      ]),
      fields,
      oldDraft
    );
    for (const key of ['tags', 'communities', 'images']) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) {
        continue;
      }
      const allowed = [
        ...policy[key],
        ...(Array.isArray(original[key]) ? original[key].filter((x) => typeof x === 'string') : []),
      ];
      if (patch[key].some((value) => !allowed.includes(value))) {
        throw new Error(lang.selection_error);
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'content')) {
      assertNoInventedImageReferences(patch.content, [
        ...policy.images,
        ...(Array.isArray(original.images)
          ? original.images.filter((x) => typeof x === 'string')
          : []),
      ]);
    }
    const merged = { ...oldDraft, ...patch };
    return normalizeModifiedPost(merged);
  }

  return { generatePostDraft, generateCommentDraft };
}

function assertNoInventedImageReferences(content, allowedImages) {
  const references =
    String(content).match(new RegExp(messages.image_reference_pattern, 'gi')) || [];
  for (const reference of references) {
    const markdown = reference.match(/^!\[[^\]]*\]\(([^)]*)\)$/);
    const target = markdown ? markdown[1] : reference;
    if (!allowedImages.includes(target)) {
      throw new Error(messages.selection_error);
    }
  }
}

function parseStrictObject(raw) {
  const text = raw.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) {
    throw new Error('HEYBOX_DRAFT_INVALID_JSON');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('HEYBOX_DRAFT_INVALID_JSON');
  }
  if (!value || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error('HEYBOX_DRAFT_OBJECT_REQUIRED');
  }
  return value;
}

function assertKeys(value, allowed) {
  const keys = Object.keys(value);
  if (!keys.length) {
    throw new Error('HEYBOX_DRAFT_EMPTY_OBJECT');
  }
  const unknown = keys.filter((key) => !allowed.includes(key));
  if (unknown.length) {
    throw new Error(`HEYBOX_DRAFT_UNKNOWN_FIELDS:${unknown.join(',')}`);
  }
}

function assertString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`HEYBOX_DRAFT_INVALID_${name.toUpperCase()}`);
  }
  if (new RegExp(messages.control_pattern, 'i').test(value)) {
    throw new Error('HEYBOX_DRAFT_CONTROL_MARKER');
  }
  return value;
}

function normalizeModifiedPost(value) {
  // Fields not named in the validated patch are preserved byte-for-byte, including optional platform shapes.
  return Object.fromEntries(
    POST_FIELDS.filter((key) => Object.prototype.hasOwnProperty.call(value, key)).map((key) => [
      key,
      value[key],
    ])
  );
}

function validateStringArray(value, name) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`HEYBOX_DRAFT_INVALID_${name.toUpperCase()}`);
  }
  for (const item of value) {
    assertString(item, name);
  }
  return [...value];
}

function validatePost(value, allowOptional = true) {
  assertKeys(value, allowOptional ? POST_FIELDS : ['title', 'content', 'tags', ...OPTIONAL_FIELDS]);
  const result = {
    title: assertString(value.title, 'title'),
    content: assertString(value.content, 'content'),
    tags: validateStringArray(value.tags, 'tags'),
  };
  for (const key of OPTIONAL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      result[key] = validateStringArray(value[key], key);
    }
  }
  return result;
}

function validatePatch(value, fields, oldDraft) {
  assertKeys(value, fields);
  for (const key of Object.keys(value)) {
    const oldValue = oldDraft[key];
    if (key === 'title' || key === 'content') {
      assertString(value[key], key);
    } else if (['tags', 'communities', 'images'].includes(key)) {
      validateStringArray(value[key], key);
    }
    if (oldValue !== undefined && Array.isArray(oldValue) !== Array.isArray(value[key])) {
      throw new Error(`HEYBOX_DRAFT_TYPE_MISMATCH:${key}`);
    }
  }
  return value;
}

function requestedFields(prompt, ticket, available, context = {}) {
  const explicit =
    context.fields || context.modifyFields || ticket.modifyFields || ticket.context?.modifyFields;
  if (Array.isArray(explicit) && explicit.length) {
    const normalized = explicit.map((value) => String(value).trim());
    if (normalized.some((field) => !available.includes(field))) {
      throw new Error('HEYBOX_MODIFY_FIELD_NOT_SUPPORTED');
    }
    return [...new Set(normalized)];
  }
  const requested = [];
  const preservation = messages.preservation_pattern;
  const preserve = [];
  for (const field of available) {
    const pattern = preservation.replace(/\{field\}/g, `(?:${messages.field_patterns[field]})`);
    if (new RegExp(pattern, 'i').test(prompt)) {
      preserve.push(field);
    } else if (new RegExp(messages.field_patterns[field], 'i').test(prompt)) {
      requested.push(field);
    }
  }
  const fields = requested.length ? requested : preserve.includes('content') ? [] : ['content'];
  if (!fields.length) {
    throw new Error('HEYBOX_MODIFY_FIELDS_REQUIRED');
  }
  return fields;
}

function buildPostMessages({ prompt, persona, memories, skills, selectionAllowlist = {}, mode }) {
  const lang = messages;
  const scenario =
    mode === 'scenario' || new RegExp(lang.scenario_pattern, 'i').test(prompt || '') || !memories;
  const policy = {
    tags: selectionAllowlist.tags || [],
    communities: selectionAllowlist.communities || lang.default_communities,
    images: selectionAllowlist.images || [],
  };
  return [
    {
      role: 'system',
      content: require('../prompt/templates.cjs').render('heybox/post.txt', {
        persona: persona,
        scenario: scenario ? '\n\n' + lang.scenario_system : '',
      }),
    },
    {
      role: 'user',
      content:
        safeFormat(lang.post_user, {
          prompt,
          memories: scenario ? lang.empty_memories : memories,
          skills: skills || lang.empty_skills,
        }) +
        prompts.render('heybox/selection-context.txt', {
          label: lang.selection_context_label,
          policy: JSON.stringify(policy),
        }),
    },
  ];
}

function buildCommentMessages({ author, content, prompt, persona, memories, skills }) {
  const lang = messages;
  return [
    {
      role: 'system',
      content: require('../prompt/templates.cjs').render('heybox/comment.txt', {
        persona: persona,
        selection: '',
      }),
    },
    {
      role: 'user',
      content: safeFormat(lang.comment_user, {
        author: author || lang.anonymous_author,
        content,
        prompt: prompt || lang.empty_prompt,
        memories: memories || lang.empty_memories,
        skills: skills || lang.empty_skills,
      }),
    },
  ];
}

function buildModifyMessages({ prompt, oldDraft, fields, persona, memories, skills }) {
  const lang = messages;
  return [
    {
      role: 'system',
      content: require('../prompt/templates.cjs').render('heybox/modify.txt', {
        persona: persona,
        selection: '',
      }),
    },
    {
      role: 'user',
      content:
        safeFormat(lang.modify_user, {
          prompt,
          old_draft: JSON.stringify(oldDraft),
          fields: JSON.stringify(fields),
        }) +
        prompts.render('heybox/sources-context.txt', {
          memoryLabel: lang.memory_context_label,
          memories: memories || lang.empty_memories,
          skillLabel: lang.skill_context_label,
          skills: skills || lang.empty_skills,
        }),
    },
  ];
}

const defaultCreator = createCreator();
module.exports = {
  createCreator,
  generatePostDraft: (...args) => defaultCreator.generatePostDraft(...args),
  generateCommentDraft: (...args) => defaultCreator.generateCommentDraft(...args),
  buildPostMessages,
  buildCommentMessages,
  buildModifyMessages,
  parseStrictObject,
  validatePost,
  validatePatch,
  recallPublicDailyMemories,
  recallRelatedSkills,
};
