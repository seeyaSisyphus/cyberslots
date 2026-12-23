/**
 * DOM 静默等待（契约 448 叶子）：MutationObserver 静默 quietMs 即 resolve；
 * 页内另有 hardCapMs 独立硬上限并幂等 disconnect；Node 侧 cap/abort 也调用
 * 同一 done 清理，持续 mutation 不留 observer 或定时器尾巴。
 */

import type { Page } from "playwright-core";

/** 静默判定窗口（ms）。 */
export const DOM_QUIET_MS = 80;

export type DomQuietReason = 'quiet' | 'cap' | 'aborted' | 'eval-failed';
export interface DomQuietResult {
  settled: boolean;
  reason: DomQuietReason;
}

let domQuietSeq = 0;

/** 页内状态以唯一键暴露 done：Node 侧 cap/abort 后可主动断开 observer，
 *  而不是只放弃 Promise.race、把observer留到hard cap。 */
function domQuietScript(hardCapMs: number, key: string): string {
  const serializedKey = JSON.stringify(key);
  return `new Promise((resolve) => {
    const key = ${serializedKey};
    let timer;
    let hard;
    let rafTimer;
    let observer;
    let finished = false;
    const finishNow = (reason) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(hard);
      clearTimeout(rafTimer);
      if (observer) observer.disconnect();
      delete globalThis[key];
      resolve(reason);
    };
    const settlePaint = () => {
      if (finished) return;
      if (observer) observer.disconnect();
      if (typeof requestAnimationFrame !== 'function') {
        finishNow('quiet');
        return;
      }
      // 双 rAF 等一帧合成稳定；后台节流标签页 rAF 可能暂停，用 34ms 兜底防卡死。
      rafTimer = setTimeout(() => finishNow('quiet'), 34);
      requestAnimationFrame(() => {
        if (finished) return;
        requestAnimationFrame(() => {
          finishNow('quiet');
        });
      });
    };
    observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(settlePaint, ${DOM_QUIET_MS}); });
    globalThis[key] = { done: finishNow };
    timer = setTimeout(settlePaint, ${DOM_QUIET_MS});
    hard = setTimeout(() => finishNow('cap'), ${hardCapMs});
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  })`;
}

function domQuietCleanupScript(key: string): string {
  return `(() => { const state = globalThis[${JSON.stringify(key)}]; if (state) state.done('aborted'); })()`;
}

/** 有上限 DOM 静默稳定等待；页内 hard cap 与 Node 侧 cap/abort 都会清理 observer。 */
export async function settleDomQuietDetailed(
  page: Page,
  capMs = 600,
  signal?: AbortSignal,
): Promise<DomQuietResult> {
  if (signal?.aborted) return { settled: false, reason: 'aborted' };
  const key = `__cyberslotsDomQuiet${++domQuietSeq}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let started = false;
  try {
    const aborted = signal
      ? new Promise<DomQuietReason>((resolve) => {
          onAbort = () => resolve('aborted');
          signal.addEventListener("abort", onAbort, { once: true });
        })
      : undefined;
    if (signal?.aborted) return { settled: false, reason: 'aborted' };
    started = true;
    const evaluated = page.evaluate(domQuietScript(capMs, key)) as Promise<DomQuietReason>;
    const capped = new Promise<DomQuietReason>((resolve) => {
      timer = setTimeout(() => resolve('cap'), capMs);
    });
    const reason = await Promise.race(
      aborted ? [evaluated, capped, aborted] : [evaluated, capped],
    );
    return { settled: reason === 'quiet', reason };
  } catch {
    return { settled: false, reason: 'eval-failed' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    if (started)
      void page.evaluate(domQuietCleanupScript(key)).catch(() => undefined);
  }
}

export async function settleDomQuiet(
  page: Page,
  capMs = 600,
  signal?: AbortSignal,
): Promise<void> {
  await settleDomQuietDetailed(page, capMs, signal);
}
