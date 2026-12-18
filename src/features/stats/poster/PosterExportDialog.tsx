import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import {
  getDailyStats,
  getDailyStatsByBook,
  type DailyStat,
} from "../../../shared/lib/stats";
import { savePngWithDialog, type Book } from "../../../shared/lib/tauri";
import {
  buildRangeDays,
  getTodayKey,
  mergeDailyStats,
  resolvePresetRange,
  summarizeRange,
  type RangePresetId,
} from "../statsRange";
import {
  POSTER_CHARTS,
  POSTER_METRICS,
  POSTER_PIXEL_SIZE,
  ensurePosterFonts,
  posterTexts,
  renderPoster,
  type PosterChartId,
  type PosterInput,
  type PosterMetricId,
  type PosterTheme,
} from "./posterRenderer";

type Props = {
  books: Book[];
  onClose: () => void;
};

/** 与书库一致：空分组显示为「未分组」 */
const UNGROUPED = "未分组";
function groupOf(book: Book) {
  return book.group?.trim() || UNGROUPED;
}

const PRESETS: { id: RangePresetId; label: string }[] = [
  { id: "all", label: "全部时间" },
  { id: "thisWeek", label: "本周" },
  { id: "thisMonth", label: "本月" },
  { id: "thisYear", label: "今年" },
  { id: "custom", label: "自定义" },
];

const sectionTitle: CSSProperties = {
  fontSize: 11,
  color: "var(--text-sub)",
  margin: "4px 0 6px",
};

const inputStyle: CSSProperties = {
  border: "1px solid var(--btn-border)",
  borderRadius: 8,
  background: "var(--btn-bg)",
  color: "var(--text)",
  padding: "4px 8px",
  fontSize: 11,
};

const checkRow: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  fontSize: 12,
  color: "var(--text)",
  padding: "2px 0",
  cursor: "pointer",
};

function chipStyle(active: boolean): CSSProperties {
  return {
    border: `1px solid ${active ? "var(--accent)" : "var(--btn-border)"}`,
    borderRadius: 8,
    background: active ? "var(--accent-soft)" : "var(--btn-bg)",
    color: "var(--text)",
    padding: "4px 10px",
    cursor: "pointer",
    fontSize: 11,
  };
}

export function PosterExportDialog({ books, onClose }: Props) {
  const today = getTodayKey();
  const [preset, setPreset] = useState<RangePresetId>("all");
  const [customStart, setCustomStart] = useState(`${today.slice(0, 4)}-01-01`);
  const [customEnd, setCustomEnd] = useState(today);

  /**
   * 分组与书籍两个独立筛选，默认全选（记录被取消的项）：
   * 统计范围 = 勾选分组中、且自身被勾选的书
   */
  const [excludedGroups, setExcludedGroups] = useState<string[]>([]);
  const [excludedBookIds, setExcludedBookIds] = useState<string[]>([]);

  const groupNames = useMemo(() => {
    const names = [...new Set(books.map((b) => groupOf(b)))];
    return names.sort((a, b) =>
      a === UNGROUPED ? -1 : b === UNGROUPED ? 1 : a.localeCompare(b, "zh-CN"),
    );
  }, [books]);

  const [metrics, setMetrics] = useState<PosterMetricId[]>(POSTER_METRICS.map((m) => m.id));
  const [charts, setCharts] = useState<PosterChartId[]>(["heatmap"]);
  const [theme, setTheme] = useState<PosterTheme>("paper");

  /** 每本书的每日数据（按书读取，多选时按日期相加） */
  const [perBook, setPerBook] = useState<Record<string, DailyStat[]>>({});
  const [allDaily, setAllDaily] = useState<DailyStat[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [droppedCharts, setDroppedCharts] = useState<PosterChartId[]>([]);
  const [rendering, setRendering] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [all, byBook] = await Promise.all([
          getDailyStats(),
          getDailyStatsByBook(),
        ]);
        if (cancelled) return;
        setAllDaily(all);
        setPerBook(Object.fromEntries(books.map((b) => [b.id, byBook[b.id] ?? []])));
      } catch (err) {
        if (!cancelled) setLoadError(String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [books]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  /** 勾选分组里的书（书籍列表只列出这些） */
  const booksInGroups = useMemo(
    () => books.filter((b) => !excludedGroups.includes(groupOf(b))),
    [books, excludedGroups],
  );
  const scopeBooks = useMemo(
    () => booksInGroups.filter((b) => !excludedBookIds.includes(b.id)),
    [booksInGroups, excludedBookIds],
  );
  const allBooks = scopeBooks.length === books.length;
  /** 只按分组筛选（所选分组内的书全部选中）时，海报显示分组名；否则显示书名 */
  const groupsOnly = !allBooks && scopeBooks.length === booksInGroups.length;

  /** 与统计中心同一套计算：所选书籍的每日数据 → 范围内每一天 → 范围总结 */
  const daily = useMemo(() => {
    if (allBooks) return allDaily ?? [];
    return mergeDailyStats(scopeBooks.map((b) => perBook[b.id] ?? []));
  }, [allBooks, allDaily, scopeBooks, perBook]);

  const range = useMemo(
    () => resolvePresetRange(preset, daily, { start: customStart, end: customEnd }),
    [preset, daily, customStart, customEnd],
  );
  const rangeDays = useMemo(
    () => buildRangeDays(daily, range.start, range.end),
    [daily, range],
  );
  const summary = useMemo(() => summarizeRange(rangeDays), [rangeDays]);

  const bookShare = useMemo(
    () =>
      scopeBooks
        .map((b) => ({
          title: b.title,
          words: summarizeRange(buildRangeDays(perBook[b.id] ?? [], range.start, range.end))
            .totalWords,
        }))
        .filter((b) => b.words > 0)
        .sort((a, b) => b.words - a.words),
    [scopeBooks, perBook, range],
  );

  const orderedMetrics = useMemo(
    () => POSTER_METRICS.map((m) => m.id).filter((id) => metrics.includes(id)),
    [metrics],
  );
  const orderedCharts = useMemo(
    () => POSTER_CHARTS.map((c) => c.id).filter((id) => charts.includes(id)),
    [charts],
  );

  const singleBook = !allBooks && scopeBooks.length === 1;
  const noBook = !allBooks && scopeBooks.length === 0;

  const posterInput: PosterInput = useMemo(
    () => ({
      rangeStart: range.start,
      rangeEnd: range.end,
      scope: allBooks
        ? { kind: "all" as const }
        : groupsOnly
          ? { kind: "groups" as const, names: groupNames.filter((g) => !excludedGroups.includes(g)) }
          : { kind: "books" as const, titles: scopeBooks.map((b) => b.title) },
      summary,
      rangeDays,
      bookShare,
      metrics: orderedMetrics,
      charts: orderedCharts,
      theme,
    }),
    [range, allBooks, groupsOnly, groupNames, excludedGroups, scopeBooks, summary, rangeDays, bookShare, orderedMetrics, orderedCharts, theme],
  );

  const loaded = allDaily !== null;

  useEffect(() => {
    if (!loaded || noBook) return;
    let cancelled = false;
    setRendering(true);
    void (async () => {
      await ensurePosterFonts(posterTexts(posterInput));
      if (cancelled || !canvasRef.current) return;
      const result = renderPoster(canvasRef.current, posterInput);
      setDroppedCharts(result.droppedCharts);
      setRendering(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [posterInput, loaded, noBook]);

  const handleExport = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setExporting(true);
    setExportMsg(null);
    try {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png"),
      );
      if (!blob) throw new Error("生成图片失败");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const name = `Glyph-${range.start}_${range.end}.png`;
      const saved = await savePngWithDialog(btoa(binary), name);
      if (saved) setExportMsg(`已保存：${saved}`);
    } catch (err) {
      setExportMsg(`导出失败：${String(err)}`);
    } finally {
      setExporting(false);
    }
  };

  const toggle = <T,>(list: T[], id: T) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  const chartLimit = 2;

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1100,
        background: "rgba(15,23,42,0.35)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(1080px, 100%)",
          maxHeight: "100%",
          display: "flex",
          gap: 20,
          background: "var(--card)",
          border: "1px solid var(--border)",
          borderRadius: 14,
          boxShadow: "0 20px 50px rgba(0,0,0,0.2)",
          padding: 18,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: 300,
            flexShrink: 0,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text)" }}>生成报告</div>

          <div>
            <div style={sectionTitle}>时间范围</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPreset(p.id)}
                  style={chipStyle(preset === p.id)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            {preset === "custom" ? (
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8 }}>
                <input
                  type="date"
                  value={customStart}
                  max={today}
                  onChange={(e) => setCustomStart(e.currentTarget.value)}
                  style={inputStyle}
                />
                <span style={{ fontSize: 11, color: "var(--text-sub)" }}>至</span>
                <input
                  type="date"
                  value={customEnd}
                  max={today}
                  onChange={(e) => setCustomEnd(e.currentTarget.value)}
                  style={inputStyle}
                />
              </div>
            ) : null}
            <div style={{ fontSize: 10, color: "var(--text-sub)", marginTop: 6 }}>
              {range.start} ~ {range.end}
            </div>
          </div>

          <div>
            <div style={{ ...sectionTitle, display: "flex", justifyContent: "space-between" }}>
              <span>分组</span>
              <span>
                <button
                  type="button"
                  onClick={() => setExcludedGroups([])}
                  style={{ ...chipStyle(false), padding: "1px 6px", fontSize: 10 }}
                >
                  全选
                </button>{" "}
                <button
                  type="button"
                  onClick={() => setExcludedGroups(groupNames)}
                  style={{ ...chipStyle(false), padding: "1px 6px", fontSize: 10 }}
                >
                  清空
                </button>
              </span>
            </div>
            <div style={{ maxHeight: 120, overflowY: "auto", paddingLeft: 4 }}>
              {groupNames.map((g) => {
                const count = books.filter((b) => groupOf(b) === g).length;
                return (
                  <label key={g} style={checkRow} title={g}>
                    <input
                      type="checkbox"
                      checked={!excludedGroups.includes(g)}
                      onChange={() => setExcludedGroups((list) => toggle(list, g))}
                    />
                    <span
                      style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    >
                      {g}
                    </span>
                    <span style={{ fontSize: 10, color: "var(--text-sub)", flexShrink: 0 }}>
                      {count} 本
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          <div>
            <div style={{ ...sectionTitle, display: "flex", justifyContent: "space-between" }}>
              <span>书籍（{scopeBooks.length}/{booksInGroups.length}）</span>
              <span>
                <button
                  type="button"
                  onClick={() =>
                    setExcludedBookIds((ids) =>
                      ids.filter((id) => !booksInGroups.some((b) => b.id === id)),
                    )
                  }
                  style={{ ...chipStyle(false), padding: "1px 6px", fontSize: 10 }}
                >
                  全选
                </button>{" "}
                <button
                  type="button"
                  onClick={() =>
                    setExcludedBookIds((ids) => [
                      ...new Set([...ids, ...booksInGroups.map((b) => b.id)]),
                    ])
                  }
                  style={{ ...chipStyle(false), padding: "1px 6px", fontSize: 10 }}
                >
                  清空
                </button>
              </span>
            </div>
            <div style={{ maxHeight: 140, overflowY: "auto", paddingLeft: 4 }}>
              {booksInGroups.length === 0 ? (
                <div style={{ fontSize: 11, color: "var(--text-sub)" }}>所选分组中没有书</div>
              ) : (
                booksInGroups.map((b) => (
                  <label key={b.id} style={checkRow} title={b.title}>
                    <input
                      type="checkbox"
                      checked={!excludedBookIds.includes(b.id)}
                      onChange={() => setExcludedBookIds((ids) => toggle(ids, b.id))}
                    />
                    <span
                      style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    >
                      {b.title}
                    </span>
                  </label>
                ))
              )}
            </div>
          </div>

          <div>
            <div
              style={{ ...sectionTitle, display: "flex", justifyContent: "space-between" }}
            >
              <span>数据（第一项为主数字）</span>
              <span>
                <button
                  type="button"
                  onClick={() => setMetrics(POSTER_METRICS.map((m) => m.id))}
                  style={{ ...chipStyle(false), padding: "1px 6px", fontSize: 10 }}
                >
                  全选
                </button>{" "}
                <button
                  type="button"
                  onClick={() => setMetrics([])}
                  style={{ ...chipStyle(false), padding: "1px 6px", fontSize: 10 }}
                >
                  清空
                </button>
              </span>
            </div>
            {POSTER_METRICS.map((m) => (
              <label key={m.id} style={checkRow}>
                <input
                  type="checkbox"
                  checked={metrics.includes(m.id)}
                  onChange={() => setMetrics((list) => toggle(list, m.id))}
                />
                {m.label}
                {orderedMetrics[0] === m.id ? (
                  <span style={{ fontSize: 10, color: "var(--accent)" }}>主数字</span>
                ) : null}
              </label>
            ))}
          </div>

          <div>
            <div style={sectionTitle}>图表（最多 {chartLimit} 个）</div>
            {POSTER_CHARTS.map((c) => {
              const checked = charts.includes(c.id);
              const disabledByBook = c.id === "bookShare" && singleBook;
              const disabled =
                disabledByBook || (!checked && charts.length >= chartLimit);
              return (
                <label
                  key={c.id}
                  style={{ ...checkRow, opacity: disabled ? 0.45 : 1 }}
                  title={disabledByBook ? "只选了一本书时没有占比" : undefined}
                >
                  <input
                    type="checkbox"
                    checked={checked && !disabledByBook}
                    disabled={disabled}
                    onChange={() => setCharts((list) => toggle(list, c.id))}
                  />
                  {c.label}
                </label>
              );
            })}
          </div>

          <div>
            <div style={sectionTitle}>样式</div>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" onClick={() => setTheme("paper")} style={chipStyle(theme === "paper")}>
                纸（浅色）
              </button>
              <button type="button" onClick={() => setTheme("night")} style={chipStyle(theme === "night")}>
                夜（深色）
              </button>
            </div>
          </div>

          <div style={{ flex: 1 }} />

          {droppedCharts.length > 0 ? (
            <div style={{ fontSize: 10, color: "#d97706" }}>
              空间不足，未显示：
              {droppedCharts
                .map((id) => POSTER_CHARTS.find((c) => c.id === id)?.label)
                .join("、")}
              。可减少数据项或图表。
            </div>
          ) : null}
          {exportMsg ? (
            <div style={{ fontSize: 10, color: "var(--text-sub)", wordBreak: "break-all" }}>
              {exportMsg}
            </div>
          ) : null}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" onClick={onClose} style={chipStyle(false)}>
              关闭
            </button>
            <button
              type="button"
              onClick={() => void handleExport()}
              disabled={exporting || rendering || noBook || !loaded}
              style={{ ...chipStyle(true), opacity: exporting || rendering || noBook ? 0.6 : 1 }}
            >
              {exporting ? "导出中…" : "导出 PNG"}
            </button>
          </div>
        </div>

        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "var(--panel-bg)",
            borderRadius: 10,
            padding: 12,
            position: "relative",
          }}
        >
          {loadError ? (
            <div style={{ fontSize: 12, color: "#ef4444" }}>读取统计数据失败：{loadError}</div>
          ) : noBook ? (
            <div style={{ fontSize: 12, color: "var(--text-sub)" }}>
              请至少选择一本书
            </div>
          ) : (
            <canvas
              ref={canvasRef}
              width={POSTER_PIXEL_SIZE}
              height={POSTER_PIXEL_SIZE}
              style={{
                width: "100%",
                maxWidth: "min(640px, calc(100vh - 100px))",
                aspectRatio: "1 / 1",
                height: "auto",
                borderRadius: 6,
                boxShadow: "0 6px 24px rgba(0,0,0,0.12)",
                opacity: rendering ? 0.5 : 1,
                transition: "opacity 120ms",
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
