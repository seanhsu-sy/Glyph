import "./posterFont.css";

import type { DailyStat } from "../../../shared/lib/stats";
import { parseDateKey, type RangeSummary } from "../statsRange";

/** 海报为 1:1 正方形；按 1080 设计，输出 2160×2160 */
export const POSTER_DESIGN_SIZE = 1080;
export const POSTER_SCALE = 2;
export const POSTER_PIXEL_SIZE = POSTER_DESIGN_SIZE * POSTER_SCALE;

const FONT = '"Glyph Poster Sans", "PingFang SC", "Microsoft YaHei", sans-serif';

export type PosterMetricId =
  | "netWords"
  | "duration"
  | "sessions"
  | "writingDays"
  | "longestStreak"
  | "avgWords"
  | "avgMinutes"
  | "speed"
  | "bestDay"
  | "bestMonth";

export type PosterChartId = "heatmap" | "trend" | "monthly" | "bookShare";

export type PosterTheme = "paper" | "night";

export const POSTER_METRICS: { id: PosterMetricId; label: string }[] = [
  { id: "netWords", label: "净字数" },
  { id: "duration", label: "写作时长" },
  { id: "sessions", label: "写作场次" },
  { id: "writingDays", label: "写作天数" },
  { id: "longestStreak", label: "最长连续" },
  { id: "avgWords", label: "日均字数" },
  { id: "avgMinutes", label: "日均时长" },
  { id: "speed", label: "写作速度" },
  { id: "bestDay", label: "最高产的一天" },
  { id: "bestMonth", label: "最高产的月份" },
];

export const POSTER_CHARTS: { id: PosterChartId; label: string }[] = [
  { id: "heatmap", label: "码字日历" },
  { id: "trend", label: "字数趋势" },
  { id: "monthly", label: "按月字数" },
  { id: "bookShare", label: "各书占比" },
];

export type PosterInput = {
  rangeStart: string;
  rangeEnd: string;
  /** 统计范围：全部书籍（不显示名称）、按分组（显示分组名）、按书籍（显示书名） */
  scope:
    | { kind: "all" }
    | { kind: "groups"; names: string[] }
    | { kind: "books"; titles: string[] };
  summary: RangeSummary;
  rangeDays: DailyStat[];
  bookShare: { title: string; words: number }[];
  metrics: PosterMetricId[];
  charts: PosterChartId[];
  theme: PosterTheme;
};

export type PosterRenderResult = {
  /** 因空间不足未能画出的图表 */
  droppedCharts: PosterChartId[];
  empty: boolean;
};

type Palette = {
  bg: string;
  text: string;
  sub: string;
  line: string;
  accent: string;
  heat: [string, string, string, string, string];
};

const PALETTES: Record<PosterTheme, Palette> = {
  paper: {
    bg: "#fcfcfb",
    text: "#111111",
    sub: "#7a7a7a",
    line: "#e6e5e1",
    accent: "#6d8cff",
    heat: ["#eeede9", "#d3dcff", "#a9baff", "#6d8cff", "#3e5ce0"],
  },
  night: {
    bg: "#141519",
    text: "#f3f3f1",
    sub: "#9a9a9a",
    line: "#2a2c33",
    accent: "#8ea6ff",
    heat: ["#23252c", "#2c3a66", "#3d53a0", "#5c78dc", "#8ea6ff"],
  },
};

const PAD = 88;

function fmtNum(n: number) {
  return Math.round(n).toLocaleString("en-US");
}

function fmtDate(key: string) {
  return key.replace(/-/g, ".");
}

function setFont(ctx: CanvasRenderingContext2D, weight: 400 | 700, size: number) {
  ctx.font = `${weight} ${size}px ${FONT}`;
}

/** 在宽度内找最大的字号（不截断文字） */
function fitSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  weight: 400 | 700,
  maxWidth: number,
  maxSize: number,
  minSize: number,
) {
  for (let size = maxSize; size > minSize; size -= 2) {
    setFont(ctx, weight, size);
    if (ctx.measureText(text).width <= maxWidth) return size;
  }
  return minSize;
}

/**
 * 范围行（书名或分组名）：放不下时改为「《A》《B》等 N 本」/「「A」「B」等 N 组」，
 * 单个名称过长时用省略号
 */
function scopeLine(
  ctx: CanvasRenderingContext2D,
  names: string[],
  maxWidth: number,
  open: string,
  close: string,
  unit: string,
) {
  const wrap = (t: string) => `${open}${t}${close}`;
  const full = names.map(wrap).join(" ");
  if (ctx.measureText(full).width <= maxWidth) return full;
  for (let k = names.length - 1; k >= 1; k -= 1) {
    const text = `${names.slice(0, k).map(wrap).join(" ")} 等 ${names.length} ${unit}`;
    if (ctx.measureText(text).width <= maxWidth) return text;
  }
  const suffix = names.length > 1 ? ` 等 ${names.length} ${unit}` : "";
  let name = names[0];
  while (name.length > 1 && ctx.measureText(`${open}${name}…${close}${suffix}`).width > maxWidth) {
    name = name.slice(0, -1);
  }
  return `${open}${name}…${close}${suffix}`;
}

function ellipsize(ctx: CanvasRenderingContext2D, text: string, maxWidth: number) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
  return `${t}…`;
}

type MetricView = { label: string; value: string; unit: string; caption?: string };

function metricView(id: PosterMetricId, s: RangeSummary): MetricView {
  switch (id) {
    case "netWords":
      return { label: "净字数", value: fmtNum(s.totalWords), unit: "字" };
    case "duration":
      return { label: "写作时长", value: (s.totalDurationMs / 3600000).toFixed(1), unit: "小时" };
    case "sessions":
      return { label: "写作场次", value: fmtNum(s.totalSessions), unit: "场" };
    case "writingDays":
      return { label: "写作天数", value: fmtNum(s.activeDays), unit: "天" };
    case "longestStreak":
      return { label: "最长连续", value: fmtNum(s.longestStreak), unit: "天" };
    case "avgWords":
      return { label: "日均字数", value: fmtNum(s.averageWords), unit: "字" };
    case "avgMinutes":
      return { label: "日均时长", value: fmtNum(s.averageMinutes), unit: "分钟" };
    case "speed":
      return { label: "写作速度", value: fmtNum(s.speedPerHour), unit: "字/小时" };
    case "bestDay":
      return s.bestDay
        ? {
            label: "最高产的一天",
            value: fmtNum(s.bestDay.totalWords),
            unit: "字",
            caption: fmtDate(s.bestDay.date),
          }
        : { label: "最高产的一天", value: "—", unit: "" };
    case "bestMonth":
      return s.bestMonth
        ? {
            label: "最高产的月份",
            value: fmtNum(s.bestMonth.words),
            unit: "字",
            caption: fmtDate(s.bestMonth.month),
          }
        : { label: "最高产的月份", value: "—", unit: "" };
  }
}

/** 数值 + 单位（单位小一号、与数值底部对齐），整体缩放到 maxWidth 内 */
function drawValue(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  m: MetricView,
  x: number,
  baseline: number,
  maxWidth: number,
  maxSize: number,
) {
  let size = maxSize;
  for (; size > 16; size -= 2) {
    setFont(ctx, 700, size);
    const vw = ctx.measureText(m.value).width;
    setFont(ctx, 400, Math.round(size * 0.36));
    const uw = m.unit ? ctx.measureText(m.unit).width + size * 0.12 : 0;
    if (vw + uw <= maxWidth) break;
  }
  setFont(ctx, 700, size);
  ctx.fillStyle = p.text;
  ctx.fillText(m.value, x, baseline);
  const vw = ctx.measureText(m.value).width;
  if (m.unit) {
    setFont(ctx, 400, Math.round(size * 0.36));
    ctx.fillStyle = p.sub;
    ctx.fillText(m.unit, x + vw + size * 0.12, baseline);
  }
}

function intensity(words: number) {
  const w = Math.max(0, words);
  if (w >= 2000) return 4;
  if (w >= 1200) return 3;
  if (w >= 500) return 2;
  if (w > 0) return 1;
  return 0;
}

function chartTitle(ctx: CanvasRenderingContext2D, p: Palette, title: string, x: number, y: number) {
  setFont(ctx, 400, 20);
  ctx.fillStyle = p.sub;
  ctx.fillText(title, x, y);
}

function drawHeatmap(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  days: DailyStat[],
  x: number,
  y: number,
  w: number,
  h: number,
) {
  chartTitle(ctx, p, "码字日历", x, y + 20);
  const top = y + 36;
  const availH = h - 36;
  const first = parseDateKey(days[0].date);
  const lead = (first.getDay() + 6) % 7; // 周一为第一行
  const cols = Math.ceil((lead + days.length) / 7);
  const gapRatio = 0.18;
  const bandGap = 14;

  // 时间跨度长时把周列折成多段，选格子最大的段数
  let best = { bands: 1, cell: 0 };
  for (let bands = 1; bands <= 12; bands += 1) {
    const perBand = Math.ceil(cols / bands);
    const cell = Math.min(
      w / (perBand * (1 + gapRatio)),
      (availH - bandGap * (bands - 1)) / (bands * 7 * (1 + gapRatio)),
      22,
    );
    if (cell > best.cell) best = { bands, cell };
  }
  const { bands, cell } = best;
  const perBand = Math.ceil(cols / bands);
  const step = cell * (1 + gapRatio);
  const bandH = 7 * step - cell * gapRatio;
  const gridW = perBand * step - cell * gapRatio;
  const left = x + (w - gridW) / 2;
  const r = Math.min(4, cell * 0.25);
  days.forEach((d, i) => {
    const idx = lead + i;
    const col = Math.floor(idx / 7);
    const row = idx % 7;
    const band = Math.floor(col / perBand);
    const bandCol = col % perBand;
    ctx.fillStyle = p.heat[intensity(d.totalWords)];
    roundRect(
      ctx,
      left + bandCol * step,
      top + band * (bandH + bandGap) + row * step,
      cell,
      cell,
      r,
    );
    ctx.fill();
  });
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawBars(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  title: string,
  values: { label: string; value: number }[],
  x: number,
  y: number,
  w: number,
  h: number,
  showLabels: boolean,
) {
  chartTitle(ctx, p, title, x, y + 20);
  const top = y + 36;
  const labelH = showLabels ? 26 : 0;
  const plotH = h - 36 - labelH;
  const max = Math.max(1, ...values.map((v) => v.value));
  const n = Math.max(1, values.length);
  const slot = w / n;
  const barW = Math.max(1, slot * 0.68);
  ctx.strokeStyle = p.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x, top + plotH + 0.5);
  ctx.lineTo(x + w, top + plotH + 0.5);
  ctx.stroke();
  values.forEach((v, i) => {
    const bh = v.value > 0 ? Math.max(2, (v.value / max) * plotH) : 0;
    ctx.fillStyle = p.accent;
    const bx = x + i * slot + (slot - barW) / 2;
    if (bh > 0) {
      roundRect(ctx, bx, top + plotH - bh, barW, bh, Math.min(4, barW / 2, bh / 2));
      ctx.fill();
    }
  });
  if (showLabels) {
    setFont(ctx, 400, 16);
    ctx.fillStyle = p.sub;
    ctx.textAlign = "center";
    const every = Math.ceil(n / 12);
    values.forEach((v, i) => {
      if (i % every !== 0) return;
      // 首尾标签不超出左右边距
      const cx = x + i * slot + slot / 2;
      const half = ctx.measureText(v.label).width / 2;
      ctx.fillText(v.label, Math.min(x + w - half, Math.max(x + half, cx)), top + plotH + 22);
    });
    ctx.textAlign = "left";
  }
}

/** 字数趋势：天数多时自动按周 / 按月合并，保证柱子可读 */
function trendBins(days: DailyStat[]) {
  if (days.length <= 62) {
    return days.map((d) => ({ label: d.date.slice(5), value: Math.max(0, d.totalWords) }));
  }
  if (days.length <= 400) {
    const bins: { label: string; value: number }[] = [];
    for (let i = 0; i < days.length; i += 7) {
      const chunk = days.slice(i, i + 7);
      bins.push({
        label: chunk[0].date.slice(5),
        value: Math.max(0, chunk.reduce((s, d) => s + d.totalWords, 0)),
      });
    }
    return bins;
  }
  return monthBins(days);
}

function monthBins(days: DailyStat[]) {
  const map = new Map<string, number>();
  for (const d of days) {
    const k = d.date.slice(0, 7);
    map.set(k, (map.get(k) ?? 0) + d.totalWords);
  }
  const multiYear = new Set([...map.keys()].map((k) => k.slice(0, 4))).size > 1;
  return [...map.entries()].map(([k, v]) => ({
    label: multiYear ? `${k.slice(2, 4)}/${Number(k.slice(5))}` : `${Number(k.slice(5))}月`,
    value: Math.max(0, v),
  }));
}

function drawBookShare(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  share: { title: string; words: number }[],
  x: number,
  y: number,
  w: number,
  h: number,
) {
  chartTitle(ctx, p, "各书占比", x, y + 20);
  const total = share.reduce((s, b) => s + b.words, 0) || 1;
  const maxRows = Math.max(1, Math.floor((h - 36) / 34));
  let rows = share;
  if (share.length > maxRows) {
    const head = share.slice(0, maxRows - 1);
    const rest = share.slice(maxRows - 1).reduce((s, b) => s + b.words, 0);
    rows = [...head, { title: `其他 ${share.length - head.length} 本`, words: rest }];
  }
  const nameW = 220;
  const pctW = 70;
  rows.forEach((b, i) => {
    const cy = y + 36 + i * 34 + 22;
    setFont(ctx, 400, 20);
    ctx.fillStyle = p.text;
    ctx.fillText(ellipsize(ctx, b.title, nameW - 16), x, cy);
    const barX = x + nameW;
    const barW = w - nameW - pctW;
    ctx.fillStyle = p.line;
    roundRect(ctx, barX, cy - 14, barW, 12, 6);
    ctx.fill();
    const pct = b.words / total;
    if (pct > 0) {
      ctx.fillStyle = p.accent;
      roundRect(ctx, barX, cy - 14, Math.max(12, barW * pct), 12, 6);
      ctx.fill();
    }
    ctx.fillStyle = p.sub;
    ctx.textAlign = "right";
    ctx.fillText(`${Math.round(pct * 100)}%`, x + w, cy);
    ctx.textAlign = "left";
  });
}

/** 海报上会出现的所有文字（用于提前加载字体，避免缺字） */
export function posterTexts(input: PosterInput) {
  const texts = [
    "0123456789,.—%…·/月年等本其他小时分钟字天场",
    input.rangeStart,
    input.rangeEnd,
    ...(input.scope.kind === "groups" ? input.scope.names : []),
    ...(input.scope.kind === "books" ? input.scope.titles : []),
    "「」《》",
    ...input.bookShare.map((b) => b.title),
    ...POSTER_METRICS.map((m) => m.label),
    ...POSTER_CHARTS.map((c) => c.label),
    "这段时间还没有写作记录",
    "Glyph",
  ];
  return texts.join("");
}

export async function ensurePosterFonts(text: string) {
  if (!document.fonts) return;
  await Promise.all([
    document.fonts.load(`400 32px "Glyph Poster Sans"`, text),
    document.fonts.load(`700 32px "Glyph Poster Sans"`, text),
  ]);
}

/** 在 canvas 上绘制海报（canvas 尺寸应为 POSTER_PIXEL_SIZE） */
export function renderPoster(
  canvas: HTMLCanvasElement,
  input: PosterInput,
): PosterRenderResult {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { droppedCharts: [], empty: true };
  const p = PALETTES[input.theme];
  const S = POSTER_DESIGN_SIZE;
  const W = S - PAD * 2;

  ctx.setTransform(POSTER_SCALE, 0, 0, POSTER_SCALE, 0, 0);
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.fillStyle = p.bg;
  ctx.fillRect(0, 0, S, S);

  // 时间范围
  setFont(ctx, 400, 30);
  ctx.fillStyle = p.sub;
  const rangeText =
    input.rangeStart === input.rangeEnd
      ? fmtDate(input.rangeStart)
      : `${fmtDate(input.rangeStart)} — ${fmtDate(input.rangeEnd)}`;
  ctx.fillText(rangeText, PAD, PAD + 26);
  let y = PAD + 26;

  // 书名（全部书籍时不显示）
  const scopeNames =
    input.scope.kind === "groups"
      ? input.scope.names
      : input.scope.kind === "books"
        ? input.scope.titles
        : [];
  if (scopeNames.length > 0) {
    setFont(ctx, 700, 30);
    ctx.fillStyle = p.text;
    const line =
      input.scope.kind === "groups"
        ? scopeLine(ctx, scopeNames, W, "「", "」", "组")
        : scopeLine(ctx, scopeNames, W, "《", "》", "本");
    ctx.fillText(line, PAD, y + 48);
    y += 48;
  }

  // 底部字标
  setFont(ctx, 700, 22);
  ctx.fillStyle = p.sub;
  ctx.textAlign = "right";
  ctx.fillText("Glyph", S - PAD, S - PAD + 8);
  ctx.textAlign = "left";
  const bottom = S - PAD - 36;

  const empty = input.summary.activeDays === 0;
  if (empty) {
    setFont(ctx, 400, fitSize(ctx, "这段时间还没有写作记录", 400, W, 44, 24));
    ctx.fillStyle = p.sub;
    ctx.textAlign = "center";
    ctx.fillText("这段时间还没有写作记录", S / 2, S / 2);
    ctx.textAlign = "left";
    return { droppedCharts: [], empty: true };
  }

  const metrics = input.metrics.map((id) => metricView(id, input.summary));
  const [hero, ...rest] = metrics;

  // 主数字
  if (hero) {
    y += 72;
    setFont(ctx, 400, 26);
    ctx.fillStyle = p.sub;
    ctx.fillText(hero.label + (hero.caption ? ` · ${hero.caption}` : ""), PAD, y);
    const heroSize = rest.length > 6 || input.charts.length > 1 ? 132 : 168;
    y += heroSize * 0.92;
    drawValue(ctx, p, hero, PAD, y, W, heroSize);
    y += 24;
  }

  // 次要指标网格
  if (rest.length > 0) {
    const cols = rest.length <= 4 ? Math.min(rest.length, 4) : 3;
    const colW = W / cols;
    const rowH = rest.some((m) => m.caption) ? 112 : 96;
    y += 36;
    ctx.strokeStyle = p.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(PAD, y + 0.5);
    ctx.lineTo(PAD + W, y + 0.5);
    ctx.stroke();
    y += 22;
    rest.forEach((m, i) => {
      const cx = PAD + (i % cols) * colW;
      const cy = y + Math.floor(i / cols) * rowH;
      setFont(ctx, 400, 20);
      ctx.fillStyle = p.sub;
      ctx.fillText(m.label, cx, cy + 22);
      drawValue(ctx, p, m, cx, cy + 68, colW - 24, 42);
      if (m.caption) {
        setFont(ctx, 400, 16);
        ctx.fillStyle = p.sub;
        ctx.fillText(m.caption, cx, cy + 94);
      }
    });
    y += Math.ceil(rest.length / cols) * rowH;
  }

  // 图表：剩余空间平均分配，每个至少 120 高；放不下的报告给界面
  const droppedCharts: PosterChartId[] = [];
  const charts = input.charts.filter((c) => c !== "bookShare" || input.bookShare.length > 1);
  if (charts.length > 0) {
    y += 28;
    const avail = bottom - y;
    const gap = 28;
    const fit = Math.max(0, Math.min(charts.length, Math.floor((avail + gap) / (120 + gap))));
    const shown = charts.slice(0, fit);
    droppedCharts.push(...charts.slice(fit));
    const h = shown.length > 0 ? Math.min(260, (avail - gap * (shown.length - 1)) / shown.length) : 0;
    shown.forEach((c, i) => {
      const cy = y + i * (h + gap);
      if (c === "heatmap") drawHeatmap(ctx, p, input.rangeDays, PAD, cy, W, h);
      if (c === "trend") drawBars(ctx, p, "字数趋势", trendBins(input.rangeDays), PAD, cy, W, h, false);
      if (c === "monthly") drawBars(ctx, p, "按月字数", monthBins(input.rangeDays), PAD, cy, W, h, true);
      if (c === "bookShare") drawBookShare(ctx, p, input.bookShare, PAD, cy, W, h);
    });
  }

  return { droppedCharts, empty: false };
}
