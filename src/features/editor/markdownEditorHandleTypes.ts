import type { TableCommand } from "./markdownTable";

export type MarkdownCommand = "h1" | "bold" | "italic";

export type MarkdownEditorHandle = {
  applyCommand: (type: MarkdownCommand) => void;
  scrollToIndex: (index: number) => void;
  highlightBlockAtIndex: (index: number) => void;
  /** 选中并滚动到可见区域（用于伏笔等跳转） */
  selectRange: (from: number, to: number) => void;
  getSelection: () => { from: number; to: number; text: string } | null;
  /** 表格操作；不在表格内时（插入除外）返回 false */
  applyTableCommand: (cmd: TableCommand) => boolean;
  undo: () => void;
  redo: () => void;
};
