import { useEffect, useState } from "react";

import { useEditorStore } from "../../../app/store/editorStore";

export type EditorContentSnapshot = {
  content: string;
  wordCount: number;
};

function pick(): EditorContentSnapshot {
  const s = useEditorStore.getState();
  return { content: s.content, wordCount: s.wordCount };
}

/**
 * 正文与字数的「节流快照」，给写作页这类大组件用。
 *
 * 正文每输入一个字都会变；大组件直接订阅正文会每键整页重渲染（章节栏、标签栏、
 * 工具栏、侧栏全部跟着算一遍），文档越长、章节越多越卡。这里改为：
 * - 连续输入时，停顿 `delayMs` 后更新一次；一直不停时最多每 `maxWaitMs` 更新一次；
 * - 换文档（filePath 变化）时立即更新。
 *
 * 需要「此刻最新正文」的地方（保存、重命名等）请直接读 `useEditorStore.getState().content`，
 * 不要用快照里的值。
 */
export function useEditorContentSnapshot(
  delayMs = 250,
  maxWaitMs = 1000,
): EditorContentSnapshot {
  const [snap, setSnap] = useState(pick);

  useEffect(() => {
    let timer: number | undefined;
    let firstPendingAt = 0;

    const flush = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      firstPendingAt = 0;
      const next = pick();
      setSnap((cur) =>
        cur.content === next.content && cur.wordCount === next.wordCount
          ? cur
          : next,
      );
    };

    // 渲染与订阅之间可能已有变化，先对齐一次
    flush();

    const unsub = useEditorStore.subscribe((state, prev) => {
      if (state.filePath !== prev.filePath) {
        flush();
        return;
      }
      if (state.content === prev.content && state.wordCount === prev.wordCount) {
        return;
      }
      const now = performance.now();
      if (!firstPendingAt) firstPendingAt = now;
      const wait = Math.max(0, Math.min(delayMs, firstPendingAt + maxWaitMs - now));
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(flush, wait);
    });

    return () => {
      unsub();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [delayMs, maxWaitMs]);

  return snap;
}
