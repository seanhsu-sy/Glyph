import { syntaxTree } from "@codemirror/language";
import {
  Annotation,
  EditorSelection,
  Prec,
  StateField,
  Transaction,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  keymap,
  type DecorationSet,
} from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";

import {
  applyTableOp,
  cellSpans,
  insertTableChange,
  isSeparatorLine,
  isTableLine,
  readTableAt,
  renderTable,
  splitRow,
  type Align,
  type TableBlock,
  type TableCommand,
  type TableOp,
} from "./markdownTable";

/**
 * 编辑器里的表格（参照 Obsidian 的实时预览）：
 * Markdown 表格整体替换成一个可直接编辑的表格控件，正文仍保存为 Markdown 文本。
 * - 点击格子直接编辑；Tab / Shift+Tab / Enter / 方向键在格子间移动
 * - 鼠标移到表格右侧、下方出现「+」，添加列 / 行
 * - 右键格子：插入/删除行列、对齐、排序、删除表格
 * 每次在格子里输入只替换该格子对应的那一小段原文，撤销记录与批注、伏笔位置随之平移。
 */

/** 表格控件自己发出的修改（不触发「光标落进表格就聚焦格子」） */
const tableEdit = Annotation.define<boolean>();

// ---------- 查找文档中的表格 ----------

function inCodeBlock(state: EditorState, pos: number): boolean {
  for (let node: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null =
    syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (node.name === "FencedCode" || node.name === "CodeBlock") return true;
  }
  return false;
}

/** 扫描 [fromLine, toLine] 内的表格；fromLine 必须是一段「| 开头的行」的起点（或非表格行） */
function scanTables(state: EditorState, fromLine: number, toLine: number) {
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  let n = fromLine;
  while (n <= toLine) {
    const line = doc.line(n);
    if (!isTableLine(line.text)) {
      n += 1;
      continue;
    }
    let end = n;
    while (end < doc.lines && isTableLine(doc.line(end + 1).text)) end += 1;
    if (end > n && isSeparatorLine(doc.line(n + 1).text) && !inCodeBlock(state, line.from)) {
      const to = doc.line(end).to;
      const source = doc.sliceString(line.from, to);
      out.push(
        Decoration.replace({ widget: new TableWidget(source), block: true }).range(
          line.from,
          to,
        ),
      );
    }
    n = end + 1;
  }
  return out;
}

function buildAll(state: EditorState): DecorationSet {
  return Decoration.set(scanTables(state, 1, state.doc.lines));
}

const tableField = StateField.define<DecorationSet>({
  create: buildAll,
  update(deco, tr) {
    if (!tr.docChanged) return deco;
    const doc = tr.state.doc;
    // 改动行范围（新文档），各自扩展到所在的整段「| 开头的行」
    const regions: Array<[number, number]> = [];
    let touched = 0;
    tr.changes.iterChangedRanges((_fa, _ta, fromB, toB) => {
      let a = doc.lineAt(fromB).number;
      let b = doc.lineAt(toB).number;
      touched += b - a + 1;
      while (a > 1 && isTableLine(doc.line(a - 1).text)) a -= 1;
      while (b < doc.lines && isTableLine(doc.line(b + 1).text)) b += 1;
      regions.push([a, b]);
    });
    // 大段替换（粘贴整章、切换外部内容）直接全文重扫
    if (touched > 5000) return buildAll(tr.state);
    deco = deco.map(tr.changes);
    regions.sort((x, y) => x[0] - y[0]);
    let lastEnd = 0;
    for (const [a0, b] of regions) {
      const a = Math.max(a0, lastEnd + 1);
      if (a > b) continue;
      lastEnd = b;
      const from = doc.line(a).from;
      const to = doc.line(b).to;
      deco = deco.update({
        filterFrom: from,
        filterTo: to,
        filter: () => false,
        add: scanTables(tr.state, a, b),
        sort: true,
      });
    }
    return deco;
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    EditorView.atomicRanges.of((view) => view.state.field(f)),
  ],
});

/** 找到 pos 所在（或紧邻）的表格范围 */
function tableRangeAt(
  state: EditorState,
  pos: number,
  inclusive = true,
): { from: number; to: number } | null {
  let found: { from: number; to: number } | null = null;
  state.field(tableField).between(pos, pos, (from, to) => {
    if (inclusive ? from <= pos && pos <= to : from < pos && pos < to) {
      found = { from, to };
      return false;
    }
    return undefined;
  });
  return found;
}

// ---------- 格子文字：Markdown 原文 ↔ 编辑文字 ↔ 显示 ----------

const BR_RE = /<br\s*\/?>/gi;

/** 格子原文 → 编辑时看到的文字（\| 显示为 |，<br> 显示为换行） */
function rawToEdit(raw: string): string {
  return raw.replace(/\\\|/g, "|").replace(BR_RE, "\n");
}

/** 编辑文字 → 写回表格的原文 */
function editToRaw(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/\\\|/g, "|")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, "<br>")
    .trim();
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 只渲染少量行内格式（粗体、斜体、删除线、行内代码、换行）；没有格式时返回 null */
function renderInline(raw: string): string | null {
  if (!/[*_~`]|<br/i.test(raw)) return null;
  const codes: string[] = [];
  let s = escapeHtml(raw.replace(/\\\|/g, "|"));
  s = s.replace(/`([^`]+)`/g, (_m, c: string) => {
    codes.push(`<code>${c}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = s
    .replace(/&lt;br\s*\/?&gt;/gi, "<br>")
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([\s\S]*?\S)__/g, "<strong>$1</strong>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
    .replace(/\*(?=\S)([^*]*?\S)\*/g, "<em>$1</em>")
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)]);
  return s;
}

// ---------- 控件 ----------

type Ctx = {
  view: EditorView;
  widget: TableWidget;
  composing: boolean;
};

const CTX = new WeakMap<HTMLElement, Ctx>();
const RAW = new WeakMap<HTMLElement, string>();

/** 每个编辑器最近一次聚焦的格子（工具栏「表格」菜单据此操作） */
const lastCell = new WeakMap<EditorView, HTMLElement>();

class TableWidget extends WidgetType {
  readonly rows: string[][];
  readonly aligns: Align[];

  constructor(readonly source: string) {
    super();
    const parsed = parseSource(source);
    this.rows = parsed.rows;
    this.aligns = parsed.aligns;
  }

  eq(other: TableWidget) {
    return other.source === this.source;
  }

  get estimatedHeight() {
    return this.rows.length * 34 + 34;
  }

  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-md-table";
    const scroll = document.createElement("div");
    scroll.className = "cm-md-table-scroll";
    scroll.appendChild(document.createElement("table"));
    const addCol = document.createElement("button");
    addCol.type = "button";
    addCol.className = "cm-md-table-add cm-md-table-add-col";
    addCol.title = "添加一列";
    addCol.textContent = "+";
    const addRow = document.createElement("button");
    addRow.type = "button";
    addRow.className = "cm-md-table-add cm-md-table-add-row";
    addRow.title = "添加一行";
    addRow.textContent = "+";
    dom.append(scroll, addCol, addRow);
    CTX.set(dom, { view, widget: this, composing: false });
    attachHandlers(dom);
    renderInto(dom, this);
    return dom;
  }

  updateDOM(dom: HTMLElement, view: EditorView) {
    const ctx = CTX.get(dom);
    if (!ctx) return false;
    ctx.view = view;
    ctx.widget = this;
    renderInto(dom, this);
    return true;
  }

  ignoreEvent() {
    return true;
  }
}

function parseSource(source: string): { rows: string[][]; aligns: Align[] } {
  const lines = source.split("\n");
  const sepCells = splitRow(lines[1] ?? "");
  const rows = [lines[0] ?? "", ...lines.slice(2)].map(splitRow);
  const colCount = Math.max(1, sepCells.length, ...rows.map((r) => r.length));
  const aligns: Align[] = Array.from({ length: colCount }, (_, i) => {
    const c = (sepCells[i] ?? "").trim();
    const l = c.startsWith(":");
    const r = c.endsWith(":");
    return l && r ? "center" : r ? "right" : l ? "left" : "none";
  });
  for (const r of rows) while (r.length < colCount) r.push("");
  return { rows, aligns };
}

function cellsOf(dom: HTMLElement): HTMLElement[][] {
  const table = dom.querySelector("table")!;
  return Array.from(table.rows).map((tr) =>
    Array.from(tr.cells).map((td) => td.firstElementChild as HTMLElement),
  );
}

function cellPos(cell: HTMLElement): { row: number; col: number } {
  return { row: Number(cell.dataset.row), col: Number(cell.dataset.col) };
}

function isEditing(cell: HTMLElement): boolean {
  return cell.ownerDocument.activeElement === cell;
}

function showCell(cell: HTMLElement, raw: string, editing: boolean) {
  RAW.set(cell, raw);
  const html = editing ? null : renderInline(raw);
  if (html === null) {
    const text = rawToEdit(raw);
    if (cell.textContent !== text || cell.childElementCount > 0) cell.textContent = text;
  } else {
    cell.innerHTML = html;
  }
}

function makeEditable(cell: HTMLElement) {
  try {
    cell.contentEditable = "plaintext-only";
  } catch {
    cell.contentEditable = "true";
  }
  if (cell.contentEditable !== "plaintext-only") cell.contentEditable = "true";
}

function renderInto(dom: HTMLElement, widget: TableWidget) {
  const table = dom.querySelector("table")!;
  const ctx = CTX.get(dom)!;
  const { rows, aligns } = widget;
  const cols = aligns.length;
  const existing = cellsOf(dom);
  const sameShape =
    existing.length === rows.length && existing.every((r) => r.length === cols);
  const active = dom.ownerDocument.activeElement as HTMLElement | null;
  const focused = active && dom.contains(active) && active.classList.contains("cm-md-cell")
    ? cellPos(active)
    : null;

  if (sameShape) {
    rows.forEach((row, r) =>
      row.forEach((raw, c) => {
        const cell = existing[r][c];
        cell.parentElement!.style.textAlign = aligns[c] === "none" ? "" : aligns[c];
        if (isEditing(cell)) {
          // 正在编辑的格子：输入法组字中、或内容与原文一致时不动它（否则会打断输入、光标跳走）
          if (ctx.composing) return;
          if (editToRaw(cell.innerText) === raw.trim()) {
            RAW.set(cell, raw);
            return;
          }
          showCell(cell, raw, true);
          placeCaret(cell, "end");
          return;
        }
        if (RAW.get(cell) !== raw) showCell(cell, raw, false);
      }),
    );
    return;
  }

  // 行列数变了：重建
  table.textContent = "";
  const thead = table.createTHead();
  const tbody = table.createTBody();
  rows.forEach((row, r) => {
    const tr = (r === 0 ? thead : tbody).insertRow();
    row.forEach((raw, c) => {
      const td = document.createElement(r === 0 ? "th" : "td");
      if (aligns[c] !== "none") td.style.textAlign = aligns[c];
      const cell = document.createElement("div");
      cell.className = "cm-md-cell";
      cell.dataset.row = String(r);
      cell.dataset.col = String(c);
      cell.spellcheck = false;
      makeEditable(cell);
      showCell(cell, raw, false);
      td.appendChild(cell);
      tr.appendChild(td);
    });
  });
  if (focused) {
    const r = Math.min(focused.row, rows.length - 1);
    const c = Math.min(focused.col, cols - 1);
    focusCell(dom, r, c, "end");
  }
}

// ---------- 光标 ----------

function placeCaret(cell: HTMLElement, mode: "start" | "end" | "all") {
  const sel = cell.ownerDocument.getSelection();
  if (!sel) return;
  const range = cell.ownerDocument.createRange();
  range.selectNodeContents(cell);
  if (mode !== "all") range.collapse(mode === "start");
  sel.removeAllRanges();
  sel.addRange(range);
}

function focusCell(dom: HTMLElement, row: number, col: number, mode: "start" | "end" | "all") {
  const cell = cellsOf(dom)[row]?.[col];
  if (!cell) return;
  if (!isEditing(cell)) cell.focus({ preventScroll: true });
  placeCaret(cell, mode);
  cell.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function caretInfo(cell: HTMLElement) {
  const sel = cell.ownerDocument.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!cell.contains(range.startContainer)) return null;
  const pre = cell.ownerDocument.createRange();
  pre.selectNodeContents(cell);
  pre.setEnd(range.startContainer, range.startOffset);
  const start = pre.toString().length;
  pre.setEnd(range.endContainer, range.endOffset);
  const end = pre.toString().length;
  const total = (cell.textContent ?? "").length;

  // 多行格子：光标在第一/最后一个视觉行时，上下键才离开格子
  let firstLine = true;
  let lastLine = true;
  const caret = range.cloneRange();
  caret.collapse(true);
  const rect = caret.getClientRects()[0];
  if (rect) {
    const box = cell.getBoundingClientRect();
    const style = getComputedStyle(cell);
    const lh = parseFloat(style.lineHeight) || rect.height || 20;
    const padTop = parseFloat(style.paddingTop) || 0;
    const padBottom = parseFloat(style.paddingBottom) || 0;
    firstLine = rect.top - (box.top + padTop) < lh * 0.7;
    lastLine = box.bottom - padBottom - rect.bottom < lh * 0.7;
  }
  return { start, end, total, collapsed: range.collapsed, firstLine, lastLine };
}

// ---------- 写回文档 ----------

function locate(dom: HTMLElement): { view: EditorView; table: TableBlock } | null {
  const ctx = CTX.get(dom);
  if (!ctx || !dom.isConnected) return null;
  const { view } = ctx;
  let pos: number;
  try {
    pos = view.posAtDOM(dom);
  } catch {
    return null;
  }
  const table = readTableAt(view.state, view.state.doc.lineAt(pos).number);
  return table ? { view, table } : null;
}

/** 把一个格子的内容写回 Markdown（只替换这一格的原文） */
function commitCell(dom: HTMLElement, cell: HTMLElement) {
  const ctx = CTX.get(dom);
  if (!ctx || ctx.composing) return;
  const found = locate(dom);
  if (!found) return;
  const { view, table } = found;
  const { row, col } = cellPos(cell);
  const raw = editToRaw(cell.innerText);
  if ((table.rows[row]?.[col] ?? "").trim() === raw) return;
  RAW.set(cell, raw);

  const lineNo = table.fromLine + (row === 0 ? 0 : row + 1);
  if (lineNo > table.toLine) return;
  const line = view.state.doc.line(lineNo);
  const spans = cellSpans(line.text);
  let change: { from: number; to: number; insert: string };
  if (col < spans.length && line.text.trimStart().startsWith("|")) {
    const [s, e] = spans[col];
    change = { from: line.from + s, to: line.from + e, insert: ` ${raw} ` };
  } else {
    const cells = splitRow(line.text);
    while (cells.length <= col) cells.push("");
    cells[col] = raw;
    change = { from: line.from, to: line.to, insert: `| ${cells.join(" | ")} |` };
  }
  view.dispatch({
    changes: change,
    annotations: [tableEdit.of(true), Transaction.userEvent.of("input.type")],
  });
}

/** 找到 from 处表格当前的控件 DOM */
function widgetDomAt(view: EditorView, from: number): HTMLElement | null {
  for (const el of Array.from(view.contentDOM.querySelectorAll<HTMLElement>(".cm-md-table"))) {
    try {
      if (view.posAtDOM(el) === from) return el;
    } catch {
      /* 已脱离文档 */
    }
  }
  return null;
}

/** 行列操作：整表重写（按中文宽度对齐），然后聚焦目标格子 */
function runOp(
  dom: HTMLElement,
  op: TableOp,
  target?: { row: number; col: number; mode?: "start" | "end" | "all" },
): boolean {
  const found = locate(dom);
  if (!found) return false;
  const { view, table } = found;
  const next = applyTableOp(table.rows, table.aligns, op);
  if (!next) return false;
  view.dispatch({
    changes: { from: table.from, to: table.to, insert: renderTable(next.rows, next.aligns) },
    annotations: [tableEdit.of(true), Transaction.userEvent.of("input")],
  });
  if (target) {
    const el = widgetDomAt(view, table.from);
    if (el) {
      focusCell(
        el,
        Math.max(0, Math.min(target.row, next.rows.length - 1)),
        Math.max(0, Math.min(target.col, next.aligns.length - 1)),
        target.mode ?? "end",
      );
    }
  }
  return true;
}

function deleteTable(dom: HTMLElement) {
  const found = locate(dom);
  if (!found) return;
  const { view, table } = found;
  const doc = view.state.doc;
  // 连同后面一个换行一起删，避免留下空行
  const to = table.to < doc.length ? table.to + 1 : table.to;
  view.dispatch({
    changes: { from: table.from, to },
    selection: EditorSelection.cursor(table.from),
    annotations: [tableEdit.of(true), Transaction.userEvent.of("delete")],
    scrollIntoView: true,
  });
  view.focus();
}

/** 光标移出表格：before = 表格上一行末尾；after = 表格下一行开头（没有就补一行） */
function exitTable(dom: HTMLElement, where: "before" | "after") {
  const found = locate(dom);
  if (!found) return;
  const { view, table } = found;
  const doc = view.state.doc;
  if (where === "before") {
    if (table.from === 0) return;
    view.focus();
    view.dispatch({
      selection: EditorSelection.cursor(table.from - 1),
      annotations: tableEdit.of(true),
      scrollIntoView: true,
    });
    return;
  }
  view.focus();
  if (table.to >= doc.length) {
    view.dispatch({
      changes: { from: table.to, insert: "\n" },
      selection: EditorSelection.cursor(table.to + 1),
      annotations: tableEdit.of(true),
      scrollIntoView: true,
    });
  } else {
    view.dispatch({
      selection: EditorSelection.cursor(table.to + 1),
      annotations: tableEdit.of(true),
      scrollIntoView: true,
    });
  }
}

// ---------- 事件 ----------

function attachHandlers(dom: HTMLElement) {
  const cellOf = (t: EventTarget | null) =>
    t instanceof HTMLElement ? (t.closest(".cm-md-cell") as HTMLElement | null) : null;

  dom.addEventListener("focusin", (e) => {
    const cell = cellOf(e.target);
    if (!cell) return;
    const ctx = CTX.get(dom)!;
    lastCell.set(ctx.view, cell);
    // 有格式的格子编辑时显示原文（**粗体** 等）
    const raw = RAW.get(cell) ?? "";
    if (renderInline(raw) !== null) {
      showCell(cell, raw, true);
      placeCaret(cell, "end");
    }
    cell.parentElement?.classList.add("cm-md-cell-active");
    ctx.view.requestMeasure();
  });

  dom.addEventListener("focusout", (e) => {
    const cell = cellOf(e.target);
    if (!cell) return;
    const ctx = CTX.get(dom)!;
    ctx.composing = false;
    commitCell(dom, cell);
    cell.parentElement?.classList.remove("cm-md-cell-active");
    showCell(cell, RAW.get(cell) ?? "", false);
    ctx.view.requestMeasure();
  });

  dom.addEventListener("compositionstart", () => {
    CTX.get(dom)!.composing = true;
  });
  dom.addEventListener("compositionend", (e) => {
    CTX.get(dom)!.composing = false;
    const cell = cellOf(e.target);
    if (cell) commitCell(dom, cell);
  });

  dom.addEventListener("input", (e) => {
    const cell = cellOf(e.target);
    if (!cell || (e as InputEvent).isComposing) return;
    commitCell(dom, cell);
  });

  // 粘贴只取纯文本
  dom.addEventListener("paste", (e) => {
    const cell = cellOf(e.target);
    if (!cell) return;
    const text = e.clipboardData?.getData("text/plain");
    if (text == null) return;
    e.preventDefault();
    document.execCommand("insertText", false, text.replace(/\r\n?/g, "\n"));
  });

  dom.addEventListener("keydown", (e) => onCellKey(dom, e));

  dom.addEventListener("contextmenu", (e) => {
    const cell = cellOf(e.target);
    if (!cell) return;
    e.preventDefault();
    if (!isEditing(cell)) cell.focus({ preventScroll: true });
    openMenu(dom, cell, e.clientX, e.clientY);
  });

  // 「+」按钮：按下时不抢走焦点
  for (const btn of Array.from(dom.querySelectorAll<HTMLButtonElement>(".cm-md-table-add"))) {
    btn.addEventListener("mousedown", (e) => e.preventDefault());
  }
  dom.querySelector(".cm-md-table-add-col")!.addEventListener("click", () => {
    const cols = CTX.get(dom)!.widget.aligns.length;
    runOp(dom, { type: "insertCol", at: cols }, { row: 0, col: cols, mode: "start" });
  });
  dom.querySelector(".cm-md-table-add-row")!.addEventListener("click", () => {
    const rows = CTX.get(dom)!.widget.rows.length;
    runOp(dom, { type: "insertRow", at: rows }, { row: rows, col: 0, mode: "start" });
  });
}

function onCellKey(dom: HTMLElement, e: KeyboardEvent) {
  const target = e.target as HTMLElement;
  if (!target.classList?.contains("cm-md-cell")) return;
  if (e.isComposing || e.keyCode === 229) return;
  const ctx = CTX.get(dom)!;
  const { view } = ctx;
  const mod = e.metaKey || e.ctrlKey;
  const { row, col } = cellPos(target);
  const rows = ctx.widget.rows.length;
  const cols = ctx.widget.aligns.length;
  const stop = () => {
    e.preventDefault();
    e.stopPropagation();
  };

  // 撤销 / 重做交给编辑器（格子内容随文档刷新）
  if (mod && !e.altKey && e.key.toLowerCase() === "z") {
    stop();
    commitCell(dom, target);
    if (e.shiftKey) redo(view);
    else undo(view);
    return;
  }
  if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "y") {
    stop();
    commitCell(dom, target);
    redo(view);
    return;
  }
  if (mod || e.altKey) return;

  switch (e.key) {
    case "Tab": {
      stop();
      commitCell(dom, target);
      if (e.shiftKey) {
        if (col > 0) focusCell(dom, row, col - 1, "all");
        else if (row > 0) focusCell(dom, row - 1, cols - 1, "all");
        return;
      }
      if (col < cols - 1) focusCell(dom, row, col + 1, "all");
      else if (row < rows - 1) focusCell(dom, row + 1, 0, "all");
      else runOp(dom, { type: "insertRow", at: rows }, { row: rows, col: 0, mode: "start" });
      return;
    }
    case "Enter": {
      stop();
      if (e.shiftKey) {
        // 格子内换行（存为 <br>）
        document.execCommand("insertText", false, "\n");
        return;
      }
      commitCell(dom, target);
      if (row < rows - 1) focusCell(dom, row + 1, col, "end");
      else runOp(dom, { type: "insertRow", at: rows }, { row: rows, col, mode: "start" });
      return;
    }
    case "Escape": {
      stop();
      commitCell(dom, target);
      exitTable(dom, "after");
      return;
    }
    case "ArrowUp":
    case "ArrowDown": {
      if (e.shiftKey) return;
      const info = caretInfo(target);
      if (!info) return;
      const up = e.key === "ArrowUp";
      if (up ? !info.firstLine : !info.lastLine) return;
      stop();
      commitCell(dom, target);
      if (up) {
        if (row > 0) focusCell(dom, row - 1, col, "end");
        else exitTable(dom, "before");
      } else if (row < rows - 1) {
        focusCell(dom, row + 1, col, "end");
      } else {
        exitTable(dom, "after");
      }
      return;
    }
    case "ArrowLeft":
    case "ArrowRight": {
      if (e.shiftKey) return;
      const info = caretInfo(target);
      if (!info || !info.collapsed) return;
      const left = e.key === "ArrowLeft";
      if (left ? info.start > 0 : info.end < info.total) return;
      stop();
      commitCell(dom, target);
      if (left) {
        if (col > 0) focusCell(dom, row, col - 1, "end");
        else if (row > 0) focusCell(dom, row - 1, cols - 1, "end");
        else exitTable(dom, "before");
      } else if (col < cols - 1) {
        focusCell(dom, row, col + 1, "start");
      } else if (row < rows - 1) {
        focusCell(dom, row + 1, 0, "start");
      } else {
        exitTable(dom, "after");
      }
      return;
    }
  }
}

// ---------- 右键菜单 ----------

let closeOpenMenu: (() => void) | null = null;

type MenuItem =
  | { label: string; run: () => void; disabled?: boolean; danger?: boolean }
  | "sep";

function openMenu(dom: HTMLElement, cell: HTMLElement, x: number, y: number) {
  closeOpenMenu?.();
  const ctx = CTX.get(dom)!;
  const { row, col } = cellPos(cell);
  const rows = ctx.widget.rows.length;
  const cols = ctx.widget.aligns.length;
  const align = ctx.widget.aligns[col];
  const go = (op: TableOp, target: { row: number; col: number }) => () => {
    commitCell(dom, cell);
    runOp(dom, op, target);
  };

  const items: MenuItem[] = [
    { label: "在上方插入行", run: go({ type: "insertRow", at: row }, { row, col }), disabled: row === 0 },
    { label: "在下方插入行", run: go({ type: "insertRow", at: row + 1 }, { row: row + 1, col }) },
    { label: "在左侧插入列", run: go({ type: "insertCol", at: col }, { row, col }) },
    { label: "在右侧插入列", run: go({ type: "insertCol", at: col + 1 }, { row, col: col + 1 }) },
    "sep",
    {
      label: "删除行",
      run: go({ type: "deleteRow", row }, { row: Math.min(row, rows - 2), col }),
      disabled: row === 0,
      danger: true,
    },
    {
      label: "删除列",
      run: go({ type: "deleteCol", col }, { row, col: Math.max(0, col - 1) }),
      disabled: cols <= 1,
      danger: true,
    },
    "sep",
    { label: `${align === "left" ? "✓ " : ""}左对齐`, run: go({ type: "align", col, align: "left" }, { row, col }) },
    { label: `${align === "center" ? "✓ " : ""}居中`, run: go({ type: "align", col, align: "center" }, { row, col }) },
    { label: `${align === "right" ? "✓ " : ""}右对齐`, run: go({ type: "align", col, align: "right" }, { row, col }) },
    "sep",
    { label: "按此列升序排序", run: go({ type: "sort", col, dir: 1 }, { row, col }), disabled: rows <= 2 },
    { label: "按此列降序排序", run: go({ type: "sort", col, dir: -1 }, { row, col }), disabled: rows <= 2 },
    "sep",
    { label: "删除表格", run: () => deleteTable(dom), danger: true },
  ];

  const menu = document.createElement("div");
  menu.className = "glyph-table-menu";
  menu.setAttribute("role", "menu");
  for (const item of items) {
    if (item === "sep") {
      const hr = document.createElement("div");
      hr.className = "glyph-table-menu-sep";
      menu.appendChild(hr);
      continue;
    }
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.textContent = item.label;
    b.disabled = !!item.disabled;
    if (item.danger) b.classList.add("danger");
    b.addEventListener("mousedown", (ev) => ev.preventDefault());
    b.addEventListener("click", () => {
      close();
      item.run();
    });
    menu.appendChild(b);
  }
  document.body.appendChild(menu);

  // 放在鼠标处，超出窗口时向内收
  const rect = menu.getBoundingClientRect();
  const left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  const onDown = (ev: Event) => {
    if (!menu.contains(ev.target as Node)) close();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      close();
    }
  };
  const close = () => {
    menu.remove();
    window.removeEventListener("mousedown", onDown, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("blur", close);
    window.removeEventListener("resize", close);
    ctx.view.scrollDOM.removeEventListener("scroll", close);
    if (closeOpenMenu === close) closeOpenMenu = null;
  };
  window.addEventListener("mousedown", onDown, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("blur", close);
  window.addEventListener("resize", close);
  ctx.view.scrollDOM.addEventListener("scroll", close, { passive: true });
  closeOpenMenu = close;
}

// ---------- 从正文进入表格 ----------

function focusTableAt(view: EditorView, from: number, which: "first" | "last"): boolean {
  const dom = widgetDomAt(view, from);
  if (!dom) return false;
  const ctx = CTX.get(dom)!;
  const rows = ctx.widget.rows.length;
  if (which === "first") focusCell(dom, 0, 0, "start");
  else focusCell(dom, rows - 1, 0, "end");
  return true;
}

/** 方向键 / 退格碰到表格时进入格子，而不是跳过或改坏表格原文 */
// 优先于默认快捷键（basicSetup 里的方向键、退格）
const enterTableKeymap = Prec.high(keymap.of([
  {
    key: "ArrowDown",
    run: (view) => {
      const sel = view.state.selection.main;
      if (!sel.empty) return false;
      const next = view.moveVertically(sel, true);
      const t = tableRangeAt(view.state, next.head) ??
        (next.head > sel.head ? tableRangeAt(view.state, sel.head + 1) : null);
      if (!t || t.from <= sel.head) return false;
      return focusTableAt(view, t.from, "first");
    },
  },
  {
    key: "ArrowUp",
    run: (view) => {
      const sel = view.state.selection.main;
      if (!sel.empty) return false;
      const next = view.moveVertically(sel, false);
      const t = tableRangeAt(view.state, next.head) ??
        (sel.head > 0 ? tableRangeAt(view.state, sel.head - 1) : null);
      if (!t || t.to >= sel.head) return false;
      return focusTableAt(view, t.from, "last");
    },
  },
  {
    key: "ArrowRight",
    run: (view) => {
      const sel = view.state.selection.main;
      if (!sel.empty) return false;
      const t = tableRangeAt(view.state, sel.head + 1);
      if (!t || t.from !== sel.head + 1) return false;
      return focusTableAt(view, t.from, "first");
    },
  },
  {
    key: "ArrowLeft",
    run: (view) => {
      const sel = view.state.selection.main;
      if (!sel.empty || sel.head === 0) return false;
      const t = tableRangeAt(view.state, sel.head - 1);
      if (!t || t.to !== sel.head - 1) return false;
      return focusTableAt(view, t.from, "last");
    },
  },
  {
    // 表格下一行的行首按退格：非空行会把文字拼进表格最后一行，改为进入表格
    key: "Backspace",
    run: (view) => {
      const sel = view.state.selection.main;
      if (!sel.empty || sel.head === 0) return false;
      const line = view.state.doc.lineAt(sel.head);
      if (sel.head !== line.from || line.text.trim() === "") return false;
      const t = tableRangeAt(view.state, sel.head - 1);
      if (!t || t.to !== sel.head - 1) return false;
      return focusTableAt(view, t.from, "last");
    },
  },
  {
    // 表格上一行的行尾按 Delete：非空行会把表头拼进这一行，直接忽略
    key: "Delete",
    run: (view) => {
      const sel = view.state.selection.main;
      if (!sel.empty) return false;
      const line = view.state.doc.lineAt(sel.head);
      if (sel.head !== line.to || line.text.trim() === "") return false;
      const t = tableRangeAt(view.state, sel.head + 1);
      return !!t && t.from === sel.head + 1;
    },
  },
]));

/**
 * 编辑器光标被放进表格原文里时（全书搜索跳转、点击表格边缘等）：
 * 落在表格内部 → 聚焦对应格子；落在表格首尾边界 → 移到表格外，避免直接输入改坏表格。
 */
const selectionGuard = EditorView.updateListener.of((update) => {
  if (!update.selectionSet) return;
  if (update.transactions.some((tr) => tr.annotation(tableEdit))) return;
  const { state, view } = update;
  const sel = state.selection.main;
  if (!sel.empty) return;
  const t = tableRangeAt(state, sel.head);
  if (!t) return;
  if (sel.head === t.from || sel.head === t.to) {
    const pos = sel.head === t.to ? t.to + 1 : t.from - 1;
    if (pos < 0 || pos > state.doc.length) return;
    queueMicrotask(() => {
      if (view.state.selection.main.head !== sel.head) return;
      view.dispatch({ selection: EditorSelection.cursor(pos), annotations: tableEdit.of(true) });
    });
    return;
  }
  // 内部：换算出行列后聚焦格子
  const line = state.doc.lineAt(sel.head);
  const table = readTableAt(state, state.doc.lineAt(t.from).number);
  if (!table) return;
  const lineIdx = line.number - table.fromLine;
  const row = lineIdx <= 1 ? 0 : lineIdx - 1;
  const spans = cellSpans(line.text);
  const offset = sel.head - line.from;
  let col = spans.findIndex(([s, e]) => offset >= s && offset <= e);
  if (col < 0) col = 0;
  requestAnimationFrame(() => {
    const dom = widgetDomAt(view, t.from);
    if (dom) focusCell(dom, Math.min(row, table.rows.length - 1), Math.min(col, table.aligns.length - 1), "end");
  });
});

/** 回到正文时清掉「最近聚焦的格子」 */
const forgetCellOnEditorFocus = EditorView.domEventHandlers({
  focus: (e, view) => {
    if (e.target === view.contentDOM) lastCell.delete(view);
    return false;
  },
});

export function tableEditing(): Extension {
  return [tableField, enterTableKeymap, selectionGuard, forgetCellOnEditorFocus];
}

/**
 * 工具栏「表格」菜单：插入表格，或对最近点过的格子做行列操作。
 * 不在表格里（插入除外）时返回 false。
 */
export function runTableToolbarCommand(view: EditorView, cmd: TableCommand): boolean {
  if (cmd === "insert") {
    const cell = lastCell.get(view);
    if (cell?.isConnected) {
      // 光标在表格格子里：插到表格后面
      const dom = cell.closest(".cm-md-table") as HTMLElement;
      const found = locate(dom);
      if (found) {
        view.dispatch({
          selection: EditorSelection.cursor(found.table.to),
          annotations: tableEdit.of(true),
        });
      }
    }
    const { changes, tableFrom } = insertTableChange(view.state);
    view.dispatch({
      changes,
      annotations: [tableEdit.of(true), Transaction.userEvent.of("input")],
      scrollIntoView: true,
    });
    const dom = widgetDomAt(view, tableFrom);
    if (dom) focusCell(dom, 0, 0, "all");
    return true;
  }

  const cell = lastCell.get(view);
  if (!cell?.isConnected) return false;
  const dom = cell.closest(".cm-md-table") as HTMLElement | null;
  if (!dom) return false;
  commitCell(dom, cell);
  const { row, col } = cellPos(cell);
  const ctx = CTX.get(dom)!;
  switch (cmd) {
    case "addRow":
      return runOp(dom, { type: "insertRow", at: row + 1 }, { row: row + 1, col });
    case "addColumn":
      return runOp(dom, { type: "insertCol", at: col + 1 }, { row, col: col + 1 });
    case "deleteRow":
      if (row === 0) return true;
      return runOp(dom, { type: "deleteRow", row }, {
        row: Math.min(row, ctx.widget.rows.length - 2),
        col,
      }) || true;
    case "deleteColumn":
      return runOp(dom, { type: "deleteCol", col }, { row, col: Math.max(0, col - 1) }) || true;
    case "format":
      return runOp(dom, { type: "format" }, { row, col });
  }
  return false;
}
