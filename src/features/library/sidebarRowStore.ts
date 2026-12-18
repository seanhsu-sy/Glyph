import { create } from "zustand";

/**
 * 章节栏每一行需要、但变化很频繁的状态：当前打开的文档、是否有未保存修改、正在编辑文档的实时字数。
 *
 * 由写作页写入，行组件按自己的路径订阅。切换章节、打字时只有相关的一两行（和所在卷的总字数）
 * 重新渲染，整个列表（可能上千章）不必重新渲染。
 */
type SidebarRowState = {
  activePath: string | null;
  /** 参照分屏中打开的文档 */
  refActivePath: string | null;
  activeDirty: boolean;
  liveWordCounts: Readonly<Record<string, number>>;
};

export const useSidebarRowStore = create<SidebarRowState>(() => ({
  activePath: null,
  refActivePath: null,
  activeDirty: false,
  liveWordCounts: {},
}));

const isActive = (s: SidebarRowState, path: string) =>
  s.activePath === path || s.refActivePath === path;

/** 该行是否高亮、是否显示未保存标记、显示的字数 */
export function useSidebarRow(path: string, savedWordCount: number) {
  const active = useSidebarRowStore((s) => isActive(s, path));
  const dirty = useSidebarRowStore((s) => s.activeDirty && isActive(s, path));
  const words = useSidebarRowStore((s) => s.liveWordCounts[path] ?? savedWordCount);
  return { active, dirty, words };
}
