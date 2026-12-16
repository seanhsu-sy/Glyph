import { create, type StateCreator } from "zustand";

import { countWords } from "../../shared/lib/wordCount";

export type SaveStatus = "idle" | "saving" | "saved" | "unsaved";
export type SidePanelMode =
  | "preview"
  | "outline"
  | "references"
  | "search"
  | "foreshadowing"
  | "stats"
  | "backlinks"
  | "info"
  | null;

type TagItem = {
  tag: string;
  index: number;
};

type EditorStore = {
  filePath: string | null;
  fileName: string;
  content: string;
  isDirty: boolean;
  wordCount: number;
  saveStatus: SaveStatus;
  fontFamily: string;
  fontSize: number;
  /** 正文编辑区左右留白（px），保存在本机 */
  editorPaddingX: number;

  toolRailOpen: boolean;
  sidePanelOpen: boolean;
  sidePanelMode: SidePanelMode;

  tags: TagItem[];
  activeBlockIndex: number | null;

  /** 当前写作页所属书籍根目录（仅编辑器内有效），用于内存 Untitled 无对话框保存 */
  bookFolderPath: string | null;

  setFile: (
    payload: {
      filePath: string | null;
      fileName: string;
      content: string;
    },
    options?: { isDirty?: boolean },
  ) => void;
  /** wordCount 可由编辑器增量算好传入，省去每次输入全文重数 */
  setContent: (content: string, wordCount?: number) => void;
  setDirty: (dirty: boolean) => void;
  setWordCount: (count: number) => void;
  setSaveStatus: (status: SaveStatus) => void;
  setFontFamily: (font: string) => void;
  setFontSize: (size: number) => void;
  setEditorPaddingX: (px: number) => void;
  setTags: (tags: TagItem[]) => void;
  setActiveBlockIndex: (index: number | null) => void;
  setBookFolderPath: (path: string | null) => void;

  openToolRail: () => void;
  closeToolRail: () => void;
  toggleToolRail: () => void;

  openSidePanel: (mode: Exclude<SidePanelMode, null>) => void;
  closeSidePanel: () => void;
  toggleSidePanel: (mode: Exclude<SidePanelMode, null>) => void;
};

const EDITOR_PADDING_X_KEY = "glyph_editor_padding_x";
export const EDITOR_PADDING_X_MIN = 0;
export const EDITOR_PADDING_X_MAX = 240;
const EDITOR_PADDING_X_DEFAULT = 24;

function clampEditorPaddingX(px: number): number {
  if (!Number.isFinite(px)) return EDITOR_PADDING_X_DEFAULT;
  return Math.min(EDITOR_PADDING_X_MAX, Math.max(EDITOR_PADDING_X_MIN, Math.round(px)));
}

function readEditorPaddingX(): number {
  try {
    const raw = localStorage.getItem(EDITOR_PADDING_X_KEY);
    return raw == null ? EDITOR_PADDING_X_DEFAULT : clampEditorPaddingX(Number(raw));
  } catch {
    return EDITOR_PADDING_X_DEFAULT;
  }
}

/** 当前文档编辑区状态（撤销/重做由 CodeMirror 负责） */
const createEditorStoreSlice: StateCreator<EditorStore> = (set) => ({
  filePath: null,
  fileName: "Untitled.md",
  content: "",
  isDirty: false,
  wordCount: 0,
  saveStatus: "idle",
  fontFamily: '"Noto Sans SC", system-ui, sans-serif',
  fontSize: 18,
  editorPaddingX: readEditorPaddingX(),

  toolRailOpen: false,
  sidePanelOpen: false,
  sidePanelMode: null,

  tags: [],
  activeBlockIndex: null,

  bookFolderPath: null,

  setFile: (
    { filePath, fileName, content },
    options?: { isDirty?: boolean },
  ) => {
    const isDirty = options?.isDirty ?? false;
    set({
      filePath,
      fileName,
      content,
      isDirty,
      wordCount: countWords(content),
      saveStatus: isDirty ? "unsaved" : "saved",
      activeBlockIndex: null,
    });
  },

  setContent: (content: string, wordCount?: number) =>
    set((state) => {
      if (content === state.content) {
        return {
          content,
          wordCount: wordCount ?? countWords(content),
        };
      }

      return {
        content,
        isDirty: true,
        wordCount: wordCount ?? countWords(content),
        saveStatus: "unsaved" as SaveStatus,
      };
    }),

  setDirty: (dirty: boolean) =>
    set((state) => ({
      isDirty: dirty,
      saveStatus: dirty ? "unsaved" : state.saveStatus,
    })),

  setWordCount: (count: number) => set({ wordCount: count }),
  setSaveStatus: (status: SaveStatus) => set({ saveStatus: status }),
  setFontFamily: (font: string) => set({ fontFamily: font }),
  setFontSize: (size: number) => set({ fontSize: size }),
  setEditorPaddingX: (px: number) => {
    const v = clampEditorPaddingX(px);
    try {
      localStorage.setItem(EDITOR_PADDING_X_KEY, String(v));
    } catch {
      /* ignore */
    }
    set({ editorPaddingX: v });
  },
  setTags: (tags: TagItem[]) => set({ tags }),
  setActiveBlockIndex: (index: number | null) =>
    set({ activeBlockIndex: index }),

  setBookFolderPath: (path: string | null) => set({ bookFolderPath: path }),

  openToolRail: () => set({ toolRailOpen: true }),
  closeToolRail: () => set({ toolRailOpen: false }),
  toggleToolRail: () =>
    set((state) => ({
      toolRailOpen: !state.toolRailOpen,
    })),

  openSidePanel: (mode) =>
    set({
      sidePanelOpen: true,
      sidePanelMode: mode,
    }),

  closeSidePanel: () =>
    set({
      sidePanelOpen: false,
      sidePanelMode: null,
    }),

  toggleSidePanel: (mode) =>
    set((state) => {
      if (state.sidePanelOpen && state.sidePanelMode === mode) {
        return {
          sidePanelOpen: false,
          sidePanelMode: null,
        };
      }

      return {
        sidePanelOpen: true,
        sidePanelMode: mode,
      };
    }),
});

export const useEditorStore = create<EditorStore>(createEditorStoreSlice);
