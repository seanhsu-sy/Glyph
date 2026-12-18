import { useEffect, type RefObject } from "react";

/** 距滚动区上下边缘多少像素内开始自动滚动 */
const EDGE_PX = 48;
/** 每帧最多滚动的像素（指针拖出滚动区越远越快） */
const MAX_STEP_PX = 400;
/** 在边缘停留越久滚得越快：每秒加速一倍，最多 10 倍 */
const MAX_BOOST = 10;

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    const { overflowY } = getComputedStyle(cur);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      cur.scrollHeight > cur.clientHeight
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * 拖动排序时，指针靠近（或拖出）侧栏上下边缘就自动滚动列表。
 * 章节上千时，否则无法把一章拖到很远的位置。
 * 滚动后补发一次 pointermove，让列表按新位置刷新落点提示。
 */
export function useDragAutoScroll(
  active: boolean,
  anchorRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!active) return;
    const scroller = findScrollParent(anchorRef.current);
    if (!scroller) return;

    let pointer: { x: number; y: number } | null = null;
    let raf = 0;
    let synthetic = false;
    let edgeSince = 0;

    const onMove = (e: PointerEvent) => {
      if (synthetic) return;
      pointer = { x: e.clientX, y: e.clientY };
    };

    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (!pointer) return;
      const rect = scroller.getBoundingClientRect();
      let step = 0;
      if (pointer.y < rect.top + EDGE_PX) {
        step = -(rect.top + EDGE_PX - pointer.y) / 3;
      } else if (pointer.y > rect.bottom - EDGE_PX) {
        step = (pointer.y - (rect.bottom - EDGE_PX)) / 3;
      }
      if (step === 0) {
        edgeSince = 0;
        return;
      }
      const now = performance.now();
      if (!edgeSince) edgeSince = now;
      step *= Math.min(MAX_BOOST, 1 + (now - edgeSince) / 1000);
      step = Math.max(-MAX_STEP_PX, Math.min(MAX_STEP_PX, step));
      const before = scroller.scrollTop;
      scroller.scrollTop = before + step;
      if (scroller.scrollTop === before) return;
      synthetic = true;
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          clientX: pointer.x,
          clientY: Math.max(rect.top + 1, Math.min(rect.bottom - 1, pointer.y)),
        }),
      );
      synthetic = false;
    };

    window.addEventListener("pointermove", onMove);
    raf = requestAnimationFrame(tick);
    return () => {
      window.removeEventListener("pointermove", onMove);
      cancelAnimationFrame(raf);
    };
  }, [active, anchorRef]);
}
