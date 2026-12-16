import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  getDailyStats,
  getStatsOverview,
  getWritingLogsByDate,
  type WritingLog,
} from "../../../shared/lib/stats";
import type { Book } from "../../../shared/lib/tauri";
import {
  addDaysKey,
  buildRangeDays,
  emptyDay,
  formatLocalDateKey,
  formatSpeed,
  parseDateKey,
  summarizeRange,
} from "../statsRange";
import { PosterExportDialog } from "../poster/PosterExportDialog";
import { BackupControls } from "../backup/BackupControls";

type StatisticsPanelProps = {
  books: Book[];
};

type DailyStat = {
  date: string;
  totalWords: number;
  totalDurationMs: number;
  sessions: number;
};

type StatsOverview = {
  totalWords: number;
  totalDurationMs: number;
  totalSessions: number;
  totalWritingDays: number;
  currentStreakDays: number;
  longestStreakDays: number;
  averageWordsPerDay: number;
};

type CalendarCell = {
  date: string;
  totalWords: number;
  totalDurationMs: number;
  sessions: number;
  /** 是否在所选统计范围内（范围外的格子不显示，仅用于补齐整周） */
  inRange: boolean;
  /** 今天之后的日子（仅「近一年」显示，淡显、不可点） */
  isFuture: boolean;
};

type RangePreset = "last365" | "custom" | `year-${number}`;

type DetailDocItem = {
  docPath: string;
  docName: string;
  totalWords: number;
  totalDurationMs: number;
  sessions: number;
};

function formatMinutes(ms: number) {
  return Math.round(ms / 60000);
}

function formatHours(ms: number) {
  return (ms / 3600000).toFixed(1);
}

function getIntensity(words: number) {
  const w = Math.max(0, words);
  if (w >= 2000) return "level-4";
  if (w >= 1200) return "level-3";
  if (w >= 500) return "level-2";
  if (w > 0) return "level-1";
  return "level-0";
}

function getTargetStorageKey(scope: string) {
  return `writing_target_${scope}`;
}

function getTodayLocalDateString() {
  return formatLocalDateKey(new Date());
}

function buildDailyRangeMap(stats: DailyStat[]) {
  const map = new Map<string, DailyStat>();
  for (const item of stats) {
    map.set(item.date, item);
  }
  return map;
}

function buildLastNDays(stats: DailyStat[], days: number) {
  const map = buildDailyRangeMap(stats);
  const result: DailyStat[] = [];
  const today = new Date();

  for (let i = days - 1; i >= 0; i -= 1) {
    const date = new Date(today);
    date.setDate(today.getDate() - i);
    const key = formatLocalDateKey(date);

    result.push(
      map.get(key) ?? {
        date: key,
        totalWords: 0,
        totalDurationMs: 0,
        sessions: 0,
      },
    );
  }

  return result;
}

function summarizeRollingWindow(stats: DailyStat[]) {
  const totalWords = stats.reduce((sum, item) => sum + item.totalWords, 0);
  const totalDurationMs = stats.reduce((sum, item) => sum + item.totalDurationMs, 0);
  const activeDays = stats.filter((item) => item.sessions > 0).length;
  const windowDays = stats.length;
  const avgWordsPerDay =
    windowDays > 0 ? Math.round(totalWords / windowDays) : 0;

  return {
    totalWords,
    totalDurationMs,
    activeDays,
    avgWordsPerDay,
  };
}

function startOfWeekMonday(date: Date) {
  const copy = new Date(date);
  const day = (copy.getDay() + 6) % 7;
  copy.setDate(copy.getDate() - day);
  copy.setHours(12, 0, 0, 0);
  return copy;
}


/** 按周排列的热力图：从开始日期所在周的周一，到结束日期所在周 */
function buildRangeCalendar(
  rangeDays: DailyStat[],
  startKey: string,
  endKey: string,
  todayKey: string,
) {
  const map = buildDailyRangeMap(rangeDays);
  const columns: CalendarCell[][] = [];
  const labelMarks: { col: number; year: number; month: number }[] = [];
  let cursor = startOfWeekMonday(parseDateKey(startKey));
  const endDate = parseDateKey(endKey);
  let lastMonth = -1;

  while (cursor <= endDate) {
    const column: CalendarCell[] = [];
    for (let row = 0; row < 7; row += 1) {
      const cellDate = new Date(cursor);
      cellDate.setDate(cursor.getDate() + row);
      const key = formatLocalDateKey(cellDate);
      const inRange = key >= startKey && key <= endKey;
      if (inRange && cellDate.getMonth() !== lastMonth && (cellDate.getDate() <= 7 || lastMonth === -1)) {
        lastMonth = cellDate.getMonth();
        labelMarks.push({
          col: columns.length,
          year: cellDate.getFullYear(),
          month: cellDate.getMonth(),
        });
      }
      column.push({ ...(map.get(key) ?? emptyDay(key)), inRange, isFuture: key > todayKey });
    }
    columns.push(column);
    cursor = new Date(cursor);
    cursor.setDate(cursor.getDate() + 7);
  }

  return { columns, monthLabels: layoutMonthLabels(labelMarks, columns.length) };
}

/** 每列 16px + 4px 间距 */
const CALENDAR_COLUMN_PITCH = 20;

/** 估算 11px 标签宽度（偏宽估计，Windows 字体比 macOS 宽） */
function estimateLabelWidth(text: string) {
  let w = 0;
  for (const ch of text) w += ch.charCodeAt(0) > 255 ? 12 : 7.5;
  return w + 6;
}

/**
 * 月份标签排版：首个标签和每年 1 月带年份；
 * 相邻标签放不下时，去掉前一个（通常是开头不满一个月的那个），年份顺延给后一个。
 */
function layoutMonthLabels(
  marks: { col: number; year: number; month: number }[],
  columnCount: number,
) {
  const kept: { col: number; year: number; month: number; withYear: boolean }[] = [];
  for (const m of marks) {
    const withYear = kept.length === 0 || m.month === 0;
    kept.push({ ...m, withYear });
    while (kept.length >= 2) {
      const prev = kept[kept.length - 2];
      const cur = kept[kept.length - 1];
      const prevText = prev.withYear ? `${prev.year}年${prev.month + 1}月` : `${prev.month + 1}月`;
      if ((cur.col - prev.col) * CALENDAR_COLUMN_PITCH >= estimateLabelWidth(prevText)) break;
      kept.splice(kept.length - 2, 1);
      if (prev.withYear) cur.withYear = true;
    }
  }
  const labels: string[] = new Array(columnCount).fill("");
  for (const k of kept) {
    labels[k.col] = k.withYear ? `${k.year}年${k.month + 1}月` : `${k.month + 1}月`;
  }
  return labels;
}

function getDocNameFromPath(docPath: string) {
  const normalized = docPath.replace(/\\/g, "/");
  const raw = normalized.split("/").pop() ?? docPath;
  return raw.replace(/\.md$/i, "");
}

function groupLogsByDoc(logs: WritingLog[]): DetailDocItem[] {
  const map = new Map<string, DetailDocItem>();

  for (const log of logs) {
    const prev = map.get(log.docPath);
    if (prev) {
      prev.totalWords += log.wordDelta;
      prev.totalDurationMs += log.durationMs;
      prev.sessions += 1;
    } else {
      map.set(log.docPath, {
        docPath: log.docPath,
        docName: getDocNameFromPath(log.docPath),
        totalWords: log.wordDelta,
        totalDurationMs: log.durationMs,
        sessions: 1,
      });
    }
  }

  return [...map.values()].sort((a, b) => {
    if (b.totalWords !== a.totalWords) return b.totalWords - a.totalWords;
    return a.docName.localeCompare(b.docName, "zh-Hans-CN");
  });
}

export function StatisticsPanel({ books }: StatisticsPanelProps) {
  const [selectedBookId, setSelectedBookId] = useState<string>("all");

  const [overview, setOverview] = useState<StatsOverview | null>(null);
  const [dailyStats, setDailyStats] = useState<DailyStat[]>([]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dailyTarget, setDailyTarget] = useState(2000);
  const [targetInput, setTargetInput] = useState("2000");

  const [selectedDate, setSelectedDate] = useState<string>(getTodayLocalDateString());
  const [posterOpen, setPosterOpen] = useState(false);

  /** 热力图与总结的统计范围 */
  const [rangePreset, setRangePreset] = useState<RangePreset>("last365");
  const [customStart, setCustomStart] = useState(() =>
    addDaysKey(getTodayLocalDateString(), -364),
  );
  const [customEnd, setCustomEnd] = useState(getTodayLocalDateString);
  const calendarScrollRef = useRef<HTMLDivElement>(null);
  /** 「全部书籍」时用于计算各书占比 */
  const [perBookDaily, setPerBookDaily] = useState<Record<string, DailyStat[]>>({});

  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const [hoveredLogs, setHoveredLogs] = useState<WritingLog[]>([]);
  const [hoverLoading, setHoverLoading] = useState(false);
  const hoverTooltipRef = useRef<HTMLDivElement>(null);
  const [hoverTooltip, setHoverTooltip] = useState<{
    visible: boolean;
    x: number;
    y: number;
    /** 悬停格子的位置，用于在窗口边缘时翻转/收回浮窗 */
    anchor: { left: number; right: number; top: number; bottom: number } | null;
  }>({
    visible: false,
    x: 0,
    y: 0,
    anchor: null,
  });

  const scopeKey = selectedBookId === "all" ? "all" : selectedBookId;

  useEffect(() => {
    const saved = localStorage.getItem(getTargetStorageKey(scopeKey));
    const parsed = saved ? Number(saved) : NaN;
    const nextTarget = Number.isFinite(parsed) && parsed > 0 ? parsed : 2000;

    setDailyTarget(nextTarget);
    setTargetInput(String(nextTarget));
  }, [scopeKey]);

  const loadAll = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);

      const bookId = selectedBookId === "all" ? undefined : selectedBookId;

      const [overviewData, dailyData] = await Promise.all([
        getStatsOverview(bookId),
        getDailyStats(bookId),
      ]);

      setOverview(overviewData);
      setDailyStats(dailyData);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [selectedBookId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const handler = () => {
      void loadAll();
    };
    window.addEventListener("writing-stats-invalidate", handler);
    return () => window.removeEventListener("writing-stats-invalidate", handler);
  }, [loadAll]);

  const trendStats = useMemo(() => buildLastNDays(dailyStats, 14), [dailyStats]);
  const rolling7 = useMemo(() => buildLastNDays(dailyStats, 7), [dailyStats]);
  const rolling30 = useMemo(() => buildLastNDays(dailyStats, 30), [dailyStats]);

  const recent7 = useMemo(() => summarizeRollingWindow(rolling7), [rolling7]);
  const recent30 = useMemo(() => summarizeRollingWindow(rolling30), [rolling30]);
  const todayKeyForRange = getTodayLocalDateString();
  const yearOptions = useMemo(() => {
    const years = new Set<number>([Number(todayKeyForRange.slice(0, 4))]);
    for (const d of dailyStats) years.add(Number(d.date.slice(0, 4)));
    return [...years].filter(Number.isFinite).sort((a, b) => b - a);
  }, [dailyStats, todayKeyForRange]);

  const { rangeStart, rangeEnd } = useMemo(() => {
    if (rangePreset === "last365") {
      // 今天居中：前后各约半年（未来的格子留空）
      return {
        rangeStart: addDaysKey(todayKeyForRange, -182),
        rangeEnd: addDaysKey(todayKeyForRange, 182),
      };
    }
    if (rangePreset === "custom") {
      const a = customStart || todayKeyForRange;
      const b = customEnd || todayKeyForRange;
      return a <= b ? { rangeStart: a, rangeEnd: b } : { rangeStart: b, rangeEnd: a };
    }
    const year = rangePreset.slice(5);
    const end = `${year}-12-31`;
    return {
      rangeStart: `${year}-01-01`,
      rangeEnd: end > todayKeyForRange ? todayKeyForRange : end,
    };
  }, [rangePreset, customStart, customEnd, todayKeyForRange]);

  // 统计只算到今天；日历可以延伸到未来
  const statsEnd = rangeEnd > todayKeyForRange ? todayKeyForRange : rangeEnd;
  const calendarSourceStats = useMemo(
    () => buildRangeDays(dailyStats, rangeStart, statsEnd),
    [dailyStats, rangeStart, statsEnd],
  );
  const calendarData = useMemo(
    () => buildRangeCalendar(calendarSourceStats, rangeStart, rangeEnd, todayKeyForRange),
    [calendarSourceStats, rangeStart, rangeEnd, todayKeyForRange],
  );
  const rangeSummary = useMemo(
    () => summarizeRange(calendarSourceStats),
    [calendarSourceStats],
  );

  // 换范围后滚动到今天（让今天居中）；范围内没有今天则滚到最右
  useEffect(() => {
    const el = calendarScrollRef.current;
    if (!el) return;
    const todayCell = el.querySelector<HTMLElement>(".stats-day.today");
    if (todayCell && todayCell.style.visibility !== "hidden") {
      const box = el.getBoundingClientRect();
      const cell = todayCell.getBoundingClientRect();
      el.scrollLeft += cell.left + cell.width / 2 - (box.left + box.width / 2);
    } else {
      el.scrollLeft = el.scrollWidth;
    }
  }, [rangeStart, rangeEnd]);

  // 全部书籍时，读取每本书的每日数据，用于范围内各书占比
  useEffect(() => {
    if (selectedBookId !== "all") return;
    let cancelled = false;
    void (async () => {
      const entries = await Promise.all(
        books.map(async (b) => {
          try {
            return [b.id, await getDailyStats(b.id)] as const;
          } catch {
            return [b.id, [] as DailyStat[]] as const;
          }
        }),
      );
      if (!cancelled) setPerBookDaily(Object.fromEntries(entries));
    })();
    return () => {
      cancelled = true;
    };
  }, [books, selectedBookId, dailyStats]);

  const perBookShare = useMemo(() => {
    if (selectedBookId !== "all") return [];
    return books
      .map((b) => ({
        id: b.id,
        title: b.title,
        words: (perBookDaily[b.id] ?? [])
          .filter((d) => d.date >= rangeStart && d.date <= rangeEnd)
          .reduce((sum, d) => sum + d.totalWords, 0),
      }))
      .filter((x) => x.words > 0)
      .sort((a, b) => b.words - a.words);
  }, [books, perBookDaily, rangeStart, rangeEnd, selectedBookId]);

  const rangeTitle = rangePreset.startsWith("year-")
    ? `${rangePreset.slice(5)} 年度总结`
    : `范围总结（${rangeStart} ~ ${statsEnd}）`;

  const todayKey = getTodayLocalDateString();
  const todayStat = dailyStats.find((item) => item.date === todayKey) ?? null;

  const todayWords = todayStat?.totalWords ?? 0;
  const todayDurationMs = todayStat?.totalDurationMs ?? 0;

  const progressPercent =
    dailyTarget > 0
      ? Math.min(100, Math.round((Math.max(0, todayWords) / dailyTarget) * 100))
      : 0;
  const remainingWords = Math.max(0, dailyTarget - todayWords);

  const applyTarget = () => {
    const parsed = Number(targetInput.trim());

    if (!Number.isFinite(parsed) || parsed <= 0) {
      setTargetInput(String(dailyTarget));
      return;
    }

    const nextTarget = Math.round(parsed);
    setDailyTarget(nextTarget);
    setTargetInput(String(nextTarget));
    localStorage.setItem(getTargetStorageKey(scopeKey), String(nextTarget));
    window.dispatchEvent(
      new CustomEvent("writing-target-changed", { detail: { scopeKey } }),
    );
  };

  const maxTrendWords = Math.max(...trendStats.map((item) => item.totalWords), 1);
  const bestDay = rangeSummary.bestDay;
  const averageWords = rangeSummary.averageWords;
  const averageMinutes = rangeSummary.averageMinutes;

  const selectedSummary =
    dailyStats.find((item) => item.date === selectedDate) ?? {
      date: selectedDate,
      totalWords: 0,
      totalDurationMs: 0,
      sessions: 0,
    };

  const hoveredDocItems = useMemo(() => groupLogsByDoc(hoveredLogs), [hoveredLogs]);

  const handleDayMouseEnter = async (
    e: React.MouseEvent<HTMLDivElement>,
    date: string,
  ) => {
    const rect = e.currentTarget.getBoundingClientRect();

    setHoverTooltip({
      visible: true,
      x: rect.right + 12,
      y: rect.top - 4,
      anchor: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    });
    setHoveredDate(date);
    setHoverLoading(true);

    try {
      const logs = await getWritingLogsByDate(
        date,
        selectedBookId === "all" ? undefined : selectedBookId,
      );
      setHoveredLogs(logs);
    } catch (err) {
      console.error("读取悬浮明细失败", err);
      setHoveredLogs([]);
    } finally {
      setHoverLoading(false);
    }
  };

  // 浮窗内容变化后测量尺寸：右侧放不下就放到格子左侧，并限制在窗口内
  useLayoutEffect(() => {
    const el = hoverTooltipRef.current;
    const anchor = hoverTooltip.anchor;
    if (!hoverTooltip.visible || !el || !anchor) return;
    const margin = 8;
    const gap = 12;
    const { width, height } = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let x = anchor.right + gap;
    if (x + width > vw - margin) x = anchor.left - gap - width;
    x = Math.max(margin, Math.min(x, vw - margin - width));

    let y = anchor.top - 4;
    y = Math.max(margin, Math.min(y, vh - margin - height));

    if (x !== hoverTooltip.x || y !== hoverTooltip.y) {
      setHoverTooltip((prev) => ({ ...prev, x, y }));
    }
  }, [hoverTooltip, hoveredLogs, hoverLoading]);

  const handleDayMouseLeave = () => {
    setHoverTooltip((prev) => ({
      ...prev,
      visible: false,
    }));
    setHoveredDate(null);
    setHoveredLogs([]);
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 16,
        minHeight: "100%",
      }}
    >
      <style>
        {`
          .stats-card {
            border: 1px solid var(--border);
            border-radius: 14px;
            background: var(--card);
            padding: 14px;
          }

          .stats-card-title {
            font-size: 11px;
            color: var(--text-sub);
            margin-bottom: 10px;
            letter-spacing: 0.02em;
          }

          .stats-grid {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 10px;
          }

          .stats-metric {
            border: 1px solid var(--border);
            border-radius: 12px;
            background: var(--btn-bg);
            padding: 10px;
          }

          .stats-metric-label {
            font-size: 10px;
            color: var(--text-sub);
            margin-bottom: 6px;
          }

          .stats-metric-value {
            font-size: 18px;
            line-height: 1.1;
            font-weight: 700;
            color: var(--text);
          }

          .stats-metric-sub {
            margin-top: 4px;
            font-size: 10px;
            color: var(--text-sub);
          }

          .stats-day {
            width: 16px;
            height: 16px;
            border: 1px solid rgba(148,163,184,0.22);
            transition: transform 0.1s ease, box-shadow 0.1s ease, border-color 0.1s ease, background 0.1s ease;
            cursor: pointer;
            box-sizing: border-box;
          }

          .stats-day:hover {
            transform: scale(1.08);
          }

          .stats-day.level-0 {
            background: rgba(148, 163, 184, 0.10);
          }

          .stats-day.level-1 {
            background: rgba(96, 165, 250, 0.34);
          }

          .stats-day.level-2 {
            background: rgba(96, 165, 250, 0.52);
          }

          .stats-day.level-3 {
            background: rgba(96, 165, 250, 0.72);
          }

          .stats-day.level-4 {
            background: rgba(96, 165, 250, 0.95);
          }

          .stats-day.future {
            opacity: 0.45;
            cursor: default;
          }

          .stats-day.future:hover {
            transform: none;
          }

          .stats-day.today {
            border-color: rgba(59,130,246,0.95);
            box-shadow: 0 0 0 1px rgba(59,130,246,0.24);
          }

          .stats-day.selected {
            outline: 2px solid rgba(59,130,246,0.95);
            outline-offset: 1px;
          }
        `}
      </style>

      {posterOpen ? (
        <PosterExportDialog books={books} onClose={() => setPosterOpen(false)} />
      ) : null}

      <section className="stats-card">
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <div>
            <div className="stats-card-title" style={{ marginBottom: 6 }}>
              筛选
            </div>
            <select
              value={selectedBookId}
              onChange={(e) => setSelectedBookId(e.currentTarget.value)}
              style={{
                minWidth: 220,
                boxSizing: "border-box",
                padding: "8px 10px",
                border: "1px solid var(--btn-border)",
                borderRadius: 10,
                background: "var(--btn-bg)",
                color: "var(--text)",
                outline: "none",
                fontSize: 12,
              }}
            >
              <option value="all">全部书籍</option>
              {books.map((book) => (
                <option key={book.id} value={book.id}>
                  {book.title}
                </option>
              ))}
            </select>
          </div>

          <div
            style={{
              fontSize: 11,
              color: "var(--text-sub)",
            }}
          >
          
          </div>
        </div>
      </section>

      {loading ? (
        <div style={{ fontSize: 11, color: "var(--text-sub)" }}>统计加载中…</div>
      ) : null}

      {error ? (
        <div style={{ fontSize: 11, color: "#ef4444" }}>{error}</div>
      ) : null}

      <section className="stats-card">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
            marginBottom: 10,
            flexWrap: "wrap",
          }}
        >
          <div className="stats-card-title" style={{ marginBottom: 0 }}>
            今日
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              flexWrap: "wrap",
            }}
          >
            <span style={{ fontSize: 10, color: "var(--text-sub)" }}>目标</span>

            <input
              type="number"
              min={1}
              step={100}
              value={targetInput}
              onChange={(e) => setTargetInput(e.currentTarget.value)}
              onBlur={applyTarget}
              onKeyDown={(e) => {
                if (e.key === "Enter") applyTarget();
              }}
              style={{
                width: 86,
                boxSizing: "border-box",
                padding: "6px 8px",
                border: "1px solid var(--btn-border)",
                borderRadius: 8,
                background: "var(--btn-bg)",
                color: "var(--text)",
                outline: "none",
                fontSize: 11,
              }}
            />

            <button
              type="button"
              onClick={applyTarget}
              style={{
                border: "1px solid var(--btn-border)",
                borderRadius: 8,
                background: "var(--btn-bg)",
                color: "var(--text)",
                padding: "6px 10px",
                cursor: "pointer",
                fontSize: 11,
                lineHeight: 1.2,
              }}
            >
              保存
            </button>
          </div>
        </div>

        <div
          style={{
            marginBottom: 14,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontSize: 11,
              color: "var(--text-sub)",
            }}
          >
            <span>今日进度</span>
            <span>
              {todayWords} / {dailyTarget}
            </span>
          </div>

          <div
            style={{
              width: "100%",
              height: 10,
              borderRadius: 999,
              background: "rgba(148,163,184,0.2)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                width: `${progressPercent}%`,
                height: "100%",
                background:
                  progressPercent >= 100
                    ? "linear-gradient(90deg,#22c55e,#4ade80)"
                    : "linear-gradient(90deg,#3b82f6,#60a5fa)",
                transition: "width 0.3s ease",
              }}
            />
          </div>

          <div style={{ fontSize: 10, color: "var(--text-sub)" }}>
            完成度 {progressPercent}%
          </div>
        </div>

        <div className="stats-grid">
          <div className="stats-metric">
            <div className="stats-metric-label">今日字数</div>
            <div className="stats-metric-value">{todayWords}</div>
            <div className="stats-metric-sub">words</div>
          </div>

          <div className="stats-metric">
            <div className="stats-metric-label">今日时长</div>
            <div className="stats-metric-value">{formatMinutes(todayDurationMs)}</div>
            <div className="stats-metric-sub">分钟</div>
          </div>

          <div className="stats-metric">
            <div className="stats-metric-label">写作速度</div>
            <div className="stats-metric-value">{formatSpeed(todayWords, todayDurationMs)}</div>
            <div className="stats-metric-sub">字 / 小时</div>
          </div>

          <div className="stats-metric">
            <div className="stats-metric-label">剩余目标</div>
            <div className="stats-metric-value">{remainingWords}</div>
            <div className="stats-metric-sub">字</div>
          </div>
        </div>
      </section>

      <section className="stats-card">
        <div className="stats-card-title">总览</div>

        <div className="stats-grid">
          <div className="stats-metric">
            <div className="stats-metric-label">总字数</div>
            <div className="stats-metric-value">{overview?.totalWords ?? 0}</div>
            <div className="stats-metric-sub">累计产出</div>
          </div>

          <div className="stats-metric">
            <div className="stats-metric-label">总时长</div>
            <div className="stats-metric-value">
              {formatHours(overview?.totalDurationMs ?? 0)}
            </div>
            <div className="stats-metric-sub">小时</div>
          </div>

          <div className="stats-metric">
            <div className="stats-metric-label">当前连续</div>
            <div className="stats-metric-value">{overview?.currentStreakDays ?? 0}</div>
            <div className="stats-metric-sub">天</div>
          </div>

          <div className="stats-metric">
            <div className="stats-metric-label">最长连续</div>
            <div className="stats-metric-value">{overview?.longestStreakDays ?? 0}</div>
            <div className="stats-metric-sub">天</div>
          </div>

          <div className="stats-metric">
            <div className="stats-metric-label">写作天数</div>
            <div className="stats-metric-value">{overview?.totalWritingDays ?? 0}</div>
            <div className="stats-metric-sub">活跃天</div>
          </div>

          <div className="stats-metric">
            <div className="stats-metric-label">日均字数</div>
            <div className="stats-metric-value">{overview?.averageWordsPerDay ?? 0}</div>
            <div className="stats-metric-sub">字 / 天</div>
          </div>
        </div>
      </section>

      <section className="stats-card">
        <div className="stats-card-title">近 14 天趋势</div>

        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            gap: 8,
            height: 180,
            paddingTop: 10,
          }}
        >
          {trendStats.map((item) => {
            const barHeight = Math.max(
              6,
              Math.round((item.totalWords / maxTrendWords) * 150),
            );

            return (
              <div
                key={item.date}
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 6,
                  minWidth: 0,
                }}
                title={`${item.date}
${item.totalWords} 字
${formatMinutes(item.totalDurationMs)} 分钟`}
              >
                <div
                  style={{
                    width: "100%",
                    height: barHeight,
                    borderRadius: 8,
                    background:
                      item.totalWords > 0
                        ? "linear-gradient(180deg, rgba(59,130,246,0.78), rgba(96,165,250,0.48))"
                        : "rgba(148,163,184,0.14)",
                    border: "1px solid var(--border)",
                  }}
                />

                <div
                  style={{
                    fontSize: 10,
                    color: "var(--text-sub)",
                    whiteSpace: "nowrap",
                  }}
                >
                  {item.date.slice(5)}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="stats-card">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <div className="stats-card-title">码字日历</div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              flexWrap: "wrap",
              fontSize: 11,
              color: "var(--text-sub)",
            }}
          >
            <span>统计范围</span>
            <select
              value={rangePreset}
              onChange={(e) => setRangePreset(e.currentTarget.value as RangePreset)}
              style={{
                border: "1px solid var(--btn-border)",
                borderRadius: 8,
                background: "var(--btn-bg)",
                color: "var(--text)",
                padding: "4px 8px",
                fontSize: 11,
              }}
            >
              <option value="last365">近一年</option>
              {yearOptions.map((y) => (
                <option key={y} value={`year-${y}`}>
                  {y} 年
                </option>
              ))}
              <option value="custom">自定义…</option>
            </select>
            {rangePreset === "custom" ? (
              <>
                <input
                  type="date"
                  value={customStart}
                  max={todayKeyForRange}
                  onChange={(e) => setCustomStart(e.currentTarget.value)}
                  style={{
                    border: "1px solid var(--btn-border)",
                    borderRadius: 8,
                    background: "var(--btn-bg)",
                    color: "var(--text)",
                    padding: "3px 6px",
                    fontSize: 11,
                  }}
                />
                <span>至</span>
                <input
                  type="date"
                  value={customEnd}
                  max={todayKeyForRange}
                  onChange={(e) => setCustomEnd(e.currentTarget.value)}
                  style={{
                    border: "1px solid var(--btn-border)",
                    borderRadius: 8,
                    background: "var(--btn-bg)",
                    color: "var(--text)",
                    padding: "3px 6px",
                    fontSize: 11,
                  }}
                />
              </>
            ) : null}
          </div>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 18,
          }}
        >
          <div
            ref={calendarScrollRef}
            style={{
              overflowX: "auto",
              paddingBottom: 6,
              position: "relative",
            }}
          >
            <div
              style={{
                display: "grid",
                gridTemplateColumns: `40px repeat(${calendarData.columns.length}, 16px)`,
                gridTemplateRows: "30px repeat(7, 16px)",
                columnGap: 4,
                rowGap: 4,
                width: "max-content",
                alignItems: "center",
                margin: "0 auto",
              }}
            >
              {calendarData.monthLabels.map((label, i) => (
                <div
                  key={`month-${i}`}
                  style={{
                    gridColumn: i + 2,
                    gridRow: 1,
                    fontSize: 11,
                    color: "var(--text-sub)",
                    lineHeight: 1,
                    textAlign: "left",
                    whiteSpace: "nowrap",
                    height: 30,
                  }}
                >
                  {label}
                </div>
              ))}

              {["一", "二", "三", "四", "五", "六", "日"].map((label, rowIndex) => (
                <div
                  key={`weekday-${label}`}
                  style={{
                    gridColumn: 1,
                    gridRow: rowIndex + 2,
                    fontSize: 11,
                    color: "var(--text-sub)",
                    lineHeight: 1,
                    height: 16,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {label}
                </div>
              ))}

              {[0, 1, 2, 3, 4, 5, 6].flatMap((rowIndex) =>
                calendarData.columns.map((column, colIndex) => {
                  const item = column[rowIndex];
                  const isToday = item.date === todayKey;
                  const isSelected = item.date === selectedDate;

                  return (
                    <div
                      key={`${colIndex}-${rowIndex}-${item.date}`}
                      className={`stats-day ${getIntensity(item.totalWords)} ${
                        isToday ? "today" : ""
                      } ${isSelected ? "selected" : ""} ${item.isFuture ? "future" : ""}`}
                      style={{
                        gridColumn: colIndex + 2,
                        gridRow: rowIndex + 2,
                        visibility: item.inRange ? "visible" : "hidden",
                      }}
                      onClick={() => {
                        if (item.isFuture) return;
                        setSelectedDate(item.date);
                      }}
                      onMouseEnter={(e) => {
                        if (item.isFuture) return;
                        void handleDayMouseEnter(e, item.date);
                      }}
                      onMouseLeave={handleDayMouseLeave}
                    />
                  );
                }),
              )}
            </div>

            {hoverTooltip.visible ? (
              <div
                ref={hoverTooltipRef}
                style={{
                  position: "fixed",
                  left: hoverTooltip.x,
                  top: hoverTooltip.y,
                  zIndex: 50,
                  minWidth: 220,
                  maxWidth: "min(320px, calc(100vw - 16px))",
                  maxHeight: "calc(100vh - 16px)",
                  overflow: "hidden",
                  boxSizing: "border-box",
                  border: "1px solid var(--border)",
                  borderRadius: 12,
                  background: "var(--card)",
                  boxShadow: "0 10px 30px rgba(0,0,0,0.12)",
                  padding: 12,
                  pointerEvents: "none",
                }}
              >
                <div
                  style={{
                    fontSize: 11,
                    color: "var(--text-sub)",
                    marginBottom: 6,
                  }}
                >
                  {hoveredDate ?? "—"}
                </div>

                {hoverLoading ? (
                  <div style={{ fontSize: 11, color: "var(--text-sub)" }}>读取中…</div>
                ) : hoveredDocItems.length === 0 ? (
                  <div style={{ fontSize: 11, color: "var(--text-sub)" }}>
                    这一天没有写作记录
                  </div>
                ) : (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    {hoveredDocItems.map((item) => (
                      <div
                        key={item.docPath}
                        style={{
                          border: "1px solid var(--border)",
                          borderRadius: 10,
                          padding: "8px 10px",
                          background: "var(--btn-bg)",
                        }}
                      >
                        <div
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            color: "var(--text)",
                            marginBottom: 4,
                            wordBreak: "break-word",
                          }}
                        >
                          {item.docName}
                        </div>

                        <div
                          style={{
                            display: "flex",
                            gap: 10,
                            flexWrap: "wrap",
                            fontSize: 10,
                            color: "var(--text-sub)",
                          }}
                        >
                          <span>{item.totalWords} 字</span>
                          <span>{formatMinutes(item.totalDurationMs)} 分钟</span>
                          <span>{item.sessions} 场</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 10,
                color: "var(--text-sub)",
                marginTop: 12,
                justifyContent: "center",
              }}
            >
              <span>少</span>
              <div className="stats-day level-0" />
              <div className="stats-day level-1" />
              <div className="stats-day level-2" />
              <div className="stats-day level-3" />
              <div className="stats-day level-4" />
              <span>多</span>
            </div>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
              gap: 12,
            }}
          >
            <div
              style={{
                border: "1px solid var(--border)",
                borderRadius: 12,
                background: "var(--btn-bg)",
                padding: 12,
              }}
            >
              <div style={{ fontSize: 10, color: "var(--text-sub)", marginBottom: 6 }}>
                选中日期
              </div>
              <div
                style={{
                  fontSize: 16,
                  lineHeight: 1.2,
                  fontWeight: 700,
                  color: "var(--text)",
                  marginBottom: 8,
                }}
              >
                {selectedDate}
              </div>

              {selectedSummary.totalWords > 0 ? (
                <div
                  style={{
                    display: "flex",
                    gap: 10,
                    flexWrap: "wrap",
                    fontSize: 10,
                    color: "var(--text-sub)",
                  }}
                >
                  <span>{selectedSummary.totalWords} 字</span>
                  <span>{formatMinutes(selectedSummary.totalDurationMs)} 分钟</span>
                  <span>{selectedSummary.sessions} 场</span>
                </div>
              ) : (
                <div style={{ fontSize: 11, color: "var(--text-sub)" }}>
                  这一天没有写作记录
                </div>
              )}
            </div>


            <div
              style={{
                border: "1px solid var(--border)",
                borderRadius: 12,
                background: "var(--btn-bg)",
                padding: 12,
              }}
            >
              <div style={{ fontSize: 10, color: "var(--text-sub)", marginBottom: 6 }}>
                最佳单日
              </div>
              <div
                style={{
                  fontSize: 16,
                  lineHeight: 1.2,
                  fontWeight: 700,
                  color: "var(--text)",
                  marginBottom: 4,
                }}
              >
                {bestDay?.totalWords ?? 0} 字
              </div>
              <div style={{ fontSize: 10, color: "var(--text-sub)" }}>
                {bestDay?.date ?? "暂无"}
              </div>
            </div>

            <div
              style={{
                border: "1px solid var(--border)",
                borderRadius: 12,
                background: "var(--btn-bg)",
                padding: 12,
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 10,
              }}
            >
              <div>
                <div style={{ fontSize: 10, color: "var(--text-sub)", marginBottom: 6 }}>
                  活跃日均字数
                </div>
                <div
                  style={{
                    fontSize: 16,
                    lineHeight: 1.2,
                    fontWeight: 700,
                    color: "var(--text)",
                  }}
                >
                  {averageWords}
                </div>
              </div>

              <div>
                <div style={{ fontSize: 10, color: "var(--text-sub)", marginBottom: 6 }}>
                  活跃日均时长
                </div>
                <div
                  style={{
                    fontSize: 16,
                    lineHeight: 1.2,
                    fontWeight: 700,
                    color: "var(--text)",
                  }}
                >
                  {averageMinutes} 分
                </div>
              </div>
            </div>
          </div>

          <div
            style={{
              border: "1px solid var(--border)",
              borderRadius: 12,
              background: "var(--btn-bg)",
              padding: 14,
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 700, color: "var(--text)" }}>
              {rangeTitle}
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))",
                gap: 10,
              }}
            >
              {[
                ["总字数", `${rangeSummary.totalWords} 字`],
                ["总时长", `${formatHours(rangeSummary.totalDurationMs)}`],
                ["写作天数", `${rangeSummary.activeDays} / ${rangeSummary.totalDays} 天`],
                ["最长连续", `${rangeSummary.longestStreak} 天`],
                [
                  "最高产的一天",
                  rangeSummary.bestDay
                    ? `${rangeSummary.bestDay.date} · ${rangeSummary.bestDay.totalWords} 字`
                    : "暂无",
                ],
                [
                  "最高产的月份",
                  rangeSummary.bestMonth
                    ? `${rangeSummary.bestMonth.month} · ${rangeSummary.bestMonth.words} 字`
                    : "暂无",
                ],
                ["活跃日均字数", `${rangeSummary.averageWords} 字`],
                ["活跃日均时长", `${rangeSummary.averageMinutes} 分`],
              ].map(([label, value]) => (
                <div key={label}>
                  <div style={{ fontSize: 10, color: "var(--text-sub)", marginBottom: 4 }}>
                    {label}
                  </div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>
                    {value}
                  </div>
                </div>
              ))}
            </div>

            {perBookShare.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ fontSize: 10, color: "var(--text-sub)" }}>各书占比</div>
                {perBookShare.map((b) => {
                  const pct =
                    rangeSummary.totalWords > 0
                      ? Math.round((b.words / rangeSummary.totalWords) * 100)
                      : 0;
                  return (
                    <div
                      key={b.id}
                      style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11 }}
                    >
                      <span
                        title={b.title}
                        style={{
                          width: 120,
                          flexShrink: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          color: "var(--text)",
                        }}
                      >
                        {b.title}
                      </span>
                      <div
                        style={{
                          flex: 1,
                          height: 8,
                          borderRadius: 4,
                          background: "rgba(148,163,184,0.18)",
                          overflow: "hidden",
                        }}
                      >
                        <div
                          style={{
                            width: `${pct}%`,
                            height: "100%",
                            background: "var(--accent)",
                          }}
                        />
                      </div>
                      <span style={{ width: 110, flexShrink: 0, textAlign: "right", color: "var(--text-sub)" }}>
                        {b.words} 字 · {pct}%
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>
      </section>

      <section className="stats-card">
        <div className="stats-card-title" style={{ marginBottom: 10 }}>
          近期汇总
        </div>

        <div
          style={{
            fontSize: 10,
            color: "var(--text-sub)",
            marginBottom: 12,
            lineHeight: 1.45,
          }}
        >
        
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
            gap: 12,
          }}
        >
          {(
            [
              { title: "近 7 天", data: recent7 },
              { title: "近 30 天", data: recent30 },
            ] as const
          ).map(({ title, data }) => (
            <div
              key={title}
              style={{
                border: "1px solid var(--border)",
                borderRadius: 12,
                background: "var(--btn-bg)",
                padding: 12,
                minWidth: 0,
              }}
            >
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 700,
                  color: "var(--text)",
                  marginBottom: 10,
                }}
              >
                {title}
              </div>

              <div className="stats-grid">
                <div className="stats-metric">
                  <div className="stats-metric-label">净字数</div>
                  <div className="stats-metric-value">{data.totalWords}</div>
                  <div className="stats-metric-sub">字</div>
                </div>

                <div className="stats-metric">
                  <div className="stats-metric-label">总时长</div>
                  <div className="stats-metric-value">
                    {formatMinutes(data.totalDurationMs)}
                  </div>
                  <div className="stats-metric-sub">分钟</div>
                </div>

                <div className="stats-metric">
                  <div className="stats-metric-label">活跃天</div>
                  <div className="stats-metric-value">{data.activeDays}</div>
                  <div className="stats-metric-sub">天</div>
                </div>

                <div className="stats-metric">
                  <div className="stats-metric-label">窗口日均净字</div>
                  <div className="stats-metric-value">{data.avgWordsPerDay}</div>
                  <div className="stats-metric-sub">字 / 天</div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <div style={{ display: "flex", justifyContent: "flex-start", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={() => setPosterOpen(true)}
          title="按时间、分组、书籍和数据类型生成一张正方形 PNG 报告图片"
          style={{
            border: "1px solid var(--btn-border)",
            borderRadius: 8,
            background: "var(--btn-bg)",
            color: "var(--text)",
            padding: "6px 12px",
            cursor: "pointer",
            fontSize: 11,
          }}
        >
          生成报告
        </button>
        <BackupControls />
      </div>
    </div>
  );
}