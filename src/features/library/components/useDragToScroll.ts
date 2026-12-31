import {
  useCallback,
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

/** 按住后移动超过这么多像素才算拖动滚动；少于此仍是普通点击 */
const DRAG_THRESHOLD_PX = 5;
/** 松手时速度（px/ms）低于此值不做惯性滑动 */
const MIN_FLING_VELOCITY = 0.25;
/** 惯性每 16ms 保留的速度比例 */
const FLING_FRICTION = 0.94;
/** 只用最近这段时间内的移动来估算松手速度 */
const VELOCITY_WINDOW_MS = 80;

/** 这些元素保留自己的鼠标行为（输入框选字、改名等），不触发拖动滚动 */
const IGNORE_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable='false']), [data-no-drag-scroll]";

/**
 * 按住列表任意处上下拖动即可滚动（鼠标 / 触控笔）。
 * - 移动不足 DRAG_THRESHOLD_PX 时不拦截，点击照常打开章节；
 * - 真正拖动后，松手那次的 click 会被吞掉，不会误开章节；
 * - 拖动排序手柄（⠿）在 React 里 stopPropagation，因此不会走到这里；
 * - 手指触摸交给浏览器原生滚动（带系统惯性），这里不处理，避免双重滚动。
 * 拖动中直接改 scrollTop，不触发 React 重渲染，上千章也流畅。
 */
export function useDragToScroll(scrollerRef: RefObject<HTMLElement | null>) {
  const cleanupRef = useRef<(() => void) | null>(null);
  const flingRef = useRef(0);
  const flingCleanupRef = useRef<(() => void) | null>(null);

  const stopFling = useCallback(() => {
    if (flingRef.current) cancelAnimationFrame(flingRef.current);
    flingRef.current = 0;
    flingCleanupRef.current?.();
    flingCleanupRef.current = null;
  }, []);

  useEffect(
    () => () => {
      stopFling();
      cleanupRef.current?.();
    },
    [stopFling],
  );

  const onPointerDown = useCallback(
    (e: ReactPointerEvent) => {
      stopFling();
      const scroller = scrollerRef.current;
      if (!scroller) return;
      if (e.button !== 0 || !e.isPrimary) return;
      if (e.pointerType === "touch") return;
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const target = e.target as Element | null;
      // 右键菜单等通过 portal 渲染，React 事件会冒泡到这里，但不在滚动区内
      if (!target || !scroller.contains(target)) return;
      if (target.closest(IGNORE_SELECTOR)) return;
      if (scroller.scrollHeight <= scroller.clientHeight + 1) return;

      cleanupRef.current?.();

      const pointerId = e.pointerId;
      const startY = e.clientY;
      const startTop = scroller.scrollTop;
      let dragging = false;
      let samples: { t: number; y: number }[] = [];

      const begin = () => {
        dragging = true;
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
        // 按下时可能已在列表里开始选字，清掉
        const sel = window.getSelection();
        if (sel && sel.anchorNode && scroller.contains(sel.anchorNode)) {
          sel.removeAllRanges();
        }
      };

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const dy = ev.clientY - startY;
        if (!dragging) {
          if (Math.abs(dy) < DRAG_THRESHOLD_PX) return;
          begin();
        }
        ev.preventDefault();
        scroller.scrollTop = startTop - dy;
        const now = performance.now();
        samples.push({ t: now, y: ev.clientY });
        samples = samples.filter((s) => now - s.t <= VELOCITY_WINDOW_MS);
      };

      const swallowClick = (ev: MouseEvent) => {
        ev.stopPropagation();
        ev.preventDefault();
      };

      const fling = (velocity: number) => {
        let v = velocity;
        let last = performance.now();
        // 惯性滑动中用户滚轮 / 按键滚动时立刻停下，交还控制
        scroller.addEventListener("wheel", stopFling, { passive: true });
        window.addEventListener("keydown", stopFling, true);
        flingCleanupRef.current = () => {
          scroller.removeEventListener("wheel", stopFling);
          window.removeEventListener("keydown", stopFling, true);
        };
        const step = (now: number) => {
          const dt = Math.min(now - last, 50);
          last = now;
          const before = scroller.scrollTop;
          scroller.scrollTop = before - v * dt;
          v *= Math.pow(FLING_FRICTION, dt / 16);
          if (Math.abs(v) < 0.02 || scroller.scrollTop === before) {
            flingRef.current = 0;
            stopFling();
            return;
          }
          flingRef.current = requestAnimationFrame(step);
        };
        flingRef.current = requestAnimationFrame(step);
      };

      const finish = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        const wasDragging = dragging;
        cleanup();
        if (!wasDragging) return;
        // 拖动后松手会在按钮上产生一次 click，吞掉它，避免误开章节
        window.addEventListener("click", swallowClick, true);
        setTimeout(
          () => window.removeEventListener("click", swallowClick, true),
          0,
        );
        if (ev.type !== "pointerup" || samples.length < 2) return;
        const first = samples[0];
        const lastSample = samples[samples.length - 1];
        const dt = lastSample.t - first.t;
        if (dt <= 0 || performance.now() - lastSample.t > VELOCITY_WINDOW_MS) {
          return;
        }
        const v = (lastSample.y - first.y) / dt;
        if (Math.abs(v) >= MIN_FLING_VELOCITY) fling(v);
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        if (dragging) {
          document.body.style.userSelect = "";
          document.body.style.cursor = "";
        }
        dragging = false;
        cleanupRef.current = null;
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      cleanupRef.current = cleanup;
    },
    [scrollerRef, stopFling],
  );

  return { onPointerDown };
}
