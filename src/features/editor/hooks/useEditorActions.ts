import { useCallback } from "react";

import { useEditorStore } from "../../../app/store/editorStore";

export type TagItem = {
  tag: string;
  index: number;
};

export function extractTags(text: string): TagItem[] {
  const regex = /#[^\s]+/g;

  const result: TagItem[] = [];
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    result.push({
      tag: match[0].slice(1),
      index: match.index,
    });
  }

  return result;
}

export function useEditorActions() {
  const setContent = useEditorStore((s) => s.setContent);

  // 标签不再每键全文提取：只有「关联」面板用到，由面板打开时按需计算
  const updateContent = useCallback(
    (value: string, wordCount?: number) => {
      setContent(value, wordCount);
    },
    [setContent],
  );

  return {
    updateContent,
  };
}
