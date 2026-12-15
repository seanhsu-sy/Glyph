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
const MIN_DURATION = 3_000;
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

function touchSessionWordCount(
  sessionsRef: { current: Record<string, Session> },
  docPath: string,
  wordCount: number,
  now: number,
) {
  let session = sessionsRef.current[docPath];
  if (!session) {
    resetSession(sessionsRef, docPath, wordCount, now);
    session = sessionsRef.current[docPath];
  }

  if (session.settling) {
    session.startWordCount = wordCount;
    session.lastWordCount = wordCount;
    session.settling = false;
    session.lastTime = now;
    return;
  }

  if (now - session.lastTime > IDLE_THRESHOLD) {
    session.startTime = now;
    session.startWordCount = wordCount;
    session.lastWordCount = wordCount;
    session.settling = false;
    session.lastTime = now;
    return;
  }

  session.lastTime = now;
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

  const flushSessionRef = useRef<(docPath: string) => Promise<void>>(
    async () => {},
  );

  async function flushSession(docPath: string) {
    const session = sessionsRef.current[docPath];
    if (!session) return;

    const duration = session.lastTime - session.startTime;
    const wordDelta = session.lastWordCount - session.startWordCount;

    if (duration < MIN_DURATION || wordDelta === 0 || session.settling) {
      delete sessionsRef.current[docPath];
      return;
    }

    const targetBookId = resolveBookIdForDocPath(docPath, bookId);

    try {
      await withTimeout(
        appendWritingLog({
          bookId: targetBookId,
          docPath,
          date: todayStr(),
          startTime: session.startTime,
          endTime: session.lastTime,
          durationMs: duration,
          wordDelta,
        }),
        STATS_RPC_TIMEOUT_MS,
      );
      delete sessionsRef.current[docPath];
      await refreshTodaySummaryAndNotify();
    } catch (err) {
      console.error("appendWritingLog failed", err);
      delete sessionsRef.current[docPath];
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
      delete sessionsRef.current[prev.filePath];
    }
    if (
      prev.referenceFilePath &&
      prev.referenceFilePath !== referenceFilePath
    ) {
      void flushSession(prev.referenceFilePath);
      delete sessionsRef.current[prev.referenceFilePath];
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

    if (filePath) {
      touchSessionWordCount(sessionsRef, filePath, wordCount, now);
    }
    if (referenceFilePath) {
      touchSessionWordCount(
        sessionsRef,
        referenceFilePath,
        referenceWordCount,
        now,
      );
    }
  }, [filePath, wordCount, referenceFilePath, referenceWordCount]);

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
