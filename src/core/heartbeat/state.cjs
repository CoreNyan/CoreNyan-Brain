'use strict';

/**
 * 小可生理、心情与作息状态机 (Heartbeat State SSOT)
 * 数据持久化在 data/chat.sqlite，并通过 publish 回调投影为 life_state.json 供 Matrix 和 ESP32 读取。
 */

const { createHash } = require('node:crypto');
const shared = require('../../shared.cjs');
const DEFAULT_POLICY = require('../../../heartbeat-policy.json');
const LEVELS = require(shared.ROOT + '/life-levels.json');
const templates = require('../prompt/templates.cjs');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const clamp = (n) => Math.max(0, Math.min(100, n));

function createState({
  db,
  now = Date.now,
  random = Math.random,
  policy = DEFAULT_POLICY,
  initial = {},
  publish = () => {},
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS heartbeat_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS heartbeat_mood_events (
      id TEXT PRIMARY KEY,
      signature TEXT NOT NULL,
      at INTEGER NOT NULL,
      delta REAL NOT NULL
    );
  `);

  const clock = new Intl.DateTimeFormat('en-CA', {
    timeZone: policy.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });

  function local(at) {
    const parts = Object.fromEntries(
      clock.formatToParts(new Date(at)).map((item) => [item.type, item.value])
    );
    return {
      hour: Number(parts.hour),
      date: parts.year + '-' + parts.month + '-' + parts.day,
    };
  }

  // 加载或初始化唯一状态记录
  const saved = db.prepare('SELECT value FROM heartbeat_state WHERE id=1').get();
  let s = saved
    ? JSON.parse(saved.value)
    : {
        version: 1,
        mode: 'Awake',
        energy: clamp(Number.isFinite(initial.energy) ? initial.energy : 85),
        mood: clamp(Number.isFinite(initial.mood) ? initial.mood : 78),
        modeEnteredAt: now(),
        updatedAt: now(),
        lastMoodAt: now(),
        lastHeartbeat: now(),
        nextLifeAt:
          now() +
          (policy.lifeMinMinutes + random() * (policy.lifeMaxMinutes - policy.lifeMinMinutes)) *
            MIN,
        nextPhysAt: 0,
        lowNotified: false,
        meals: {},
      };

  // --------------------------------------------------------------------------
  // 状态快照与持久化投影
  // --------------------------------------------------------------------------

  function currentMeal() {
    const { hour, date } = local(now());
    const meal = policy.meals.find(([start, end]) => hour >= start && hour < end);
    if (!meal) {
      return null;
    }
    const id = date + ':' + meal[2];
    const eaten = s.meals[id] || null;
    return {
      id,
      name: meal[2],
      startHour: meal[0],
      endHour: meal[1],
      eaten: !!eaten,
      at: eaten?.at || null,
      flavor: eaten?.flavor || null,
    };
  }

  function snapshot() {
    const label = (key, value) =>
      LEVELS[key][LEVELS.ceilings.findIndex((max) => Math.round(value) <= max)];
    return {
      ...structuredClone(s),
      currentMeal: currentMeal(),
      mealSchedule: policy.meals.map(([startHour, endHour, name]) => ({
        name,
        startHour,
        endHour,
      })),
      energy: +s.energy.toFixed(2),
      mood: +s.mood.toFixed(2),
      energyLabel: label('energy', s.energy),
      moodLabel: label('mood', s.mood),
      curiosity: Math.round(Math.max(30, Math.round(s.mood) * 0.55 + Math.round(s.energy) * 0.45)),
      sleepMinutes: s.mode === 'Dormancy' ? Math.floor((now() - s.modeEnteredAt) / MIN) : 0,
      localTime: new Date(now()).toLocaleString('sv-SE', { timeZone: policy.timezone }),
      timezone: policy.timezone,
    };
  }

  function save() {
    db.prepare(
      'INSERT INTO heartbeat_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value'
    ).run(JSON.stringify(s));
    publish(snapshot());
  }

  // --------------------------------------------------------------------------
  // 时间推进：按小时积分能量消耗/恢复与心情自然波动
  // --------------------------------------------------------------------------

  function advance() {
    const at = now();
    if (at < s.updatedAt) {
      return snapshot();
    }
    // 按整点分段积分，避免跨午夜时把单一昼夜速率错误应用到整晚
    let cursor = s.updatedAt;
    while (cursor < at) {
      const end = Math.min(at, (Math.floor(cursor / HOUR) + 1) * HOUR);
      const night = local(cursor).hour < 7;
      const rate =
        s.mode === 'Dormancy'
          ? night
            ? policy.sleepNightRestore
            : policy.sleepDayRestore
          : -(night ? policy.awakeNightDrain : policy.awakeDayDrain);
      s.energy = clamp(s.energy + ((end - cursor) / MIN) * rate);
      cursor = end;
    }
    if (at - s.lastMoodAt >= policy.moodIntervalMinutes * MIN) {
      s.mood = clamp(s.mood + random() * 2 - 1);
      s.lastMoodAt = at;
    }
    s.updatedAt = at;
    s.lastHeartbeat = at;
    if (s.energy > 25) {
      s.lowNotified = false;
    }
    save();
    return snapshot();
  }

  // --------------------------------------------------------------------------
  // 睡眠 / 苏醒 / 暂缓决策（由模型工具显式触发）
  // --------------------------------------------------------------------------

  function change(action, reason = '', minutes = 30) {
    advance();
    if (!['read', 'sleep', 'wake', 'defer'].includes(action)) {
      throw Error('INVALID_LIFE_ACTION');
    }
    if (action === 'read') {
      return { ok: true, state: snapshot() };
    }
    if (typeof reason !== 'string' || reason.length > 500) {
      throw Error('INVALID_LIFE_REASON');
    }

    if (action === 'defer') {
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 60) {
        throw Error('INVALID_RECONSIDER_MINUTES');
      }
      s.nextPhysAt = now() + minutes * MIN;
      s.lowNotified = false;
      s.highNotified = true;
    } else {
      const mode = action === 'sleep' ? 'Dormancy' : 'Awake';
      const hour = local(now()).hour;
      const night = hour >= 20 || hour < 7;
      const untilMorning = ((policy.morningWakeHour - hour + 24) % 24) * HOUR - (now() % HOUR);
      const sleepDelay = night
        ? Math.min(policy.nightSleepHours * HOUR, untilMorning)
        : policy.dayNapMinutes * MIN;

      if (s.mode !== mode) {
        if (mode === 'Awake') {
          s.lastRest = {
            startedAt: s.modeEnteredAt,
            endedAt: now(),
            minutes: Math.floor((now() - s.modeEnteredAt) / MIN),
          };
        }
        s.mode = mode;
        s.modeEnteredAt = now();
        s.nextPhysAt = mode === 'Dormancy' ? now() + sleepDelay : now() + 60 * MIN;
        s.lowNotified = false;
        s.highNotified = false;
        if (mode === 'Awake') {
          s.nextLifeAt =
            now() +
            (policy.lifeMinMinutes + random() * (policy.lifeMaxMinutes - policy.lifeMinMinutes)) *
              MIN;
        }
      } else if (mode === 'Dormancy') {
        s.nextPhysAt = now() + sleepDelay;
        s.lowNotified = false;
        s.highNotified = false;
      }
    }

    s.lastDecision = { at: now(), action, reason };
    save();
    return { ok: true, state: snapshot() };
  }

  // --------------------------------------------------------------------------
  // 进餐补能与情绪事件记录（带防重与每小时/每日限额）
  // --------------------------------------------------------------------------

  function eat(flavor) {
    advance();
    if (typeof flavor !== 'string' || !flavor.trim() || flavor.length > 80) {
      throw Error('INVALID_PUDDING_FLAVOR');
    }
    const meal = currentMeal();
    if (!meal) {
      throw Error('OUTSIDE_MEAL_TIME');
    }
    if (meal.eaten) {
      throw Error('MEAL_ALREADY_EATEN');
    }
    const { date } = local(now());
    const amount = 10 + Math.floor(random() * 11);
    const before = s.energy;
    s.energy = clamp(s.energy + amount);
    s.meals = Object.fromEntries(Object.entries(s.meals).filter(([key]) => key.startsWith(date)));
    s.meals[meal.id] = { at: now(), flavor };
    s.lastMeal = { at: now(), flavor, meal: meal.name };
    save();
    return { ok: true, addedEnergy: s.energy - before, state: snapshot() };
  }

  function mood({ id, input, delta, evidence }) {
    advance();
    if (
      !id ||
      !Number.isFinite(delta) ||
      delta === 0 ||
      typeof evidence !== 'string' ||
      !evidence.trim() ||
      !String(input).includes(evidence)
    ) {
      return false;
    }
    const signature = createHash('sha256')
      .update(evidence.trim().replace(/\s+/g, ''))
      .digest('hex');
    if (
      db
        .prepare('SELECT 1 FROM heartbeat_mood_events WHERE id=? OR (signature=? AND at>?)')
        .get(id, signature, now() - DAY)
    ) {
      return false;
    }
    const used = (since) =>
      db
        .prepare('SELECT COALESCE(sum(abs(delta)),0) n FROM heartbeat_mood_events WHERE at>?')
        .get(since).n;
    const amount =
      Math.max(
        0,
        Math.min(
          Math.abs(delta),
          policy.moodEventLimit,
          policy.moodHourlyLimit - used(now() - HOUR),
          policy.moodDailyLimit - used(now() - DAY)
        )
      ) * Math.sign(delta);
    db.prepare('INSERT INTO heartbeat_mood_events VALUES(?,?,?,?)').run(
      id,
      signature,
      now(),
      amount
    );
    s.mood = clamp(s.mood + amount);
    save();
    return amount;
  }

  // --------------------------------------------------------------------------
  // 生理状态复核触发器（低电量 / 就寝提醒 / 休息恢复检测）
  // --------------------------------------------------------------------------

  function physiology() {
    advance();
    if (
      s.mode === 'Dormancy' &&
      !s.highNotified &&
      s.energy >= 90 &&
      now() - s.modeEnteredAt >= policy.restedCheckHours * HOUR
    ) {
      return templates.render('heartbeat/rest-recovered.txt');
    }
    if (s.nextPhysAt > now()) {
      return null;
    }
    if (s.mode === 'Dormancy') {
      return templates.render('heartbeat/rest-check.txt');
    }
    // 复核节流由到期时间控制，历史 lowNotified 标记不会永久屏蔽后续提醒
    if (s.energy <= 20) {
      return templates.render('heartbeat/low-energy.txt');
    }
    if (local(now()).hour >= 23 || local(now()).hour < 7) {
      return templates.render('heartbeat/bedtime.txt');
    }
    return null;
  }

  function reservePhysiology() {
    s.lowNotified = true;
    s.highNotified = true;
    s.nextPhysAt = now() + 60 * MIN;
    save();
  }

  function nextLife() {
    s.nextLifeAt =
      now() +
      (policy.lifeMinMinutes + random() * (policy.lifeMaxMinutes - policy.lifeMinMinutes)) * MIN;
    save();
  }

  save();
  return { snapshot, advance, change, eat, mood, physiology, reservePhysiology, nextLife, local };
}

module.exports = { createState };
