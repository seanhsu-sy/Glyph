import {
  memo,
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
import { DocRow, useDocRowActions } from "./DocRow";
import { useDragAutoScroll } from "./useDragAutoScroll";
import { getOutlineOrder, saveOutlineOrder } from "../../../shared/lib/tauri";

export type OutlineDocListHandle = {
  migrateOutlinePath: (oldPath: string, newPath: string) => void;
};

type OutlineDropTarget = { zone: "outline"; index: number };

type Props = {
  bookFolderPath: string;
  outlineDocs: DocumentItem[];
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

/**
 * 大纲列表。用 memo 包裹：当前文档、实时字数等由行自己订阅（见 sidebarRowStore），
 * 写作页因打字、切换文档重渲染时，这里只要文档列表等没变就整体跳过。
 */
export const OutlineDocList = memo(function OutlineDocList({
  bookFolderPath,
  outlineDocs,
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
  const rootRef = useRef<HTMLDivElement | null>(null);

  useDragAutoScroll(pointerDragPath !== null, rootRef);

  // 只在大纲增删/改名时变化；写作时字数更新不应触发重新读取顺序
  const outlinePathsKey = useMemo(
    () => outlineDocs.map((d) => d.path).join("\0"),
    [outlineDocs],
  );
  const outlinePathsList = useMemo(
    () => (outlinePathsKey ? outlinePathsKey.split("\0") : []),
    [outlinePathsKey],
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
  }, [bookFolderPath, layoutVersion, outlinePathsList]);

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

  const startPointerDrag = (path: string, e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setPointerDragPath(path);
  };

  const rowActions = useDocRowActions({
    open: onOpenDoc,
    remove: onDeleteDoc,
    confirmDelete: onConfirmDelete,
    submitRename: onSubmitRename,
    cancelRename: onCancelRename,
    renameTitleChange: onRenameTitleChange,
    startDrag: startPointerDrag,
  });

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

  if (loading && outlineDocs.length === 0) {
    return null;
  }

  return (
    <div
      ref={rootRef}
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
        const renaming = renamingDocPath === doc.path;
        const dropKey = `outline-${index}`;
        return (
          <DocRow
            key={path}
            doc={doc}
            dropAttr="data-outline-drop"
            dropKey={dropKey}
            dropTarget={`{"zone":"outline","index":${index}}`}
            dropActive={dragOverKey === dropKey}
            indent={0}
            deleting={deletingDocPath === doc.path}
            confirming={confirmingDocPath === doc.path}
            renaming={renaming}
            renameTitle={renaming ? renameTitle : ""}
            dragging={pointerDragPath === doc.path}
            actions={rowActions}
          />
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
});
