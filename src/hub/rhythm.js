/**
 * RhythmService：按角色时区每天生成一次可持续的作息区间，并在同一天重启后沿用。
 *
 * 计划只决定当前处于活跃/普通/低活跃/准备睡眠/睡眠中的哪一段，不逐消息抽签。
 * 本服务不读取项目配置或用户位置，时区与配置由调用方显式传入。
 */

import { createHash } from "node:crypto";

import { fail, ok } from "../core/contracts.js";

const DEFAULT_PERSONA = "alice";
const DEFAULT_TIME_ZONE = "Asia/Shanghai";
const DEFAULT_WAKE_HOUR = 8;
const DEFAULT_SLEEP_HOUR = 23;

const FORMATTERS = new Map();

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isUtcMillis(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function formatterFor(timeZone) {
  let formatter = FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "longOffset",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

function parseOffset(name) {
  if (name === "UTC" || name === "GMT") return 0;
  const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?$/.exec(name);
  if (!match) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  return sign * (hours * 3_600_000 + minutes * 60_000 + seconds * 1_000);
}

function partsAt(ms, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms));
  const fields = {};
  for (const part of parts) {
    if (part.type !== "literal") fields[part.type] = part.value;
  }
  return {
    year: Number(fields.year),
    month: Number(fields.month),
    day: Number(fields.day),
    hour: Number(fields.hour),
    minute: Number(fields.minute),
    second: Number(fields.second),
    offset: parseOffset(fields.timeZoneName ?? "GMT"),
  };
}

function localDateOf(ms, timeZone) {
  const parts = partsAt(ms, timeZone);
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    date: `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`,
  };
}

function offsetAt(ms, timeZone) {
  return partsAt(ms, timeZone).offset;
}

function wallToUtc(timeZone, year, month, day, minutes) {
  const wall = Date.UTC(year, month - 1, day, 0, 0, 0) + minutes * 60_000;
  let candidate = wall - offsetAt(wall, timeZone);
  candidate = wall - offsetAt(candidate, timeZone);
  return candidate;
}

function nextDateParts(year, month, day) {
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function dayBounds(ms, timeZone) {
  const local = localDateOf(ms, timeZone);
  const start = wallToUtc(timeZone, local.year, local.month, local.day, 0);
  const next = nextDateParts(local.year, local.month, local.day);
  const end = wallToUtc(timeZone, next.year, next.month, next.day, 0);
  if (!(start < end)) throw new RangeError("local day boundaries are not increasing");
  return { start, end, date: local.date, year: local.year, month: local.month, day: local.day };
}

function validateConfig(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (!isRecord(raw)) return { error: fail("INVALID_CONFIG", "config must be an object") };
  const wakeHour = raw.wakeHour ?? DEFAULT_WAKE_HOUR;
  const sleepStartHour = raw.sleepStartHour ?? DEFAULT_SLEEP_HOUR;
  if (!Number.isSafeInteger(wakeHour) || wakeHour < 0 || wakeHour > 23) {
    return { error: fail("INVALID_CONFIG", "wakeHour must be an integer between 0 and 23") };
  }
  if (!Number.isSafeInteger(sleepStartHour) || sleepStartHour < 0 || sleepStartHour > 23) {
    return { error: fail("INVALID_CONFIG", "sleepStartHour must be an integer between 0 and 23") };
  }
  if ((sleepStartHour - wakeHour) * 60 < 360) {
    return { error: fail("INVALID_CONFIG", "sleepStartHour must be at least 6 hours after wakeHour") };
  }
  return { wakeHour, sleepStartHour };
}

function buildPlan(bounds, timeZone, wakeHour, sleepStartHour, random) {
  const at = (minutes) => wallToUtc(timeZone, bounds.year, bounds.month, bounds.day, minutes);
  const wakeMinutes = wakeHour * 60;
  const sleepMinutes = sleepStartHour * 60;
  const wakeAt = at(wakeMinutes);
  const activeEnd = at(wakeMinutes + 120);
  const sleepAt = at(sleepMinutes);
  const prepStart = at(sleepMinutes - 60);

  const roll = random();
  if (typeof roll !== "number" || !Number.isFinite(roll) || roll < 0 || roll >= 1) {
    throw new RangeError("random must return a number in [0, 1)");
  }
  const lowStartMinutes = Math.min(
    wakeMinutes + 240 + Math.floor(roll * 180),
    sleepMinutes - 120,
  );
  if (lowStartMinutes <= wakeMinutes + 120) {
    throw new RangeError("sleep window is too short for a low-activity interval");
  }
  const lowStart = at(lowStartMinutes);

  const intervals = [];
  const push = (startAt, endAt, state) => {
    if (endAt > startAt) intervals.push({ startAt, endAt, state });
  };
  push(bounds.start, wakeAt, "sleep");
  push(wakeAt, activeEnd, "active");
  push(activeEnd, lowStart, "normal");
  push(lowStart, prepStart, "low");
  push(prepStart, sleepAt, "preparing_sleep");
  push(sleepAt, bounds.end, "sleep");
  return intervals;
}

/**
 * 稳定睡眠周期标识：只由角色、时区与本次真实 sleepAt 决定。
 * 重启、进程重启、ensureDay 重复调用都不会产生新周期；跨午夜仍指向
 * 这次入睡对应的同一周期。
 */
function sleepCycleIdOf(personaId, timeZone, sleepAt) {
  const digest = createHash("sha256")
    .update(`${personaId}|${timeZone}|${sleepAt}`)
    .digest("hex");
  return `sleep-${digest.slice(0, 24)}`;
}

function validateTimeZone(timeZone) {
  if (!isNonEmptyString(timeZone)) return { error: fail("INVALID_TIMEZONE", "timeZone must be a non-empty string") };
  try {
    formatterFor(timeZone);
  } catch {
    return { error: fail("INVALID_TIMEZONE", `unknown time zone: ${timeZone}`) };
  }
  return { timeZone };
}

export class RhythmService {
  #storage;
  #now;
  #random;

  constructor(storage, { now = Date.now, random = Math.random } = {}) {
    if (!storage || typeof storage.withWriteBarrier !== "function" || typeof storage.transaction !== "function") {
      throw new TypeError("storage must provide withWriteBarrier and transaction");
    }
    if (typeof now !== "function") throw new TypeError("now must be a function");
    if (typeof random !== "function") throw new TypeError("random must be a function");
    this.#storage = storage;
    this.#now = now;
    this.#random = random;
  }

  #nowMillis() {
    const value = this.#now();
    if (!isUtcMillis(value)) throw new RangeError("now must return UTC milliseconds");
    return value;
  }

  #dayView(row) {
    const intervals = JSON.parse(row.plan_json);
    const dayStart = intervals.length > 0 ? intervals[0].startAt : null;
    const sleepInterval =
      dayStart === null
        ? null
        : intervals.find(
            (item) => item.state === "sleep" && item.startAt > dayStart,
          ) ?? null;
    return {
      personaId: row.persona_id,
      localDate: row.local_date,
      timeZone: row.timezone,
      version: row.version,
      sleepAt: sleepInterval ? sleepInterval.startAt : null,
      sleepCycleId: row.sleep_cycle_id ?? null,
      intervals,
    };
  }

  /** 旧计划行没有 sleepCycleId 时，按 plan_json 里固定的 sleepAt 幂等补齐。 */
  #withCycle(row) {
    const view = this.#dayView(row);
    if (view.sleepCycleId || !view.sleepAt) return view;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const current = db
          .prepare(
            "SELECT * FROM rhythm_days WHERE persona_id = ? AND local_date = ?",
          )
          .get(row.persona_id, row.local_date);
        if (!current) return view;
        if (current.sleep_cycle_id) return this.#dayView(current);
        const currentView = this.#dayView(current);
        const cycleId = currentView.sleepAt
          ? sleepCycleIdOf(
              current.persona_id,
              current.timezone,
              currentView.sleepAt,
            )
          : null;
        if (!cycleId) return currentView;
        db.prepare(
          `UPDATE rhythm_days
              SET sleep_cycle_id = ?, version = version + 1, updated_at = ?
            WHERE persona_id = ? AND local_date = ?`,
        ).run(cycleId, this.#nowMillis(), row.persona_id, row.local_date);
        return this.#dayView(
          db
            .prepare(
              "SELECT * FROM rhythm_days WHERE persona_id = ? AND local_date = ?",
            )
            .get(row.persona_id, row.local_date),
        );
      }),
    );
  }

  async ensureDay({ personaId = DEFAULT_PERSONA, timeZone = DEFAULT_TIME_ZONE, config = {} } = {}) {
    if (!isNonEmptyString(personaId)) {
      return fail("INVALID_PERSONA", "personaId must be a non-empty string");
    }
    const zone = validateTimeZone(timeZone);
    if (zone.error) return zone.error;
    const settings = validateConfig(config);
    if (settings.error) return settings.error;
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }

    let localDate;
    try {
      localDate = localDateOf(now, timeZone).date;
    } catch (error) {
      return fail("INVALID_TIMEZONE", error.message);
    }

    const existing = this.#storage.main
      .prepare("SELECT * FROM rhythm_days WHERE persona_id = ? AND local_date = ?")
      .get(personaId, localDate);
    if (existing) return ok(this.#withCycle(existing));

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const recheck = db
          .prepare("SELECT * FROM rhythm_days WHERE persona_id = ? AND local_date = ?")
          .get(personaId, localDate);
        if (recheck) return ok(this.#withCycle(recheck));

        const bounds = dayBounds(now, timeZone);
        const intervals = buildPlan(
          bounds,
          timeZone,
          settings.wakeHour,
          settings.sleepStartHour,
          () => this.#random(),
        );
        const sleepAt = wallToUtc(
          timeZone,
          bounds.year,
          bounds.month,
          bounds.day,
          settings.sleepStartHour * 60,
        );
        const cycleId = sleepCycleIdOf(personaId, timeZone, sleepAt);
        db.prepare(
          `INSERT INTO rhythm_days
             (persona_id, local_date, timezone, plan_json, sleep_cycle_id, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        ).run(
          personaId,
          localDate,
          timeZone,
          JSON.stringify(intervals),
          cycleId,
          now,
          now,
        );
        const row = db
          .prepare("SELECT * FROM rhythm_days WHERE persona_id = ? AND local_date = ?")
          .get(personaId, localDate);
        return ok(this.#dayView(row));
      }),
    );
  }

  async current({ personaId = DEFAULT_PERSONA, timeZone = DEFAULT_TIME_ZONE } = {}) {
    if (!isNonEmptyString(personaId)) {
      return fail("INVALID_PERSONA", "personaId must be a non-empty string");
    }
    const zone = validateTimeZone(timeZone);
    if (zone.error) return zone.error;
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }

    let localDate;
    try {
      localDate = localDateOf(now, timeZone).date;
    } catch (error) {
      return fail("INVALID_TIMEZONE", error.message);
    }

    const row = this.#storage.main
      .prepare("SELECT * FROM rhythm_days WHERE persona_id = ? AND local_date = ?")
      .get(personaId, localDate);
    if (!row) {
      return ok({
        day: null,
        state: null,
        nextChangeAt: null,
        sleepAt: null,
        sleepCycleId: null,
      });
    }

    const day = this.#withCycle(row);
    const interval = day.intervals.find((item) => now >= item.startAt && now < item.endAt);
    return ok({
      day,
      state: interval ? interval.state : null,
      nextChangeAt: interval ? interval.endAt : null,
      sleepAt: day.sleepAt,
      sleepCycleId: day.sleepCycleId,
    });
  }
}
