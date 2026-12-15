import { EditorSelection, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

/**
 * 轻量表格：正文中的表格仍是 Markdown 文本（| a | b |），
 * 这里负责插入、按中文宽度对齐、增删行列与 Tab 在格子间移动。
 */

export type TableCommand =
  | "insert"
  | "addRow"
  | "addColumn"
  | "deleteRow"
  | "deleteColumn"
  | "format";

type Align = "left" | "center" | "right" | "none";

type ParsedTable = {
  fromLine: number; // 1-based
  toLine: number;
  rows: string[][]; // 不含分隔行
  aligns: Align[];
  /** 光标所在行在 rows 中的下标；在分隔行上时为 0（表头） */
  cursorRow: number;
  cursorCol: number;
};

const SEP_CELL = /^\s*:?-+:?\s*$/;

function isTableLine(text: string): boolean {
  return text.trimStart().startsWith("|");
}

/** 按未转义的 | 拆分单元格 */
function splitRow(line: string): string[] {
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

function parseAlign(cell: string): Align {
  const c = cell.trim();
  const left = c.startsWith(":");
  const right = c.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return "none";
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

function columnAt(lineText: string, offsetInLine: number): number {
  const before = lineText.slice(0, offsetInLine);
  let pipes = 0;
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] === "\\" && before[i + 1] === "|") {
      i += 1;
    } else if (before[i] === "|") {
      pipes += 1;
    }
  }
  return Math.max(0, pipes - 1);
}

function findTable(state: EditorState, pos: number): ParsedTable | null {
  const doc = state.doc;
  const line = doc.lineAt(pos);
  if (!isTableLine(line.text)) return null;

  let from = line.number;
  while (from > 1 && isTableLine(doc.line(from - 1).text)) from -= 1;
  let to = line.number;
  while (to < doc.lines && isTableLine(doc.line(to + 1).text)) to += 1;
  if (to - from < 1) return null;

  const lines: string[] = [];
  for (let n = from; n <= to; n += 1) lines.push(doc.line(n).text);

  const sepCells = splitRow(lines[1]);
  if (!sepCells.every((c) => SEP_CELL.test(c))) return null;

  const rows = [lines[0], ...lines.slice(2)].map(splitRow);
  const colCount = Math.max(sepCells.length, ...rows.map((r) => r.length));
  const aligns: Align[] = Array.from({ length: colCount }, (_, i) =>
    sepCells[i] ? parseAlign(sepCells[i]) : "none",
  );
  for (const r of rows) while (r.length < colCount) r.push("");

  const lineIdx = line.number - from;
  const cursorRow = lineIdx <= 1 ? 0 : lineIdx - 1;
  const cursorCol = Math.min(colCount - 1, columnAt(line.text, pos - line.from));

  return { fromLine: from, toLine: to, rows, aligns, cursorRow, cursorCol };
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

/** 生成对齐后的表格文本，并返回每个格子内容起点（相对表格开头的偏移） */
function renderTable(rows: string[][], aligns: Align[]) {
  const colCount = aligns.length;
  const widths = Array.from({ length: colCount }, (_, c) =>
    Math.max(3, ...rows.map((r) => displayWidth(r[c] ?? ""))),
  );

  const lines: string[] = [];
  const cellStarts: number[][] = [];
  let offset = 0;

  const pushRow = (cells: string[], isSep: boolean) => {
    let text = "|";
    const starts: number[] = [];
    for (let c = 0; c < colCount; c += 1) {
      text += " ";
      starts.push(offset + text.length);
      text += isSep
        ? sepCell(widths[c], aligns[c])
        : padCell(cells[c] ?? "", widths[c], aligns[c]);
      text += " |";
    }
    lines.push(text);
    if (!isSep) cellStarts.push(starts);
    offset += text.length + 1;
  };

  rows.forEach((r, i) => {
    pushRow(r, false);
    if (i === 0) pushRow([], true);
  });

  return { text: lines.join("\n"), cellStarts };
}

function replaceTable(
  view: EditorView,
  table: ParsedTable,
  rows: string[][],
  aligns: Align[],
  target: { row: number; col: number; selectCell?: boolean },
) {
  const doc = view.state.doc;
  const from = doc.line(table.fromLine).from;
  const to = doc.line(table.toLine).to;
  const { text, cellStarts } = renderTable(rows, aligns);
  const row = Math.max(0, Math.min(target.row, rows.length - 1));
  const col = Math.max(0, Math.min(target.col, aligns.length - 1));
  const anchor = from + cellStarts[row][col];
  const cellText = rows[row][col] ?? "";
  view.dispatch({
    changes: { from, to, insert: text },
    selection:
      target.selectCell && cellText
        ? EditorSelection.range(anchor, anchor + cellText.length)
        : EditorSelection.cursor(anchor + cellText.length),
    scrollIntoView: true,
    userEvent: "input",
  });
}

function insertTable(view: EditorView) {
  const { state } = view;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.head);
  const rows = [
    ["列1", "列2", "列3"],
    ["", "", ""],
    ["", "", ""],
  ];
  const aligns: Align[] = ["none", "none", "none"];
  const { text, cellStarts } = renderTable(rows, aligns);

  // 表格前后需要空行才能被识别为表格
  const atEmptyLine = line.text.trim() === "";
  const insertAt = atEmptyLine ? line.from : line.to;
  const prevBlank =
    atEmptyLine
      ? line.number === 1 || state.doc.line(line.number - 1).text.trim() === ""
      : false;
  const prefix = atEmptyLine ? (prevBlank ? "" : "\n") : "\n\n";
  const nextLineBlank =
    line.number >= state.doc.lines ||
    state.doc.line(line.number + 1).text.trim() === "";
  const suffix = nextLineBlank ? "" : "\n";
  const insert = prefix + text + suffix;
  const anchor = insertAt + prefix.length + cellStarts[0][0];

  view.dispatch({
    changes: { from: insertAt, to: atEmptyLine ? line.to : insertAt, insert },
    selection: EditorSelection.range(anchor, anchor + rows[0][0].length),
    scrollIntoView: true,
    userEvent: "input",
  });
}

/** 执行表格命令；不在表格中时（插入除外）返回 false */
export function runTableCommand(view: EditorView, cmd: TableCommand): boolean {
  if (cmd === "insert") {
    if (findTable(view.state, view.state.selection.main.head)) return false;
    insertTable(view);
    return true;
  }

  const table = findTable(view.state, view.state.selection.main.head);
  if (!table) return false;
  const rows = table.rows.map((r) => [...r]);
  const aligns = [...table.aligns];
  const { cursorRow: r, cursorCol: c } = table;

  switch (cmd) {
    case "addRow": {
      rows.splice(r + 1, 0, aligns.map(() => ""));
      replaceTable(view, table, rows, aligns, { row: r + 1, col: c });
      return true;
    }
    case "addColumn": {
      for (const row of rows) row.splice(c + 1, 0, "");
      aligns.splice(c + 1, 0, "none");
      replaceTable(view, table, rows, aligns, { row: r, col: c + 1 });
      return true;
    }
    case "deleteRow": {
      if (r === 0 || rows.length <= 2) return true; // 表头与最后一行内容保留
      rows.splice(r, 1);
      replaceTable(view, table, rows, aligns, { row: r - 1, col: c });
      return true;
    }
    case "deleteColumn": {
      if (aligns.length <= 1) return true;
      for (const row of rows) row.splice(c, 1);
      aligns.splice(c, 1);
      replaceTable(view, table, rows, aligns, { row: r, col: Math.max(0, c - 1) });
      return true;
    }
    case "format": {
      replaceTable(view, table, rows, aligns, { row: r, col: c });
      return true;
    }
  }
  return false;
}

/** Tab / Shift-Tab：在格子间移动（顺便对齐）；最后一格按 Tab 自动加一行 */
export function moveTableCell(view: EditorView, dir: 1 | -1): boolean {
  const table = findTable(view.state, view.state.selection.main.head);
  if (!table) return false;
  const rows = table.rows.map((r) => [...r]);
  const cols = table.aligns.length;
  let row = table.cursorRow;
  let col = table.cursorCol + dir;

  if (col >= cols) {
    col = 0;
    row += 1;
    if (row >= rows.length) rows.push(table.aligns.map(() => ""));
  } else if (col < 0) {
    if (row === 0) {
      col = 0;
    } else {
      row -= 1;
      col = cols - 1;
    }
  }

  replaceTable(view, table, rows, table.aligns, { row, col, selectCell: true });
  return true;
}
