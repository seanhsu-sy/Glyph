import {
  memo,
  useMemo,
  useRef,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type { DocumentItem } from "../../../shared/lib/tauri";
import { useSidebarRow } from "../sidebarRowStore";

/** 行内操作；由列表通过 useDocRowActions 提供，引用始终稳定 */
export type DocRowActions = {
  open: (doc: DocumentItem) => void;
  remove: (doc: DocumentItem) => void;
  confirmDelete: (path: string) => void;
  submitRename: (doc: DocumentItem) => void;
  cancelRename: () => void;
  renameTitleChange: (title: string) => void;
  startDrag: (path: string, e: ReactPointerEvent) => void;
  /** 不提供则不拦截右键 */
  contextMenu?: (doc: DocumentItem, e: MouseEvent) => void;
};

/**
 * 把每次渲染都会变的回调收进 ref，返回引用永远不变的一组操作，
 * 这样行组件的 memo 不会因为父组件传入新的箭头函数而失效。
 */
export function useDocRowActions(latest: DocRowActions): DocRowActions {
  const ref = useRef(latest);
  ref.current = latest;
  const hasContextMenu = !!latest.contextMenu;
  return useMemo<DocRowActions>(
    () => ({
      open: (doc) => ref.current.open(doc),
      remove: (doc) => ref.current.remove(doc),
      confirmDelete: (path) => ref.current.confirmDelete(path),
      submitRename: (doc) => ref.current.submitRename(doc),
      cancelRename: () => ref.current.cancelRename(),
      renameTitleChange: (title) => ref.current.renameTitleChange(title),
      startDrag: (path, e) => ref.current.startDrag(path, e),
      contextMenu: hasContextMenu
        ? (doc, e) => ref.current.contextMenu?.(doc, e)
        : undefined,
    }),
    [hasContextMenu],
  );
}

type DocRowProps = {
  doc: DocumentItem;
  /** 拖放落点：写在外层 div 的 data-* 上，拖动时按坐标读取 */
  dropAttr: "data-drop-target" | "data-outline-drop";
  dropKey: string;
  /** JSON 字符串，保持为原始值以便 memo 比较 */
  dropTarget: string;
  dropActive: boolean;
  indent: number;
  deleting: boolean;
  confirming: boolean;
  renaming: boolean;
  /** 仅在 renaming 时有意义；其他行传空串，避免输入新名字时整列重渲染 */
  renameTitle: string;
  dragging: boolean;
  actions: DocRowActions;
};

/**
 * 章节 / 大纲列表中的一行。
 * 书里可能有上千章：写作时正文字数、当前文档等状态每秒都在变，
 * 这些状态由行自己从 useSidebarRowStore 订阅，只有真正变化的那一两行会重新渲染。
 */
export const DocRow = memo(function DocRow({
  doc,
  dropAttr,
  dropKey,
  dropTarget,
  dropActive,
  indent,
  deleting,
  confirming,
  renaming,
  renameTitle,
  dragging,
  actions,
}: DocRowProps) {
  // 高亮、未保存标记、实时字数按路径单独订阅：切换章节或打字时只有相关的行会重渲染
  const { active, dirty, words } = useSidebarRow(doc.path, doc.wordCount);
  const onContextMenu = actions.contextMenu
    ? (e: MouseEvent) => actions.contextMenu?.(doc, e)
    : undefined;

  return (
    <div
      data-drop-key={dropKey}
      {...{ [dropAttr]: dropTarget }}
      style={{
        borderRadius: 8,
        boxShadow: dropActive ? "inset 0 2px 0 0 var(--accent)" : undefined,
        background: dropActive ? "rgba(59,130,246,0.06)" : undefined,
        // 屏幕外的行跳过排版与绘制（上千章时打开书籍、滚动更快）
        contentVisibility: "auto",
        containIntrinsicSize: "auto 27px",
      }}
    >
      <div
        onContextMenu={onContextMenu}
        style={{
          display: "flex",
          gap: 5,
          paddingLeft: indent,
          opacity: dragging ? 0.45 : 1,
          minWidth: 0,
          width: "100%",
        }}
      >
        <div
          title="拖动排序"
          onPointerDown={
            renaming ? undefined : (e) => actions.startDrag(doc.path, e)
          }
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
            onChange={(e) => actions.renameTitleChange(e.target.value)}
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                actions.submitRename(doc);
              }
              if (e.key === "Escape") {
                e.preventDefault();
                actions.cancelRename();
              }
            }}
            onBlur={() => actions.submitRename(doc)}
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
            onClick={() => actions.open(doc)}
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textAlign: "left",
              padding: "5px 7px",
              borderRadius: 8,
              border: "1px solid var(--btn-border)",
              background: active ? "rgba(59,130,246,0.12)" : "var(--btn-bg)",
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
              {dirty ? " *" : ""}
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
              actions.remove(doc);
              return;
            }
            actions.confirmDelete(doc.path);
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
    </div>
  );
});
