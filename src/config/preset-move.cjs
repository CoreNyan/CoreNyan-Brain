'use strict';
const fs = require('node:fs');
const path = require('node:path');
const inside = (file, dir) => file.startsWith(dir + path.sep);
module.exports = function createMove({
  directory,
  configPath,
  listIds,
  safeFile,
  rawConfig,
  referencedIds,
  protectRemoval,
  validateCopy,
  atomic,
}) {
  const fail = (message, status = 400) => {
    throw Object.assign(Error(message), { status });
  };
  function mapping(source, target) {
    source = path.resolve(source);
    target = path.resolve(target);
    if (
      source === directory ||
      source === configPath ||
      inside(directory, source) ||
      inside(configPath, source)
    ) {
      fail('不能移动模型配置根目录');
    }
    if (!fs.existsSync(source)) {
      fail('原路径不存在', 404);
    }
    if (source === target) {
      return new Map();
    }
    if (fs.existsSync(target)) {
      fail('目标名称已存在', 409);
    }
    if (inside(target, source)) {
      fail('不能移动到自身子目录');
    }
    const changes = new Map();
    for (const id of listIds()) {
      const file = safeFile(id);
      if (file !== source && !inside(file, source)) {
        continue;
      }
      const dest = file === source ? target : path.join(target, path.relative(source, file));
      if (!inside(dest, directory) || !dest.endsWith('.json')) {
        if (referencedIds().includes(id)) {
          fail('正在使用的预设请保留在预设目录中，文件扩展名须为 .json');
        }
        continue;
      }
      const next = path.relative(directory, dest).split(path.sep).join('/').slice(0, -5);
      safeFile(next);
      changes.set(id, next);
    }
    validateCopy(source, target);
    return changes;
  }
  function move(source, target) {
    source = path.resolve(source);
    target = path.resolve(target);
    if (source === target) {
      return;
    }
    const changes = mapping(source, target);
    if (!changes.size) {
      protectRemoval(source);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(source, target);
      return;
    }
    const config = rawConfig();
    const changed = [];
    const translate = (id) => changes.get(id) || id;
    for (const kind of Object.keys(config.model_presets || {})) {
      config.model_presets[kind] = translate(config.model_presets[kind]);
    }
    for (const kind of Object.keys(config.model_preset_fallbacks || {})) {
      config.model_preset_fallbacks[kind] = config.model_preset_fallbacks[kind].map(translate);
    }
    // Reject links before copying a tree; never follow links outside this workspace.
    function noLinks(file) {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        fail('预设移动不支持符号链接');
      }
      if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file)) {
          noLinks(path.join(file, name));
        }
      }
    }
    noLinks(source);
    // Both names remain readable until every reference is committed. A crash can
    // leave a duplicate, but cannot leave the current model pointing at a missing file.
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let committed = false;
    try {
      fs.cpSync(source, target, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
      });
      for (const id of listIds()) {
        const file = safeFile(id);
        const bytes = fs.readFileSync(file);
        let doc;
        try {
          doc = JSON.parse(bytes);
        } catch {
          continue;
        }
        const settings = doc.settings;
        if (!settings) {
          continue;
        }
        const prior = JSON.stringify(settings);
        if (settings.fallback_preset) {
          settings.fallback_preset = translate(settings.fallback_preset);
        }
        if (Array.isArray(settings.fallback_presets)) {
          settings.fallback_presets = settings.fallback_presets.map(translate);
        }
        if (prior !== JSON.stringify(settings)) {
          changed.push({ file, bytes });
          atomic(file, doc);
        }
      }
      atomic(configPath, config);
      committed = true;
    } catch (error) {
      for (const item of changed.reverse()) {
        fs.writeFileSync(item.file, item.bytes);
      }
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      throw error;
    }
    if (committed) {
      fs.rmSync(source, { recursive: true });
    }
  }
  return { validateMove: mapping, move };
};
