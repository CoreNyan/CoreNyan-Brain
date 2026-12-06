const __prompt = require('./templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
const fs = require('fs');
const path = require('path');
const { log } = require('../../utils/logger');
const { getConfig } = require('../../config');

function renderSystemPrompt(params) {
  const config = getConfig();
  const promptConfig = config.prompt || {};
  const templateRelPath = promptConfig.system_prompt_template || 'prompts/system-prompt.txt';
  const templateFullPath = path.isAbsolute(templateRelPath)
    ? templateRelPath
    : path.resolve(__dirname, '../../../', templateRelPath);

  let template = '';
  if (fs.existsSync(templateFullPath)) {
    try {
      template = fs.readFileSync(templateFullPath, 'utf8');
    } catch (e) {
      log(__lang('m_fa9d87dcfd2f'), e.message);
    }
  }

  if (!template) {
    log(__lang('m_3e0168459882'), templateFullPath);
    template = __prompt('m_9bc1ff0c352f');
  }

  const conversationPolicy = require('../agent/conversation-policy.cjs');
  const social = conversationPolicy.isSocial(params.conversationPlan);
  // Chat personality comes from the user-owned persona file. Tool manuals
  // are returned by describe_tools, not appended to every conversation.
  for (const pattern of require('./templates.cjs').catalog('composition').systemOmissions) {
    template = template.replace(new RegExp(pattern), '');
  }
  const { memories: recalled = [], ...impression } = params.socialRecognition || {};
  const recollections = params.recollectionsInHistory ? [] : recalled;
  const identityContext = [
    require('../memory/identity-context.cjs').context(params.conversationContext, {
      social,
      query: params.consolidatedDialogue,
    }),
    impression.judgment
      ? require('./templates.cjs').render('relationship/recognition-context.txt', {
          impression: JSON.stringify(impression),
        })
      : '',
    recollections.length
      ? require('./templates.cjs').render('context/recollections.txt', {
          memories: JSON.stringify(recollections),
        })
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  // Relationship updates belong to the bounded observer, never free-form reply tags.
  const relationshipContract = require('./templates.cjs').render('relationship/contract.txt');
  params = {
    ...params,
    relationshipContract,
    personaStyleGuide:
      params.personaStyleGuide || require('../affection/warning-reply').readPersonaStyle(),
    skillCatalog: '',
  };
  const templates = require('./templates.cjs');
  const defaults = Object.fromEntries(
    [...template.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)].map((m) => [m[1], ''])
  );
  const rendered = templates.expand(template, { ...defaults, ...params });
  const temporalContext =
    params.temporalContext || require('../agent/conversation-time.cjs').snapshot();
  return templates.render('chat/system.txt', {
    base: rendered,
    identityContext,
    guidance: templates.catalog('conversation-time').chatGuidance,
    clock: JSON.stringify(temporalContext),
    lifeState: require('../heartbeat/index.cjs').contextText(),
  });
}

module.exports = {
  renderSystemPrompt,
};
