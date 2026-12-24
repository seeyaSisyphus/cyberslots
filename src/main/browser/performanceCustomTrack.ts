/**
 * performanceCustomTrack —— Chromium 自定义性能轨道解析与 `TracingStartedInBrowser` 主线程消歧。
 *
 * 支持真实 Chromium Trace 格式：
 * - `console.timeStamp` 扩展轨道：`cat: "devtools.timeline"`, `name: "TimeStamp"`, `ph: "I"`,
 *   数据在 `args.data.{message, start, end, track, trackGroup, color, devtools}`（无 `track` 跳过）；
 * - `performance.measure(..., { detail: { devtools: { dataType: 'track-entry', track, ... } } })`：
 *   `blink.user_timing` 异步 `ph: "b"/"e"`（配对键 `id2.global` / `local:${pid}:${scope}:${cat}:${id2.local}` /
 *   `id:${pid}:${scope}:${cat}:${id}`），并兼容 `X` / 同步 `B`/`E` 夹具；
 * - 隐私：所有字符串 / `devtools` detail 经有界解析 + `redactAndCutDetached` / `cutDetachedText` 脱敏。
 */

import { redactAndCutDetached } from "../util/urlRedact";

export interface CustomTrackRawEvent {
  name?: string;
  cat?: string;
  ph?: string;
  ts?: number;
  dur?: number;
  pid?: number;
  tid?: number;
  scope?: string;
  id?: string | number;
  id2?: { local?: string | number; global?: string | number };
  args?: Record<string, unknown>;
}

export interface CustomTrackSpan {
  name: string;
  trackName: string;
  trackGroup?: string;
  color?: string;
  startOffsetMs: number;
  durMs: number;
  instant?: boolean;
  tid?: number;
  source: "timestamp" | "user-timing-async" | "user-timing-sync";
  detail?: Record<string, unknown>;
}

export interface CustomTrackSummary {
  status: "ok" | "ambiguous-main-thread";
  tracks: string[];
  spans: CustomTrackSpan[];
  incompleteEntries: number;
  omittedEntries: number;
}

export interface ResolvedMainThread {
  mainThreadKey?: string;
  mainPid?: number;
  mainFrameId?: string;
  navStartTs?: number;
  navStartFrame?: string;
  ambiguous: boolean;
}

interface TracingFrameInfo {
  frame?: unknown;
  parent?: unknown;
  processId?: unknown;
  url?: unknown;
  isOutermostMainFrame?: unknown;
  isInPrimaryMainFrame?: unknown;
}

const MAX_OPEN_ASYNC = 2048;
const MAX_SYNC_STACK = 256;
const MAX_CUSTOM_SPANS = 500;
const MAX_DETAIL_KEYS = 16;
const MAX_DETAIL_DEPTH = 3;

function r1(n: number): number {
  return Math.round(n * 10) / 10;
}

function originOfUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function eventFrameId(ev: CustomTrackRawEvent): string | undefined {
  if (typeof ev.args?.frame === "string" && ev.args.frame) return ev.args.frame;
  const data = ev.args?.data as { frame?: unknown } | undefined;
  return typeof data?.frame === "string" && data.frame ? data.frame : undefined;
}

/**
 * 解析主线程与主帧（兼容 `TracingStartedInPage` 与 `TracingStartedInBrowser` 跨进程导航多记录）：
 * 1. 最新主帧 `navigationStart` 的 `pid:tid`（若在 `crRendererMainKeys` 中）；
 * 2. `TracingStartedInBrowser.args.data.frames[]` 顶层主帧候选匹配存在 `CrRendererMain` 的进程
 *    （优先同源 `pageUrl`，其次非 `about:blank`）；
 * 3. 单一 `CrRendererMain` 直接选中；否则多个候选无法消歧时标 `ambiguous: true`。
 */
export function resolveMainThreadForTrace(
  events: readonly CustomTrackRawEvent[],
  pageUrl: string,
): ResolvedMainThread {
  const crRendererMainKeys = new Set<string>();
  const crRendererMainByPid = new Map<number, string>();
  let tracingPageFrameId: string | undefined;
  const browserFrames: TracingFrameInfo[] = [];

  for (const ev of events) {
    if (
      ev.ph === "M" &&
      ev.name === "thread_name" &&
      ev.args?.name === "CrRendererMain" &&
      typeof ev.pid === "number" &&
      typeof ev.tid === "number"
    ) {
      const key = `${ev.pid}:${ev.tid}`;
      crRendererMainKeys.add(key);
      if (!crRendererMainByPid.has(ev.pid)) crRendererMainByPid.set(ev.pid, key);
    }
    if (ev.name === "TracingStartedInPage" && !tracingPageFrameId) {
      const p = (ev.args?.data as { page?: unknown } | undefined)?.page;
      if (typeof p === "string" && p) tracingPageFrameId = p;
    }
    if (ev.name === "TracingStartedInBrowser") {
      const frames = (ev.args?.data as { frames?: unknown } | undefined)?.frames;
      if (Array.isArray(frames)) {
        for (const f of frames) {
          if (f && typeof f === "object") browserFrames.push(f as TracingFrameInfo);
        }
      }
    }
  }

  // 先收集 TracingStartedInBrowser 顶层主帧集合（不含 isInPrimaryMainFrame，避免 OOPIF 劫持）
  const topFrames = browserFrames.filter(
    (f) => !f.parent || f.isOutermostMainFrame === true,
  );
  const topFrameIds = new Set<string>();
  for (const f of topFrames) {
    if (typeof f.frame === "string" && f.frame) topFrameIds.add(f.frame);
  }
  const pageOrigin = originOfUrl(pageUrl);
  const matchedCandidates = topFrames
    .filter((f) => typeof f.processId === "number" && crRendererMainByPid.has(f.processId))
    .map((f) => {
      const pid = f.processId as number;
      const url = typeof f.url === "string" ? f.url : "";
      const frameId = typeof f.frame === "string" && f.frame ? f.frame : undefined;
      const sameOrigin = Boolean(pageOrigin && url && originOfUrl(url) === pageOrigin);
      const nonBlank = Boolean(url && url !== "about:blank");
      const score = sameOrigin ? 2 : nonBlank ? 1 : 0;
      return { pid, threadKey: crRendererMainByPid.get(pid)!, frameId, score };
    })
    .sort((a, b) => b.score - a.score);

  let navStartTs: number | undefined;
  let navStartFrame: string | undefined;
  let navStartThreadKey: string | undefined;
  for (const ev of events) {
    if (ev.name === "navigationStart" && typeof ev.ts === "number" && ev.ts > 0) {
      const frame = eventFrameId(ev);
      if (tracingPageFrameId && frame && frame !== tracingPageFrameId) continue;
      if (!tracingPageFrameId && topFrameIds.size > 0 && frame && !topFrameIds.has(frame)) continue;
      if (
        crRendererMainKeys.size > 0 &&
        typeof ev.pid === "number" &&
        typeof ev.tid === "number" &&
        !crRendererMainKeys.has(`${ev.pid}:${ev.tid}`)
      ) {
        continue;
      }
      if (navStartTs === undefined || ev.ts >= navStartTs) {
        navStartTs = ev.ts;
        navStartFrame = frame;
        if (typeof ev.pid === "number" && typeof ev.tid === "number") {
          navStartThreadKey = `${ev.pid}:${ev.tid}`;
        }
      }
    }
  }

  // ① 若有同源唯一候选先选之；否则多个不同顶层帧且无同源命中时判 ambiguous（防止他页非空白页压过目标 about:blank 主帧）
  const distinctTopFrameIds = new Set(topFrames.map((f) => (typeof f.frame === "string" ? f.frame : "")).filter(Boolean));
  const sameOriginTop = matchedCandidates.filter((c) => c.score === 2);
  if (sameOriginTop.length === 1) {
    const best = sameOriginTop[0]!;
    let bestNavTs: number | undefined;
    let bestNavFrame: string | undefined;
    for (const ev of events) {
      if (ev.name !== "navigationStart" || typeof ev.ts !== "number" || ev.ts <= 0) continue;
      const frame = eventFrameId(ev);
      if (frame && best.frameId && frame !== best.frameId) continue;
      if (!frame && ev.pid !== best.pid) continue;
      if (bestNavTs === undefined || ev.ts >= bestNavTs) {
        bestNavTs = ev.ts;
        bestNavFrame = frame;
      }
    }
    return {
      mainThreadKey: best.threadKey,
      mainPid: best.pid,
      mainFrameId: bestNavFrame ?? best.frameId ?? tracingPageFrameId,
      navStartTs: bestNavTs,
      navStartFrame: bestNavFrame ?? best.frameId,
      ambiguous: false,
    };
  }
  if (sameOriginTop.length > 1) {
    const distinctKeys = new Set(sameOriginTop.map((c) => c.threadKey));
    if (distinctKeys.size > 1) {
      return {
        mainThreadKey: undefined,
        mainPid: undefined,
        mainFrameId: navStartFrame ?? tracingPageFrameId,
        navStartTs,
        navStartFrame,
        ambiguous: true,
      };
    }
  }

  // ② 最新主帧 navigationStart 命中 CrRendererMain（且已受 tracingPageFrameId / topFrameIds 约束）
  if (navStartThreadKey && crRendererMainKeys.has(navStartThreadKey)) {
    return {
      mainThreadKey: navStartThreadKey,
      mainPid: Number(navStartThreadKey.split(":")[0]),
      mainFrameId: navStartFrame ?? tracingPageFrameId,
      navStartTs,
      navStartFrame,
      ambiguous: false,
    };
  }

  // ③ TracingStartedInBrowser 顶层主帧消歧（仅当只有一个顶层帧族，避免无关非空白他页压过目标主帧）
  if (matchedCandidates.length > 0 && distinctTopFrameIds.size <= 1) {
    const best = matchedCandidates[0]!;
    const second = matchedCandidates[1];
    const tied = second !== undefined && second.score === best.score && second.threadKey !== best.threadKey;
    if (!tied) {
      return {
        mainThreadKey: best.threadKey,
        mainPid: best.pid,
        mainFrameId: navStartFrame ?? tracingPageFrameId ?? best.frameId,
        navStartTs,
        navStartFrame,
        ambiguous: false,
      };
    }
  }
  if (distinctTopFrameIds.size > 1 && crRendererMainKeys.size > 1) {
    return {
      mainThreadKey: undefined,
      mainPid: undefined,
      mainFrameId: navStartFrame ?? tracingPageFrameId,
      navStartTs,
      navStartFrame,
      ambiguous: true,
    };
  }

  // ④ 单一 CrRendererMain 直接选中
  if (crRendererMainKeys.size === 1) {
    const only = crRendererMainKeys.values().next().value!;
    return {
      mainThreadKey: only,
      mainPid: Number(only.split(":")[0]),
      mainFrameId: navStartFrame ?? tracingPageFrameId,
      navStartTs,
      navStartFrame,
      ambiguous: false,
    };
  }

  if (navStartThreadKey) {
    const pid = Number(navStartThreadKey.split(":")[0]);
    const byPid = crRendererMainByPid.get(pid);
    if (byPid) {
      return {
        mainThreadKey: byPid,
        mainPid: pid,
        mainFrameId: navStartFrame ?? tracingPageFrameId,
        navStartTs,
        navStartFrame,
        ambiguous: false,
      };
    }
  }

  if (crRendererMainKeys.size > 1) {
    return {
      mainThreadKey: undefined,
      mainPid: undefined,
      mainFrameId: navStartFrame ?? tracingPageFrameId,
      navStartTs,
      navStartFrame,
      ambiguous: true,
    };
  }

  return {
    mainThreadKey: undefined,
    mainPid: undefined,
    mainFrameId: navStartFrame ?? tracingPageFrameId,
    navStartTs,
    navStartFrame,
    ambiguous: false,
  };
}

const FORBIDDEN_DETAIL_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeDetailValue(val: unknown, depth: number): unknown {
  if (val === null || typeof val === "boolean" || (typeof val === "number" && Number.isFinite(val))) {
    return val;
  }
  if (typeof val === "string") {
    return redactAndCutDetached(val, 200).text;
  }
  if (depth >= MAX_DETAIL_DEPTH) return "[truncated]";
  if (Array.isArray(val)) {
    return val.slice(0, MAX_DETAIL_KEYS).map((v) => sanitizeDetailValue(v, depth + 1));
  }
  if (typeof val === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    let count = 0;
    const rec = val as Record<string, unknown>;
    for (const k in rec) {
      if (!Object.hasOwn(rec, k) || FORBIDDEN_DETAIL_KEYS.has(k)) continue;
      if (count >= MAX_DETAIL_KEYS) break;
      const safeKey = redactAndCutDetached(k, 64).text;
      if (FORBIDDEN_DETAIL_KEYS.has(safeKey)) continue;
      out[safeKey] = sanitizeDetailValue(rec[k], depth + 1);
      count++;
    }
    return out;
  }
  return undefined;
}

function parseBoundedObject(raw: unknown): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  let obj: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > 32 * 1024) return undefined;
    try {
      obj = JSON.parse(raw) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  return obj as Record<string, unknown>;
}

function extractDevtoolsMeta(ev: CustomTrackRawEvent): {
  trackName?: string;
  trackGroup?: string;
  color?: string;
  dataType?: string;
  detail?: Record<string, unknown>;
} | undefined {
  const args = ev.args;
  const data = (args?.data && typeof args.data === "object" ? args.data : undefined) as Record<string, unknown> | undefined;
  const rawDetail = parseBoundedObject(args?.detail) ?? parseBoundedObject(data?.detail);
  const rawDevtools =
    parseBoundedObject(rawDetail?.devtools) ??
    parseBoundedObject(data?.devtools) ??
    parseBoundedObject(args?.devtools);
  const trackName =
    typeof data?.track === "string" && data.track.trim()
      ? data.track.trim()
      : typeof rawDevtools?.track === "string" && rawDevtools.track.trim()
        ? rawDevtools.track.trim()
        : undefined;
  const dataType = typeof rawDevtools?.dataType === "string" ? rawDevtools.dataType : undefined;
  if (!trackName && dataType !== "track-entry") return undefined;
  const trackGroup =
    typeof data?.trackGroup === "string" && data.trackGroup.trim()
      ? data.trackGroup.trim()
      : typeof rawDevtools?.trackGroup === "string" && rawDevtools.trackGroup.trim()
        ? rawDevtools.trackGroup.trim()
        : undefined;
  const color =
    typeof data?.color === "string" && data.color.trim()
      ? data.color.trim()
      : typeof rawDevtools?.color === "string" && rawDevtools.color.trim()
        ? rawDevtools.color.trim()
        : undefined;
  const detailSource = rawDetail ?? rawDevtools;
  const detail = detailSource ? (sanitizeDetailValue(detailSource, 0) as Record<string, unknown>) : undefined;
  return {
    trackName: redactAndCutDetached(trackName ?? "custom", 120).text,
    ...(trackGroup ? { trackGroup: redactAndCutDetached(trackGroup, 120).text } : {}),
    ...(color ? { color: redactAndCutDetached(color, 32).text } : {}),
    ...(dataType ? { dataType } : {}),
    ...(detail ? { detail } : {}),
  };
}

function asyncPairKey(ev: CustomTrackRawEvent): string | undefined {
  if (ev.id2?.global !== undefined) return `global:${String(ev.id2.global)}`;
  const pid = ev.pid ?? 0;
  const scope = ev.scope ?? "";
  const cat = ev.cat ?? "";
  if (ev.id2?.local !== undefined) return `local:${pid}:${scope}:${cat}:${String(ev.id2.local)}`;
  if (ev.id !== undefined) return `id:${pid}:${scope}:${cat}:${String(ev.id)}`;
  return undefined;
}

type TraceTimeUnit = "us" | "ms";

function inferTraceTimeUnit(raw: number, originTs: number): TraceTimeUnit {
  if (originTs > 1_000_000_000 && Math.abs(raw) < originTs / 1000) return "ms";
  return "us";
}

function convertTraceTimeToOffsetMs(
  raw: unknown,
  originTs: number,
  fallbackTs: number,
  expectedUnit?: TraceTimeUnit,
): { ms: number; unit: TraceTimeUnit } | undefined {
  if (raw === undefined || raw === null) {
    const ms = fallbackTs > 0 && originTs > 0 ? r1((fallbackTs - originTs) / 1000) : 0;
    return { ms, unit: "us" };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    // 非数值 string mark 引用无法直接换算，交调用方计入 incompleteEntries（绝不伪造 0ms）
    return undefined;
  }
  const unit = inferTraceTimeUnit(raw, originTs);
  if (expectedUnit && unit !== expectedUnit) return undefined;
  if (unit === "ms") return { ms: r1(raw), unit };
  return { ms: originTs > 0 ? r1((raw - originTs) / 1000) : r1(raw / 1000), unit };
}

/** 从 Trace 事件中抽取真实 Chromium 自定义轨道（保留同 `pid` 的 Worker `tid` 与跨 `pid` `id2.global`）。 */
export function parseCustomTracks(
  events: readonly CustomTrackRawEvent[],
  opts: { originTs: number; mainPid?: number; ambiguousMainThread?: boolean },
): CustomTrackSummary {
  if (opts.ambiguousMainThread) {
    return {
      status: "ambiguous-main-thread",
      tracks: [],
      spans: [],
      incompleteEntries: 0,
      omittedEntries: 0,
    };
  }
  const spans: CustomTrackSpan[] = [];
  const tracks = new Set<string>();
  let incompleteEntries = 0;
  let omittedEntries = 0;

  const pushSpan = (span: CustomTrackSpan): void => {
    if (spans.length >= MAX_CUSTOM_SPANS) {
      omittedEntries += 1;
      return;
    }
    tracks.add(span.trackName);
    spans.push(span);
  };

  type OpenAsyncEntry = {
    name: string;
    ts: number;
    pid?: number;
    tid?: number;
    meta?: NonNullable<ReturnType<typeof extractDevtoolsMeta>>;
  };
  const openAsync = new Map<string, OpenAsyncEntry>();
  type SyncFrame =
    | { kind: "plain" }
    | {
        kind: "track";
        name: string;
        ts: number;
        tid?: number;
        meta: NonNullable<ReturnType<typeof extractDevtoolsMeta>>;
      };
  const syncStacks = new Map<string, SyncFrame[]>();
  const syncOverflowDepth = new Map<string, number>();

  for (const ev of events) {
    const cat = ev.cat ?? "";
    const name = ev.name ?? "";
    const ph = ev.ph ?? "";
    const ts = typeof ev.ts === "number" ? ev.ts : 0;
    const isGlobalAsync =
      cat.includes("blink.user_timing") &&
      (ph === "b" || ph === "e") &&
      ev.id2?.global !== undefined;
    const matchesMainPid =
      opts.mainPid === undefined || typeof ev.pid !== "number" || ev.pid === opts.mainPid;
    if (!matchesMainPid && !isGlobalAsync) {
      continue;
    }

    // 1. console.timeStamp 扩展轨道（主入口）：ph="I", name="TimeStamp", cat 含 devtools.timeline
    if (ph === "I" && name === "TimeStamp" && cat.includes("devtools.timeline")) {
      const data = ev.args?.data as Record<string, unknown> | undefined;
      const track = typeof data?.track === "string" ? data.track.trim() : "";
      // 无 track 属旧式普通 console.timeStamp("label")，不作为自定义轨道
      if (!track) continue;
      const startParsed = convertTraceTimeToOffsetMs(data?.start, opts.originTs, ts);
      if (!startParsed) {
        incompleteEntries += 1;
        continue;
      }
      const startMs = startParsed.ms;
      const hasEnd = data?.end !== undefined && data?.end !== null;
      let durMs = 0;
      let instant = true;
      if (hasEnd) {
        const expectedUnit = typeof data?.start === "number" ? startParsed.unit : undefined;
        const endParsed = convertTraceTimeToOffsetMs(data?.end, opts.originTs, ts, expectedUnit);
        if (!endParsed || endParsed.ms < startMs) {
          incompleteEntries += 1;
          continue;
        }
        durMs = r1(endParsed.ms - startMs);
        instant = false;
      }
      const label =
        typeof data?.message === "string" && data.message
          ? redactAndCutDetached(data.message, 160).text
          : "TimeStamp";
      const trackGroup =
        typeof data?.trackGroup === "string" && data.trackGroup.trim()
          ? redactAndCutDetached(data.trackGroup.trim(), 120).text
          : undefined;
      const color =
        typeof data?.color === "string" && data.color.trim()
          ? redactAndCutDetached(data.color.trim(), 32).text
          : undefined;
      const rawDevtools = parseBoundedObject(data?.devtools);
      const detail = rawDevtools ? (sanitizeDetailValue(rawDevtools, 0) as Record<string, unknown>) : undefined;
      pushSpan({
        name: label,
        trackName: redactAndCutDetached(track, 120).text,
        ...(trackGroup ? { trackGroup } : {}),
        ...(color ? { color } : {}),
        startOffsetMs: startMs,
        durMs,
        instant,
        ...(typeof ev.tid === "number" ? { tid: ev.tid } : {}),
        source: "timestamp",
        ...(detail ? { detail } : {}),
      });
      continue;
    }

    // 2. blink.user_timing（异步 b/e 为主，兼容 X 与同步 B/E）
    if (!cat.includes("blink.user_timing")) continue;
    if (ph === "b") {
      const meta = extractDevtoolsMeta(ev);
      const key = asyncPairKey(ev);
      if (!key) {
        if (meta) incompleteEntries += 1;
        continue;
      }
      if (!meta && !isGlobalAsync) continue;
      if (openAsync.has(key)) {
        if (openAsync.get(key)?.meta) incompleteEntries += 1;
        openAsync.delete(key);
      }
      if (openAsync.size >= MAX_OPEN_ASYNC) {
        if (!meta) continue;
        // 满容量时优先淘汰最早的无 meta 普通全局条目，避免挤掉真正带 devtools meta 的自定义轨道 span
        let evictedPlainKey: string | undefined;
        for (const [k, v] of openAsync) {
          if (!v.meta) {
            evictedPlainKey = k;
            break;
          }
        }
        if (evictedPlainKey !== undefined) {
          openAsync.delete(evictedPlainKey);
        } else {
          omittedEntries += 1;
          continue;
        }
      }
      openAsync.set(key, { name: redactAndCutDetached(name, 160).text, ts, pid: ev.pid, tid: ev.tid, meta });
    } else if (ph === "e") {
      const endMeta = extractDevtoolsMeta(ev);
      const key = asyncPairKey(ev);
      if (!key) {
        if (endMeta) incompleteEntries += 1;
        continue;
      }
      const start = openAsync.get(key);
      if (!start) {
        if (endMeta) incompleteEntries += 1;
        continue;
      }
      openAsync.delete(key);
      const meta = start.meta ?? endMeta;
      if (!meta) continue;
      if (
        opts.mainPid !== undefined &&
        start.pid !== undefined &&
        ev.pid !== undefined &&
        start.pid !== opts.mainPid &&
        ev.pid !== opts.mainPid
      ) {
        continue;
      }
      const startOffsetMs = opts.originTs > 0 ? r1((start.ts - opts.originTs) / 1000) : r1(start.ts / 1000);
      const durMs = ts >= start.ts ? r1((ts - start.ts) / 1000) : 0;
      pushSpan({
        name: start.name,
        trackName: meta.trackName ?? "custom",
        ...(meta.trackGroup ? { trackGroup: meta.trackGroup } : {}),
        ...(meta.color ? { color: meta.color } : {}),
        startOffsetMs,
        durMs,
        ...(start.tid !== undefined ? { tid: start.tid } : {}),
        source: "user-timing-async",
        ...(meta.detail ? { detail: meta.detail } : {}),
      });
    } else if (ph === "X") {
      const meta = extractDevtoolsMeta(ev);
      if (!meta) continue;
      const durUs = typeof ev.dur === "number" && ev.dur >= 0 ? ev.dur : 0;
      pushSpan({
        name: redactAndCutDetached(name, 160).text,
        trackName: meta.trackName ?? "custom",
        ...(meta.trackGroup ? { trackGroup: meta.trackGroup } : {}),
        ...(meta.color ? { color: meta.color } : {}),
        startOffsetMs: opts.originTs > 0 ? r1((ts - opts.originTs) / 1000) : r1(ts / 1000),
        durMs: r1(durUs / 1000),
        ...(typeof ev.tid === "number" ? { tid: ev.tid } : {}),
        source: "user-timing-sync",
        ...(meta.detail ? { detail: meta.detail } : {}),
      });
    } else if (ph === "B") {
      const meta = extractDevtoolsMeta(ev);
      const sk = `${ev.pid ?? 0}:${ev.tid ?? 0}`;
      let stack = syncStacks.get(sk);
      if (!stack) {
        stack = [];
        syncStacks.set(sk, stack);
      }
      if (stack.length >= MAX_SYNC_STACK) {
        syncOverflowDepth.set(sk, (syncOverflowDepth.get(sk) ?? 0) + 1);
        if (meta) omittedEntries += 1;
        continue;
      }
      if (!meta) {
        stack.push({ kind: "plain" });
        continue;
      }
      stack.push({ kind: "track", name: redactAndCutDetached(name, 160).text, ts, tid: ev.tid, meta });
    } else if (ph === "E") {
      const sk = `${ev.pid ?? 0}:${ev.tid ?? 0}`;
      const overflow = syncOverflowDepth.get(sk) ?? 0;
      if (overflow > 0) {
        if (overflow === 1) syncOverflowDepth.delete(sk);
        else syncOverflowDepth.set(sk, overflow - 1);
        continue;
      }
      const stack = syncStacks.get(sk);
      const start = stack?.pop();
      if (!start || start.kind !== "track") continue;
      pushSpan({
        name: start.name,
        trackName: start.meta.trackName ?? "custom",
        ...(start.meta.trackGroup ? { trackGroup: start.meta.trackGroup } : {}),
        ...(start.meta.color ? { color: start.meta.color } : {}),
        startOffsetMs: opts.originTs > 0 ? r1((start.ts - opts.originTs) / 1000) : r1(start.ts / 1000),
        durMs: ts >= start.ts ? r1((ts - start.ts) / 1000) : 0,
        ...(start.tid !== undefined ? { tid: start.tid } : {}),
        source: "user-timing-sync",
        ...(start.meta.detail ? { detail: start.meta.detail } : {}),
      });
    }
  }

  for (const entry of openAsync.values()) {
    if (entry.meta) incompleteEntries += 1;
  }
  for (const stack of syncStacks.values()) {
    for (const frame of stack) {
      if (frame.kind === "track") incompleteEntries += 1;
    }
  }

  spans.sort((a, b) => a.startOffsetMs - b.startOffsetMs);
  return {
    status: "ok",
    tracks: [...tracks].sort(),
    spans,
    incompleteEntries,
    omittedEntries,
  };
}

function clampReportLimit(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 15;
  return Math.max(1, Math.min(50, Math.floor(raw)));
}

function clampReportOffset(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.floor(raw));
}

export function sliceCustomTrackReport(
  summary: CustomTrackSummary | undefined,
  opts: { trackName?: string; trackGroup?: string; offset?: number; limit?: number },
): Record<string, unknown> {
  const limit = clampReportLimit(opts.limit);
  const offset = clampReportOffset(opts.offset);
  if (!summary) {
    return {
      status: "ok",
      tracks: [],
      total: 0,
      offset,
      limit,
      incompleteEntries: 0,
      omittedEntries: 0,
      spans: [],
    };
  }
  const filtered = summary.spans.filter((s) => {
    if (opts.trackName && s.trackName !== opts.trackName) return false;
    if (opts.trackGroup && s.trackGroup !== opts.trackGroup) return false;
    return true;
  });
  const spans = filtered.slice(offset, offset + limit);
  const nextOffset = offset + spans.length < filtered.length ? offset + spans.length : undefined;
  return {
    status: summary.status,
    tracks: summary.tracks,
    total: filtered.length,
    offset,
    limit,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    incompleteEntries: summary.incompleteEntries,
    omittedEntries: summary.omittedEntries,
    spans,
  };
}
