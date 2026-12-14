/**
 * T06 演化计算的自然周与本地日期工具。
 *
 * 所有持久化的时间仍是 UTC 毫秒；只有在划分“自然周 / 本地日期”时使用配置的
 * IANA 时区。周键采用 ISO 周（周一 00:00 到下周周一 00:00，键为
 * `YYYY-Www`），与跨年周的 ISO 语义一致。
 */

const DAY_MS = 86_400_000;
const formatterCache = new Map();

function formatterFor(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "longOffset",
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function parseOffset(name) {
  if (name === "GMT" || name === "UTC") return 0;
  const match = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(name);
  if (!match) throw new RangeError(`unsupported time zone offset: ${name}`);
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? 0);
  if (hours > 14 || minutes > 59) {
    throw new RangeError(`invalid time zone offset: ${name}`);
  }
  return sign * (hours * 3_600_000 + minutes * 60_000);
}

/**
 * @param {string} timeZone
 * @returns {string}
 */
export function assertTimeZone(timeZone) {
  if (typeof timeZone !== "string" || timeZone.trim() === "") {
    throw new TypeError("timeZone must be a non-empty string");
  }
  try {
    formatterFor(timeZone);
  } catch {
    throw new RangeError(`unknown time zone: ${timeZone}`);
  }
  return timeZone;
}

/**
 * 本地墙上时间字段。
 * @param {number} ms UTC 毫秒
 * @param {string} timeZone IANA 时区
 */
export function localParts(ms, timeZone) {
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

/**
 * @param {number} ms
 * @param {string} timeZone
 * @returns {string} `YYYY-MM-DD`
 */
export function localDateAt(ms, timeZone) {
  const p = localParts(ms, timeZone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * 将本地墙上时间转换为 UTC 毫秒；夏令时切换使用两次修正逼近。
 * @param {string} timeZone
 * @param {{year:number,month:number,day:number,hour?:number,minute?:number,second?:number}} wall
 */
export function wallTimeToUtc(timeZone, wall) {
  const {
    year,
    month,
    day,
    hour = 0,
    minute = 0,
    second = 0,
  } = wall;
  const naive = Date.UTC(year, month - 1, day, hour, minute, second);
  let candidate = naive - localParts(naive, timeZone).offset;
  candidate = naive - localParts(candidate, timeZone).offset;
  return candidate;
}

function isoWeekOfParts(year, month, day) {
  // 仅使用 UTC 日历做 ISO 周算术，避免本地时区再次参与。
  const date = new Date(Date.UTC(year, month - 1, day));
  const isoDay = date.getUTCDay() || 7; // 周一=1 ... 周日=7
  const monday = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - (isoDay - 1)),
  );
  const thursday = new Date(
    Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate() + 3),
  );
  const isoYear = thursday.getUTCFullYear();
  const jan1 = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.floor((thursday.getTime() - jan1.getTime()) / DAY_MS / 7) + 1;
  return {
    isoYear,
    week,
    weekId: `${isoYear}-W${String(week).padStart(2, "0")}`,
    monday: {
      year: monday.getUTCFullYear(),
      month: monday.getUTCMonth() + 1,
      day: monday.getUTCDate(),
    },
  };
}

function localDateFromUtcDate(date) {
  return `${String(date.getUTCFullYear()).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function addDaysToParts(year, month, day, days) {
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

/**
 * 某个 UTC 时刻所在自然周。
 * @param {number} ms
 * @param {string} timeZone
 */
export function weekWindowAt(ms, timeZone) {
  const p = localParts(ms, timeZone);
  return weekWindowForLocalDateParts(p.year, p.month, p.day, timeZone);
}

/**
 * 由本地日历日得到所在自然周（ISO 周）。
 * @param {string} localDate `YYYY-MM-DD`
 * @param {string} timeZone
 */
export function weekWindowOfLocalDate(localDate, timeZone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (!match) throw new TypeError(`invalid local date: ${localDate}`);
  return weekWindowForLocalDateParts(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    timeZone,
  );
}

function weekWindowForLocalDateParts(year, month, day, timeZone) {
  const iso = isoWeekOfParts(year, month, day);
  const monday = iso.monday;
  const nextMonday = addDaysToParts(monday.year, monday.month, monday.day, 7);
  const start = wallTimeToUtc(timeZone, monday);
  const end = wallTimeToUtc(timeZone, nextMonday);
  if (!(start < end)) throw new RangeError("week boundaries must be increasing");
  const localDates = [];
  for (let i = 0; i < 7; i += 1) {
    const d = addDaysToParts(monday.year, monday.month, monday.day, i);
    localDates.push(
      localDateFromUtcDate(new Date(Date.UTC(d.year, d.month - 1, d.day))),
    );
  }
  return {
    windowId: iso.weekId,
    isoYear: iso.isoYear,
    week: iso.week,
    start,
    end,
    localDates,
  };
}

/**
 * 两个周键是否自然周相邻。
 */
export function areConsecutiveWindows(previous, current) {
  if (!previous || !current) return false;
  const a = weekWindowOfKeyDate(previous);
  const b = weekWindowOfKeyDate(current);
  if (!a || !b) return false;
  const gap = (b - a) / DAY_MS;
  return gap === 7;
}

function weekWindowOfKeyDate(windowId) {
  const match = /^(\d{4})-W(\d{2})$/.exec(windowId);
  if (!match) return null;
  const isoYear = Number(match[1]);
  const week = Number(match[2]);
  // ISO 第 1 周的周一可能在上一年；先取 1 月 4 日（必在第 1 周）再回推。
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const isoDay = jan4.getUTCDay() || 7;
  const week1Monday = new Date(
    Date.UTC(isoYear, 0, 4 - (isoDay - 1)),
  );
  const monday = new Date(week1Monday.getTime() + (week - 1) * 7 * DAY_MS);
  return monday.getTime();
}
