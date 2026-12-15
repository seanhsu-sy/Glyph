import { create } from "zustand";

export type Tab = {
  id: string;
  bookId: string;
  filePath: string;
  fileName: string;
  content: string;
  isDirty: boolean;
  /** 临时分组名（仅本次打开期间有效） */
  group?: string;
};

type TabStore = {
  tabs: Tab[];
  activeTabIdByBook: Record<string, string | null>;

  getActiveTabId: (bookId: string) => string | null;
  getBookTabs: (bookId: string) => Tab[];

  openTab: (
    bookId: string,
    payload: {
      filePath: string;
      fileName: string;
      content: string;
    },
  ) => void;

  closeTab: (bookId: string, tabId: string) => void;
  setActiveTab: (bookId: string, tabId: string) => void;

  updateTabContent: (
    tabId: string,
    payload: {
      content: string;
      isDirty: boolean;
      fileName?: string;
      filePath?: string;
    },
  ) => void;

  renameTabByPath: (
    oldPath: string,
    payload: {
      newPath: string;
      newFileName: string;
    },
  ) => void;

  removeTabByPath: (filePath: string) => void;

  /** 设置/取消标签页的临时分组 */
  setTabGroup: (tabId: string, group: string | null) => void;
  /** 解散某本书中的一个分组（标签页保留） */
  ungroupTabs: (bookId: string, group: string) => void;
};

export const useTabStore = create<TabStore>((set, get) => ({
  tabs: [],

  setTabGroup: (tabId, group) =>
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tabId ? { ...t, group: group?.trim() || undefined } : t,
      ),
    })),

  ungroupTabs: (bookId, group) =>
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.bookId === bookId && t.group === group ? { ...t, group: undefined } : t,
      ),
    })),
  activeTabIdByBook: {},

  getActiveTabId: (bookId) => get().activeTabIdByBook[bookId] ?? null,

  getBookTabs: (bookId) => get().tabs.filter((t) => t.bookId === bookId),

  openTab: (bookId, { filePath, fileName, content }) => {
    const { tabs, activeTabIdByBook } = get();

    const existing = tabs.find(
      (t) => t.bookId === bookId && t.filePath === filePath,
    );
    if (existing) {
      set({
        activeTabIdByBook: {
          ...activeTabIdByBook,
          [bookId]: existing.id,
        },
        tabs: tabs.map((t) =>
          t.id === existing.id
            ? {
                ...t,
                fileName,
                content,
                isDirty: false,
              }
            : t,
        ),
      });
      return;
    }

    const id = crypto.randomUUID();

    set({
      tabs: [
        ...tabs,
        {
          id,
          bookId,
          filePath,
          fileName,
          content,
          isDirty: false,
        },
      ],
      activeTabIdByBook: {
        ...activeTabIdByBook,
        [bookId]: id,
      },
    });
  },

  closeTab: (bookId, tabId) => {
    const { tabs, activeTabIdByBook } = get();
    const bookTabs = tabs.filter((t) => t.bookId === bookId);
    const closingIndex = bookTabs.findIndex((t) => t.id === tabId);
    const nextTabs = tabs.filter((t) => t.id !== tabId);
    const nextBookTabs = nextTabs.filter((t) => t.bookId === bookId);

    let nextActive = activeTabIdByBook[bookId] ?? null;

    if (nextActive === tabId) {
      const fallback =
        nextBookTabs[closingIndex] ??
        nextBookTabs[closingIndex - 1] ??
        null;
      nextActive = fallback ? fallback.id : null;
    }

    set({
      tabs: nextTabs,
      activeTabIdByBook: {
        ...activeTabIdByBook,
        [bookId]: nextActive,
      },
    });
  },

  setActiveTab: (bookId, tabId) => {
    set((state) => ({
      activeTabIdByBook: {
        ...state.activeTabIdByBook,
        [bookId]: tabId,
      },
    }));
  },

  updateTabContent: (tabId, payload) => {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId
          ? {
              ...tab,
              content: payload.content,
              isDirty: payload.isDirty,
              fileName: payload.fileName ?? tab.fileName,
              filePath: payload.filePath ?? tab.filePath,
            }
          : tab,
      ),
    }));
  },

  renameTabByPath: (oldPath, { newPath, newFileName }) => {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.filePath === oldPath
          ? {
              ...tab,
              filePath: newPath,
              fileName: newFileName,
            }
          : tab,
      ),
    }));
  },

  removeTabByPath: (filePath) => {
    const { tabs, activeTabIdByBook } = get();
    const removing = tabs.find((t) => t.filePath === filePath);
    if (!removing) return;

    const bookId = removing.bookId;
    const bookTabs = tabs.filter((t) => t.bookId === bookId);
    const removingIndex = bookTabs.findIndex((t) => t.filePath === filePath);
    const nextTabs = tabs.filter((t) => t.filePath !== filePath);
    const nextBookTabs = nextTabs.filter((t) => t.bookId === bookId);

    let nextActive = activeTabIdByBook[bookId] ?? null;

    if (nextActive === removing.id) {
      const fallback =
        nextBookTabs[removingIndex] ??
        nextBookTabs[removingIndex - 1] ??
        null;
      nextActive = fallback ? fallback.id : null;
    }

    set({
      tabs: nextTabs,
      activeTabIdByBook: {
        ...activeTabIdByBook,
        [bookId]: nextActive,
      },
    });
  },
}));
