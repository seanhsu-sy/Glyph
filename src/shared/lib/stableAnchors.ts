import { useRef } from "react";

type AnchorLike = { id: string; from: number; to: number };

function anchorsEqual(a: AnchorLike[], b: AnchorLike[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id ||
      a[i].from !== b[i].from ||
      a[i].to !== b[i].to
    ) {
      return false;
    }
  }
  return true;
}

/** 避免 CodeMirror extensions 因锚点数组引用每帧变化而重配导致光标跳动 */
export function useStableAnchors<T extends AnchorLike>(anchors: T[]): T[] {
  const ref = useRef<T[]>(anchors);
  if (!anchorsEqual(ref.current, anchors)) {
    ref.current = anchors;
  }
  return ref.current;
}
