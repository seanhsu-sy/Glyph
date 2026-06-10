import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import {
  migrateOutlinePathInOrder,
  reorderOutlinePaths,
} from "../../../shared/lib/outlineOrder";
import type { DocumentItem } from "../../../shared/lib/tauri";
import { getOutlineOrder, saveOutlineOrder } from "../../../shared/lib/tauri";

export type OutlineDocListHandle = {
  migrateOutlinePath: (oldPath: string, newPath: string) => void;
};

type OutlineDropTarget = { zone: "outline"; index: number };

type Props = {
  bookFolderPath: string;
  outlineDocs: DocumentItem[];
  activePath: string | null;
  refActivePath?: string | null;
  activeDirty: boolean;
  liveWordCounts: Readonly<Record<string, number>>;
  deletingDocPath: string | null;
  confirmingDocPath: string | null;
  renamingDocPath: string | null;
  renameTitle: string;
  onRenameTitleChange: (title: string) => void;
  onOpenDoc: (doc: DocumentItem) => void;
  onDeleteDoc: (doc: DocumentItem) => void;
  onSubmitRename: (doc: DocumentItem) => void;
  onCancelRename: () => void;
  onConfirmDelete: (path: string) => void;
  panelRef?: React.RefObject<OutlineDocListHandle | null>;
  layoutVersion?: number;
};

function DropSlot({
  dropKey,
  dropTarget,
  active,
  children,
  minHeight,
}: {
  dropKey: string;
  dropTarget: OutlineDropTarget;
  active: boolean;
  children: ReactNode;
  minHeight?: number;
}) {
  return (
    <div
      data-drop-key={dropKey}
      data-outline-drop={JSON.stringify(dropTarget)}
      style={{
        minHeight: minHeight ?? undefined,
        borderRadius: 8,
        boxShadow: active ? "inset 0 2px 0 0 var(--accent)" : undefined,
        background: active ? "rgba(59,130,246,0.06)" : undefined,
      }}
    >
      {children}
    </div>
  );
}

function readOutlineDropFromPoint(
  clientX: number,
  clientY: number,
): OutlineDropTarget | null {
  const el = document.elementFromPoint(clientX, clientY);
  const slot = el?.closest("[data-outline-drop]") as HTMLElement | null;
  if (!slot?.dataset.outlineDrop) return null;
  try {
    return JSON.parse(slot.dataset.outlineDrop) as OutlineDropTarget;
  } catch {
    return null;
  }
}

function readOutlineDropKeyFromPoint(
  clientX: number,
  clientY: number,
): string | null {
  const el = document.elementFromPoint(clientX, clientY);
  const slot = el?.closest("[data-drop-key]") as HTMLElement | null;
  return slot?.dataset.dropKey ?? null;
}

export function OutlineDocList({
  bookFolderPath,
  outlineDocs,
  activePath,
  refActivePath = null,
  activeDirty,
  liveWordCounts,
  deletingDocPath,
  confirmingDocPath,
  renamingDocPath,
  renameTitle,
  onRenameTitleChange,
  onOpenDoc,
  onDeleteDoc,
  onSubmitRename,
  onCancelRename,
  onConfirmDelete,
  panelRef,
  layoutVersion = 0,
}: Props) {
  const [orderPaths, setOrderPaths] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [pointerDragPath, setPointerDragPath] = useState<string | null>(null);
  const persistTimerRef = useRef<number | null>(null);
  const orderPathsRef = useRef<string[] | null>(null);

  const outlinePathsList = useMemo(
    () => outlineDocs.map((d) => d.path),
    [outlineDocs],
  );

  const pathsKey = useMemo(
    () => [...outlinePathsList].sort().join("\0"),
    [outlinePathsList],
  );

  const docByPath = useMemo(() => {
    const m = new Map<string, DocumentItem>();
    for (const d of outlineDocs) m.set(d.path, d);
    return m;
  }, [outlineDocs]);

  const persistOrder = useCallback(
    (next: string[]) => {
      setOrderPaths(next);
      orderPathsRef.current = next;
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
      }
      persistTimerRef.current = window.setTimeout(() => {
        void saveOutlineOrder(bookFolderPath, next).catch((err) => {
          console.error("保存大纲顺序失败", err);
        });
      }, 120);
    },
    [bookFolderPath],
  );

  useImperativeHandle(
    panelRef,
    () => ({
      migrateOutlinePath: (oldPath: string, newPath: string) => {
        const base = orderPathsRef.current;
        if (!base) return;
        const migrated = migrateOutlinePathInOrder(base, oldPath, newPath);
        persistOrder(migrated);
        if (persistTimerRef.current !== null) {
          window.clearTimeout(persistTimerRef.current);
          persistTimerRef.current = null;
        }
        void saveOutlineOrder(bookFolderPath, migrated).catch((err) => {
          console.error("保存大纲顺序失败", err);
        });
      },
    }),
    [bookFolderPath, persistOrder],
  );

  useEffect(() => {
    return () => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const next = await getOutlineOrder(bookFolderPath, outlinePathsList);
        if (!cancelled) {
          setOrderPaths(next);
          orderPathsRef.current = next;
        }
      } catch (err) {
        console.error("加载大纲顺序失败", err);
        if (!cancelled) {
          setOrderPaths(outlinePathsList);
          orderPathsRef.current = outlinePathsList;
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookFolderPath, pathsKey, layoutVersion, outlinePathsList]);

  const displayPaths =
    orderPaths ??
    outlinePathsList;

  const applyOutlineDrop = useCallback(
    (dragPath: string, target: OutlineDropTarget) => {
      const paths = orderPathsRef.current ?? outlinePathsList;
      const fromIndex = paths.indexOf(dragPath);
      if (fromIndex === -1) return;
      const next = reorderOutlinePaths(paths, fromIndex, target.index);
      persistOrder(next);
    },
    [outlinePathsList, persistOrder],
  );

  const startPointerDrag =
    (path: string) => (e: ReactPointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      setPointerDragPath(path);
    };

  useEffect(() => {
    if (!pointerDragPath) return;

    document.body.style.userSelect = "none";
    document.body.style.cursor = "grabbing";

    const onMove = (e: PointerEvent) => {
      const key = readOutlineDropKeyFromPoint(e.clientX, e.clientY);
      setDragOverKey(key);
    };

    const finish = (e: PointerEvent) => {
      const target = readOutlineDropFromPoint(e.clientX, e.clientY);
      if (target && target.zone === "outline") {
        applyOutlineDrop(pointerDragPath, target);
      }
      setPointerDragPath(null);
      setDragOverKey(null);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [pointerDragPath, applyOutlineDrop]);

  const outlineWordCount = useCallback(
    (doc: DocumentItem) => liveWordCounts[doc.path] ?? doc.wordCount,
    [liveWordCounts],
  );

  if (loading && outlineDocs.length === 0) {
    return null;
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        minWidth: 0,
        width: "100%",
        overflow: "hidden",
      }}
    >
      {loading && outlineDocs.length > 0 ? (
        <div style={{ fontSize: 10, color: "var(--text-sub)" }}>加载顺序…</div>
      ) : null}

      {displayPaths.map((path, index) => {
        const doc = docByPath.get(path);
        if (!doc) return null;
        const active = activePath === doc.path || refActivePath === doc.path;
        const deleting = deletingDocPath === doc.path;
        const confirming = confirmingDocPath === doc.path;
        const renaming = renamingDocPath === doc.path;
        const words = outlineWordCount(doc);
        const dropKey = `outline-${index}`;

        return (
          <DropSlot
            key={path}
            dropKey={dropKey}
            dropTarget={{ zone: "outline", index }}
            active={dragOverKey === dropKey}
          >
            <div
              style={{
                display: "flex",
                gap: 5,
                opacity: pointerDragPath === doc.path ? 0.45 : 1,
                minWidth: 0,
                width: "100%",
              }}
            >
              <div
                title="拖动排序"
                onPointerDown={renaming ? undefined : startPointerDrag(doc.path)}
                style={{
                  flexShrink: 0,
                  width: 16,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: renaming ? "default" : "grab",
                  color: "var(--text-sub)",
                  fontSize: 12,
                  userSelect: "none",
                  touchAction: "none",
                }}
              >
                ⠿
              </div>
              {renaming ? (
                <input
                  autoFocus
                  value={renameTitle}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => onRenameTitleChange(e.target.value)}
                  onFocus={(e) => e.target.select()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void onSubmitRename(doc);
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      onCancelRename();
                    }
                  }}
                  onBlur={() => void onSubmitRename(doc)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    padding: "5px 7px",
                    borderRadius: 8,
                    border: "1px solid var(--accent)",
                    outline: "none",
                    fontSize: 11,
                    background: "rgba(59,130,246,0.12)",
                    color: "var(--text)",
                  }}
                />
              ) : (
                <button
                  type="button"
                  title={doc.name}
                  onClick={() => void onOpenDoc(doc)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textAlign: "left",
                    padding: "5px 7px",
                    borderRadius: 8,
                    border: "1px solid var(--btn-border)",
                    background: active
                      ? "rgba(59,130,246,0.12)"
                      : "var(--btn-bg)",
                    color: "var(--text)",
                    cursor: "pointer",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontSize: 11,
                    }}
                  >
                    {doc.name}
                    {active && activeDirty ? " *" : ""}
                  </span>
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: 10,
                      color: "var(--text-sub)",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {words}
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  if (confirming) {
                    void onDeleteDoc(doc);
                    return;
                  }
                  onConfirmDelete(doc.path);
                }}
                disabled={deleting}
                style={{
                  width: 56,
                  flexShrink: 0,
                  borderRadius: 8,
                  border: "1px solid var(--btn-border)",
                  background: confirming ? "#fff4e5" : "var(--btn-bg)",
                  color: "var(--text)",
                  cursor: "pointer",
                  fontSize: 11,
                  padding: "0 6px",
                }}
              >
                {deleting ? "..." : confirming ? "确认" : "删除"}
              </button>
            </div>
          </DropSlot>
        );
      })}

      <DropSlot
        dropKey="outline-end"
        dropTarget={{ zone: "outline", index: displayPaths.length }}
        active={dragOverKey === "outline-end"}
        minHeight={8}
      >
        {null}
      </DropSlot>
    </div>
  );
}
