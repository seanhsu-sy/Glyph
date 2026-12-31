import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useEditorStore } from "../app/store/editorStore";
import { useEditorContentSnapshot } from "../features/editor/hooks/useEditorContentSnapshot";
import { useReferencePaneStore } from "../app/store/referencePaneStore";
import { useShallow } from "zustand/react/shallow";
import { useTabStore } from "../app/store/tabStore";
import {
  getMarkdownEditorHandle,
  MarkdownEditor,
} from "../features/editor/components/MarkdownEditor";
import { EditorLinkagesPanel } from "../features/associations/EditorLinkagesPanel";
import { GlobalAssociationsView } from "../features/associations/GlobalAssociationsView";
import { ForeshadowingPanel } from "../features/foreshadowing/components/ForeshadowingPanel";
import {
  anchorsForDocumentPath,
  reconcileRecordPositions,
} from "../features/foreshadowing/services/foreshadowingResolve";
import { useForeshadowingStore } from "../features/foreshadowing/store/foreshadowingStore";
import type { ForeshadowRecord } from "../features/foreshadowing/types";
import { OutlinePanel } from "../features/editor/components/OutlinePanel";
import { Toolbar } from "../features/editor/components/Toolbar";
import { MarkdownPreview } from "../features/preview/components/MarkdownPreview";
import { useWritingTracker } from "../features/stats/hooks/useWritingTracker";
import {
  createDocument,
  deleteDocument,
  getChapterLayout,
  listBooks,
  listDocuments,
  readFile,
  renameDocument,
  saveFileContent,
} from "../shared/lib/tauri";
import type { Book, DocumentItem } from "../shared/lib/tauri";
import {
  anchorsForDocument,
  loadAssociations,
  migrateAssociationDocPath,
  patchAssociation,
  removeAssociation,
  saveAssociations,
  stickiesVisible,
  upsertAssociation,
  type AssociationRecord,
} from "../shared/lib/associations";
import {
  firstChapterPathInLayout,
  normalizeVolumeLayout,
} from "../shared/lib/chapterLayout";
import { ChapterLibraryPanel } from "../features/library/components/ChapterLibraryPanel";
import type { ChapterLibraryPanelHandle } from "../features/library/components/ChapterLibraryPanel";
import { useDragToScroll } from "../features/library/components/useDragToScroll";
import { OutlineDocList } from "../features/library/components/OutlineDocList";
import { useSidebarRowStore } from "../features/library/sidebarRowStore";
import type { OutlineDocListHandle } from "../features/library/components/OutlineDocList";
import { resolveWritingTarget } from "../shared/lib/writingTarget";
import { isPathInBook } from "../shared/lib/bookPath";
import { useStableAnchors } from "../shared/lib/stableAnchors";
import { countWords } from "../shared/lib/wordCount";
import {
  isVirtualUntitledPath,
  UNTITLED_DISPLAY_NAME,
  virtualUntitledPath,
} from "../shared/lib/virtualDocument";
import {
  DEFAULT_WELCOME_MARKDOWN,
  hasGlobalWelcomeBeenShown,
  markGlobalWelcomeShown,
} from "../shared/lib/welcomeContent";

type EditorPageProps = {
  book: Book;
  /** 打开书库浮层（不卸载写作区） */
  onBack: () => void;
  /** 完全回到全屏书库（⌘⇧L） */
  onExitToLibrary: () => void;
  /** 从章节栏直接切换到另一本书（各书标签页独立保留） */
  onSwitchBook: (book: Book) => void;
};

type PendingAction =
  | { type: "openDoc"; doc: DocumentItem }
  | { type: "back" }
  | null;

type SearchResultItem = {
  doc: DocumentItem;
  matchCount: number;
  snippet: string;
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSnippet(content: string, query: string): string {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return "";

  // 只截取命中位置附近的一小段再整理空白：章节可能有几百万字，不能整篇处理
  const index = content.search(new RegExp(escapeRegExp(normalizedQuery), "i"));
  if (index === -1) {
    return content.slice(0, 400).replace(/\s+/g, " ").trim().slice(0, 100);
  }

  const windowStart = Math.max(0, index - 120);
  const windowEnd = Math.min(content.length, index + normalizedQuery.length + 240);
  let before = content.slice(windowStart, index).replace(/\s+/g, " ");
  let after = content
    .slice(index + normalizedQuery.length, windowEnd)
    .replace(/\s+/g, " ");
  if (windowStart === 0) before = before.trimStart();
  if (windowEnd === content.length) after = after.trimEnd();

  const prefix = windowStart > 0 || before.length > 24 ? "…" : "";
  const suffix = windowEnd < content.length || after.length > 56 ? "…" : "";
  const hit = content.slice(index, index + normalizedQuery.length);

  return `${prefix}${before.slice(-24)}${hit}${after.slice(0, 56)}${suffix}`;
}

function renderHighlightedText(
  text: string,
  query: string,
): React.ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return text;

  const regex = new RegExp(`(${escapeRegExp(trimmed)})`, "ig");
  const parts = text.split(regex);

  return parts.map((part, index) => {
    if (part.toLowerCase() === trimmed.toLowerCase()) {
      return (
        <mark
          key={`${part}-${index}`}
          style={{
            background: "rgba(59,130,246,0.22)",
            color: "var(--text)",
            padding: "0 2px",
            borderRadius: 3,
          }}
        >
          {part}
        </mark>
      );
    }

    return <span key={`${part}-${index}`}>{part}</span>;
  });
}

function formatMinutes(ms: number) {
  return Math.round(ms / 60000);
}

const SIDE_PANEL_WIDTH_KEY = "glyph_editor_side_panel_width_px";
const REFERENCE_SPLIT_WIDTH_KEY = "glyph_editor_reference_split_width_px";
const LIBRARY_PANEL_WIDTH_KEY = "glyph_editor_library_panel_width_px";
/** 侧栏「大纲」区高度（px）；未保存时大纲按内容自适应，最多占侧栏 40% */
const LIBRARY_OUTLINE_HEIGHT_KEY = "glyph_editor_library_outline_height_px";
/** 大纲区最小高度（标题 + 约一行） */
const MIN_OUTLINE_SECTION_H = 56;
/** 拖动大纲/章节分隔条时，给章节区至少留出的高度 */
const MIN_CHAPTER_SECTION_H = 96;
/** 分隔条高度，与 index.css 中 .library-section-divider 一致 */
const LIBRARY_SECTION_DIVIDER_H = 7;
/** 大纲区最大高度：给分隔条和章节区留出空间 */
const MAX_OUTLINE_SECTION_CSS = `calc(100% - ${MIN_CHAPTER_SECTION_H + LIBRARY_SECTION_DIVIDER_H}px)`;
const MIN_EDITOR_SPLIT_W = 200;
const MIN_SIDE_W = 200;
const MIN_LIBRARY_W = 220;
const DEFAULT_SIDE_W = 320;
const DEFAULT_REF_SPLIT_W = 400;
const DEFAULT_LIBRARY_W = 280;
const MAX_LIBRARY_W = 560;
const TAB_GROUP_COLORS = ["#6d8cff", "#f59e0b", "#10b981", "#ef4444", "#8b5cf6", "#ec4899"];
const SPLIT_DIVIDER_W = 6;
/** 搜索结果最多渲染的条数（全书上千章、常用字搜索时避免一次渲染上千条） */
const SEARCH_RESULT_LIMIT = 200;

function fileNameFromDiskPath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || "Untitled.md";
}

/** 返回引用永远不变的函数，调用时执行最近一次渲染传入的 fn（用于传给 memo 子组件） */
function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R) {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

export function EditorPage({
  book,
  onBack,
  onExitToLibrary,
  onSwitchBook,
}: EditorPageProps) {
  // 正文/字数用节流快照，不直接订阅：否则每输入一个字整个写作页都要重渲染。
  // 需要此刻最新正文时（保存、重命名、跳转等）读 useEditorStore.getState().content。
  const { content, wordCount: liveWordCount } = useEditorContentSnapshot();
  const filePath = useEditorStore((s) => s.filePath);
  const fileName = useEditorStore((s) => s.fileName);
  const isDirty = useEditorStore((s) => s.isDirty);
  const setFile = useEditorStore((s) => s.setFile);
  const setContent = useEditorStore((s) => s.setContent);
  const setDirty = useEditorStore((s) => s.setDirty);
  const setSaveStatus = useEditorStore((s) => s.setSaveStatus);
  const setBookFolderPath = useEditorStore((s) => s.setBookFolderPath);

  const toolRailOpen = useEditorStore((s) => s.toolRailOpen);
  const sidePanelOpen = useEditorStore((s) => s.sidePanelOpen);
  const sidePanelMode = useEditorStore((s) => s.sidePanelMode);

  const openSidePanel = useEditorStore((s) => s.openSidePanel);
  const closeToolRail = useEditorStore((s) => s.closeToolRail);
  const closeSidePanel = useEditorStore((s) => s.closeSidePanel);

  const bookTabs = useTabStore(
    useShallow((s) => s.tabs.filter((t) => t.bookId === book.id)),
  );
  const activeTabId = useTabStore((s) => s.getActiveTabId(book.id));
  const openTab = useTabStore((s) => s.openTab);
  const setActiveTab = useTabStore((s) => s.setActiveTab);
  const closeTab = useTabStore((s) => s.closeTab);
  const updateTabContent = useTabStore((s) => s.updateTabContent);
  const renameTabByPath = useTabStore((s) => s.renameTabByPath);
  const removeTabByPath = useTabStore((s) => s.removeTabByPath);
  const setTabGroup = useTabStore((s) => s.setTabGroup);
  const ungroupTabs = useTabStore((s) => s.ungroupTabs);

  /** 标签页临时分组：折叠状态与右键菜单（仅本次打开期间有效） */
  const [collapsedTabGroups, setCollapsedTabGroups] = useState<Set<string>>(
    () => new Set(),
  );
  const [tabMenu, setTabMenu] = useState<{
    tabId: string;
    x: number;
    y: number;
    newGroup: string;
  } | null>(null);
  const [groupMenu, setGroupMenu] = useState<{
    group: string;
    x: number;
    y: number;
  } | null>(null);

  const tabGroupNames = useMemo(() => {
    const names: string[] = [];
    for (const t of bookTabs) {
      if (t.group && !names.includes(t.group)) names.push(t.group);
    }
    return names;
  }, [bookTabs]);

  const tabBarItems = useMemo(() => {
    type Item =
      | { kind: "group"; group: string; count: number; color: string; collapsed: boolean }
      | { kind: "tab"; tab: (typeof bookTabs)[number]; color: string | null };
    const items: Item[] = [];
    tabGroupNames.forEach((group, i) => {
      const color = TAB_GROUP_COLORS[i % TAB_GROUP_COLORS.length];
      const members = bookTabs.filter((t) => t.group === group);
      const collapsed = collapsedTabGroups.has(`${book.id}\u0000${group}`);
      items.push({ kind: "group", group, count: members.length, color, collapsed });
      for (const tab of members) {
        if (!collapsed || tab.id === activeTabId) items.push({ kind: "tab", tab, color });
      }
    });
    for (const tab of bookTabs) {
      if (!tab.group) items.push({ kind: "tab", tab, color: null });
    }
    return items;
  }, [bookTabs, tabGroupNames, collapsedTabGroups, book.id, activeTabId]);

  const foreshadowRecords = useForeshadowingStore((s) => s.records);
  const loadForeshadowBook = useForeshadowingStore((s) => s.loadBook);
  const addForeshadowRecord = useForeshadowingStore((s) => s.addRecord);
  const migrateForeshadowUntitled = useForeshadowingStore(
    (s) => s.migrateUntitledPath,
  );
  const removeForeshadowForDoc = useForeshadowingStore(
    (s) => s.removeRecordsForDeletedDoc,
  );
  const renameForeshadowDoc = useForeshadowingStore((s) => s.renameDocPath);
  const reconcileForeshadowDoc = useForeshadowingStore((s) => s.reconcileDoc);

  const [associations, setAssociations] = useState<AssociationRecord[]>(() =>
    loadAssociations(),
  );
  const [anchorDraft, setAnchorDraft] = useState<{
    from: number;
    to: number;
    quote: string;
    body: string;
    scopeGlobal: boolean;
  } | null>(null);

  const [foreshadowDraft, setForeshadowDraft] = useState<{
    from: number;
    to: number;
    quote: string;
    tag: string;
  } | null>(null);

  const [globalAssocOverlayOpen, setGlobalAssocOverlayOpen] = useState(false);

  const visibleStickies = useMemo(
    () => stickiesVisible(associations, book.id),
    [associations, book.id],
  );

  const syncingFromTabRef = useRef(false);
  const chapterLibraryRef = useRef<ChapterLibraryPanelHandle | null>(null);
  const chapterScrollRef = useRef<HTMLDivElement | null>(null);
  const chapterDragScroll = useDragToScroll(chapterScrollRef);
  const outlineScrollRef = useRef<HTMLDivElement | null>(null);
  const outlineDragScroll = useDragToScroll(outlineScrollRef);
  const outlineDocListRef = useRef<OutlineDocListHandle | null>(null);
  const [chapterLayoutVersion, setChapterLayoutVersion] = useState(0);

  const [docs, setDocs] = useState<DocumentItem[]>([]);
  const docsRef = useRef<DocumentItem[]>([]);
  const [docsLoading, setDocsLoading] = useState(false);
  /** 当前 docs 列表属于哪本书（换书后、新列表载入前为旧值） */
  const [docsLoadedFor, setDocsLoadedFor] = useState<string | null>(null);
  const [docsError, setDocsError] = useState<string | null>(null);

  const [creatingChapter, setCreatingChapter] = useState(false);
  const [creatingOutline, setCreatingOutline] = useState(false);
  const [newDocTitle, setNewDocTitle] = useState("");
  const [createDocError, setCreateDocError] = useState<string | null>(null);
  const [createDocSubmitting, setCreateDocSubmitting] = useState(false);

  const [libraryOpen, setLibraryOpen] = useState(true);
  const [libraryPanelWidthPx, setLibraryPanelWidthPx] = useState(() => {
    const saved = localStorage.getItem(LIBRARY_PANEL_WIDTH_KEY);
    const n = saved ? Number(saved) : NaN;
    if (Number.isFinite(n) && n >= MIN_LIBRARY_W) return Math.round(n);
    return DEFAULT_LIBRARY_W;
  });
  /** null = 大纲区按内容自适应（最多 40%）；数字 = 用户拖动分隔条后的固定高度 */
  const [outlineSectionHeightPx, setOutlineSectionHeightPx] = useState<
    number | null
  >(() => {
    const saved = localStorage.getItem(LIBRARY_OUTLINE_HEIGHT_KEY);
    const n = saved ? Number(saved) : NaN;
    return Number.isFinite(n) && n >= MIN_OUTLINE_SECTION_H ? Math.round(n) : null;
  });
  const outlineSectionRef = useRef<HTMLDivElement | null>(null);
  const outlineDragRef = useRef<{ startY: number; startH: number; maxH: number } | null>(
    null,
  );
  const [deletingDocPath, setDeletingDocPath] = useState<string | null>(null);
  const [confirmingDocPath, setConfirmingDocPath] = useState<string | null>(
    null,
  );

  const [renamingDocPath, setRenamingDocPath] = useState<string | null>(null);
  const [renameTitle, setRenameTitle] = useState("");

  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [pendingSubmitting, setPendingSubmitting] = useState(false);

  /** 未命名文稿首次保存时的「保存为章节」对话框 */
  const [saveChapterDialog, setSaveChapterDialog] = useState<{
    title: string;
    error: string | null;
    submitting: boolean;
  } | null>(null);
  const saveChapterResolverRef = useRef<((ok: boolean) => void) | null>(null);
  const saveChapterPromiseRef = useRef<Promise<boolean> | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<SearchResultItem[]>([]);

  const [dailyTarget, setDailyTarget] = useState(() =>
    resolveWritingTarget(book.id),
  );

  const [referenceTab, setReferenceTab] = useState<"outline" | "chapter">(
    "outline",
  );

  const refFilePath = useReferencePaneStore((s) => s.filePath);
  const refFileName = useReferencePaneStore((s) => s.fileName);
  const refContent = useReferencePaneStore((s) => s.content);
  const refWordCount = useReferencePaneStore((s) => s.wordCount);
  const refIsDirty = useReferencePaneStore((s) => s.isDirty);
  const clearReferencePane = useReferencePaneStore((s) => s.clear);
  const setReferenceFile = useReferencePaneStore((s) => s.setFile);

  const [sidePanelWidthPx, setSidePanelWidthPx] = useState(() => {
    const saved = localStorage.getItem(SIDE_PANEL_WIDTH_KEY);
    const n = saved ? Number(saved) : NaN;
    if (Number.isFinite(n) && n >= MIN_SIDE_W) return Math.round(n);
    return DEFAULT_SIDE_W;
  });

  const [referenceSplitWidthPx, setReferenceSplitWidthPx] = useState(() => {
    const saved = localStorage.getItem(REFERENCE_SPLIT_WIDTH_KEY);
    const n = saved ? Number(saved) : NaN;
    if (Number.isFinite(n) && n >= MIN_EDITOR_SPLIT_W) return Math.round(n);
    return DEFAULT_REF_SPLIT_W;
  });

  const rowContainerRef = useRef<HTMLDivElement>(null);
  const libraryPanelRef = useRef<HTMLDivElement>(null);

  /** 章节栏顶部的「切换书籍」下拉列表 */
  const [allBooks, setAllBooks] = useState<Book[]>([]);
  const refreshAllBooks = useCallback(async () => {
    try {
      setAllBooks(await listBooks());
    } catch (err) {
      console.error("读取书籍列表失败", err);
    }
  }, []);
  useEffect(() => {
    void refreshAllBooks();
  }, [book.id, refreshAllBooks]);
  // 书很多时，下拉选项不必随写页每次刷新重建
  const bookSwitchOptions = useMemo(
    () =>
      (allBooks.some((b) => b.id === book.id) ? allBooks : [book, ...allBooks]).map(
        (b) => (
          <option key={b.id} value={b.id}>
            {b.title}
          </option>
        ),
      ),
    [allBooks, book],
  );
  const editorSplitRef = useRef<HTMLDivElement>(null);
  const draggingSplitRef = useRef(false);
  const draggingLibraryRef = useRef(false);
  const draggingRefSplitRef = useRef(false);
  const libraryDragRafRef = useRef<number | null>(null);
  const libraryPendingWRef = useRef<number | null>(null);
  const sidePanelDragRafRef = useRef<number | null>(null);
  const refSplitDragRafRef = useRef<number | null>(null);
  const sidePanelPendingWRef = useRef<number | null>(null);
  const refSplitPendingWRef = useRef<number | null>(null);
  const pendingTabSyncRef = useRef<{
    tabId: string;
    content: string;
    isDirty: boolean;
    fileName: string;
    filePath: string;
  } | null>(null);
  const prevFilePathForMigrateRef = useRef<string | null>(null);
  const foreshadowJumpRef = useRef<{
    docPath: string;
    from: number;
    to: number;
  } | null>(null);

  const showSidePanel = sidePanelOpen;
  const showToolRail = toolRailOpen && !showSidePanel;

  const { displayWords, displayDurationMs } = useWritingTracker({
    bookId: book.id,
    filePath,
    wordCount: liveWordCount,
    referenceFilePath: refFilePath,
    referenceWordCount: refWordCount,
  });

  useLayoutEffect(() => {
    docsRef.current = docs;
  }, [docs]);

  const tabsRef = useRef(bookTabs);
  useLayoutEffect(() => {
    tabsRef.current = bookTabs;
  }, [bookTabs]);

  useEffect(() => {
    localStorage.setItem(LIBRARY_PANEL_WIDTH_KEY, String(libraryPanelWidthPx));
  }, [libraryPanelWidthPx]);

  useEffect(() => {
    if (outlineSectionHeightPx === null) {
      localStorage.removeItem(LIBRARY_OUTLINE_HEIGHT_KEY);
    } else {
      localStorage.setItem(LIBRARY_OUTLINE_HEIGHT_KEY, String(outlineSectionHeightPx));
    }
  }, [outlineSectionHeightPx]);

  useEffect(() => {
    localStorage.setItem(SIDE_PANEL_WIDTH_KEY, String(sidePanelWidthPx));
  }, [sidePanelWidthPx]);

  useEffect(() => {
    localStorage.setItem(
      REFERENCE_SPLIT_WIDTH_KEY,
      String(referenceSplitWidthPx),
    );
  }, [referenceSplitWidthPx]);

  useLayoutEffect(() => {
    if (!showSidePanel || !rowContainerRef.current) return;
    const rect = rowContainerRef.current.getBoundingClientRect();
    const maxW = Math.max(
      MIN_SIDE_W,
      rect.width - MIN_EDITOR_SPLIT_W - SPLIT_DIVIDER_W,
    );
    setSidePanelWidthPx((w) => Math.min(Math.max(MIN_SIDE_W, w), maxW));
  }, [showSidePanel]);

  useLayoutEffect(() => {
    if (!refFilePath || !editorSplitRef.current) return;
    const rect = editorSplitRef.current.getBoundingClientRect();
    const maxW = Math.max(
      MIN_EDITOR_SPLIT_W,
      rect.width - MIN_EDITOR_SPLIT_W - SPLIT_DIVIDER_W,
    );
    setReferenceSplitWidthPx((w) =>
      Math.min(Math.max(MIN_EDITOR_SPLIT_W, w), maxW),
    );
  }, [refFilePath]);

  useEffect(() => {
    const flushLibraryWidth = () => {
      const w = libraryPendingWRef.current;
      if (w !== null) setLibraryPanelWidthPx(w);
    };
    const flushSidePanelWidth = () => {
      const w = sidePanelPendingWRef.current;
      if (w !== null) setSidePanelWidthPx(w);
    };
    const flushRefSplitWidth = () => {
      const w = refSplitPendingWRef.current;
      if (w !== null) setReferenceSplitWidthPx(w);
    };
    const onMove = (e: PointerEvent) => {
      if (draggingLibraryRef.current && libraryPanelRef.current) {
        const rect = libraryPanelRef.current.getBoundingClientRect();
        const maxW = Math.max(
          MIN_LIBRARY_W,
          Math.min(
            MAX_LIBRARY_W,
            window.innerWidth - rect.left - MIN_EDITOR_SPLIT_W - SPLIT_DIVIDER_W,
          ),
        );
        const raw = e.clientX - rect.left;
        const clamped = Math.min(Math.max(MIN_LIBRARY_W, raw), maxW);
        libraryPendingWRef.current = clamped;
        if (libraryDragRafRef.current !== null) return;
        libraryDragRafRef.current = requestAnimationFrame(() => {
          libraryDragRafRef.current = null;
          flushLibraryWidth();
        });
      }
      if (draggingSplitRef.current && rowContainerRef.current) {
        const rect = rowContainerRef.current.getBoundingClientRect();
        const maxW = Math.max(
          MIN_SIDE_W,
          rect.width - MIN_EDITOR_SPLIT_W - SPLIT_DIVIDER_W,
        );
        const raw = rect.right - e.clientX;
        const clamped = Math.min(Math.max(MIN_SIDE_W, raw), maxW);
        sidePanelPendingWRef.current = clamped;
        if (sidePanelDragRafRef.current !== null) return;
        sidePanelDragRafRef.current = requestAnimationFrame(() => {
          sidePanelDragRafRef.current = null;
          flushSidePanelWidth();
        });
      }
      if (draggingRefSplitRef.current && editorSplitRef.current) {
        const rect = editorSplitRef.current.getBoundingClientRect();
        const maxW = Math.max(
          MIN_EDITOR_SPLIT_W,
          rect.width - MIN_EDITOR_SPLIT_W - SPLIT_DIVIDER_W,
        );
        const raw = rect.right - e.clientX;
        const clamped = Math.min(Math.max(MIN_EDITOR_SPLIT_W, raw), maxW);
        refSplitPendingWRef.current = clamped;
        if (refSplitDragRafRef.current !== null) return;
        refSplitDragRafRef.current = requestAnimationFrame(() => {
          refSplitDragRafRef.current = null;
          flushRefSplitWidth();
        });
      }
    };
    const onUp = () => {
      draggingLibraryRef.current = false;
      draggingSplitRef.current = false;
      draggingRefSplitRef.current = false;
      if (libraryDragRafRef.current !== null) {
        cancelAnimationFrame(libraryDragRafRef.current);
        libraryDragRafRef.current = null;
      }
      if (sidePanelDragRafRef.current !== null) {
        cancelAnimationFrame(sidePanelDragRafRef.current);
        sidePanelDragRafRef.current = null;
      }
      if (refSplitDragRafRef.current !== null) {
        cancelAnimationFrame(refSplitDragRafRef.current);
        refSplitDragRafRef.current = null;
      }
      flushLibraryWidth();
      flushSidePanelWidth();
      flushRefSplitWidth();
      libraryPendingWRef.current = null;
      sidePanelPendingWRef.current = null;
      refSplitPendingWRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  useEffect(() => {
    const reloadTarget = () => {
      setDailyTarget(resolveWritingTarget(book.id));
    };
    reloadTarget();
    const onCustom = (ev: Event) => {
      const d = (ev as CustomEvent<{ scopeKey?: string }>).detail;
      if (
        d?.scopeKey === undefined ||
        d.scopeKey === "all" ||
        d.scopeKey === book.id
      ) {
        reloadTarget();
      }
    };
    const onVis = () => {
      if (document.visibilityState === "visible") reloadTarget();
    };
    window.addEventListener("writing-target-changed", onCustom);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("writing-target-changed", onCustom);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [book.id]);

  const chapterDocs = useMemo(
    () => docs.filter((doc) => doc.kind === "chapter"),
    [docs],
  );


  const sidebarLivePath =
    filePath && isPathInBook(filePath, book.folderPath) ? filePath : null;

  const refSidebarActivePath =
    refFilePath && isPathInBook(refFilePath, book.folderPath)
      ? refFilePath
      : null;

  const sidebarLiveWordCounts = useMemo(() => {
    const map: Record<string, number> = {};
    if (sidebarLivePath) {
      map[sidebarLivePath] = liveWordCount;
    }
    if (refSidebarActivePath) {
      map[refSidebarActivePath] = refWordCount;
    }
    return map;
  }, [
    sidebarLivePath,
    liveWordCount,
    refSidebarActivePath,
    refWordCount,
  ]);

  // 章节栏各行的高亮 / 未保存标记 / 实时字数交给行自己订阅，章节栏本身不必随之整列重渲染
  useLayoutEffect(() => {
    useSidebarRowStore.setState({
      activePath: sidebarLivePath,
      refActivePath: refSidebarActivePath,
      activeDirty: isDirty,
      liveWordCounts: sidebarLiveWordCounts,
    });
  }, [sidebarLivePath, refSidebarActivePath, isDirty, sidebarLiveWordCounts]);

  const outlineDocs = useMemo(
    () => docs.filter((doc) => doc.kind === "outline"),
    [docs],
  );

  // 快照只用来触发重算；计算时读 store 里此刻的正文，保证锚点位置与编辑器当前文本一致
  const foreshadowAnchorsRaw = useMemo(
    () =>
      anchorsForDocumentPath(
        useEditorStore.getState().content,
        foreshadowRecords,
        filePath,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [content, foreshadowRecords, filePath],
  );
  const foreshadowAnchors = useStableAnchors(foreshadowAnchorsRaw);

  const associationAnchorsRaw = useMemo(
    () => anchorsForDocument(associations, book.id, filePath),
    [associations, book.id, filePath],
  );
  const associationAnchors = useStableAnchors(associationAnchorsRaw);

  /** 仅随「文档增删/路径」变化，不随每键字数更新而变，避免搜索侧栏对全库重复读盘 */
  const docsIdentityForSearch = useMemo(
    () => docs.map((d) => d.path).join("\0"),
    [docs],
  );

  const loadDocs = useCallback(async () => {
    try {
      setDocsLoading(true);
      setDocsError(null);

      const nextDocs = await listDocuments(book.folderPath);
      const tabSnapshot = useTabStore.getState().tabs;
      const merged = nextDocs.map((doc) => {
        const tab = tabSnapshot.find((t) => t.filePath === doc.path);
        if (tab && isPathInBook(tab.filePath, book.folderPath)) {
          return { ...doc, wordCount: countWords(tab.content) };
        }
        return doc;
      });
      setDocs(merged);
      setDocsLoadedFor(book.folderPath);
      setChapterLayoutVersion((v) => v + 1);
    } catch (err) {
      console.error(err);
      setDocsError(String(err));
    } finally {
      setDocsLoading(false);
    }
  }, [book.folderPath]);

  const handleSave = useCallback(async () => {
    if (!filePath) return true;

    if (isVirtualUntitledPath(filePath)) {
      // 未命名文稿：先询问章节名，再保存为本书章节（不再自动生成 Untitled.md）
      if (saveChapterPromiseRef.current) return saveChapterPromiseRef.current;
      const promise = new Promise<boolean>((resolve) => {
        saveChapterResolverRef.current = resolve;
      });
      saveChapterPromiseRef.current = promise;
      setSaveChapterDialog({ title: "", error: null, submitting: false });
      return promise;
    }

    // 保存此刻最新的正文（而不是渲染时的快照），且必须与 store 当前文档一致
    const latest = useEditorStore.getState();
    if (latest.filePath !== filePath) return true;
    const text = latest.content;

    try {
      setSaveStatus("saving");
      await saveFileContent(filePath, text);
      // 保存期间又输入了新内容：保持「未保存」，让自动保存再存一次
      const after = useEditorStore.getState();
      const stillSame = after.filePath === filePath && after.content === text;
      if (stillSame) {
        setDirty(false);
        setSaveStatus("saved");
      } else {
        setSaveStatus("unsaved");
      }

      if (activeTabId) {
        updateTabContent(activeTabId, {
          content: text,
          isDirty: !stillSame,
          fileName,
          filePath,
        });
      }

      return true;
    } catch (err) {
      console.error("save failed", err);
      setSaveStatus("unsaved");
      return false;
    }
  }, [
    filePath,
    activeTabId,
    fileName,
    setFile,
    setDirty,
    setSaveStatus,
    updateTabContent,
    book.folderPath,
    loadDocs,
  ]);

  const openDocNow = useCallback(
    async (doc: DocumentItem) => {
      try {
        const fileContent = await readFile(doc.path);

        openTab(book.id, {
          filePath: doc.path,
          fileName: doc.name,
          content: fileContent,
        });

        setFile({
          filePath: doc.path,
          fileName: doc.name,
          content: fileContent,
        });
        setDirty(false);
        setSaveStatus("saved");
      } catch (err) {
        console.error(err);
      }
    },
    [book.id, openTab, setFile, setDirty, setSaveStatus],
  );

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "l"
      ) {
        e.preventDefault();
        onExitToLibrary();
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onExitToLibrary]);


  const syncEditorFromBookTab = useCallback(() => {
    syncingFromTabRef.current = true;
    const tabId = useTabStore.getState().getActiveTabId(book.id);
    const tab =
      useTabStore.getState().tabs.find((item) => item.id === tabId) ?? null;

    if (!tab) {
      setFile({
        filePath: null,
        fileName: "",
        content: "",
      });
      setDirty(false);
      setSaveStatus("idle");
    } else {
      setFile(
        {
          filePath: tab.filePath,
          fileName: tab.fileName,
          content: tab.content,
        },
        { isDirty: tab.isDirty },
      );
      setSaveStatus(tab.isDirty ? "unsaved" : "saved");
    }

    window.setTimeout(() => {
      syncingFromTabRef.current = false;
    }, 0);
  }, [book.id, setFile, setDirty, setSaveStatus]);

  /**
   * 切换书籍或离开写作页前，立即保存还在等待自动保存（1 秒防抖）的内容，
   * 避免主编辑区 / 参照分屏刚写的字丢失。
   */
  const flushPendingSaves = useCallback(() => {
    const ed = useEditorStore.getState();
    if (ed.filePath && ed.isDirty && !isVirtualUntitledPath(ed.filePath)) {
      const fp = ed.filePath;
      const text = ed.content;
      void saveFileContent(fp, text)
        .then(() => {
          const t = useTabStore.getState().tabs.find((x) => x.filePath === fp);
          if (t && t.content === text) {
            updateTabContent(t.id, {
              content: text,
              isDirty: false,
              fileName: t.fileName,
              filePath: fp,
            });
          }
        })
        .catch((err) => console.error("切换前保存失败", err));
    }
    const ref = useReferencePaneStore.getState();
    if (ref.filePath && ref.isDirty) {
      void saveFileContent(ref.filePath, ref.content).catch((err) =>
        console.error("参照分屏切换前保存失败", err),
      );
    }
  }, [updateTabContent]);

  const flushPendingSavesRef = useRef(flushPendingSaves);
  flushPendingSavesRef.current = flushPendingSaves;
  useEffect(() => {
    return () => flushPendingSavesRef.current();
  }, []);

  const prevBookIdRef = useRef(book.id);
  useEffect(() => {
    if (prevBookIdRef.current === book.id) return;
    prevBookIdRef.current = book.id;
    flushPendingSaves();
    clearReferencePane();
    syncEditorFromBookTab();
  }, [book.id, clearReferencePane, syncEditorFromBookTab, flushPendingSaves]);

  /**
   * 未命名文稿只用于「本书还没有章节」的情况：
   * - 无章节且无标签页 → 打开内存中的未命名文稿
   * - 有章节 → 关闭未改动的未命名文稿；若没有其他标签页，按侧栏顺序打开第一章
   */
  const bookTabCount = bookTabs.length;
  const docsReady = docsLoadedFor === book.folderPath;
  const untitledTab =
    bookTabs.find((t) => t.filePath === virtualUntitledPath(book.id)) ?? null;
  const untitledDirty = untitledTab
    ? untitledTab.id === activeTabId
      ? isDirty
      : untitledTab.isDirty
    : false;
  const autoOpeningChapterRef = useRef(false);

  useEffect(() => {
    if (!docsReady) return;

    if (chapterDocs.length === 0) {
      if (bookTabCount > 0) return;
      const showWelcome = !hasGlobalWelcomeBeenShown();
      openTab(book.id, {
        filePath: virtualUntitledPath(book.id),
        fileName: UNTITLED_DISPLAY_NAME,
        content: showWelcome ? DEFAULT_WELCOME_MARKDOWN : "",
      });
      if (showWelcome) markGlobalWelcomeShown();
      return;
    }

    let remainingTabs = bookTabCount;
    if (untitledTab && !untitledDirty) {
      closeTab(book.id, untitledTab.id);
      remainingTabs -= 1;
    }
    if (remainingTabs > 0 || autoOpeningChapterRef.current) return;

    autoOpeningChapterRef.current = true;
    const chapterPaths = chapterDocs.map((d) => d.path);
    void (async () => {
      try {
        let firstPath: string | null = chapterPaths[0] ?? null;
        try {
          const layout = normalizeVolumeLayout(
            await getChapterLayout(book.folderPath, chapterPaths),
          );
          firstPath = firstChapterPathInLayout(layout, chapterPaths);
        } catch (err) {
          console.error("读取章节顺序失败，按文件顺序打开", err);
        }
        const doc = chapterDocs.find((d) => d.path === firstPath);
        if (doc && useTabStore.getState().getBookTabs(book.id).length === 0) {
          await openDocNow(doc);
        }
      } finally {
        autoOpeningChapterRef.current = false;
      }
    })();
  }, [
    docsReady,
    chapterDocs,
    bookTabCount,
    untitledTab,
    untitledDirty,
    book.id,
    book.folderPath,
    openTab,
    closeTab,
    openDocNow,
  ]);

  useEffect(() => {
    setBookFolderPath(book.folderPath);
    return () => setBookFolderPath(null);
  }, [book.folderPath, setBookFolderPath]);

  useEffect(() => {
    void loadDocs();
  }, [book.folderPath, loadDocs]);

  useEffect(() => {
    void loadForeshadowBook(book.folderPath);
  }, [book.folderPath, loadForeshadowBook]);

  useEffect(() => {
    const prev = prevFilePathForMigrateRef.current;
    if (
      prev &&
      isVirtualUntitledPath(prev) &&
      filePath &&
      !isVirtualUntitledPath(filePath) &&
      prev !== filePath
    ) {
      setAssociations((items) => {
        const next = migrateAssociationDocPath(items, book.id, prev, filePath);
        saveAssociations(next);
        return next;
      });
      void migrateForeshadowUntitled(
        prev,
        filePath,
        fileNameFromDiskPath(filePath),
      );
      void loadDocs();
    }
    prevFilePathForMigrateRef.current = filePath;
  }, [filePath, book.id, loadDocs, migrateForeshadowUntitled]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [handleSave]);

  useEffect(() => {
    if (!filePath || !isDirty) return;

    setSaveStatus("unsaved");

    // 未命名文稿不自动保存：需用户 ⌘S 并填写章节名
    if (isVirtualUntitledPath(filePath)) return;

    // 自动保存：最后一次输入停顿 1 秒后保存。直接订阅 store 重新计时，
    // 不依赖写作页重渲染（写作页只拿节流快照，不会每键渲染）
    let timer = window.setTimeout(() => {
      void handleSave();
    }, 1000);
    const unsub = useEditorStore.subscribe((s, prev) => {
      if (s.content === prev.content) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void handleSave();
      }, 1000);
    });

    return () => {
      unsub();
      window.clearTimeout(timer);
    };
  }, [filePath, isDirty, handleSave]);

  useEffect(() => {
    if (!filePath || isVirtualUntitledPath(filePath)) return;
    const t = window.setTimeout(() => {
      const latest = useEditorStore.getState();
      if (latest.filePath !== filePath) return;
      void reconcileForeshadowDoc(filePath, latest.content);
    }, 1800);
    return () => window.clearTimeout(t);
  }, [filePath, content, reconcileForeshadowDoc]);

  useEffect(() => {
    const j = foreshadowJumpRef.current;
    if (!j || filePath !== j.docPath) return;
    const id = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        getMarkdownEditorHandle()?.selectRange(j.from, j.to);
        foreshadowJumpRef.current = null;
      });
    });
    return () => cancelAnimationFrame(id);
  }, [filePath, content]);

  const markRefSaved = useReferencePaneStore((s) => s.markSaved);

  useEffect(() => {
    if (!refFilePath || !refIsDirty) return;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          await saveFileContent(refFilePath, refContent);
          markRefSaved();
        } catch (err) {
          console.error("参照分屏保存失败", err);
        }
      })();
    }, 1000);

    return () => {
      window.clearTimeout(timer);
    };
  }, [refFilePath, refContent, refIsDirty, markRefSaved]);

  useEffect(() => {
    clearReferencePane();
  }, [book.id, clearReferencePane]);

  useEffect(() => {
    setDocs((prev) => {
      const updates = new Map<string, number>();
      if (filePath && isPathInBook(filePath, book.folderPath)) {
        updates.set(filePath, liveWordCount);
      }
      if (refFilePath && isPathInBook(refFilePath, book.folderPath)) {
        updates.set(refFilePath, refWordCount);
      }
      if (updates.size === 0) return prev;

      let changed = false;
      const next = prev.map((doc) => {
        const wc = updates.get(doc.path);
        if (wc !== undefined && doc.wordCount !== wc) {
          changed = true;
          return { ...doc, wordCount: wc };
        }
        return doc;
      });
      return changed ? next : prev;
    });
  }, [
    filePath,
    refFilePath,
    liveWordCount,
    refWordCount,
    book.folderPath,
  ]);

  useEffect(() => {
    let cancelled = false;

    const runSearch = async () => {
      if (sidePanelMode !== "search") return;

      const query = searchQuery.trim();
      if (!query) {
        setSearchResults([]);
        setSearching(false);
        return;
      }

      try {
        setSearching(true);

        // 输入停顿后再搜，避免每打一个字就把全书读一遍
        await new Promise((resolve) => window.setTimeout(resolve, 250));
        if (cancelled) return;

        const regex = new RegExp(escapeRegExp(query), "gi");
        const docList = docsRef.current;
        const filtered: SearchResultItem[] = [];
        // 分批读取：上千章时不一次性发出上千个读盘请求，关键词改变后也能及时停下
        const BATCH = 32;
        for (let i = 0; i < docList.length; i += BATCH) {
          const batch = await Promise.all(
            docList.slice(i, i + BATCH).map(async (doc) => {
              try {
                const text = await readFile(doc.path);
                const matches = text.match(regex);
                const matchCount = matches?.length ?? 0;

                if (matchCount === 0) return null;

                return {
                  doc,
                  matchCount,
                  snippet: buildSnippet(text, query),
                } satisfies SearchResultItem;
              } catch (err) {
                console.error("搜索读取失败", doc.path, err);
                return null;
              }
            }),
          );
          if (cancelled) return;
          for (const item of batch) if (item) filtered.push(item);
        }

        filtered.sort((a, b) => {
          if (b.matchCount !== a.matchCount) {
            return b.matchCount - a.matchCount;
          }
          return a.doc.name.localeCompare(b.doc.name);
        });

        setSearchResults(filtered);
      } finally {
        if (!cancelled) {
          setSearching(false);
        }
      }
    };

    void runSearch();

    return () => {
      cancelled = true;
    };
  }, [sidePanelMode, searchQuery, docsIdentityForSearch]);

  useEffect(() => {
    syncingFromTabRef.current = true;

    const tab =
      useTabStore.getState().tabs.find((item) => item.id === activeTabId) ??
      null;

    if (!tab) {
      setFile({
        filePath: null,
        fileName: "",
        content: "",
      });
      setDirty(false);
      setSaveStatus("idle");
      window.setTimeout(() => {
        syncingFromTabRef.current = false;
      }, 0);
      return;
    }

    setFile(
      {
        filePath: tab.filePath,
        fileName: tab.fileName,
        content: tab.content,
      },
      { isDirty: tab.isDirty },
    );

    window.setTimeout(() => {
      syncingFromTabRef.current = false;
    }, 0);
  }, [activeTabId, setFile, setDirty, setSaveStatus]);

  /**
   * 把编辑区内容同步回标签页缓存（300ms 防抖）。
   * 直接订阅 store 而不是依赖渲染：pendingTabSyncRef 每次输入都保持最新，
   * 写作页本身不用跟着每键重渲染；切换标签时下面的清理逻辑仍会立即写回。
   */
  useEffect(() => {
    let timer: number | undefined;

    const writePending = () => {
      const pending = pendingTabSyncRef.current;
      if (!pending) return;
      const tab = useTabStore.getState().tabs.find((t) => t.id === pending.tabId);
      // 只写回仍指向同一文档的标签，防止把一篇的正文写进另一篇的标签
      if (!tab || tab.filePath !== pending.filePath) return;
      updateTabContent(pending.tabId, {
        content: pending.content,
        isDirty: pending.isDirty,
        fileName: pending.fileName,
        filePath: pending.filePath,
      });
    };

    const unsub = useEditorStore.subscribe((s, prev) => {
      if (
        s.content === prev.content &&
        s.isDirty === prev.isDirty &&
        s.fileName === prev.fileName &&
        s.filePath === prev.filePath
      ) {
        return;
      }
      if (syncingFromTabRef.current) return;
      if (!s.filePath) return;
      const tabId = useTabStore.getState().getActiveTabId(book.id);
      if (!tabId) return;

      const prevPending = pendingTabSyncRef.current;
      if (prevPending && prevPending.tabId !== tabId) {
        // 已切到别的标签：先把上一个标签还没写回的内容写回去
        if (timer !== undefined) window.clearTimeout(timer);
        timer = undefined;
        writePending();
      }

      pendingTabSyncRef.current = {
        tabId,
        content: s.content,
        isDirty: s.isDirty,
        fileName: s.fileName,
        filePath: s.filePath,
      };

      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        const pending = pendingTabSyncRef.current;
        if (!pending) return;
        if (pending.tabId !== useTabStore.getState().getActiveTabId(book.id)) return;
        writePending();
      }, 300);
    });

    return () => {
      unsub();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [book.id, updateTabContent]);

  useEffect(() => {
    return () => {
      const pending = pendingTabSyncRef.current;
      if (!pending || syncingFromTabRef.current) return;

      updateTabContent(pending.tabId, {
        content: pending.content,
        isDirty: pending.isDirty,
        fileName: pending.fileName,
        filePath: pending.filePath,
      });

      if (
        pending.filePath &&
        isPathInBook(pending.filePath, book.folderPath)
      ) {
        const wc = countWords(pending.content);
        setDocs((prev) =>
          prev.map((doc) =>
            doc.path === pending.filePath ? { ...doc, wordCount: wc } : doc,
          ),
        );
      }
    };
  }, [activeTabId, updateTabContent, book.folderPath]);

  const handleOpenDoc = async (doc: DocumentItem) => {
    if (renamingDocPath) return;

    if (filePath === doc.path) {
      setRenamingDocPath(doc.path);
      setRenameTitle(doc.name.replace(/\.md$/i, ""));
      return;
    }

    if (isDirty) {
      setPendingAction({ type: "openDoc", doc });
      return;
    }

    await openDocNow(doc);
  };

  // 传给章节栏的回调保持引用不变（章节栏是 memo 组件），调用时总是执行最新的逻辑
  const stableOpenDoc = useStableCallback((doc: DocumentItem) => {
    void handleOpenDoc(doc);
  });
  const stableDeleteDoc = useStableCallback((doc: DocumentItem) => {
    void handleDeleteDoc(doc);
  });
  const stableSubmitRename = useStableCallback((doc: DocumentItem) => {
    void handleSubmitRename(doc);
  });
  const stableCancelRename = useStableCallback(() => {
    setRenamingDocPath(null);
    setRenameTitle("");
  });
  const stableStartRenameChapter = useStableCallback((doc: DocumentItem) => {
    setRenamingDocPath(doc.path);
    setRenameTitle(doc.name.replace(/\.md$/i, ""));
  });

  const handleBackRequest = () => {
    if (isDirty) {
      setPendingAction({ type: "back" });
      return;
    }

    onBack();
  };

  const handleConfirmPendingAction = async () => {
    if (!pendingAction) return;

    try {
      setPendingSubmitting(true);

      const ok = await handleSave();
      if (!ok) return;

      if (pendingAction.type === "openDoc") {
        await openDocNow(pendingAction.doc);
      } else if (pendingAction.type === "back") {
        onBack();
      }
    } finally {
      setPendingSubmitting(false);
      setPendingAction(null);
    }
  };

  const handleCancelPendingAction = () => {
    setPendingAction(null);
  };

  const finishSaveChapterDialog = (ok: boolean) => {
    const resolve = saveChapterResolverRef.current;
    saveChapterResolverRef.current = null;
    saveChapterPromiseRef.current = null;
    setSaveChapterDialog(null);
    resolve?.(ok);
  };

  const handleSubmitSaveChapter = async () => {
    const dlg = saveChapterDialog;
    if (!dlg || dlg.submitting) return;
    const title = dlg.title.trim();
    if (!title) {
      setSaveChapterDialog({ ...dlg, error: "请输入章节名" });
      return;
    }
    setSaveChapterDialog({ ...dlg, submitting: true, error: null });

    const vpath = virtualUntitledPath(book.id);
    const text = useEditorStore.getState().content;

    let created: DocumentItem;
    try {
      setSaveStatus("saving");
      created = await createDocument(book.folderPath, title, "chapter");
    } catch (err) {
      setSaveStatus("unsaved");
      setSaveChapterDialog({ ...dlg, submitting: false, error: String(err) });
      return;
    }

    try {
      await saveFileContent(created.path, text);
    } catch (err) {
      console.error("save untitled as chapter failed", err);
      setSaveStatus("unsaved");
      setSaveChapterDialog({
        ...dlg,
        submitting: false,
        error: `章节已创建，但写入内容失败：${String(err)}`,
      });
      void loadDocs();
      return;
    }

    const tab = useTabStore
      .getState()
      .tabs.find((t) => t.bookId === book.id && t.filePath === vpath);
    if (tab) {
      updateTabContent(tab.id, {
        content: text,
        isDirty: false,
        fileName: created.name,
        filePath: created.path,
      });
    }
    if (useEditorStore.getState().filePath === vpath) {
      setFile({
        filePath: created.path,
        fileName: created.name,
        content: text,
      });
      setDirty(false);
    }
    setSaveStatus("saved");
    void loadDocs();
    finishSaveChapterDialog(true);
  };

  const handleAnnotateSelection = () => {
    const sel = getMarkdownEditorHandle()?.getSelection();
    if (!sel || sel.from === sel.to) {
      window.alert("请先选中一段文字");
      return;
    }
    if (!filePath) {
      window.alert("请先打开一篇文档");
      return;
    }
    setAnchorDraft({
      from: sel.from,
      to: sel.to,
      quote: sel.text,
      body: "",
      scopeGlobal: false,
    });
  };

  const handleAddSticky = () => {
    const id = crypto.randomUUID();
    setAssociations((prev) => {
      const next = upsertAssociation(prev, {
        id,
        bookId: book.id,
        docPath: null,
        from: -1,
        to: -1,
        quote: "",
        body: "",
        scope: "book",
        kind: "sticky",
      });
      saveAssociations(next);
      return next;
    });
  };

  const handleAddForeshadow = () => {
    const sel = getMarkdownEditorHandle()?.getSelection();
    if (!sel || sel.from === sel.to) {
      window.alert("请先选中一段文字");
      return;
    }
    if (!filePath) {
      window.alert("请先打开一篇文档");
      return;
    }
    if (isVirtualUntitledPath(filePath)) {
      window.alert("请先保存未命名文档（⌘S），再添加伏笔。");
      return;
    }
    setForeshadowDraft({
      from: sel.from,
      to: sel.to,
      quote: sel.text,
      tag: "",
    });
  };

  const handleSaveForeshadowDraft = () => {
    if (!foreshadowDraft || !filePath) return;
    const tag = foreshadowDraft.tag.trim();
    if (!tag) {
      window.alert("请输入伏笔标签名");
      return;
    }
    const meta = docs.find((d) => d.path === filePath);
    const docKind = meta?.kind ?? "chapter";
    void addForeshadowRecord({
      tag,
      docPath: filePath,
      docName: fileName,
      docKind,
      from: foreshadowDraft.from,
      to: foreshadowDraft.to,
      excerpt: foreshadowDraft.quote,
    });
    setForeshadowDraft(null);
  };

  const handleForeshadowJump = useCallback(
    async (rec: ForeshadowRecord) => {
      const doc = docs.find((d) => d.path === rec.docPath);
      if (!doc) {
        window.alert("该文档已不存在。");
        return;
      }
      let textForResolve = useEditorStore.getState().content;
      if (filePath !== doc.path) {
        try {
          textForResolve = await readFile(doc.path);
        } catch {
          window.alert("无法读取该文档。");
          return;
        }
      }
      const resolved = reconcileRecordPositions(textForResolve, rec);
      const jump = {
        docPath: doc.path,
        from: resolved.from,
        to: resolved.to,
      };

      if (filePath === doc.path) {
        getMarkdownEditorHandle()?.selectRange(resolved.from, resolved.to);
        return;
      }
      if (isDirty) {
        foreshadowJumpRef.current = jump;
        setPendingAction({ type: "openDoc", doc });
        return;
      }
      foreshadowJumpRef.current = jump;
      await openDocNow(doc);
    },
    [docs, filePath, isDirty, openDocNow],
  );

  const handleSaveAnchorDraft = () => {
    if (!anchorDraft || !filePath) return;
    const body = anchorDraft.body.trim();
    if (!body) {
      window.alert("批注内容不能为空");
      return;
    }
    const id = crypto.randomUUID();
    setAssociations((prev) => {
      const next = upsertAssociation(prev, {
        id,
        bookId: book.id,
        docPath: filePath,
        from: anchorDraft.from,
        to: anchorDraft.to,
        quote: anchorDraft.quote,
        body,
        scope: anchorDraft.scopeGlobal ? "global" : "book",
        kind: "anchor",
      });
      saveAssociations(next);
      return next;
    });
    setAnchorDraft(null);
  };

  const handleCreateDoc = async (kind: "chapter" | "outline") => {
    const trimmed = newDocTitle.trim();
    if (!trimmed) {
      setCreateDocError(kind === "chapter" ? "请输入章节名" : "请输入大纲名");
      return;
    }

    try {
      setCreateDocSubmitting(true);
      setCreateDocError(null);

      const created = await createDocument(book.folderPath, trimmed, kind);
      await loadDocs();
      await openDocNow(created);

      setNewDocTitle("");
      setCreatingChapter(false);
      setCreatingOutline(false);
    } catch (err) {
      console.error(err);
      setCreateDocError(String(err));
    } finally {
      setCreateDocSubmitting(false);
    }
  };

  const handleDeleteDoc = async (doc: DocumentItem) => {
    try {
      setDeletingDocPath(doc.path);

      if (filePath === doc.path && isDirty) {
        const ok = await handleSave();
        if (!ok) return;
      }

      await deleteDocument(doc.path);
      await loadDocs();

      void removeForeshadowForDoc(doc.path);

      removeTabByPath(doc.path);

      if (filePath === doc.path) {
        setFile({
          filePath: null,
          fileName: "Untitled.md",
          content: "",
        });
      }
    } catch (err) {
      console.error("delete doc failed", err);
      alert(`删除失败：${String(err)}`);
    } finally {
      setDeletingDocPath(null);
      setConfirmingDocPath(null);
    }
  };

  const handleSubmitRename = async (doc: DocumentItem) => {
    const trimmed = renameTitle.trim();

    if (!trimmed) {
      setRenamingDocPath(null);
      setRenameTitle("");
      return;
    }

    const currentBaseName = doc.name.replace(/\.md$/i, "");
    if (trimmed === currentBaseName) {
      setRenamingDocPath(null);
      setRenameTitle("");
      return;
    }

    try {
      if (filePath === doc.path && isDirty) {
        const ok = await handleSave();
        if (!ok) return;
      }

      const renamed = await renameDocument(doc.path, trimmed);
      if (doc.kind === "chapter") {
        chapterLibraryRef.current?.migrateChapterPath(doc.path, renamed.path);
      } else if (doc.kind === "outline") {
        outlineDocListRef.current?.migrateOutlinePath(doc.path, renamed.path);
      }
      await loadDocs();

      void renameForeshadowDoc(doc.path, renamed.path, renamed.name);

      renameTabByPath(doc.path, {
        newPath: renamed.path,
        newFileName: renamed.name,
      });

      if (filePath === doc.path) {
        setFile({
          filePath: renamed.path,
          fileName: renamed.name,
          // 用此刻最新正文，快照可能落后几百毫秒
          content: useEditorStore.getState().content,
        });
      }

      setRenamingDocPath(null);
      setRenameTitle("");
    } catch (err) {
      console.error("rename doc failed", err);
      alert(`重命名失败：${String(err)}`);
      setRenamingDocPath(null);
      setRenameTitle("");
    }
  };

  const handleOpenPreview = () => {
    closeToolRail();
    openSidePanel("preview");
  };

  const handleOpenOutline = () => {
    closeToolRail();
    setReferenceTab("outline");
    openSidePanel("outline");
  };

  const openDocInReferenceSplit = useCallback(
    async (doc: DocumentItem) => {
      // 同一文件不能同时在两侧编辑，否则后保存的一侧会覆盖另一侧
      if (doc.path === filePath) {
        window.alert("这篇文档已在主编辑区打开，请在分屏中选择另一篇。");
        return;
      }
      try {
        const text = await readFile(doc.path);
        setReferenceFile({
          filePath: doc.path,
          fileName: doc.name,
          content: text,
        });
      } catch (err) {
        console.error(err);
      }
    },
    [setReferenceFile, filePath],
  );

  const handleOpenReferences = () => {
    closeToolRail();
    openSidePanel("references");
  };

  const handleOpenSearch = () => {
    closeToolRail();
    openSidePanel("search");
  };

  const handleOpenForeshadowing = () => {
    closeToolRail();
    openSidePanel("foreshadowing");
  };

  const renderCreateBox = (kind: "chapter" | "outline") => {
    const isOpen = kind === "chapter" ? creatingChapter : creatingOutline;
    if (!isOpen) return null;

    return (
      <div
        style={{
          padding: 10,
          borderBottom: "1px solid var(--border)",
          display: "flex",
          flexDirection: "column",
          gap: 6,
          background: "var(--card)",
        }}
      >
        <input
          type="text"
          value={newDocTitle}
          placeholder={kind === "chapter" ? "输入章节名" : "输入大纲名"}
          onChange={(e) => setNewDocTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              void handleCreateDoc(kind);
            }
          }}
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "6px 8px",
            border: "1px solid var(--btn-border)",
            borderRadius: 8,
            outline: "none",
            background: "var(--btn-bg)",
            color: "var(--text)",
            fontSize: 11,
          }}
        />

        {createDocError ? (
          <div style={{ fontSize: 10, color: "#ef4444" }}>{createDocError}</div>
        ) : null}

        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            onClick={() => {
              void handleCreateDoc(kind);
            }}
            disabled={createDocSubmitting}
            style={{
              border: "1px solid var(--btn-border)",
              borderRadius: 8,
              background: "var(--btn-bg)",
              color: "var(--text)",
              padding: "5px 8px",
              cursor: "pointer",
              fontSize: 11,
            }}
          >
            {createDocSubmitting ? "..." : "创建"}
          </button>

          <button
            type="button"
            onClick={() => {
              setCreatingChapter(false);
              setCreatingOutline(false);
              setNewDocTitle("");
              setCreateDocError(null);
            }}
            disabled={createDocSubmitting}
            style={{
              border: "1px solid var(--btn-border)",
              borderRadius: 8,
              background: "var(--btn-bg)",
              color: "var(--text)",
              padding: "5px 8px",
              cursor: "pointer",
              fontSize: 11,
            }}
          >
            取消
          </button>
        </div>
      </div>
    );
  };

  return (
    <div
      style={{
        display: "flex",
        flex: 1,
        width: "100%",
        minHeight: 0,
        height: "100%",
        background: "var(--bg)",
        color: "var(--text)",
        position: "relative",
        overflow: "hidden",
      }}
    >
      {libraryOpen ? (
        <>
        <div
          ref={libraryPanelRef}
          style={{
            width: libraryPanelWidthPx,
            minWidth: MIN_LIBRARY_W,
            flexShrink: 0,
            background: "var(--panel-bg)",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: 10,
              borderBottom: "1px solid var(--border)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <button
              type="button"
              onClick={handleBackRequest}
              style={{
                border: "1px solid var(--btn-border)",
                borderRadius: 8,
                background: "var(--btn-bg)",
                color: "var(--text)",
                padding: "5px 8px",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              返回
            </button>

            <select
              value={book.id}
              title="切换书籍"
              onFocus={() => void refreshAllBooks()}
              onChange={(e) => {
                const next = allBooks.find((b) => b.id === e.currentTarget.value);
                if (next && next.id !== book.id) onSwitchBook(next);
              }}
              style={{
                flex: 1,
                minWidth: 0,
                border: "1px solid var(--btn-border)",
                borderRadius: 8,
                background: "var(--btn-bg)",
                color: "var(--text)",
                padding: "4px 6px",
                fontSize: 11,
                textOverflow: "ellipsis",
              }}
            >
              {bookSwitchOptions}
            </select>

            <button
              type="button"
              onClick={() => setLibraryOpen(false)}
              style={{
                border: "1px solid var(--btn-border)",
                borderRadius: 8,
                background: "var(--btn-bg)",
                color: "var(--text)",
                padding: "5px 8px",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              隐藏
            </button>
          </div>

          <div
            style={{
              padding: 10,
              borderBottom: "1px solid var(--border)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                onClick={() => {
                  setCreatingChapter((v) => !v);
                  setCreatingOutline(false);
                  setCreateDocError(null);
                }}
                style={{
                  flex: 1,
                  border: "1px solid var(--btn-border)",
                  borderRadius: 8,
                  background: "var(--btn-bg)",
                  color: "var(--text)",
                  padding: "5px 8px",
                  cursor: "pointer",
                  fontSize: 11,
                }}
              >
                新章节
              </button>

              <button
                type="button"
                onClick={() => {
                  setCreatingOutline((v) => !v);
                  setCreatingChapter(false);
                  setCreateDocError(null);
                }}
                style={{
                  flex: 1,
                  border: "1px solid var(--btn-border)",
                  borderRadius: 8,
                  background: "var(--btn-bg)",
                  color: "var(--text)",
                  padding: "5px 8px",
                  cursor: "pointer",
                  fontSize: 11,
                }}
              >
                新大纲
              </button>
            </div>
          </div>

          {renderCreateBox("outline")}
          {renderCreateBox("chapter")}

          <div
            style={{
              flex: 1,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            {docsLoading ? (
              <div style={{ color: "var(--text-sub)", fontSize: 10, padding: 10 }}>
                读取中…
              </div>
            ) : docsError ? (
              <div style={{ color: "#ef4444", fontSize: 10, padding: 10 }}>{docsError}</div>
            ) : (
              <>
                {/* 大纲区：独立滚动；高度由下方分隔条上下拖动调整 */}
                <div
                  ref={outlineSectionRef}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    minWidth: 0,
                    minHeight: MIN_OUTLINE_SECTION_H,
                    ...(outlineSectionHeightPx === null
                      ? { flex: "0 1 auto", maxHeight: "40%" }
                      : {
                          flex: "0 1 auto",
                          height: outlineSectionHeightPx,
                          maxHeight: MAX_OUTLINE_SECTION_CSS,
                        }),
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      color: "var(--text-sub)",
                      padding: "10px 10px 6px",
                      flexShrink: 0,
                    }}
                  >
                    大纲
                  </div>
                  <div
                    ref={outlineScrollRef}
                    data-outline-scroll
                    onPointerDown={outlineDragScroll.onPointerDown}
                    style={{
                      flex: 1,
                      minHeight: 0,
                      overflowY: "auto",
                      overflowX: "hidden",
                      padding: "0 10px 8px",
                    }}
                  >
                      <OutlineDocList
                        panelRef={outlineDocListRef}
                        bookFolderPath={book.folderPath}
                        outlineDocs={outlineDocs}
                        layoutVersion={chapterLayoutVersion}
                        deletingDocPath={deletingDocPath}
                        confirmingDocPath={confirmingDocPath}
                        renamingDocPath={renamingDocPath}
                        renameTitle={renameTitle}
                        onRenameTitleChange={setRenameTitle}
                        onOpenDoc={stableOpenDoc}
                        onDeleteDoc={stableDeleteDoc}
                        onSubmitRename={stableSubmitRename}
                        onCancelRename={stableCancelRename}
                        onConfirmDelete={setConfirmingDocPath}
                      />
                  </div>
                </div>

                <div
                  role="separator"
                  aria-orientation="horizontal"
                  title="上下拖动调整大纲与章节区高度（双击恢复自动）"
                  className="library-section-divider"
                  onPointerDown={(e) => {
                    const section = outlineSectionRef.current;
                    const container = section?.parentElement;
                    if (!section || !container) return;
                    e.preventDefault();
                    outlineDragRef.current = {
                      startY: e.clientY,
                      startH: section.getBoundingClientRect().height,
                      maxH: Math.max(
                        MIN_OUTLINE_SECTION_H,
                        container.getBoundingClientRect().height -
                          MIN_CHAPTER_SECTION_H -
                          LIBRARY_SECTION_DIVIDER_H,
                      ),
                    };
                    e.currentTarget.setPointerCapture(e.pointerId);
                    document.body.style.cursor = "row-resize";
                    document.body.style.userSelect = "none";
                  }}
                  onPointerMove={(e) => {
                    const drag = outlineDragRef.current;
                    const section = outlineSectionRef.current;
                    if (!drag || !section) return;
                    const h = Math.min(
                      drag.maxH,
                      Math.max(
                        MIN_OUTLINE_SECTION_H,
                        drag.startH + e.clientY - drag.startY,
                      ),
                    );
                    // 拖动中直接改 DOM，避免每帧重渲染整页（章节上千时会卡）
                    section.style.height = `${h}px`;
                    section.style.maxHeight = MAX_OUTLINE_SECTION_CSS;
                  }}
                  onPointerUp={(e) => {
                    const drag = outlineDragRef.current;
                    const section = outlineSectionRef.current;
                    outlineDragRef.current = null;
                    document.body.style.cursor = "";
                    document.body.style.userSelect = "";
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }
                    if (drag && section) {
                      setOutlineSectionHeightPx(
                        Math.round(section.getBoundingClientRect().height),
                      );
                    }
                  }}
                  onPointerCancel={() => {
                    outlineDragRef.current = null;
                    document.body.style.cursor = "";
                    document.body.style.userSelect = "";
                  }}
                  onDoubleClick={() => {
                    const section = outlineSectionRef.current;
                    if (section) {
                      section.style.height = "";
                      section.style.maxHeight = "40%";
                    }
                    setOutlineSectionHeightPx(null);
                  }}
                />

                {/* 章节区：占满剩余高度，独立滚动 */}
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    flex: 1,
                    minHeight: 0,
                    minWidth: 0,
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      color: "var(--text-sub)",
                      padding: "6px 10px 6px",
                      flexShrink: 0,
                    }}
                  >
                    章节
                  </div>
                  <div
                    ref={chapterScrollRef}
                    data-chapter-scroll
                    onPointerDown={chapterDragScroll.onPointerDown}
                    style={{
                      flex: 1,
                      minHeight: 0,
                      overflowY: "auto",
                      overflowX: "hidden",
                      padding: "0 10px 10px",
                    }}
                  >
                      <ChapterLibraryPanel
                        panelRef={chapterLibraryRef}
                        bookFolderPath={book.folderPath}
                        chapterDocs={chapterDocs}
                        layoutVersion={chapterLayoutVersion}
                        deletingDocPath={deletingDocPath}
                        confirmingDocPath={confirmingDocPath}
                        renamingDocPath={renamingDocPath}
                        renameTitle={renameTitle}
                        onRenameTitleChange={setRenameTitle}
                        onOpenDoc={stableOpenDoc}
                        onDeleteDoc={stableDeleteDoc}
                        onSubmitRename={stableSubmitRename}
                        onCancelRename={stableCancelRename}
                        onConfirmDelete={setConfirmingDocPath}
                        onStartRenameChapter={stableStartRenameChapter}
                      />
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
        <div
          role="separator"
          aria-orientation="vertical"
          title="拖动调整章节栏宽度"
          onPointerDown={(e) => {
            e.preventDefault();
            draggingLibraryRef.current = true;
            (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
          }}
          onDoubleClick={() => setLibraryPanelWidthPx(DEFAULT_LIBRARY_W)}
          style={{
            width: SPLIT_DIVIDER_W,
            flexShrink: 0,
            cursor: "col-resize",
            touchAction: "none",
            userSelect: "none",
            background: "var(--border)",
          }}
        />
        </>
      ) : null}

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          background: "var(--bg)",
          color: "var(--text)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 5,
            padding: "4px 8px",
            borderBottom: "1px solid var(--border)",
            background: "var(--card)",
            overflowX: "auto",
          }}
        >
          {!libraryOpen ? (
            <button
              type="button"
              onClick={() => setLibraryOpen(true)}
              title="展开章节栏"
              style={{
                flexShrink: 0,
                width: 24,
                height: 24,
                border: "1px solid var(--btn-border)",
                borderRadius: 8,
                background: "var(--btn-bg)",
                color: "var(--text)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              ≡
            </button>
          ) : null}
          {tabBarItems.map((item) => {
            if (item.kind === "group") {
              const key = `${book.id}\u0000${item.group}`;
              return (
                <button
                  key={`group-${item.group}`}
                  type="button"
                  title={`分组「${item.group}」：点击${item.collapsed ? "展开" : "折叠"}，右键可解散`}
                  onClick={() =>
                    setCollapsedTabGroups((prev) => {
                      const next = new Set(prev);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabMenu(null);
                    setGroupMenu({ group: item.group, x: e.clientX, y: e.clientY });
                  }}
                  style={{
                    flexShrink: 0,
                    display: "flex",
                    alignItems: "center",
                    gap: 4,
                    border: `1px solid ${item.color}`,
                    borderRadius: 8,
                    background: "transparent",
                    color: item.color,
                    padding: "3px 7px",
                    cursor: "pointer",
                    fontSize: 11,
                    fontWeight: 600,
                    whiteSpace: "nowrap",
                  }}
                >
                  {item.collapsed ? "▸" : "▾"} {item.group}
                  <span style={{ fontWeight: 400, opacity: 0.8 }}>{item.count}</span>
                </button>
              );
            }
            const tab = item.tab;
            const tabActive = tab.id === activeTabId;

            return (
              <div
                key={tab.id}
                onClick={() => {
                  setActiveTab(book.id, tab.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setGroupMenu(null);
                  setTabMenu({ tabId: tab.id, x: e.clientX, y: e.clientY, newGroup: "" });
                }}
                title={`${tab.fileName}${tab.group ? `（分组：${tab.group}）` : ""}\n右键可加入分组`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  minWidth: 0,
                  // 当前标签页显示完整标题，其他标签页过长时省略
                  maxWidth: tabActive ? "none" : 220,
                  padding: "4px 8px",
                  borderRadius: 8,
                  border: "1px solid var(--btn-border)",
                  borderLeft: item.color
                    ? `3px solid ${item.color}`
                    : "1px solid var(--btn-border)",
                  background: tabActive ? "rgba(59,130,246,0.12)" : "var(--btn-bg)",
                  cursor: "pointer",
                  flexShrink: tabActive ? 0 : 1,
                }}
              >
                <span
                  title={tab.fileName}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 11,
                    color: "var(--text)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {tab.fileName}
                  {tab.isDirty ? " *" : ""}
                </span>

                <button
                  type="button"
                  draggable={false}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isVirtualUntitledPath(tab.filePath)) {
                      const dirty =
                        tab.id === activeTabId ? isDirty : tab.isDirty;
                      if (
                        dirty &&
                        !window.confirm(
                          "这篇未命名文稿还没有保存，关闭后内容会丢失。确定关闭吗？",
                        )
                      ) {
                        return;
                      }
                    }
                    closeTab(book.id, tab.id);
                  }}
                  style={{
                    width: 16,
                    height: 16,
                    border: "none",
                    background: "transparent",
                    color: "var(--text-sub)",
                    cursor: "pointer",
                    padding: 0,
                    lineHeight: 1,
                    flexShrink: 0,
                    fontSize: 10,
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>

        <Toolbar mode="global" onSave={() => void handleSave()} />

        <div
          ref={rowContainerRef}
          style={{
            display: "flex",
            flexDirection: "row",
            alignItems: "stretch",
            flex: 1,
            minHeight: 0,
            width: "100%",
            background: "var(--bg)",
          }}
        >
          <div
            style={{
              flex: 1,
              minWidth: MIN_EDITOR_SPLIT_W,
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
              background: "var(--bg)",
            }}
          >
            <Toolbar
              mode="editor"
              onAnnotateSelection={handleAnnotateSelection}
              onAddSticky={handleAddSticky}
              onAddForeshadow={handleAddForeshadow}
            />

            <div
              style={{
                flex: 1,
                minHeight: 0,
                background: "var(--bg)",
                position: "relative",
                display: "flex",
                flexDirection: "column",
                minWidth: 0,
              }}
            >
              {refFilePath ? (
                <div
                  ref={editorSplitRef}
                  style={{
                    flex: 1,
                    minHeight: 0,
                    display: "flex",
                    flexDirection: "row",
                    alignItems: "stretch",
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      flex: 1,
                      minWidth: MIN_EDITOR_SPLIT_W,
                      minHeight: 0,
                      position: "relative",
                      display: "flex",
                      flexDirection: "column",
                    }}
                  >
                    <MarkdownEditor
                      associationAnchors={associationAnchors}
                      foreshadowAnchors={foreshadowAnchors}
                    />
                  </div>
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-valuenow={referenceSplitWidthPx}
                    onPointerDown={(e) => {
                      e.preventDefault();
                      draggingRefSplitRef.current = true;
                      (e.currentTarget as HTMLDivElement).setPointerCapture(
                        e.pointerId,
                      );
                    }}
                    style={{
                      width: SPLIT_DIVIDER_W,
                      flexShrink: 0,
                      cursor: "col-resize",
                      touchAction: "none",
                      userSelect: "none",
                      background: "var(--border)",
                    }}
                  />
                  <div
                    style={{
                      width: referenceSplitWidthPx,
                      minWidth: MIN_EDITOR_SPLIT_W,
                      flexShrink: 0,
                      minHeight: 0,
                      display: "flex",
                      flexDirection: "column",
                      background: "var(--bg)",
                    }}
                  >
                    <div
                      style={{
                        flexShrink: 0,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "4px 8px",
                        borderBottom: "1px solid var(--border)",
                        background: "var(--card)",
                      }}
                    >
                      <span
                        style={{
                          fontSize: 11,
                          color: "var(--text-sub)",
                          whiteSpace: "normal",
                          overflowWrap: "anywhere",
                        }}
                        title={refFileName}
                      >
                        {refFileName}
                        {refIsDirty ? " *" : ""}
                      </span>
                      <button
                        type="button"
                        onClick={() => clearReferencePane()}
                        aria-label="关闭参照分屏"
                        title="关闭参照分屏"
                        style={{
                          width: 22,
                          height: 22,
                          border: "1px solid var(--btn-border)",
                          borderRadius: 6,
                          background: "var(--btn-bg)",
                          color: "var(--text-sub)",
                          cursor: "pointer",
                          padding: 0,
                          lineHeight: 1,
                          fontSize: 14,
                          flexShrink: 0,
                        }}
                      >
                        ×
                      </button>
                    </div>
                    <div
                      style={{
                        flex: 1,
                        minHeight: 0,
                        position: "relative",
                      }}
                    >
                      <MarkdownEditor
                        pane="reference"
                        associationAnchors={[]}
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <MarkdownEditor
                  associationAnchors={associationAnchors}
                  foreshadowAnchors={foreshadowAnchors}
                />
              )}

              {anchorDraft ? (
                <div
                  style={{
                    position: "absolute",
                    left: 16,
                    right: 16,
                    bottom: 16,
                    maxWidth: 440,
                    margin: "0 auto",
                    zIndex: 20,
                    padding: 12,
                    borderRadius: 10,
                    border: "1px solid var(--border)",
                    background: "color-mix(in srgb, var(--panel-bg) 90%, transparent)",
                    boxShadow: "0 8px 28px rgba(0,0,0,0.18)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      color: "var(--text-sub)",
                      maxHeight: 48,
                      overflow: "auto",
                    }}
                  >
                    {anchorDraft.quote || "（空选区）"}
                  </div>
                  <textarea
                    value={anchorDraft.body}
                    onChange={(e) =>
                      setAnchorDraft((d) =>
                        d ? { ...d, body: e.target.value } : d,
                      )
                    }
                    placeholder="批注内容…"
                    rows={3}
                    style={{
                      width: "100%",
                      resize: "vertical",
                      fontSize: 13,
                      lineHeight: 1.5,
                      padding: 8,
                      borderRadius: 8,
                      border: "1px solid var(--border)",
                      background: "var(--bg)",
                      color: "var(--text)",
                      boxSizing: "border-box",
                    }}
                  />
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 12,
                      color: "var(--text-sub)",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={anchorDraft.scopeGlobal}
                      onChange={(e) =>
                        setAnchorDraft((d) =>
                          d ? { ...d, scopeGlobal: e.target.checked } : d,
                        )
                      }
                    />
                    跨书关联（全局可见）
                  </label>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "flex-end",
                      gap: 8,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setAnchorDraft(null)}
                      style={{
                        border: "1px solid var(--btn-border)",
                        background: "var(--btn-bg)",
                        color: "var(--text)",
                        borderRadius: 8,
                        padding: "6px 12px",
                        fontSize: 12,
                        cursor: "pointer",
                      }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveAnchorDraft}
                      style={{
                        border: "1px solid var(--accent)",
                        background: "var(--accent)",
                        color: "var(--bg)",
                        borderRadius: 8,
                        padding: "6px 12px",
                        fontSize: 12,
                        cursor: "pointer",
                      }}
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : null}

              {foreshadowDraft ? (
                <div
                  style={{
                    position: "absolute",
                    left: 16,
                    right: 16,
                    bottom: anchorDraft ? 200 : 16,
                    maxWidth: 440,
                    margin: "0 auto",
                    zIndex: 20,
                    padding: 12,
                    borderRadius: 10,
                    border: "1px solid var(--border)",
                    background:
                      "color-mix(in srgb, var(--panel-bg) 90%, transparent)",
                    boxShadow: "0 8px 28px rgba(0,0,0,0.18)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      color: "var(--text-sub)",
                      maxHeight: 48,
                      overflow: "auto",
                    }}
                  >
                    {foreshadowDraft.quote || "（空选区）"}
                  </div>
                  <input
                    type="text"
                    value={foreshadowDraft.tag}
                    onChange={(e) =>
                      setForeshadowDraft((d) =>
                        d ? { ...d, tag: e.target.value } : d,
                      )
                    }
                    placeholder="伏笔标签名…"
                    style={{
                      width: "100%",
                      fontSize: 13,
                      lineHeight: 1.5,
                      padding: 8,
                      borderRadius: 8,
                      border: "1px solid var(--border)",
                      background: "var(--bg)",
                      color: "var(--text)",
                      boxSizing: "border-box",
                    }}
                  />
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "flex-end",
                      gap: 8,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setForeshadowDraft(null)}
                      style={{
                        border: "1px solid var(--btn-border)",
                        background: "var(--btn-bg)",
                        color: "var(--text)",
                        borderRadius: 8,
                        padding: "6px 12px",
                        fontSize: 12,
                        cursor: "pointer",
                      }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveForeshadowDraft}
                      style={{
                        border: "1px solid var(--accent)",
                        background: "var(--accent)",
                        color: "var(--bg)",
                        borderRadius: 8,
                        padding: "6px 12px",
                        fontSize: 12,
                        cursor: "pointer",
                      }}
                    >
                      保存
                    </button>
                  </div>
                </div>
              ) : null}

              <div
                style={{
                  position: "fixed",
                  right: 16,
                  bottom: 16,
                  width: 260,
                  maxHeight: "42vh",
                  overflowY: "auto",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  zIndex: 19,
                  pointerEvents: "none",
                }}
              >
                {visibleStickies.map((s) => (
                  <div
                    key={s.id}
                    style={{
                      pointerEvents: "auto",
                      padding: 10,
                      borderRadius: 10,
                      border: "1px solid var(--border)",
                      background:
                        "color-mix(in srgb, var(--panel-bg) 88%, transparent)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <span style={{ fontSize: 10, color: "var(--text-sub)" }}>
                        便签
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setAssociations((prev) => {
                            const next = patchAssociation(prev, s.id, {
                              dismissed: true,
                            });
                            saveAssociations(next);
                            return next;
                          })
                        }
                        style={{
                          border: "none",
                          background: "transparent",
                          color: "var(--text-sub)",
                          cursor: "pointer",
                          fontSize: 14,
                          lineHeight: 1,
                          padding: 2,
                        }}
                        title="关闭"
                      >
                        ×
                      </button>
                    </div>
                    <textarea
                      value={s.body}
                      onChange={(e) =>
                        setAssociations((prev) => {
                          const next = patchAssociation(prev, s.id, {
                            body: e.target.value,
                          });
                          saveAssociations(next);
                          return next;
                        })
                      }
                      placeholder="写点什么…"
                      rows={3}
                      style={{
                        width: "100%",
                        resize: "vertical",
                        fontSize: 12,
                        lineHeight: 1.5,
                        padding: 6,
                        borderRadius: 6,
                        border: "1px solid var(--border)",
                        background: "var(--bg)",
                        color: "var(--text)",
                        boxSizing: "border-box",
                      }}
                    />
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 11,
                        color: "var(--text-sub)",
                        cursor: "pointer",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={s.scope === "global"}
                        onChange={(e) =>
                          setAssociations((prev) => {
                            const next = patchAssociation(prev, s.id, {
                              scope: e.target.checked ? "global" : "book",
                            });
                            saveAssociations(next);
                            return next;
                          })
                        }
                      />
                      跨书
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        setAssociations((prev) => {
                          const next = removeAssociation(prev, s.id);
                          saveAssociations(next);
                          return next;
                        })
                      }
                      style={{
                        alignSelf: "flex-end",
                        border: "none",
                        background: "transparent",
                        color: "var(--text-sub)",
                        fontSize: 11,
                        cursor: "pointer",
                        padding: 0,
                      }}
                    >
                      删除
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {showSidePanel ? (
            <>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-valuenow={sidePanelWidthPx}
                onPointerDown={(e) => {
                  e.preventDefault();
                  draggingSplitRef.current = true;
                  (e.currentTarget as HTMLDivElement).setPointerCapture(
                    e.pointerId,
                  );
                }}
                style={{
                  width: SPLIT_DIVIDER_W,
                  flexShrink: 0,
                  cursor: "col-resize",
                  touchAction: "none",
                  userSelect: "none",
                  background: "var(--border)",
                }}
              />
              <div
                style={{
                  width: sidePanelWidthPx,
                  minWidth: MIN_SIDE_W,
                  flexShrink: 0,
                  alignSelf: "stretch",
                  background: "var(--panel-bg)",
                  display: "flex",
                  flexDirection: "column",
                  minHeight: 0,
                  overflow: "hidden",
                }}
              >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "8px 10px",
                  borderBottom: "1px solid var(--border)",
                  background: "var(--toolbar-bg)",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    flexWrap: "wrap",
                  }}
                >
                  <button
                    type="button"
                    onClick={handleOpenPreview}
                    style={{
                      border: "1px solid var(--btn-border)",
                      background:
                        sidePanelMode === "preview"
                          ? "rgba(59,130,246,0.12)"
                          : "var(--btn-bg)",
                      color: "var(--text)",
                      borderRadius: 6,
                      padding: "3px 8px",
                      cursor: "pointer",
                      fontSize: 11,
                    }}
                  >
                    预览
                  </button>

                  <button
                    type="button"
                    onClick={handleOpenOutline}
                    style={{
                      border: "1px solid var(--btn-border)",
                      background:
                        sidePanelMode === "outline"
                          ? "rgba(59,130,246,0.12)"
                          : "var(--btn-bg)",
                      color: "var(--text)",
                      borderRadius: 6,
                      padding: "3px 8px",
                      cursor: "pointer",
                      fontSize: 11,
                    }}
                  >
                    参照
                  </button>

                  <button
                    type="button"
                    onClick={handleOpenReferences}
                    style={{
                      border: "1px solid var(--btn-border)",
                      background:
                        sidePanelMode === "references"
                          ? "rgba(59,130,246,0.12)"
                          : "var(--btn-bg)",
                      color: "var(--text)",
                      borderRadius: 6,
                      padding: "3px 8px",
                      cursor: "pointer",
                      fontSize: 11,
                    }}
                  >
                    关联
                  </button>

                  <button
                    type="button"
                    onClick={handleOpenSearch}
                    style={{
                      border: "1px solid var(--btn-border)",
                      background:
                        sidePanelMode === "search"
                          ? "rgba(59,130,246,0.12)"
                          : "var(--btn-bg)",
                      color: "var(--text)",
                      borderRadius: 6,
                      padding: "3px 8px",
                      cursor: "pointer",
                      fontSize: 11,
                    }}
                  >
                    搜索
                  </button>

                  <button
                    type="button"
                    onClick={handleOpenForeshadowing}
                    style={{
                      border: "1px solid var(--btn-border)",
                      background:
                        sidePanelMode === "foreshadowing"
                          ? "rgba(59,130,246,0.12)"
                          : "var(--btn-bg)",
                      color: "var(--text)",
                      borderRadius: 6,
                      padding: "3px 8px",
                      cursor: "pointer",
                      fontSize: 11,
                    }}
                  >
                    伏笔
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => closeSidePanel()}
                  style={{
                    border: "1px solid var(--btn-border)",
                    background: "var(--btn-bg)",
                    color: "var(--text)",
                    borderRadius: 6,
                    width: 24,
                    height: 24,
                    cursor: "pointer",
                    lineHeight: 1,
                    fontSize: 11,
                  }}
                  aria-label="close panel"
                  title="close"
                >
                  ×
                </button>
              </div>

              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  minWidth: 0,
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                  padding: 10,
                  background: "var(--panel-bg)",
                  color: "var(--text)",
                }}
              >
                {sidePanelMode === "preview" ? (
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      overflow: "auto",
                    }}
                  >
                    <MarkdownPreview content={content} />
                  </div>
                ) : sidePanelMode === "outline" ? (
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      minWidth: 0,
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        gap: 6,
                        flexShrink: 0,
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => setReferenceTab("outline")}
                        style={{
                          flex: 1,
                          border: `1px solid ${referenceTab === "outline" ? "var(--accent)" : "var(--btn-border)"}`,
                          borderRadius: 8,
                          background:
                            referenceTab === "outline"
                              ? "rgba(59,130,246,0.12)"
                              : "var(--btn-bg)",
                          color: "var(--text)",
                          padding: "6px 8px",
                          cursor: "pointer",
                          fontSize: 11,
                        }}
                      >
                        大纲
                      </button>
                      <button
                        type="button"
                        onClick={() => setReferenceTab("chapter")}
                        style={{
                          flex: 1,
                          border: `1px solid ${referenceTab === "chapter" ? "var(--accent)" : "var(--btn-border)"}`,
                          borderRadius: 8,
                          background:
                            referenceTab === "chapter"
                              ? "rgba(59,130,246,0.12)"
                              : "var(--btn-bg)",
                          color: "var(--text)",
                          padding: "6px 8px",
                          cursor: "pointer",
                          fontSize: 11,
                        }}
                        title="在主编辑区右侧分屏打开章节或大纲"
                      >
                        分屏
                      </button>
                    </div>
                    <div
                      style={{
                        flex: 1,
                        minHeight: 0,
                        display: "flex",
                        flexDirection: "column",
                        overflow: "hidden",
                      }}
                    >
                      {referenceTab === "outline" ? (
                        <OutlinePanel
                          docs={docs}
                          currentFilePath={filePath}
                          onEditorContentChange={setContent}
                          editorDirty={isDirty}
                          onOpenOutlineInEditor={async (doc) => {
                            if (isDirty) {
                              setPendingAction({ type: "openDoc", doc });
                              return;
                            }
                            await openDocNow(doc);
                          }}
                        />
                      ) : (
                        <div
                          style={{
                            flex: 1,
                            minHeight: 0,
                            overflow: "auto",
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          {chapterDocs.length === 0 && outlineDocs.length === 0 ? (
                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--text-sub)",
                                padding: 6,
                              }}
                            >
                              本书暂无章节或大纲。
                            </div>
                          ) : (
                            (
                              [
                                ["章节", chapterDocs],
                                ["大纲", outlineDocs],
                              ] as const
                            ).map(([label, list]) =>
                              list.length === 0 ? null : (
                                <div
                                  key={label}
                                  style={{
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: 6,
                                  }}
                                >
                                  <div
                                    style={{
                                      fontSize: 10,
                                      color: "var(--text-sub)",
                                      padding: "2px 2px 0",
                                    }}
                                  >
                                    {label}（点选在右侧分屏打开）
                                  </div>
                                  {list.map((doc) => (
                                    <button
                                      key={doc.path}
                                      type="button"
                                      title={doc.name}
                                      onClick={() => void openDocInReferenceSplit(doc)}
                                      style={{
                                        width: "100%",
                                        minWidth: 0,
                                        textAlign: "left",
                                        border: `1px solid ${refFilePath === doc.path ? "var(--accent)" : "var(--btn-border)"}`,
                                        borderRadius: 8,
                                        background: "var(--btn-bg)",
                                        color: "var(--text)",
                                        padding: "6px 8px",
                                        cursor: "pointer",
                                        fontSize: 11,
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {doc.name}
                                    </button>
                                  ))}
                                </div>
                              ),
                            )
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ) : sidePanelMode === "references" ? (
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      overflow: "auto",
                    }}
                  >
                    <EditorLinkagesPanel
                      book={book}
                      associations={associations}
                      setAssociations={setAssociations}
                      onOpenCrossBook={() => setGlobalAssocOverlayOpen(true)}
                    />
                  </div>
                ) : sidePanelMode === "foreshadowing" ? (
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      overflow: "auto",
                    }}
                  >
                    <ForeshadowingPanel
                      records={foreshadowRecords}
                      onJumpToRecord={(rec) => {
                        void handleForeshadowJump(rec);
                      }}
                    />
                  </div>
                ) : sidePanelMode === "search" ? (
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                      overflow: "hidden",
                    }}
                  >
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.currentTarget.value)}
                      placeholder="搜索当前书内全文…"
                      style={{
                        width: "100%",
                        boxSizing: "border-box",
                        padding: "7px 9px",
                        border: "1px solid var(--btn-border)",
                        borderRadius: 8,
                        background: "var(--btn-bg)",
                        color: "var(--text)",
                        outline: "none",
                        fontSize: 11,
                      }}
                    />

                    {searchQuery.trim() === "" ? (
                      <div style={{ fontSize: 11, color: "var(--text-sub)" }}>
                        输入关键词后搜索当前书内所有文档
                      </div>
                    ) : searching ? (
                      <div style={{ fontSize: 11, color: "var(--text-sub)" }}>
                        搜索中…
                      </div>
                    ) : searchResults.length === 0 ? (
                      <div style={{ fontSize: 11, color: "var(--text-sub)" }}>
                        没有找到结果
                      </div>
                    ) : (
                      <div
                        style={{
                          flex: 1,
                          minHeight: 0,
                          overflow: "auto",
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                        }}
                      >
                        {searchResults.length > SEARCH_RESULT_LIMIT ? (
                          <div style={{ fontSize: 11, color: "var(--text-sub)" }}>
                            共 {searchResults.length} 个文档命中，仅显示命中最多的前{" "}
                            {SEARCH_RESULT_LIMIT} 个，可输入更具体的关键词
                          </div>
                        ) : null}
                        {searchResults.slice(0, SEARCH_RESULT_LIMIT).map((item) => (
                          <button
                            key={item.doc.path}
                            type="button"
                            onClick={() => {
                              void handleOpenDoc(item.doc);
                            }}
                            style={{
                              textAlign: "left",
                              border: "1px solid var(--btn-border)",
                              borderRadius: 8,
                              background: "var(--btn-bg)",
                              color: "var(--text)",
                              padding: 10,
                              cursor: "pointer",
                              display: "flex",
                              flexDirection: "column",
                              gap: 6,
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                              }}
                            >
                              <span
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {item.doc.name}
                              </span>

                              <span
                                style={{
                                  flexShrink: 0,
                                  fontSize: 10,
                                  color: "var(--text-sub)",
                                }}
                              >
                                {item.matchCount} 处
                              </span>
                            </div>

                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--text-sub)",
                                lineHeight: 1.5,
                              }}
                            >
                              {renderHighlightedText(item.snippet, searchQuery)}
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
            </>
          ) : showToolRail ? (
            <div
              style={{
                borderLeft: "1px solid var(--border)",
                background: "var(--panel-bg)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 8,
                paddingTop: 10,
                paddingLeft: 6,
                paddingRight: 6,
              }}
            >
              <button
                type="button"
                onClick={handleOpenPreview}
                style={{
                  width: "100%",
                  height: 30,
                  border: "1px solid var(--btn-border)",
                  borderRadius: 10,
                  background: "var(--btn-bg)",
                  color: "var(--text)",
                  cursor: "pointer",
                  fontSize: 12,
                  lineHeight: 1,
                  whiteSpace: "nowrap",
                }}
                title="预览"
              >
                预览
              </button>

              <button
                type="button"
                onClick={handleOpenOutline}
                style={{
                  width: "100%",
                  height: 30,
                  border: "1px solid var(--btn-border)",
                  borderRadius: 10,
                  background: "var(--btn-bg)",
                  color: "var(--text)",
                  cursor: "pointer",
                  fontSize: 12,
                  lineHeight: 1,
                  whiteSpace: "nowrap",
                }}
                title="参照（大纲 / 章节分屏）"
              >
                参照
              </button>

              <button
                type="button"
                onClick={handleOpenReferences}
                style={{
                  width: "100%",
                  height: 30,
                  border: "1px solid var(--btn-border)",
                  borderRadius: 10,
                  background: "var(--btn-bg)",
                  color: "var(--text)",
                  cursor: "pointer",
                  fontSize: 12,
                  lineHeight: 1,
                  whiteSpace: "nowrap",
                }}
                title="关联"
              >
                关联
              </button>

              <button
                type="button"
                onClick={handleOpenSearch}
                style={{
                  width: "100%",
                  height: 30,
                  border: "1px solid var(--btn-border)",
                  borderRadius: 10,
                  background: "var(--btn-bg)",
                  color: "var(--text)",
                  cursor: "pointer",
                  fontSize: 12,
                  lineHeight: 1,
                  whiteSpace: "nowrap",
                }}
                title="搜索"
              >
                搜索
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div
        style={{
          position: "absolute",
          right: 16,
          bottom: 12,
          fontSize: 11,
          color: "var(--text-sub)",
          background: "rgba(255,255,255,0.55)",
          border: "1px solid var(--border)",
          borderRadius: 10,
          padding: "6px 10px",
          pointerEvents: "none",
          backdropFilter: "blur(4px)",
        }}
      >
        今日 {displayWords}/{dailyTarget} 字 · {formatMinutes(displayDurationMs)} 分钟
      </div>

      {globalAssocOverlayOpen ? (
        <GlobalAssociationsView
          variant="overlay"
          onClose={() => {
            setGlobalAssocOverlayOpen(false);
            setAssociations(loadAssociations());
          }}
        />
      ) : null}

      {tabMenu || groupMenu ? (
        <div
          onClick={() => {
            setTabMenu(null);
            setGroupMenu(null);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setTabMenu(null);
            setGroupMenu(null);
          }}
          style={{ position: "fixed", inset: 0, zIndex: 70 }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              left: Math.min((tabMenu ?? groupMenu)!.x, window.innerWidth - 220),
              top: Math.min((tabMenu ?? groupMenu)!.y + 4, window.innerHeight - 260),
              width: 200,
              background: "var(--card)",
              border: "1px solid var(--border)",
              borderRadius: 10,
              boxShadow: "0 10px 30px rgba(0,0,0,0.15)",
              padding: 6,
              display: "flex",
              flexDirection: "column",
              gap: 2,
            }}
          >
            {tabMenu
              ? (() => {
                  const tab = bookTabs.find((t) => t.id === tabMenu.tabId);
                  if (!tab) return null;
                  const createGroup = () => {
                    const name = tabMenu.newGroup.trim();
                    if (!name) return;
                    setTabGroup(tab.id, name);
                    setTabMenu(null);
                  };
                  return (
                    <>
                      <div style={{ fontSize: 10, color: "var(--text-sub)", padding: "2px 8px" }}>
                        临时分组（关闭应用后不保留）
                      </div>
                      {tabGroupNames
                        .filter((g) => g !== tab.group)
                        .map((g) => (
                          <button
                            key={g}
                            type="button"
                            onClick={() => {
                              setTabGroup(tab.id, g);
                              setTabMenu(null);
                            }}
                            style={{
                    display: "block",
                    width: "100%",
                    textAlign: "left",
                    border: "none",
                    background: "transparent",
                    color: "var(--text)",
                    padding: "5px 8px",
                    borderRadius: 6,
                    cursor: "pointer",
                    fontSize: 11,
                  }}
                          >
                            加入「{g}」
                          </button>
                        ))}
                      <div style={{ display: "flex", gap: 4, padding: "2px 4px" }}>
                        <input
                          type="text"
                          autoFocus
                          placeholder="新分组名"
                          value={tabMenu.newGroup}
                          onChange={(e) =>
                            setTabMenu((m) => (m ? { ...m, newGroup: e.target.value } : m))
                          }
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === "Enter") createGroup();
                            if (e.key === "Escape") setTabMenu(null);
                          }}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            boxSizing: "border-box",
                            padding: "4px 6px",
                            border: "1px solid var(--btn-border)",
                            borderRadius: 6,
                            background: "var(--btn-bg)",
                            color: "var(--text)",
                            fontSize: 11,
                            outline: "none",
                          }}
                        />
                        <button
                          type="button"
                          onClick={createGroup}
                          style={{
                            border: "1px solid var(--btn-border)",
                            borderRadius: 6,
                            background: "var(--btn-bg)",
                            color: "var(--text)",
                            padding: "4px 6px",
                            cursor: "pointer",
                            fontSize: 11,
                          }}
                        >
                          新建
                        </button>
                      </div>
                      {tab.group ? (
                        <button
                          type="button"
                          onClick={() => {
                            setTabGroup(tab.id, null);
                            setTabMenu(null);
                          }}
                          style={{
                    display: "block",
                    width: "100%",
                    textAlign: "left",
                    border: "none",
                    background: "transparent",
                    color: "var(--text)",
                    padding: "5px 8px",
                    borderRadius: 6,
                    cursor: "pointer",
                    fontSize: 11,
                  }}
                        >
                          移出分组「{tab.group}」
                        </button>
                      ) : null}
                    </>
                  );
                })()
              : groupMenu ? (
                  <button
                    type="button"
                    onClick={() => {
                      ungroupTabs(book.id, groupMenu.group);
                      setGroupMenu(null);
                    }}
                    style={{
                    display: "block",
                    width: "100%",
                    textAlign: "left",
                    border: "none",
                    background: "transparent",
                    color: "var(--text)",
                    padding: "5px 8px",
                    borderRadius: 6,
                    cursor: "pointer",
                    fontSize: 11,
                  }}
                  >
                    解散分组「{groupMenu.group}」（标签页保留）
                  </button>
                ) : null}
          </div>
        </div>
      ) : null}

      {saveChapterDialog ? (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15,23,42,0.35)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 60,
          }}
        >
          <div
            style={{
              width: 320,
              borderRadius: 12,
              background: "var(--card)",
              border: "1px solid var(--border)",
              boxShadow: "0 10px 30px rgba(0,0,0,0.15)",
              padding: 16,
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ fontSize: 13, color: "var(--text)" }}>
              保存为本书章节
            </div>
            <input
              type="text"
              autoFocus
              value={saveChapterDialog.title}
              placeholder="输入章节名"
              disabled={saveChapterDialog.submitting}
              onChange={(e) =>
                setSaveChapterDialog((d) =>
                  d ? { ...d, title: e.target.value, error: null } : d,
                )
              }
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSubmitSaveChapter();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  finishSaveChapterDialog(false);
                }
              }}
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: "6px 8px",
                border: "1px solid var(--btn-border)",
                borderRadius: 8,
                outline: "none",
                background: "var(--btn-bg)",
                color: "var(--text)",
                fontSize: 12,
              }}
            />
            {saveChapterDialog.error ? (
              <div style={{ fontSize: 11, color: "#ef4444" }}>
                {saveChapterDialog.error}
              </div>
            ) : null}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                onClick={() => finishSaveChapterDialog(false)}
                disabled={saveChapterDialog.submitting}
                style={{
                  border: "1px solid var(--btn-border)",
                  borderRadius: 8,
                  background: "var(--btn-bg)",
                  color: "var(--text)",
                  padding: "6px 10px",
                  cursor: "pointer",
                  fontSize: 11,
                }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSubmitSaveChapter()}
                disabled={saveChapterDialog.submitting}
                style={{
                  border: "1px solid var(--btn-border)",
                  borderRadius: 8,
                  background: "rgba(59,130,246,0.12)",
                  color: "var(--text)",
                  padding: "6px 10px",
                  cursor: "pointer",
                  fontSize: 11,
                }}
              >
                {saveChapterDialog.submitting ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {pendingAction ? (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15,23,42,0.35)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 50,
          }}
        >
          <div
            style={{
              width: 320,
              borderRadius: 12,
              background: "var(--card)",
              border: "1px solid var(--border)",
              boxShadow: "0 10px 30px rgba(0,0,0,0.15)",
              padding: 16,
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div style={{ fontSize: 13, color: "var(--text)" }}>
              当前文档有未保存内容，是否先保存？
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                onClick={handleCancelPendingAction}
                disabled={pendingSubmitting}
                style={{
                  border: "1px solid var(--btn-border)",
                  borderRadius: 8,
                  background: "var(--btn-bg)",
                  color: "var(--text)",
                  padding: "6px 10px",
                  cursor: "pointer",
                  fontSize: 11,
                }}
              >
                取消
              </button>

              <button
                type="button"
                onClick={() => {
                  setPendingAction(null);
                  if (pendingAction.type === "openDoc") {
                    void openDocNow(pendingAction.doc);
                  } else {
                    onBack();
                  }
                }}
                disabled={pendingSubmitting}
                style={{
                  border: "1px solid var(--btn-border)",
                  borderRadius: 8,
                  background: "#fff4e5",
                  color: "var(--text)",
                  padding: "6px 10px",
                  cursor: "pointer",
                  fontSize: 11,
                }}
              >
                不保存
              </button>

              <button
                type="button"
                onClick={() => {
                  void handleConfirmPendingAction();
                }}
                disabled={pendingSubmitting}
                style={{
                  border: "1px solid var(--btn-border)",
                  borderRadius: 8,
                  background: "rgba(59,130,246,0.12)",
                  color: "var(--text)",
                  padding: "6px 10px",
                  cursor: "pointer",
                  fontSize: 11,
                }}
              >
                {pendingSubmitting ? "保存中…" : "保存并继续"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}