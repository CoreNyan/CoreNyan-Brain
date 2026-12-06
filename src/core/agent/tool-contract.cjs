'use strict';
const { randomUUID } = require('node:crypto');
const shared = require('../../shared.cjs');
const registry = require(shared.ROOT + '/tool-registry.json');
const profileKeys = {
  get_qq_avatar: ['kind', 'id', 'question'],
  get_qq_user_info: ['user_id'],
  get_qq_group_info: ['group_id'],
  get_qq_member_info: ['user_id', 'group_id'],
};
const CATALOG = 'describe_tools';
const FINISH = 'finish_turn';
const guide = require('../prompt/templates.cjs').catalog('tool-workflows');
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function available(names) {
  return [...new Set(names || Object.keys(registry))].filter(
    (n) => own(registry, n) && shared.enabled(registry[n].module)
  );
}
function keys(name) {
  return name === FINISH
    ? ['text', 'reason']
    : name === 'send_message'
      ? null
      : own(profileKeys, name)
        ? profileKeys[name]
        : own(registry, name)
          ? registry[name].argumentKeys
          : null;
}
function raw(call) {
  return (
    '[TOOL: ' + call.name + '(' + call.arguments.map((v) => JSON.stringify(v)).join(',') + ')]'
  );
}
function create(name, args, id) {
  if (![CATALOG, FINISH].includes(name) && !own(registry, name)) {
    throw Error('INVALID_TOOL_NAME');
  }
  if (!Array.isArray(args) || args.length > 32 || JSON.stringify(args).length > 512000) {
    throw Error('INVALID_TOOL_ARGUMENTS');
  }
  // Text calls may use the same named argument object as native function calls.
  // Unwrap only a declared parameter map; preserve ordinary object-valued inputs.
  const fields = name === CATALOG ? ['names'] : keys(name);
  const named = args.length === 1 && args[0];
  if (
    fields &&
    named &&
    typeof named === 'object' &&
    !Array.isArray(named) &&
    Object.keys(named).length &&
    Object.keys(named).every((k) => fields.includes(k))
  ) {
    args = fields.map((k) => named[k]);
    while (args.length && args.at(-1) === undefined) {
      args.pop();
    }
    args = args.map((v) => (v === undefined ? null : v));
  } else if (!fields && named && typeof named === 'object' && !Array.isArray(named)) {
    if (Array.isArray(named.arguments)) {
      args = named.arguments;
    } else if (name === 'send_message' && typeof named.text === 'string') {
      args =
        named.target && named.kind
          ? [String(named.kind), String(named.target), named.text]
          : [named.text];
    } else if (name === 'send_message' && typeof named.message === 'string') {
      args = [named.message];
    } else if (name === 'send_message' && typeof named.content === 'string') {
      args = [named.content];
    }
  }
  if (name === 'send_message') {
    if (
      !args.length ||
      (args.length === 1 && typeof args[0] !== 'string') ||
      (args.length > 1 && typeof args[2] !== 'string')
    ) {
      throw Error('INVALID_TOOL_ARGUMENTS');
    }
  }

  if (
    name === FINISH &&
    (args.length > 2 ||
      (args.length && typeof args[0] !== 'string') ||
      (args[1] !== undefined && !['completed', 'clarification', 'refused'].includes(args[1])))
  ) {
    throw Error('INVALID_TOOL_ARGUMENTS');
  }
  const call = {
    id:
      typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
        ? id
        : randomUUID(),
    name,
    arguments: args,
  };
  return { ...call, args: call.arguments, raw: raw(call) };
}
function fromNative(value) {
  const name = value.function?.name;
  const args = JSON.parse(value.function?.arguments || '{}');
  if (![CATALOG, FINISH].includes(name) && !own(registry, name)) {
    throw Error('INVALID_TOOL_NAME');
  }
  if (!args || Array.isArray(args) || typeof args !== 'object') {
    throw Error('INVALID_TOOL_ARGUMENTS');
  }
  const fields = name === CATALOG ? ['names'] : keys(name);
  let ordered;
  if (fields) {
    if (Object.keys(args).some((k) => !fields.includes(k))) {
      throw Error('INVALID_TOOL_ARGUMENTS');
    }
    ordered = fields.map((k) => args[k]);
    while (ordered.length && ordered.at(-1) === undefined) {
      ordered.pop();
    }
    ordered = ordered.map((v) => (v === undefined ? null : v));
  } else {
    if (name === 'send_message' && typeof args.text === 'string') {
      ordered =
        args.target && args.kind
          ? [String(args.kind), String(args.target), args.text]
          : [args.text];
    } else if (name === 'send_message' && typeof args.message === 'string') {
      ordered = [args.message];
    } else if (name === 'send_message' && typeof args.content === 'string') {
      ordered = [args.content];
    } else {
      if (Object.keys(args).some((k) => k !== 'arguments') || !Array.isArray(args.arguments)) {
        throw Error('INVALID_TOOL_ARGUMENTS');
      }
      ordered = args.arguments;
    }
  }
  return {
    ...create(name, ordered),
    providerId: typeof value.id === 'string' ? value.id.slice(0, 128) : null,
  };
}
function schemas(names) {
  return [CATALOG, FINISH, ...available(names)].map((name) => {
    const fields = name === CATALOG ? ['names'] : keys(name);
    const parameters =
      (name === FINISH
        ? {
            type: 'object',
            properties: {
              text: { type: 'string' },
              reason: { type: 'string', enum: ['completed', 'clarification', 'refused'] },
            },
            additionalProperties: false,
          }
        : registry[name]?.inputSchema) ||
      (fields
        ? {
            type: 'object',
            properties: Object.fromEntries(
              fields.map((k) => [
                k,
                name === CATALOG ? { type: 'array', items: { type: 'string' }, maxItems: 8 } : {},
              ])
            ),
            additionalProperties: false,
          }
        : {
            type: 'object',
            properties: {
              arguments: {
                type: 'array',
                items: {},
                maxItems: 32,
                description: require('../prompt/templates.cjs').render(
                  'tools/positional-arguments.txt'
                ),
              },
            },
            required: ['arguments'],
            additionalProperties: false,
          });
    return {
      type: 'function',
      function: {
        name,
        description:
          name === FINISH
            ? require('../prompt/templates.cjs').render('tools/finish-description.txt')
            : name === CATALOG
              ? require('../prompt/templates.cjs').render('tools/discovery-description.txt')
              : String(registry[name].description || name).slice(0, 180),
        parameters,
      },
    };
  });
}
function moduleOf(name) {
  const explicit = Object.entries(guide.modules).find(([, m]) => m.tools?.includes(name));
  return (
    explicit?.[0] ||
    Object.entries(guide.modules).find(
      ([, m]) => m.owner && m.owner === registry[name]?.module
    )?.[0]
  );
}
function moduleCatalog(allowed) {
  const names = available(allowed);
  return Object.entries(guide.modules)
    .filter(([id]) => names.some((n) => moduleOf(n) === id))
    .map(([id, m]) => ({ id, title: m.title, description: m.description }));
}
function describe(names, allowed, help = '') {
  if (!Array.isArray(names) || names.length > 8 || names.some((n) => typeof n !== 'string')) {
    throw Error('INVALID_TOOL_ARGUMENTS');
  }
  const permitted = new Set(available(allowed));
  const tools = [];
  const modules = [];
  const unavailable = [];
  for (const name of [...new Set(names)]) {
    if (own(guide.modules, name)) {
      const entries = [...permitted]
        .filter((n) => moduleOf(n) === name)
        .map((n) => ({ name: n, description: registry[n].description || n }));
      if (entries.length) {
        modules.push({ id: name, title: guide.modules[name].title, tools: entries });
      } else {
        unavailable.push(name);
      }
    } else if (permitted.has(name)) {
      tools.push({
        name,
        ...registry[name],
        argumentKeys: keys(name) || null,
        usage: String(help)
          .split('\n')
          .filter((line) => line.startsWith(name + '(') || line.startsWith(name + ' '))
          .join('\n'),
      });
    } else {
      unavailable.push(name);
    }
  }
  const workflows = Object.entries(guide.workflows)
    .filter(([, w]) =>
      [...tools, ...modules.flatMap((m) => m.tools)].some((t) => w.tools.includes(t.name))
    )
    .map(([id, w]) => ({ id, text: w.text }));
  const knowledge = tools.some((t) => t.name === 'read_knowledge')
    ? require('../skills').knowledgeCatalog()
    : undefined;
  return {
    ok: true,
    tools,
    ...(names.length ? {} : { modules: moduleCatalog(allowed) }),
    ...(modules.length ? { modules } : {}),
    ...(workflows.length ? { workflows } : {}),
    ...(knowledge ? { knowledge } : {}),
    ...(unavailable.length
      ? {
          unavailable,
          availableModules: moduleCatalog(allowed),
          ...(unavailable.some((n) => /\.md$/.test(n)) && permitted.has('read_knowledge')
            ? {
                readWith: {
                  tool: 'read_knowledge',
                  names: unavailable.filter((n) => /\.md$/.test(n)),
                },
              }
            : {}),
        }
      : {}),
  };
}
function initialNames(names) {
  const permitted = available(names);
  return ['send_message', 'heartbeat_state'].filter((n) => permitted.includes(n));
}
function catalog(names) {
  return (
    guide.overview +
    '\n' +
    moduleCatalog(names)
      .map((m) => m.id + '（' + m.title + '）：' + m.description)
      .join('\n')
  );
}
function result(call, value) {
  let data = value;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {}
  }
  const message = String(data?.error?.code || data?.error || '');
  const unknown =
    data?.status === 'unknown' ||
    /RESULT_UNKNOWN|DELIVERY_IN_PROGRESS|OUTCOME_UNKNOWN/.test(message);
  const failed =
    data?.ok === false || data?.error || ['failed', 'error', 'denied'].includes(data?.status);
  const pending = ['queued', 'pending', 'running', 'in_progress', 'accepted', 'reserved'].includes(
    data?.status
  );
  const confirmed =
    !pending &&
    (data?.ok === true || ['ok', 'sent', 'completed', 'success'].includes(data?.status));
  return {
    callId: call.id,
    status: unknown ? 'unknown' : failed ? 'failed' : confirmed ? 'confirmed' : 'unconfirmed',
    data,
    error: failed || unknown ? { code: message || 'TOOL_RESULT_UNKNOWN' } : null,
    effects: {
      readOnly: call.name === CATALOG || registry[call.name]?.readOnly === true,
      state: unknown ? 'unknown' : confirmed ? 'confirmed' : failed ? 'failed' : 'unconfirmed',
    },
  };
}
module.exports = {
  CATALOG,
  FINISH,
  available,
  create,
  fromNative,
  schemas,
  describe,
  result,
  raw,
  initialNames,
  catalog,
  moduleOf,
  moduleCatalog,
};
