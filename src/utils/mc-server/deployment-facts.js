const __prompt = require('../../core/prompt/templates.cjs').legacy;
const __lang = require('../../shared.cjs').language('corenyan-brain');
('use strict');
// Source-specific read-only projections, never raw config output or user-supplied paths.
const fs = require('node:fs');
const path = require('node:path');
const DEFAULT_ROOT = path.resolve(__dirname, '../../../../');
const port = (v) =>
  /^\d{1,5}$/.test(String(v)) && Number(v) >= 1 && Number(v) <= 65535 ? Number(v) : null;
function bedrockQuestion(value) {
  return /基岩|手机版|手机端|bedrock|geys?er|floodgate|\b(?:PE|Xbox|RakNet)\b/i.test(
    String(value || '')
  );
}
function yamlScalars(text) {
  // Only plain mapping/scalar syntax needed for the approved projection. Ambiguity fails closed.
  const values = new Map();
  const stack = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) {
      continue;
    }
    if (/^\s*\t/.test(raw)) {
      throw Error('AMBIGUOUS_YAML');
    }
    const m = raw.match(/^( *)([A-Za-z0-9_-]+):(?:\s+(.*))?\s*$/);
    if (!m) {
      continue;
    }
    const indent = m[1].length;
    while (stack.length && stack.at(-1).indent >= indent) {
      stack.pop();
    }
    const key = [...stack.map((x) => x.key), m[2]].join('.');
    if (values.has(key)) {
      throw Error('DUPLICATE_KEY');
    }
    const value = (m[3] || '').replace(/\s+#.*$/, '').trim();
    values.set(key, value);
    if (!value) {
      stack.push({ key: m[2], indent });
    }
  }
  return values;
}
function createDeploymentFactsReader({ instanceRoot = DEFAULT_ROOT, fileSystem = fs } = {}) {
  function readRelative(relative, maxBytes = 262144) {
    const target = path.resolve(instanceRoot, relative);
    const root = fileSystem.realpathSync(instanceRoot);
    const resolved = fileSystem.realpathSync(target);
    if (!resolved.startsWith(root + path.sep)) {
      throw Error('PATH_DENIED');
    }
    const stat = fileSystem.statSync(resolved);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw Error('FILE_LIMIT');
    }
    return {
      text: fileSystem.readFileSync(resolved, 'utf8'),
      modifiedAt: stat.mtime.toISOString(),
    };
  }
  function readBedrock() {
    const source = 'proxy/Geyser-Velocity/config.yml';
    try {
      // An orphan backend config is not evidence that the public proxy uses it.
      const jarDir = path.join(instanceRoot, 'FreeCore-Proxy/plugins');
      if (
        !fileSystem
          .readdirSync(jarDir)
          .some((n) => /^Geyser(?:-Velocity)?(?:-[\w.+-]+)?\.jar$/i.test(n))
      ) {
        throw Error('PROXY_PLUGIN_NOT_INSTALLED');
      }
      const config = readRelative('FreeCore-Proxy/plugins/Geyser-Velocity/config.yml');
      const fields = yamlScalars(config.text);
      const clone = fields.get('bedrock.clone-remote-port');
      if (!/^(?:true|false)$/.test(clone || '')) {
        throw Error('CLONE_SETTING_UNVERIFIED');
      }
      if (clone === 'true') {
        throw Error('CLONED_LISTENER_NEEDS_RUNTIME_PROOF');
      }
      const listenerPort = port(fields.get('bedrock.port'));
      if (!listenerPort) {
        throw Error('LISTENER_PORT_UNVERIFIED');
      }
      let runtime = 'not-verified';
      let runtimePort = null;
      try {
        const log = readRelative('FreeCore-Proxy/logs/latest.log', 4 * 1024 * 1024);
        const matches = [
          ...log.text.matchAll(
            /(?:已在\s*UDP\s*端口\s*(\d+)\s*上启动 Geyser|Started Geyser on[^\r\n]*?:(\d+))/gi
          ),
        ];
        const last = matches.at(-1);
        if (last) {
          runtimePort = port(last[1] || last[2]);
          runtime =
            runtimePort === listenerPort ? 'last-start-matches-config' : 'config-runtime-conflict';
        }
      } catch {
        /* Disk settings do not imply a running or externally reachable listener. */
      }
      if (runtime === 'config-runtime-conflict') {
        return {
          kind: 'bedrock-entry',
          status: 'conflict',
          source,
          reason: 'CONFIG_RUNTIME_PORT_CONFLICT',
          configuredPort: listenerPort,
          runtimePort,
          modifiedAt: config.modifiedAt,
        };
      }
      return {
        kind: 'bedrock-entry',
        status: 'verified-config',
        source,
        listenerPort,
        transport: 'UDP',
        cloneRemotePort: false,
        runtime,
        modifiedAt: config.modifiedAt,
        externalReachability: 'not-tested',
      };
    } catch (error) {
      const reason =
        /^(?:PATH_DENIED|FILE_LIMIT|AMBIGUOUS_YAML|DUPLICATE_KEY|PROXY_PLUGIN_NOT_INSTALLED|CLONE_SETTING_UNVERIFIED|CLONED_LISTENER_NEEDS_RUNTIME_PROOF|LISTENER_PORT_UNVERIFIED)$/.test(
          error.message
        )
          ? error.message
          : 'CONFIG_UNAVAILABLE';
      return { kind: 'bedrock-entry', status: 'unavailable', source, reason };
    }
  }
  return { readBedrock, query: () => null };
}
function factContext(fact) {
  if (!fact) {
    return '';
  }
  const data = JSON.stringify(fact);
  const conclusion =
    fact.status === 'verified-config'
      ? __prompt('m_488e2c5064fe', [fact.listenerPort])
      : __prompt('m_3362616d2697');
  return __prompt('m_509b226a44c5', [conclusion, data]);
}
function bedrockReplyIssue(reply, fact) {
  if (!fact) {
    return '';
  }
  const text = String(reply || '')
    .normalize('NFKC')
    .replace(/\[(?:\/?SEND|CHANNEL)[^\]]*\]/gi, '');
  if (
    /(?:已(?:经)?|看(?:着|来)是|肯定)(?:连上|连接成功)|(?:UDP|端口|网络|防火墙).{0,8}(?:没毛病|没问题|正常|肯定不通)|(?:握手|防火墙).{0,8}(?:失败|没过|拦截|阻断)/i.test(
      text
    )
  ) {
    return 'UNPROVEN_CONNECTION_DIAGNOSIS';
  }
  const found = new Set();
  for (const m of text.matchAll(
    /(?:端口|port|UDP|TCP)\s*(?:(?:是|为|填|用|[:：=])\s*)?(\d{2,5})\b/gi
  )) {
    found.add(Number(m[1]));
  }
  for (const m of text.matchAll(/(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}:([0-9]{2,5})\b/g)) {
    found.add(Number(m[1]));
  }
  // Bare proposed port values must also be grounded; version numbers do not match.
  for (const m of text.matchAll(/(?<![\d.])([1-9]\d{3,4})(?![\d.])/g)) {
    if (port(m[1])) {
      found.add(Number(m[1]));
    }
  }
  if (!found.size) {
    return '';
  }
  if (fact.status !== 'verified-config') {
    return 'UNVERIFIED_DEPLOYMENT_PORT';
  }
  if ([...found].some((n) => n !== fact.listenerPort)) {
    return 'CONFLICTING_DEPLOYMENT_PORT';
  }
  return '';
}
const reader = createDeploymentFactsReader();
module.exports = {
  bedrockQuestion,
  yamlScalars,
  createDeploymentFactsReader,
  deploymentFacts: reader,
  factContext,
  bedrockReplyIssue,
};
