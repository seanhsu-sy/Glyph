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
  setContent: (content: string) => void;
  setDirty: (dirty: boolean) => void;
  setWordCount: (count: number) => void;
  setSaveStatus: (status: SaveStatus) => void;
  setFontFamily: (font: string) => void;
  setFontSize: (size: number) => void;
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

  setContent: (content: string) =>
    set((state) => {
      if (content === state.content) {
        return {
          content,
          wordCount: countWords(content),
        };
      }

      return {
        content,
        isDirty: true,
        wordCount: countWords(content),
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
