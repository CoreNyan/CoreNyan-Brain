'use strict';

/**
 * 心跳中枢协调器 (Heartbeat Entrypoint)
 * 负责管理对话并发占线锁（busy）、单例状态机挂载（life_state.json 原子落盘）以及心跳调度器启动。
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const shared = require('../../shared.cjs');
const { log } = require('../../utils/logger');
const { createEventStore } = require('../agent/event-store.cjs');
const templates = require('../prompt/templates.cjs');
const { createState } = require('./state.cjs');
const { createScheduler } = require('./scheduler.cjs');

// 延迟加载：task.cjs 顶部依赖本文件，避免模块初始化循环依赖
const getHeartbeatTask = () => require('./task.cjs');

const ROOT = path.resolve(__dirname, '../../..');

let instance;
let scheduler;
let activeTurns = 0;

// ----------------------------------------------------------------------------
// 一、对话占线计数（避免自主心跳在用户正在聊天时抢占执行）
// ----------------------------------------------------------------------------

function enter() {
  activeTurns++;
  let ended = false;
  return () => {
    if (!ended) {
      ended = true;
      activeTurns--;
    }
  };
}

function busy() {
  if (activeTurns > 0) {
    return true;
  }
  if (
    instance?.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'")
      .get() &&
    instance.db
      .prepare(
        "SELECT 1 FROM messages WHERE role='user' AND status IN ('queued','running') LIMIT 1"
      )
      .get()
  ) {
    return true;
  }
  return false;
}

// ----------------------------------------------------------------------------
// 二、状态机单例与 life_state.json 原子写入
// ----------------------------------------------------------------------------

function live() {
  if (instance) {
    return instance;
  }
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  const db = new DatabaseSync(path.join(ROOT, 'data/chat.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  createEventStore(db);

  const file = path.join(ROOT, 'life_state.json');
  let initial = {};
  if (fs.existsSync(file)) {
    initial = JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  const state = createState({
    db,
    initial,
    publish: (snapshot) => {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(snapshot));
      fs.renameSync(tmp, file);
    },
  });

  instance = { db, state };
  return instance;
}

function contextText() {
  const s = live().state.advance();
  return (
    '\n' +
    templates.catalog('heartbeat').state +
    '\n' +
    JSON.stringify({
      mode: s.mode,
      mood: s.mood,
      moodLabel: s.moodLabel,
      energy: s.energy,
      energyLabel: s.energyLabel,
      curiosity: s.curiosity,
      sleepMinutes: s.sleepMinutes,
      modeEnteredAt: s.modeEnteredAt,
      lastDecision: s.lastDecision || null,
      lastRest: s.lastRest || null,
      lastMeal: s.lastMeal || null,
      currentMeal: s.currentMeal,
      mealSchedule: s.mealSchedule,
      mealTimezone: s.timezone,
    }) +
    '\n'
  );
}

function assess(plan, id, input) {
  if (plan) {
    live().state.mood({ id, input, delta: plan.moodDelta, evidence: plan.moodEvidence });
  }
  return live().state.snapshot().mode === 'Dormancy' && plan?.wakeForNeed === false;
}

// ----------------------------------------------------------------------------
// 三、定时调度器与模型工具执行入口
// ----------------------------------------------------------------------------

function runtime() {
  if (!scheduler) {
    const { db, state } = live();
    scheduler = createScheduler({
      db,
      state,
      busy,
      run: (event) => getHeartbeatTask().run(event),
      completed: (event, result) => getHeartbeatTask().completed(event, result),
      enabled: () => shared.enabled('brain'),
      logger: log,
    });
  }
  return scheduler;
}

function execute(name, args, context) {
  if (name === 'heartbeat_state') {
    return live().state.change(args[0] || 'read', args[1], args[2]);
  }
  if (name === 'eat_pudding') {
    return live().state.eat(args[0]);
  }
  if (name === 'schedule_task') {
    return runtime().schedule(context, args[0], args[1]);
  }
  if (name === 'list_scheduled_tasks') {
    return runtime().list(context);
  }
  if (name === 'cancel_scheduled_task') {
    return runtime().cancel(context, args[0]);
  }
  throw Error('UNKNOWN_HEARTBEAT_OPERATION');
}

module.exports = {
  live,
  enter,
  busy,
  contextText,
  assess,
  execute,
  start: () => runtime().start(),
};
