import { useCallback, useEffect, useMemo, useRef } from "react";
import CodeMirror, { ExternalChange } from "@uiw/react-codemirror";
import { markdown } from "@codemirror/lang-markdown";
import {
  Compartment,
  EditorSelection,
  Facet,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  keymap,
  MatchDecorator,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  redo,
  undo,
} from "@codemirror/commands";

import { useTypewriterStore } from "../../../app/store/typewriterStore";
import { useThemeStore } from "../../../app/store/themeStore";
import { useEditorStore } from "../../../app/store/editorStore";
import { useReferencePaneStore } from "../../../app/store/referencePaneStore";
import { playTypewriterClick } from "../../typewriter/webAudio";
import type { AssocAnchor } from "../../../shared/lib/associations";
import type { ForeshadowAnchor } from "../../foreshadowing/types";
import { setMarkdownPaneHandle } from "../editorPaneRegistry";
import {
  getEditorViewState,
  saveEditorViewState,
} from "../../../shared/lib/editorViewState";
import { countWords } from "../../../shared/lib/wordCount";
import { useEditorActions } from "../hooks/useEditorActions";
import type { MarkdownEditorHandle } from "../markdownEditorHandleTypes";
import { moveTableCell, runTableCommand } from "../markdownTable";

export type { MarkdownEditorHandle } from "../markdownEditorHandleTypes";
export { getMarkdownEditorHandle } from "../editorPaneRegistry";

type MarkdownCommand = "h1" | "bold" | "italic";

function handleSmartEnter(view: EditorView) {
  const { state } = view;
  const selection = state.selection.main;

  if (!selection.empty) {
    return false;
  }

  const line = state.doc.lineAt(selection.from);
  const lineText = line.text;
  const beforeCursor = lineText.slice(0, selection.from - line.from);

  const listMatch = beforeCursor.match(/^(\s*)-\s+(.*)$/);
  if (listMatch) {
    const indent = listMatch[1] ?? "";
    const content = listMatch[2] ?? "";

    if (content.trim() === "") {
      view.dispatch({
        changes: {
          from: line.from,
          to: line.to,
          insert: indent,
        },
        selection: {
          anchor: line.from + indent.length,
        },
      });
      return true;
    }

    const insert = `\n${indent}- `;
    view.dispatch({
      changes: {
        from: selection.from,
        to: selection.to,
        insert,
      },
      selection: {
        anchor: selection.from + insert.length,
      },
    });
    return true;
  }

  const quoteMatch = beforeCursor.match(/^(\s*)>\s?(.*)$/);
  if (quoteMatch) {
    const indent = quoteMatch[1] ?? "";
    const content = quoteMatch[2] ?? "";

    if (content.trim() === "") {
      view.dispatch({
        changes: {
          from: line.from,
          to: line.to,
          insert: indent,
        },
        selection: {
          anchor: line.from + indent.length,
        },
      });
      return true;
    }

    const insert = `\n${indent}> `;
    view.dispatch({
      changes: {
        from: selection.from,
        to: selection.to,
        insert,
      },
      selection: {
        anchor: selection.from + insert.length,
      },
    });
    return true;
  }

  return false;
}

const tagDecorator = new MatchDecorator({
  regexp: /#[\w\u4e00-\u9fa5/]+/g,
  decoration: Decoration.mark({ class: "cm-tag" }),
});

const tagHighlightPlugin = ViewPlugin.fromClass(
  class {
    tags: DecorationSet;

    constructor(view: EditorView) {
      this.tags = tagDecorator.createDeco(view);
    }

    update(update: ViewUpdate) {
      this.tags = tagDecorator.updateDeco(update, this.tags);
    }
  },
  { decorations: (v) => v.tags },
);

const associationFacet = Facet.define<AssocAnchor[], AssocAnchor[]>({
  combine: (values) => values[values.length - 1] ?? [],
});

const associationMark = Decoration.mark({
  class: "cm-association",
});

function buildAssociationDecorations(
  state: EditorView["state"],
  anchors: AssocAnchor[],
) {
  const len = state.doc.length;
  const ranges: ReturnType<typeof associationMark.range>[] = [];
  for (const a of anchors) {
    const from = Math.max(0, Math.min(a.from, len));
    const to = Math.max(from, Math.min(a.to, len));
    if (to > from) {
      ranges.push(associationMark.range(from, to));
    }
  }
  return Decoration.set(ranges, true);
}

const selectionCountPlugin = ViewPlugin.fromClass(
  class {
    dom = document.createElement("div");
    private view!: EditorView;
    private raf = 0;
    private readonly onScroll = () => this.schedule();
    private readonly onMouseUp = () => this.schedule();

    constructor(view: EditorView) {
      this.view = view;
      this.dom.className = "cm-selection-count-tooltip";
      this.dom.style.display = "none";
      this.dom.style.position = "fixed";
      this.dom.style.zIndex = "2147483647";
      this.dom.style.pointerEvents = "none";
      document.body.appendChild(this.dom);
      view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
      view.dom.addEventListener("mouseup", this.onMouseUp);
      this.schedule();
    }

    schedule() {
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => {
        this.view.requestMeasure();
        requestAnimationFrame(() => this.updateDOM());
      });
    }

    update(update: ViewUpdate) {
      if (!update.selectionSet && !update.viewportChanged) {
        return;
      }
      this.schedule();
    }

    updateDOM() {
      const view = this.view;
      const sel = view.state.selection.main;
      if (sel.empty) {
        this.dom.style.display = "none";
        return;
      }
      const text = view.state.doc.sliceString(sel.from, sel.to);
      const n = countWords(text);
      this.dom.textContent = `${n} 字`;

      const coords =
        view.coordsAtPos(sel.to, 1) ??
        view.coordsAtPos(sel.head, 1) ??
        view.coordsAtPos(sel.from, -1);

      if (!coords) {
        this.dom.style.display = "none";
        return;
      }

      this.dom.style.display = "block";
      this.dom.style.left = `${coords.left}px`;
      this.dom.style.top = `${coords.top - 28}px`;
    }

    destroy() {
      cancelAnimationFrame(this.raf);
      this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
      this.view.dom.removeEventListener("mouseup", this.onMouseUp);
      this.dom.remove();
    }
  },
);

const associationField = StateField.define<DecorationSet>({
  create(state) {
    return buildAssociationDecorations(state, state.facet(associationFacet));
  },
  update(decorations, tr) {
    const prev = tr.startState.facet(associationFacet);
    const next = tr.state.facet(associationFacet);
    if (!tr.docChanged && prev === next) {
      return decorations;
    }
    return buildAssociationDecorations(tr.state, next);
  },
  provide: (field) => EditorView.decorations.from(field),
});

const foreshadowFacet = Facet.define<ForeshadowAnchor[], ForeshadowAnchor[]>({
  combine: (values) => values[values.length - 1] ?? [],
});

const foreshadowMark = Decoration.mark({
  class: "cm-foreshadow",
});

function buildForeshadowDecorations(
  state: EditorView["state"],
  anchors: ForeshadowAnchor[],
) {
  const len = state.doc.length;
  const ranges: ReturnType<typeof foreshadowMark.range>[] = [];
  for (const a of anchors) {
    const from = Math.max(0, Math.min(a.from, len));
    const to = Math.max(from, Math.min(a.to, len));
    if (to > from) {
      ranges.push(foreshadowMark.range(from, to));
    }
  }
  return Decoration.set(ranges, true);
}

const foreshadowField = StateField.define<DecorationSet>({
  create(state) {
    return buildForeshadowDecorations(state, state.facet(foreshadowFacet));
  },
  update(decorations, tr) {
    const prev = tr.startState.facet(foreshadowFacet);
    const next = tr.state.facet(foreshadowFacet);
    if (prev === next) {
      // 锚点没变：高亮随输入平移即可（写作页按节流快照重算锚点，不再每键重建）
      return tr.docChanged ? decorations.map(tr.changes) : decorations;
    }
    return buildForeshadowDecorations(tr.state, next);
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * 正文字数（与 countWords 口径一致），随编辑增量更新：
 * 字数按行可加（换行不属于任何字/词），所以每次只需重数被改动的那几行，
 * 不必每输入一个字就把整章重数一遍。
 */
function sumLineWords(doc: Text, lines: Set<number>) {
  let n = 0;
  for (const no of lines) n += countWords(doc.line(no).text);
  return n;
}

const wordCountField = StateField.define<number>({
  create(state) {
    return countWords(state.doc.toString());
  },
  update(count, tr) {
    if (!tr.docChanged) return count;
    const oldDoc = tr.startState.doc;
    const newDoc = tr.state.doc;
    const oldLines = new Set<number>();
    const newLines = new Set<number>();
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      for (let l = oldDoc.lineAt(fromA).number, e = oldDoc.lineAt(toA).number; l <= e; l++) {
        oldLines.add(l);
      }
      for (let l = newDoc.lineAt(fromB).number, e = newDoc.lineAt(toB).number; l <= e; l++) {
        newLines.add(l);
      }
    });
    // 大段替换（如粘贴整章）时直接全文重数更省事
    if (oldLines.size + newLines.size > 2000) {
      return countWords(newDoc.toString());
    }
    return count - sumLineWords(oldDoc, oldLines) + sumLineWords(newDoc, newLines);
  },
});

/**
 * 字体、字号、行高与留白交给 CodeMirror 主题管理：
 * 变化时 CodeMirror 会重新测量文字位置，避免点击/拖选位置与实际文字错位。
 */
function buildLayoutTheme(fontFamily: string, fontSize: number, paddingX: number) {
  return EditorView.theme({
    "&": {
      fontFamily,
      fontSize: `${fontSize}px`,
    },
    ".cm-scroller": {
      fontFamily,
      lineHeight: "1.8",
    },
    ".cm-content": {
      fontFamily,
      fontSize: `${fontSize}px`,
      lineHeight: "1.8",
      padding: `20px ${paddingX}px 48px`,
    },
  });
}

/** 只替换新旧文本不同的那一段，尽量保持光标与撤销历史稳定 */
function normalizeLineEndings(text: string) {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

function minimalChange(oldText: string, newText: string) {
  let start = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
    start += 1;
  }
  let endOld = oldText.length;
  let endNew = newText.length;
  while (
    endOld > start &&
    endNew > start &&
    oldText.charCodeAt(endOld - 1) === newText.charCodeAt(endNew - 1)
  ) {
    endOld -= 1;
    endNew -= 1;
  }
  return { from: start, to: endOld, insert: newText.slice(start, endNew) };
}

/**
 * 传给 @uiw/react-codemirror 的选项必须保持引用稳定：
 * 它只要发现 basicSetup / onChange / extensions 等引用变了，就会对整个编辑器做一次
 * StateEffect.reconfigure（重建全部扩展、快捷键表，并重新挂载主题样式表导致整页样式重算）。
 * 以前这里每次渲染都传新的对象/箭头函数，等于每输入一个字就重配一次编辑器。
 */
const BASIC_SETUP = {
  lineNumbers: false,
  foldGutter: false,
  highlightActiveLineGutter: false,
  searchKeymap: true,
} as const;

const EMPTY_ASSOC_ANCHORS: AssocAnchor[] = [];
const EMPTY_FORESHADOW_ANCHORS: ForeshadowAnchor[] = [];

type MarkdownEditorProps = {
  associationAnchors?: AssocAnchor[];
  foreshadowAnchors?: ForeshadowAnchor[];
  /** 右侧「参照」分屏编辑区；主编辑区不传或 primary */
  pane?: "primary" | "reference";
};

export function MarkdownEditor({
  associationAnchors = EMPTY_ASSOC_ANCHORS,
  foreshadowAnchors = EMPTY_FORESHADOW_ANCHORS,
  pane = "primary",
}: MarkdownEditorProps) {
  // 注意：这里不订阅正文 content。正文每输入一个字都会变，订阅它会让编辑器组件每键重渲染；
  // 外部改动通过下面的 store.subscribe 直接写进 CodeMirror。
  const primaryFilePath = useEditorStore((s) => s.filePath);
  const refFilePath = useReferencePaneStore((s) => s.filePath);
  const activeFilePath = pane === "reference" ? refFilePath : primaryFilePath;

  const fontFamily = useEditorStore((s) => s.fontFamily);
  const fontSize = useEditorStore((s) => s.fontSize);
  const themeId = useThemeStore((s) => s.theme);

  const { updateContent: updatePrimaryContent } = useEditorActions();
  const setRefContent = useReferencePaneStore((s) => s.setContent);

  const viewRef = useRef<EditorView | null>(null);
  const associationCompartmentRef = useRef(new Compartment());
  const foreshadowCompartmentRef = useRef(new Compartment());

  const paddingX = useEditorStore((s) => s.editorPaddingX);
  const layoutCompartmentRef = useRef(new Compartment());
  const layoutRef = useRef({ fontFamily, fontSize, paddingX });
  layoutRef.current = { fontFamily, fontSize, paddingX };

  const activePathRef = useRef(activeFilePath);
  activePathRef.current = activeFilePath;

  /**
   * 编辑器为「非受控」：CodeMirror 自己持有正文，React 不再每次输入后回填内容
   * （回填旧内容会吞掉输入法刚提交的字符，例如 Windows 上标点需要按两次）。
   * 只在切换文档时给出初始内容；外部修改（如侧栏大纲编辑同一文件）按差异写回。
   */
  const readStoreContent = useCallback(
    () =>
      pane === "reference"
        ? useReferencePaneStore.getState().content
        : useEditorStore.getState().content,
    [pane],
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const initialDoc = useMemo(() => readStoreContent(), [activeFilePath, readStoreContent]);
  const lastEmittedRef = useRef(initialDoc);

  useEffect(() => {
    const applyExternal = (content: string) => {
      const view = viewRef.current;
      if (!view) return;
      // 编辑器内部统一用 \n 换行；Windows 文件的 \r\n 先统一，
      // 否则会被当成内容变化，按差异写回时单独的 \r 会变成多余的空行
      const next = normalizeLineEndings(content);
      // 自己刚发出的内容（正常输入）直接跳过，不做全文比较
      if (next === lastEmittedRef.current) return;
      const current = view.state.doc.toString();
      lastEmittedRef.current = next;
      if (current === next) return;
      view.dispatch({
        changes: minimalChange(current, next),
        annotations: ExternalChange.of(true),
      });
    };
    // 订阅期间可能已有外部改动（例如挂载与订阅之间），先对齐一次
    applyExternal(readStoreContent());
    const store = pane === "reference" ? useReferencePaneStore : useEditorStore;
    return (store as typeof useEditorStore).subscribe((state, prev) => {
      if (state.content === prev.content) return;
      // 换了文档：编辑器会按新路径重建并直接用新内容初始化，
      // 不能把新文档的内容写进旧文档的编辑器（会弄乱旧文档记住的光标）
      if (state.filePath !== prev.filePath) return;
      applyExternal(state.content);
    });
  }, [pane, readStoreContent]);

  const applyLayoutTheme = useCallback(() => {
    const view = viewRef.current;
    if (!view) return;
    const { fontFamily: ff, fontSize: fs, paddingX: px } = layoutRef.current;
    view.dispatch({
      effects: layoutCompartmentRef.current.reconfigure(
        buildLayoutTheme(ff, fs, px),
      ),
    });
  }, []);

  useEffect(() => {
    applyLayoutTheme();
  }, [fontFamily, fontSize, paddingX, applyLayoutTheme]);

  // 网络/本地字体加载完成后重新测量（字形变化会让点击位置错位）
  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts) return;
    const onDone = () => applyLayoutTheme();
    fonts.addEventListener("loadingdone", onDone);
    return () => fonts.removeEventListener("loadingdone", onDone);
  }, [applyLayoutTheme]);

  const updateContent = useCallback(
    (value: string, update?: ViewUpdate) => {
      lastEmittedRef.current = value;
      const wordCount = update?.state.field(wordCountField, false);
      if (pane === "reference") {
        setRefContent(value, wordCount);
      } else {
        updatePrimaryContent(value, wordCount);
      }
    },
    [pane, updatePrimaryContent, setRefContent],
  );

  /**
   * 记住每个文档的滚动位置与光标（仅主编辑区），切回标签页时恢复。
   * 输入/选区变化时只记光标，不读 scrollTop：在 CodeMirror 更新中途读 scrollTop
   * 会强制浏览器同步排版（每键一次）。滚动位置由 scroll 事件单独记录。
   */
  const rememberViewState = useCallback(
    (view: EditorView, readScroll: boolean) => {
      if (pane === "reference") return;
      const path = activePathRef.current;
      if (!path) return;
      const sel = view.state.selection.main;
      saveEditorViewState(path, {
        scrollTop: readScroll
          ? view.scrollDOM.scrollTop
          : (getEditorViewState(path)?.scrollTop ?? 0),
        selFrom: sel.from,
        selTo: sel.to,
      });
    },
    [pane],
  );

  const handleCreateEditor = useCallback(
    (view: EditorView) => {
      viewRef.current = view;
      lastEmittedRef.current = view.state.doc.toString();
      applyLayoutTheme();

      if (pane === "reference") return;
      const path = activePathRef.current;
      const saved = path ? getEditorViewState(path) : undefined;
      if (!saved) return;
      const len = view.state.doc.length;
      const from = Math.max(0, Math.min(saved.selFrom, len));
      const to = Math.max(0, Math.min(saved.selTo, len));
      view.dispatch({ selection: EditorSelection.range(from, to) });
      // 等布局测量完成后再恢复滚动位置
      requestAnimationFrame(() => {
        if (viewRef.current !== view) return;
        view.scrollDOM.scrollTop = saved.scrollTop;
        requestAnimationFrame(() => {
          if (viewRef.current !== view) return;
          view.scrollDOM.scrollTop = saved.scrollTop;
        });
      });
    },
    [pane, applyLayoutTheme],
  );

  const cmTheme = themeId === "dark" ? "dark" : "light";

  const editorTheme = useMemo(
    () => `
      .cm-editor {
        height: 100%;
        width: 100%;
        background: var(--bg);
        color: var(--text);
      }

      .cm-scroller {
        height: 100%;
        overflow: auto;
        background: var(--bg);
        color: var(--text);
        box-sizing: border-box;
      }

      .cm-content {
        min-height: 100%;
        box-sizing: border-box;
        caret-color: var(--text);
        color: var(--text);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      }

      .cm-focused {
        outline: none;
      }

      .cm-line {
        padding: 0;
      }

      .cm-activeLine {
        background: var(--cm-active-line);
      }

      .cm-tag {
        color: var(--accent);
        font-weight: 600;
      }

      .cm-association {
        background: var(--cm-annotate-bg);
        border-bottom: 1px solid var(--cm-annotate-border);
      }

      .cm-association ::selection {
        background: var(--cm-annotate-selection);
      }

      .cm-foreshadow {
        background: var(--cm-foreshadow-bg);
        border-bottom: 1px solid var(--cm-foreshadow-border);
      }

      .cm-foreshadow ::selection {
        background: var(--cm-foreshadow-selection);
      }

      .cm-gutters {
        background: var(--bg);
        color: var(--text-sub);
        border-right: 1px solid var(--border);
      }

      .cm-cursor,
      .cm-dropCursor {
        border-left-color: var(--text);
      }

      .cm-selectionBackground {
        background: var(--selection-bg) !important;
      }

      .cm-content ::selection {
        background: var(--selection-bg);
      }
    `,
    [],
  );

  useEffect(() => {
    if (pane === "reference") {
      return;
    }
    const handle: MarkdownEditorHandle = {
      applyCommand: (type: MarkdownCommand) => {
        const view = viewRef.current;
        if (!view) return;

        const { state } = view;
        const selection = state.selection.main;
        const selectedText = state.doc.sliceString(selection.from, selection.to);

        let insert = selectedText;
        let anchor = selection.from;

        if (type === "h1") {
          const line = state.doc.lineAt(selection.from);
          const lineText = line.text;
          const alreadyHeading = /^#\s+/.test(lineText);

          if (selection.empty) {
            if (alreadyHeading) return;

            insert = `# ${lineText}`;
            view.dispatch({
              changes: {
                from: line.from,
                to: line.to,
                insert,
              },
              selection: {
                anchor: line.from + insert.length,
              },
            });
            view.focus();
            return;
          }

          const text = selectedText || "标题";
          insert = `# ${text}`;
          anchor = selection.from + insert.length;
        }

        if (type === "bold") {
          const text = selectedText || "加粗";
          insert = `**${text}**`;
          anchor = selection.from + insert.length;
        }

        if (type === "italic") {
          const text = selectedText || "斜体";
          insert = `*${text}*`;
          anchor = selection.from + insert.length;
        }

        view.dispatch({
          changes: {
            from: selection.from,
            to: selection.to,
            insert,
          },
          selection: EditorSelection.cursor(anchor),
        });

        view.focus();
      },

      scrollToIndex: (index: number) => {
        const view = viewRef.current;
        if (!view) return;

        const safeIndex = Math.max(0, Math.min(index, view.state.doc.length));

        view.dispatch({
          selection: EditorSelection.cursor(safeIndex),
          scrollIntoView: true,
        });

        view.focus();
      },

      highlightBlockAtIndex: (index: number) => {
        const view = viewRef.current;
        if (!view) return;

        const safeIndex = Math.max(0, Math.min(index, view.state.doc.length));

        view.dispatch({
          selection: EditorSelection.cursor(safeIndex),
          scrollIntoView: true,
        });

        view.focus();
      },

      selectRange: (from: number, to: number) => {
        const view = viewRef.current;
        if (!view) return;
        const len = view.state.doc.length;
        const f = Math.max(0, Math.min(from, len));
        const t = Math.max(f, Math.min(to, len));
        view.dispatch({
          selection: EditorSelection.range(f, t),
          scrollIntoView: true,
        });
        view.focus();
      },

      getSelection: () => {
        const view = viewRef.current;
        if (!view) return null;
        const sel = view.state.selection.main;
        return {
          from: sel.from,
          to: sel.to,
          text: view.state.doc.sliceString(sel.from, sel.to),
        };
      },

      applyTableCommand: (cmd) => {
        const view = viewRef.current;
        if (!view) return false;
        const ok = runTableCommand(view, cmd);
        view.focus();
        return ok;
      },

      undo: () => {
        const view = viewRef.current;
        if (!view) return;
        undo(view);
        view.focus();
      },

      redo: () => {
        const view = viewRef.current;
        if (!view) return;
        redo(view);
        view.focus();
      },
    };

    setMarkdownPaneHandle(handle);
    return () => {
      setMarkdownPaneHandle(null);
    };
  }, [pane]);

  const extensions = useMemo(
    () => [
      markdown(),
      history(),
      EditorView.lineWrapping,
      layoutCompartmentRef.current.of([]),
      associationCompartmentRef.current.of(associationFacet.of([])),
      associationField,
      foreshadowCompartmentRef.current.of(foreshadowFacet.of([])),
      foreshadowField,
      wordCountField,
      keymap.of([
        {
          key: "Enter",
          run: handleSmartEnter,
        },
        {
          key: "Tab",
          run: (view) => moveTableCell(view, 1),
          shift: (view) => moveTableCell(view, -1),
        },
        {
          key: "Mod-y",
          run: (view) => {
            redo(view);
            return true;
          },
        },
        {
          key: "Mod-Shift-z",
          run: (view) => {
            redo(view);
            return true;
          },
        },
        ...historyKeymap,
        ...defaultKeymap,
      ]),
      tagHighlightPlugin,
      selectionCountPlugin,
      EditorView.domEventObservers({
        scroll: (_e, view) => rememberViewState(view, true),
      }),
      EditorView.updateListener.of((update) => {
        if (pane === "reference") return;
        if (update.selectionSet || update.docChanged) {
          rememberViewState(update.view, false);
        }
        if (!update.docChanged) return;
        const userType = update.transactions.some((tr) =>
          tr.isUserEvent("input.type"),
        );
        if (!userType) return;
        if (!useTypewriterStore.getState().enabled) return;
        playTypewriterClick(0.22);
      }),
    ],
    [pane, rememberViewState],
  );

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: associationCompartmentRef.current.reconfigure(
        associationFacet.of(associationAnchors),
      ),
    });
  }, [associationAnchors]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: foreshadowCompartmentRef.current.reconfigure(
        foreshadowFacet.of(foreshadowAnchors),
      ),
    });
  }, [foreshadowAnchors]);

  return (
    <div
      style={{
        height: "100%",
        width: "100%",
        minHeight: 0,
        minWidth: 0,
        overflow: "hidden",
        background: "var(--bg)",
      }}
    >
      <CodeMirror
        key={activeFilePath ?? `${pane}-empty`}
        value={initialDoc}
        height="100%"
        extensions={extensions}
        onCreateEditor={handleCreateEditor}
        onChange={updateContent}
        basicSetup={BASIC_SETUP}
        theme={cmTheme}
        style={{
          height: "100%",
          width: "100%",
        }}
      />

      <style>{editorTheme}</style>
    </div>
  );
}