'use strict';
/** CoreNyan repository backup. Async Git never blocks the conversational event loop. */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const GIT_BIN =
  process.platform === 'win32'
    ? fs.existsSync('C:\\Program Files\\Git\\cmd\\git.exe')
      ? 'C:\\Program Files\\Git\\cmd\\git.exe'
      : 'git'
    : 'git';
function classifyGitFailure(error, stderr = '') {
  if (error?.killed || error?.code === 'ETIMEDOUT') {
    return 'TIMEOUT';
  }
  if (
    /authentication failed|could not read Username|403|permission denied|repository not found/i.test(
      stderr
    )
  ) {
    return 'AUTH_OR_PERMISSION';
  }
  if (
    /could not resolve|failed to connect|connection.*(?:reset|timed out)|network is unreachable|TLS|SSL|HTTP.*(?:502|503|504)|remote end hung up/i.test(
      stderr
    )
  ) {
    return 'NETWORK';
  }
  return 'FAILED';
}
const syncConfig = require('./config/cloud-sync.json');
const githubRoute = require('./sync-network.cjs').createGithubRouteResolver();
async function runGit(args, cwd) {
  const network = ['fetch', 'push', 'ls-remote'].includes(args[0]);
  const route = network ? await githubRoute.args() : [];

  return new Promise((resolve, reject) =>
    execFile(
      GIT_BIN,
      [...route, ...args],
      {
        cwd,
        encoding: 'utf8',
        timeout: syncConfig.gitTimeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
      },
      (error, stdout, stderr) => {
        if (!error) {
          return resolve(stdout.trim());
        }
        const category = classifyGitFailure(error, stderr);
        // Never expose stderr: authenticated remotes may include credentials.
        const failure = Error(`GIT_${args[0].toUpperCase()}_${category}`);
        failure.retryable = category === 'TIMEOUT' || category === 'NETWORK';
        if (network && failure.retryable) {
          githubRoute.activate();
        }
        reject(failure);
      }
    )
  );
}
class CloudSyncManager {
  constructor(options = {}) {
    const root = options.root || __dirname;
    this.memoryDir = path.join(root, 'memory-vault');
    this.skillsDir = path.join(root, 'skills');
    this.stateFile = path.join(root, '.sync-state.json');
    this.git = options.runGit || runGit;
    this.logger = options.logger || console.log;
    this.safetyConfig = {
      memory: { minTotalFiles: 3, maxDeleteCount: 2, maxDropRatio: 0.2 },
      skills: { minTotalFiles: 3, maxDeleteCount: 2, maxDropRatio: 0.2 },
      debounceMs: 6000,
    };
    this.retryDelaysMs = options.retryDelaysMs || syncConfig.retryDelaysMs;
    this.timers = {};
    this.isSyncing = {};
    this.watchers = [];
    this.started = false;
    this.state = this.loadState();
  }
  log(...args) {
    this.logger('[CLOUD_SYNC]', ...args);
  }
  loadState() {
    if (!fs.existsSync(this.stateFile)) {
      return { memory: { fileCount: 0 }, skills: { fileCount: 0 } };
    }
    try {
      return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      this.invalidState = true;
      return {};
    }
  }
  saveState() {
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), 'utf8');
  }
  scanDir(dir) {
    const files = [];
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) {
          continue;
        }
        if (entry.isSymbolicLink()) {
          throw Error('SYMLINK_REQUIRES_REVIEW');
        }
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          files.push(path.relative(dir, full));
        }
      }
    };
    walk(dir);
    return files;
  }
  triggerSync(target) {
    if (!['memory', 'skills'].includes(target)) {
      return;
    }
    clearTimeout(this.timers[target]);
    this.timers[target] = setTimeout(
      () => void this.performSync(target),
      this.safetyConfig.debounceMs
    );
    this.timers[target].unref?.();
  }
  async networkGit(args, dir, target) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.git(args, dir);
      } catch (error) {
        if (!error.retryable || attempt >= this.retryDelaysMs.length) {
          throw error;
        }
        this.log(`${target}: ${error.message}; retry ${attempt + 1}/${this.retryDelaysMs.length}`);
        await new Promise((resolve) => setTimeout(resolve, this.retryDelaysMs[attempt]));
      }
    }
  }
  async performSync(target) {
    if (!['memory', 'skills'].includes(target) || this.isSyncing[target]) {
      return;
    }
    this.isSyncing[target] = true;
    try {
      if (this.invalidState) {
        throw Error('INVALID_BASELINE_REQUIRES_REVIEW');
      }
      const dir = target === 'memory' ? this.memoryDir : this.skillsDir;
      if (!fs.existsSync(path.join(dir, '.git'))) {
        throw Error('NESTED_REPOSITORY_MISSING');
      }
      const root = await this.git(['rev-parse', '--show-toplevel'], dir);
      if (path.resolve(root).toLowerCase() !== path.resolve(dir).toLowerCase()) {
        throw Error('WRONG_REPOSITORY_ROOT');
      }
      const count = this.scanDir(dir).length;
      const previous = this.state[target]?.fileCount || 0;
      const safety = this.safetyConfig[target];
      if (!previous) {
        throw Error('MISSING_BASELINE_REQUIRES_REVIEW');
      }
      if (
        count < safety.minTotalFiles ||
        previous - count > safety.maxDeleteCount ||
        (previous - count) / previous > safety.maxDropRatio
      ) {
        throw Error(`FILE_LOSS_GUARD_previous=${previous}_current=${count}`);
      }
      if ((await this.git(['branch', '--show-current'], dir)) !== 'main') {
        throw Error('UNEXPECTED_BRANCH');
      }
      // Refresh exactly the intended branch before staging; a failed preflight never commits changes.
      await this.networkGit(['fetch', '--no-tags', 'origin', 'main'], dir, target);
      const relation = (
        await this.git(['rev-list', '--left-right', '--count', 'HEAD...FETCH_HEAD'], dir)
      )
        .split(/\s+/)
        .map(Number);
      if (
        relation.length !== 2 ||
        relation.some((x) => !Number.isSafeInteger(x)) ||
        relation[1] > 0
      ) {
        throw Error('REMOTE_AHEAD_REQUIRES_REVIEW');
      }
      const status = await this.git(['status', '--porcelain'], dir);
      const changed = !!status || relation[0] > 0;
      // A remove/add pair must not evade the file-count loss guard.
      const deleted = await this.git(['ls-files', '--deleted'], dir);
      if (deleted && deleted.split('\n').length > safety.maxDeleteCount) {
        throw Error('TRACKED_DELETE_GUARD');
      }
      if (status) {
        await this.git(['add', '-A'], dir);
        await this.git(
          ['commit', '-m', `auto: sync ${target} at ${new Date().toISOString()}`],
          dir
        );
      }
      const head = await this.git(['rev-parse', 'HEAD'], dir);
      if (changed) {
        await this.networkGit(['push', 'origin', 'HEAD:refs/heads/main'], dir, target);
      }
      const remote = await this.networkGit(
        ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'],
        dir,
        target
      );
      if (remote.split(/\s+/)[0] !== head) {
        throw Error('REMOTE_HEAD_NOT_VERIFIED');
      }
      const checkedAt = new Date().toISOString();
      this.state[target] = {
        ...this.state[target],
        fileCount: count,
        commit: head,
        status: 'verified',
        lastVerifiedAt: checkedAt,
        lastError: null,
        ...(changed ? { lastSyncTime: checkedAt } : {}),
      };
      this.saveState();
      this.log(
        `${target}: ${changed ? 'pushed and verified' : 'up-to-date; verified'} remote commit ${head.slice(0, 12)}`
      );
      return { ok: true, changed, commit: head };
    } catch (error) {
      this.state[target] = {
        ...this.state[target],
        status: 'failed',
        lastCheckedAt: new Date().toISOString(),
        lastError: error.message,
      };
      if (!this.invalidState) {
        this.saveState();
      }
      this.log(
        `${target}: blocked/failed (${error.message}); local files preserved; not reported as backed up`
      );
      return { ok: false, error: error.message };
    } finally {
      this.isSyncing[target] = false;
    }
  }
  start() {
    if (this.started) {
      return;
    }
    this.started = true;
    this.log('starting asynchronous memory/skills backup; no pull/reset/force push');
    for (const target of ['memory', 'skills']) {
      const dir = target === 'memory' ? this.memoryDir : this.skillsDir;
      if (!fs.existsSync(dir)) {
        continue;
      }
      try {
        this.watchers.push(
          fs.watch(dir, { recursive: true }, (_event, name) => {
            if (
              !name ||
              String(name)
                .split(/[\\/]/)
                .some((part) => part.startsWith('.'))
            ) {
              return;
            }
            this.triggerSync(target);
          })
        );
      } catch {
        this.log(`${target}: watcher unavailable; periodic check retained`);
      }
    }
    this.interval = setInterval(() => {
      void this.performSync('memory');
      void this.performSync('skills');
    }, 600000);
    this.interval.unref?.();
    this.startup = setTimeout(() => {
      void this.performSync('memory');
      void this.performSync('skills');
    }, 2000);
    this.startup.unref?.();
  }
  stop() {
    this.started = false;
    clearTimeout(this.startup);
    clearInterval(this.interval);
    for (const timer of Object.values(this.timers)) {
      clearTimeout(timer);
    }
    for (const watcher of this.watchers) {
      watcher.close();
    }
    this.watchers = [];
  }
}
module.exports = CloudSyncManager;
module.exports.classifyGitFailure = classifyGitFailure;
