import { useCallback, useEffect, useRef, useState } from "react";
import {
  appendWritingLog,
  getWritingSummaryByDate,
} from "../../../shared/lib/stats";
import { useWritingStatsStore } from "../../../app/store/writingStatsStore";
import {
  bookIdFromDocPath,
  resolveBookIdForDocPath,
} from "../../../shared/lib/bookPath";

type Params = {
  bookId: string;
  filePath: string | null;
  wordCount: number;
  /** 参照分屏打开的文档（可选） */
  referenceFilePath?: string | null;
  referenceWordCount?: number;
};

type Session = {
  startTime: number;
  lastTime: number;
  startWordCount: number;
  lastWordCount: number;
  /** 文档字数基线尚未稳定（避免打开文件时 0→N 误计为今日增量） */
  settling: boolean;
};

const IDLE_THRESHOLD = 30_000;
/** 连续写作时每隔这么久落盘一次，避免直接关闭程序时丢失整段字数 */
const CHECKPOINT_INTERVAL = 30_000;
/** 一段写作最短按 1 秒记时长（后端要求 durationMs > 0） */
const MIN_LOG_DURATION = 1_000;
/** Tauri invoke 异常卡住时避免 Promise 永久挂起 */
const STATS_RPC_TIMEOUT_MS = 12_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = window.setTimeout(() => {
      reject(new Error(`stats: timeout after ${ms}ms`));
    }, ms);
    promise.then(
      (v) => {
        window.clearTimeout(t);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** 底部「今日字数」只统计当前书籍范围内的文档 */
function sessionInBookScope(docPath: string, scopeBookId: string): boolean {
  return bookIdFromDocPath(docPath) === scopeBookId;
}

function todayStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = `${now.getMonth() + 1}`.padStart(2, "0");
  const d = `${now.getDate()}`.padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function resetSession(
  sessionsRef: { current: Record<string, Session> },
  docPath: string,
  wordCount: number,
  now: number,
) {
  sessionsRef.current[docPath] = {
    startTime: now,
    lastTime: now,
    startWordCount: wordCount,
    lastWordCount: wordCount,
    settling: true,
  };
}

/**
 * 记录字数变化。返回 true 表示停顿超过 IDLE_THRESHOLD 后重新开始写作，
 * 调用方需先把之前的一段落盘（见 flushSession），再调用 beginAfterIdle。
 */
function touchSessionWordCount(
  sessionsRef: { current: Record<string, Session> },
  docPath: string,
  wordCount: number,
  now: number,
): boolean {
  let session = sessionsRef.current[docPath];
  if (!session) {
    resetSession(sessionsRef, docPath, wordCount, now);
    session = sessionsRef.current[docPath];
  }

  if (session.settling) {
    session.startWordCount = wordCount;
    session.lastWordCount = wordCount;
    session.settling = false;
    session.startTime = now;
    session.lastTime = now;
    return false;
  }

  if (wordCount === session.lastWordCount) return false;

  if (now - session.lastTime > IDLE_THRESHOLD) return true;

  session.lastTime = now;
  session.lastWordCount = wordCount;
  return false;
}

/** 停顿后重新开始：以停顿前的字数为基线，本次输入的字也计入 */
function beginAfterIdle(session: Session, wordCount: number, now: number) {
  session.startTime = now;
  session.lastTime = now;
  session.startWordCount = session.lastWordCount;
  session.lastWordCount = wordCount;
}

export function useWritingTracker({
  bookId,
  filePath,
  wordCount,
  referenceFilePath = null,
  referenceWordCount = 0,
}: Params): {
  displayWords: number;
  displayDurationMs: number;
} {
  const today = useWritingStatsStore((s) => s.today);
  const sessionsRef = useRef<Record<string, Session>>({});
  const prevPathsRef = useRef({
    filePath: null as string | null,
    referenceFilePath: null as string | null,
  });

  const setTodaySummary = useWritingStatsStore((s) => s.setTodaySummary);

  const refreshTodaySummary = useCallback(async () => {
    try {
      const summary = await withTimeout(
        getWritingSummaryByDate(todayStr(), bookId),
        STATS_RPC_TIMEOUT_MS,
      );
      setTodaySummary(summary);
    } catch (err) {
      console.error("refreshTodaySummary failed", err);
    }
  }, [bookId, setTodaySummary]);

  const refreshTodaySummaryAndNotify = useCallback(async () => {
    await refreshTodaySummary();
    window.dispatchEvent(new CustomEvent("writing-stats-invalidate"));
  }, [refreshTodaySummary]);

  const [liveExtra, setLiveExtra] = useState({ words: 0, durationMs: 0 });

  const flushSessionRef = useRef<
    (docPath: string, keep?: boolean) => Promise<void>
  >(async () => {});

  /**
   * 把文档当前累计的字数增量写入日志。
   * keep=true 时保留会话（以当前字数为新基线继续统计），用于停顿/定时落盘；
   * 否则结束会话（切换文档、离开写作页）。
   */
  async function flushSession(docPath: string, keep = false) {
    const session = sessionsRef.current[docPath];
    if (!session) return;

    const wordDelta = session.lastWordCount - session.startWordCount;
    const startTime = session.startTime;
    const endTime = session.lastTime;

    if (keep) {
      session.startWordCount = session.lastWordCount;
      session.startTime = session.lastTime;
    } else {
      delete sessionsRef.current[docPath];
    }

    if (wordDelta === 0 || session.settling) return;

    const targetBookId = resolveBookIdForDocPath(docPath, bookId);

    try {
      await withTimeout(
        appendWritingLog({
          bookId: targetBookId,
          docPath,
          date: todayStr(),
          startTime,
          endTime: Math.max(endTime, startTime + MIN_LOG_DURATION),
          durationMs: Math.max(endTime - startTime, MIN_LOG_DURATION),
          wordDelta,
        }),
        STATS_RPC_TIMEOUT_MS,
      );
      await refreshTodaySummaryAndNotify();
    } catch (err) {
      console.error("appendWritingLog failed", err);
      // 写入失败：把增量还给仍在进行的会话，下次落盘时重试
      const cur = sessionsRef.current[docPath];
      if (cur && !cur.settling) cur.startWordCount -= wordDelta;
    }
  }

  flushSessionRef.current = flushSession;

  useEffect(() => {
    void refreshTodaySummary();
  }, [refreshTodaySummary]);

  useEffect(() => {
    const prev = prevPathsRef.current;
    const now = Date.now();

    if (prev.filePath && prev.filePath !== filePath) {
      void flushSession(prev.filePath);
    }
    if (
      prev.referenceFilePath &&
      prev.referenceFilePath !== referenceFilePath
    ) {
      void flushSession(prev.referenceFilePath);
    }

    if (filePath && filePath !== prev.filePath) {
      resetSession(sessionsRef, filePath, wordCount, now);
    }
    if (
      referenceFilePath &&
      referenceFilePath !== prev.referenceFilePath
    ) {
      resetSession(sessionsRef, referenceFilePath, referenceWordCount, now);
    }

    prevPathsRef.current = {
      filePath,
      referenceFilePath,
    };
  }, [filePath, referenceFilePath, wordCount, referenceWordCount]);

  useEffect(() => {
    const now = Date.now();

    const touch = (docPath: string, count: number) => {
      if (touchSessionWordCount(sessionsRef, docPath, count, now)) {
        // 停顿前的一段先落盘（flushSession 同步取走增量），再开始新的一段
        void flushSession(docPath, true);
        const session = sessionsRef.current[docPath];
        if (session) beginAfterIdle(session, count, now);
      }
    };

    if (filePath) touch(filePath, wordCount);
    if (referenceFilePath) touch(referenceFilePath, referenceWordCount);
  }, [filePath, wordCount, referenceFilePath, referenceWordCount]);

  // 停顿超过 IDLE_THRESHOLD 或连续写作满 CHECKPOINT_INTERVAL 时落盘，
  // 这样统计面板能及时看到，直接关闭程序也最多丢失几十秒的字数。
  useEffect(() => {
    const id = window.setInterval(() => {
      const now = Date.now();
      for (const [docPath, s] of Object.entries(sessionsRef.current)) {
        if (s.settling || s.lastWordCount === s.startWordCount) continue;
        if (
          now - s.lastTime > IDLE_THRESHOLD ||
          now - s.startTime > CHECKPOINT_INTERVAL
        ) {
          void flushSessionRef.current(docPath, true);
        }
      }
    }, 5_000);

    const flushAll = () => {
      Object.keys(sessionsRef.current).forEach((docPath) => {
        void flushSessionRef.current(docPath, true);
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushAll();
    };
    window.addEventListener("blur", flushAll);
    window.addEventListener("pagehide", flushAll);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(id);
      window.removeEventListener("blur", flushAll);
      window.removeEventListener("pagehide", flushAll);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!filePath && !referenceFilePath) {
      setLiveExtra({ words: 0, durationMs: 0 });
      return;
    }
    const tick = () => {
      let words = 0;
      let durationMs = 0;

      if (filePath && sessionInBookScope(filePath, bookId)) {
        const s = sessionsRef.current[filePath];
        if (s && !s.settling) {
          words += Math.max(0, s.lastWordCount - s.startWordCount);
          durationMs = Math.max(durationMs, Date.now() - s.startTime);
        }
      }
      if (
        referenceFilePath &&
        sessionInBookScope(referenceFilePath, bookId)
      ) {
        const s = sessionsRef.current[referenceFilePath];
        if (s && !s.settling) {
          words += Math.max(0, s.lastWordCount - s.startWordCount);
          durationMs = Math.max(durationMs, Date.now() - s.startTime);
        }
      }

      setLiveExtra({ words, durationMs });
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [bookId, filePath, referenceFilePath]);

  useEffect(() => {
    return () => {
      Object.keys(sessionsRef.current).forEach((docPath) => {
        void flushSessionRef.current(docPath);
      });
    };
  }, []);

  const displayWords = (today?.totalWords ?? 0) + liveExtra.words;
  const displayDurationMs =
    (today?.totalDurationMs ?? 0) + liveExtra.durationMs;

  return { displayWords, displayDurationMs };
}
