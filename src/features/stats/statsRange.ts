import type { DailyStat } from "../../shared/lib/stats";

/**
 * 按时间范围统计的公共逻辑：统计页的码字日历/范围总结与「导出图片」共用，
 * 保证两处数字完全一致。
 *
 * 口径：「写作日」= 当天有写作记录（与总览一致，含只删不写的日子）。
 */

export function formatLocalDateKey(date: Date) {
  const y = date.getFullYear();
  const m = `${date.getMonth() + 1}`.padStart(2, "0");
  const d = `${date.getDate()}`.padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getTodayKey() {
  return formatLocalDateKey(new Date());
}

export function parseDateKey(key: string) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 12, 0, 0, 0);
}

export function addDaysKey(key: string, days: number) {
  const date = parseDateKey(key);
  date.setDate(date.getDate() + days);
  return formatLocalDateKey(date);
}

export function emptyDay(date: string): DailyStat {
  return { date, totalWords: 0, totalDurationMs: 0, sessions: 0 };
}

export function buildDailyMap(stats: DailyStat[]) {
  const map = new Map<string, DailyStat>();
  for (const item of stats) map.set(item.date, item);
  return map;
}

/** 多本书的每日数据按日期相加 */
export function mergeDailyStats(lists: DailyStat[][]): DailyStat[] {
  const map = new Map<string, DailyStat>();
  for (const list of lists) {
    for (const d of list) {
      const cur = map.get(d.date) ?? emptyDay(d.date);
      map.set(d.date, {
        date: d.date,
        totalWords: cur.totalWords + d.totalWords,
        totalDurationMs: cur.totalDurationMs + d.totalDurationMs,
        sessions: cur.sessions + d.sessions,
      });
    }
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** 所选范围内的每一天（无记录的日子补 0） */
export function buildRangeDays(stats: DailyStat[], startKey: string, endKey: string) {
  const map = buildDailyMap(stats);
  const result: DailyStat[] = [];
  for (let key = startKey; key <= endKey; key = addDaysKey(key, 1)) {
    result.push(map.get(key) ?? emptyDay(key));
  }
  return result;
}

export function isWritingDay(d: DailyStat) {
  return d.sessions > 0;
}

export function formatSpeed(words: number, durationMs: number) {
  if (!durationMs || durationMs <= 0) return 0;
  return Math.round((words / durationMs) * 1000 * 60 * 60);
}

export type RangeSummary = ReturnType<typeof summarizeRange>;

/** 范围总结（与热力图使用同一份 rangeDays） */
export function summarizeRange(rangeDays: DailyStat[]) {
  const active = rangeDays.filter(isWritingDay);
  const totalWords = rangeDays.reduce((sum, d) => sum + d.totalWords, 0);
  const totalDurationMs = rangeDays.reduce((sum, d) => sum + d.totalDurationMs, 0);
  const totalSessions = rangeDays.reduce((sum, d) => sum + d.sessions, 0);

  let longestStreak = 0;
  let run = 0;
  for (const d of rangeDays) {
    run = isWritingDay(d) ? run + 1 : 0;
    longestStreak = Math.max(longestStreak, run);
  }

  const bestDay =
    active.length > 0
      ? active.reduce((best, cur) => (cur.totalWords > best.totalWords ? cur : best))
      : null;

  const monthTotals = new Map<string, number>();
  for (const d of rangeDays) {
    const m = d.date.slice(0, 7);
    monthTotals.set(m, (monthTotals.get(m) ?? 0) + d.totalWords);
  }
  let bestMonth: { month: string; words: number } | null = null;
  for (const [month, words] of monthTotals) {
    if (words > 0 && (!bestMonth || words > bestMonth.words)) {
      bestMonth = { month, words };
    }
  }

  return {
    totalWords,
    totalDurationMs,
    totalSessions,
    activeDays: active.length,
    totalDays: rangeDays.length,
    longestStreak,
    bestDay,
    bestMonth,
    monthTotals: [...monthTotals.entries()].map(([month, words]) => ({ month, words })),
    averageWords: active.length > 0 ? Math.round(totalWords / active.length) : 0,
    averageMinutes:
      active.length > 0 ? Math.round(totalDurationMs / active.length / 60000) : 0,
    speedPerHour: formatSpeed(totalWords, totalDurationMs),
  };
}

export type RangePresetId = "thisWeek" | "thisMonth" | "thisYear" | "all" | "custom";

/** 预设时间范围；「全部时间」从最早的写作记录到今天 */
export function resolvePresetRange(
  preset: RangePresetId,
  stats: DailyStat[],
  custom: { start: string; end: string },
): { start: string; end: string } {
  const today = getTodayKey();
  if (preset === "thisWeek") {
    const d = parseDateKey(today);
    const offset = (d.getDay() + 6) % 7; // 周一为一周开始
    return { start: addDaysKey(today, -offset), end: today };
  }
  if (preset === "thisMonth") return { start: `${today.slice(0, 7)}-01`, end: today };
  if (preset === "thisYear") return { start: `${today.slice(0, 4)}-01-01`, end: today };
  if (preset === "all") {
    const first = stats.reduce<string | null>(
      (min, d) => (d.sessions > 0 && (!min || d.date < min) ? d.date : min),
      null,
    );
    return { start: first ?? today, end: today };
  }
  const a = custom.start || today;
  const b = custom.end || today;
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}
