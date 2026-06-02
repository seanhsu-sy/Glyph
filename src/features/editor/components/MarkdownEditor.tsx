import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { markdown } from "@codemirror/lang-markdown";
import { Compartment, EditorSelection, Facet, StateField } from "@codemirror/state";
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
import { extractTags, useEditorActions } from "../hooks/useEditorActions";
import type { MarkdownEditorHandle } from "../markdownEditorHandleTypes";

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
      const n = text.length;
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
    if (!tr.docChanged && prev === next) {
      return decorations;
    }
    return buildForeshadowDecorations(tr.state, next);
  },
  provide: (field) => EditorView.decorations.from(field),
});

type MarkdownEditorProps = {
  associationAnchors?: AssocAnchor[];
  foreshadowAnchors?: ForeshadowAnchor[];
  /** 右侧「参照」分屏编辑区；主编辑区不传或 primary */
  pane?: "primary" | "reference";
};

export function MarkdownEditor({
  associationAnchors = [],
  foreshadowAnchors = [],
  pane = "primary",
}: MarkdownEditorProps) {
  const primaryContent = useEditorStore((s) => s.content);
  const primaryFilePath = useEditorStore((s) => s.filePath);
  const refContent = useReferencePaneStore((s) => s.content);
  const refFilePath = useReferencePaneStore((s) => s.filePath);
  const content = pane === "reference" ? refContent : primaryContent;
  const activeFilePath = pane === "reference" ? refFilePath : primaryFilePath;

  const fontFamily = useEditorStore((s) => s.fontFamily);
  const fontSize = useEditorStore((s) => s.fontSize);
  const themeId = useThemeStore((s) => s.theme);

  const { updateContent: updatePrimaryContent } = useEditorActions();
  const setRefContent = useReferencePaneStore((s) => s.setContent);
  const setRefTags = useReferencePaneStore((s) => s.setTags);

  const viewRef = useRef<EditorView | null>(null);
  const associationCompartmentRef = useRef(new Compartment());
  const foreshadowCompartmentRef = useRef(new Compartment());

  const [cmValue, setCmValue] = useState(content);
  const lastSyncedPathRef = useRef(activeFilePath);
  const skipStoreSyncRef = useRef(false);

  useEffect(() => {
    if (skipStoreSyncRef.current) {
      skipStoreSyncRef.current = false;
      return;
    }
    if (lastSyncedPathRef.current !== activeFilePath) {
      lastSyncedPathRef.current = activeFilePath;
      setCmValue(content);
      return;
    }
    const view = viewRef.current;
    if (view && view.state.doc.toString() === content) {
      return;
    }
    setCmValue(content);
  }, [activeFilePath, content]);

  const updateContent = useCallback(
    (value: string) => {
      skipStoreSyncRef.current = true;
      setCmValue(value);
      if (pane === "reference") {
        setRefContent(value);
        setRefTags(extractTags(value));
      } else {
        updatePrimaryContent(value);
      }
    },
    [pane, updatePrimaryContent, setRefContent, setRefTags],
  );

  const cmTheme = themeId === "dark" ? "dark" : "light";

  const editorTheme = useMemo(
    () => `
      .cm-editor {
        height: 100%;
        width: 100%;
        background: var(--bg);
        color: var(--text);
        font-family: ${fontFamily};
        font-size: ${fontSize}px;
      }

      .cm-scroller {
        height: 100%;
        overflow: auto;
        font-family: ${fontFamily};
        font-size: ${fontSize}px;
        line-height: 1.8;
        background: var(--bg);
        color: var(--text);
        box-sizing: border-box;
      }

      .cm-content {
        min-height: 100%;
        box-sizing: border-box;
        font-family: ${fontFamily};
        font-size: ${fontSize}px;
        line-height: 1.8;
        padding: 20px 24px 48px;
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
    [fontFamily, fontSize],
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
      associationCompartmentRef.current.of(associationFacet.of([])),
      associationField,
      foreshadowCompartmentRef.current.of(foreshadowFacet.of([])),
      foreshadowField,
      keymap.of([
        {
          key: "Enter",
          run: handleSmartEnter,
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
      EditorView.updateListener.of((update) => {
        if (pane === "reference") return;
        if (!update.docChanged) return;
        const userType = update.transactions.some((tr) =>
          tr.isUserEvent("input.type"),
        );
        if (!userType) return;
        if (!useTypewriterStore.getState().enabled) return;
        playTypewriterClick(0.22);
      }),
    ],
    [pane],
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
        value={cmValue}
        height="100%"
        extensions={extensions}
        onCreateEditor={(view) => {
          viewRef.current = view;
        }}
        onChange={(value) => {
          updateContent(value);
        }}
        basicSetup={{
          lineNumbers: false,
          foldGutter: false,
          highlightActiveLineGutter: false,
          searchKeymap: true,
        }}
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