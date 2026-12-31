import type { EditorState } from "@codemirror/state";

/**
 * Markdown 表格（| a | b |）的解析与生成。
 * 正文里表格始终是 Markdown 文本；编辑器里由 tableWidget 渲染成可直接编辑的表格。
 */

export type TableCommand =
  | "insert"
  | "addRow"
  | "addColumn"
  | "deleteRow"
  | "deleteColumn"
  | "format";

export type Align = "left" | "center" | "right" | "none";

export type TableBlock = {
  fromLine: number; // 1-based，表头所在行
  toLine: number;
  from: number; // 表头行起点
  to: number; // 最后一行终点
  rows: string[][]; // 不含分隔行；每个格子是 Markdown 原文（已去掉两侧空格）
  aligns: Align[];
};

const SEP_CELL = /^\s*:?-+:?\s*$/;

export function isTableLine(text: string): boolean {
  return text.trimStart().startsWith("|");
}

/** 按未转义的 | 拆分单元格 */
export function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (ch === "\\" && t[i + 1] === "|") {
      cur += "\\|";
      i += 1;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

export function isSeparatorLine(text: string): boolean {
  if (!isTableLine(text)) return false;
  return splitRow(text).every((c) => SEP_CELL.test(c));
}

/**
 * 一行里每个格子「两根竖线之间」的范围（相对行首的偏移，含两侧空格）。
 * 没有结尾竖线时最后一格延伸到行尾。
 */
export function cellSpans(line: string): Array<[number, number]> {
  const pipes: number[] = [];
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "\\" && line[i + 1] === "|") {
      i += 1;
    } else if (line[i] === "|") {
      pipes.push(i);
    }
  }
  const spans: Array<[number, number]> = [];
  for (let k = 0; k < pipes.length; k += 1) {
    const start = pipes[k] + 1;
    const end = k + 1 < pipes.length ? pipes[k + 1] : line.length;
    if (k + 1 === pipes.length && line.slice(start).trim() === "") break;
    spans.push([start, end]);
  }
  return spans;
}

function parseAlign(cell: string): Align {
  const c = cell.trim();
  const left = c.startsWith(":");
  const right = c.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return "none";
}

/** 解析一段表格文本行（第一行表头、第二行分隔行）；不是表格时返回 null */
export function parseTableLines(
  lines: string[],
): { rows: string[][]; aligns: Align[] } | null {
  if (lines.length < 2 || !isTableLine(lines[0]) || !isSeparatorLine(lines[1])) {
    return null;
  }
  const sepCells = splitRow(lines[1]);
  const rows = [lines[0], ...lines.slice(2)].map(splitRow);
  const colCount = Math.max(sepCells.length, ...rows.map((r) => r.length));
  const aligns: Align[] = Array.from({ length: colCount }, (_, i) =>
    sepCells[i] ? parseAlign(sepCells[i]) : "none",
  );
  for (const r of rows) while (r.length < colCount) r.push("");
  return { rows, aligns };
}

/** 读取以 headerLine 为表头的表格（连续的 | 开头的行） */
export function readTableAt(state: EditorState, headerLine: number): TableBlock | null {
  const doc = state.doc;
  if (headerLine < 1 || headerLine >= doc.lines) return null;
  let to = headerLine;
  while (to < doc.lines && isTableLine(doc.line(to + 1).text)) to += 1;
  const lines: string[] = [];
  for (let n = headerLine; n <= to; n += 1) lines.push(doc.line(n).text);
  const parsed = parseTableLines(lines);
  if (!parsed) return null;
  return {
    fromLine: headerLine,
    toLine: to,
    from: doc.line(headerLine).from,
    to: doc.line(to).to,
    ...parsed,
  };
}

/** 中文等宽字符按 2 计宽，用于对齐 */
function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

function padCell(text: string, width: number, align: Align): string {
  const gap = Math.max(0, width - displayWidth(text));
  if (align === "right") return " ".repeat(gap) + text;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return " ".repeat(left) + text + " ".repeat(gap - left);
  }
  return text + " ".repeat(gap);
}

function sepCell(width: number, align: Align): string {
  const w = Math.max(3, width);
  if (align === "center") return `:${"-".repeat(w - 2)}:`;
  if (align === "right") return `${"-".repeat(w - 1)}:`;
  if (align === "left") return `:${"-".repeat(w - 1)}`;
  return "-".repeat(w);
}

/** 生成按中文宽度对齐的表格文本（源码在别的编辑器里打开也整齐） */
export function renderTable(rows: string[][], aligns: Align[]): string {
  const colCount = aligns.length;
  const widths = Array.from({ length: colCount }, (_, c) =>
    Math.max(3, ...rows.map((r) => displayWidth(r[c] ?? ""))),
  );
  const lines: string[] = [];
  const pushRow = (cells: string[], isSep: boolean) => {
    let text = "|";
    for (let c = 0; c < colCount; c += 1) {
      text += " ";
      text += isSep
        ? sepCell(widths[c], aligns[c])
        : padCell(cells[c] ?? "", widths[c], aligns[c]);
      text += " |";
    }
    lines.push(text);
  };
  rows.forEach((r, i) => {
    pushRow(r, false);
    if (i === 0) pushRow([], true);
  });
  return lines.join("\n");
}

/** 在光标处插入一个 3×3 表格的改动；返回改动与表格起点 */
export function insertTableChange(state: EditorState) {
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  const text = renderTable(
    [
      ["列1", "列2", "列3"],
      ["", "", ""],
      ["", "", ""],
    ],
    ["none", "none", "none"],
  );

  // 表格前后需要空行才能被识别为表格
  const atEmptyLine = line.text.trim() === "";
  const insertAt = atEmptyLine ? line.from : line.to;
  const prevBlank = atEmptyLine
    ? line.number === 1 || state.doc.line(line.number - 1).text.trim() === ""
    : false;
  const prefix = atEmptyLine ? (prevBlank ? "" : "\n") : "\n\n";
  const nextLineBlank =
    line.number >= state.doc.lines || state.doc.line(line.number + 1).text.trim() === "";
  const suffix = nextLineBlank ? "" : "\n";
  return {
    changes: { from: insertAt, to: atEmptyLine ? line.to : insertAt, insert: prefix + text + suffix },
    tableFrom: insertAt + prefix.length,
    tableTo: insertAt + prefix.length + text.length,
  };
}

export type TableOp =
  | { type: "insertRow"; at: number } // 新行出现在 rows[at]（at ≥ 1）
  | { type: "insertCol"; at: number }
  | { type: "deleteRow"; row: number }
  | { type: "deleteCol"; col: number }
  | { type: "align"; col: number; align: Align }
  | { type: "sort"; col: number; dir: 1 | -1 }
  | { type: "format" };

function sortKey(a: string, b: string): number {
  if (a === "" || b === "") return a === b ? 0 : a === "" ? 1 : -1;
  const na = Number(a.replace(/,/g, ""));
  const nb = Number(b.replace(/,/g, ""));
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a.localeCompare(b, "zh-Hans-CN", { numeric: true });
}

/** 对表格做行列操作，返回新的行与对齐；不可执行时返回 null */
export function applyTableOp(
  rows: string[][],
  aligns: Align[],
  op: TableOp,
): { rows: string[][]; aligns: Align[] } | null {
  const r = rows.map((x) => [...x]);
  const a = [...aligns];
  switch (op.type) {
    case "insertRow": {
      const at = Math.max(1, Math.min(op.at, r.length));
      r.splice(at, 0, a.map(() => ""));
      return { rows: r, aligns: a };
    }
    case "insertCol": {
      const at = Math.max(0, Math.min(op.at, a.length));
      for (const row of r) row.splice(at, 0, "");
      a.splice(at, 0, "none");
      return { rows: r, aligns: a };
    }
    case "deleteRow": {
      if (op.row < 1 || op.row >= r.length) return null; // 表头不能删
      r.splice(op.row, 1);
      return { rows: r, aligns: a };
    }
    case "deleteCol": {
      if (a.length <= 1 || op.col < 0 || op.col >= a.length) return null;
      for (const row of r) row.splice(op.col, 1);
      a.splice(op.col, 1);
      return { rows: r, aligns: a };
    }
    case "align": {
      if (op.col < 0 || op.col >= a.length) return null;
      a[op.col] = op.align;
      return { rows: r, aligns: a };
    }
    case "sort": {
      const [head, ...body] = r;
      body.sort((x, y) => {
        const k = sortKey(x[op.col] ?? "", y[op.col] ?? "");
        // 空格子总是排在最后，不随升降序翻转
        if ((x[op.col] ?? "") === "" || (y[op.col] ?? "") === "") return k;
        return k * op.dir;
      });
      return { rows: [head, ...body], aligns: a };
    }
    case "format":
      return { rows: r, aligns: a };
  }
}
