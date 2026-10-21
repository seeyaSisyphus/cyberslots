/**
 * useAirspaceAudit — DEV 专属的浮层 airspace 现场审计（契约 445）。
 *
 * 静态守卫（scripts/airspace-guard.mjs）只能看见源码里可静态求值的
 * `fixed inset-0` / `document.body` portal；运行期拼出来的 fixed 层（className
 * 来自变量、第三方组件内部样式）会漏网。本 hook 在开发态用 MutationObserver
 * 扫真实 DOM：凡是 `position: fixed` 且矩形与 `[data-web-dock-placeholder]`
 * （左缘内缩 4px，与原生 view 上报口径一致）相交、又没有
 * `data-airspace-safe` 的元素，就 `rlog.warn('airspace', ...)` 一次。
 *
 * 成本控制（生产零成本）：
 * - `import.meta.env.DEV !== true` 时 effect 直接 return，不装 observer；
 * - 300ms trailing throttle（不是每帧 rAF）：流式正文会让 DOM 每帧变更，
 *   全量 `body *` + getComputedStyle 扫描按帧跑是实打实的主线程税；
 * - 文档隐藏（`document.hidden`）时跳过扫描；
 * - 同一元素签名（tag + className）2s 内只记一次，避免动效/轮询刷屏。
 *
 * 只记 tag / className（截断）/ rect，不记页面正文、DOM 文本或截图（日志规范）。
 */

import { useEffect } from 'react';

import { rlog } from '../log/logger';

const AUDIT_THROTTLE_MS = 300;
const LOG_DEDUPE_MS = 2000;
/** 与 WebBrowserPanel 上报原生 view 的左缘内缩保持一致。 */
const DOCK_LEFT_INSET = 4;
const CLASS_NAME_MAX = 200;

export interface AirspaceAuditFinding {
  tag: string;
  className: string;
  rect: { x: number; y: number; width: number; height: number };
}

/** 生产构建关闭审计（`import.meta.env.DEV !== true`）。导出供单测直接覆盖开关。 */
export function isAirspaceAuditEnabled(
  env: { DEV?: boolean } | undefined = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env,
): boolean {
  return env?.DEV === true;
}

function isSafeElement(el: Element): boolean {
  const reason = el.getAttribute('data-airspace-safe');
  return reason !== null && reason.trim().length > 0;
}

/**
 * 扫描当前文档里「fixed 且压到 dock 原生 view 区域」的元素。
 * 导出给单测直接覆盖判据（jsdom 无排版，测试统一 mock getBoundingClientRect）。
 */
export function findAirspaceAuditFindings(doc: Document = document): AirspaceAuditFinding[] {
  const dock = doc.querySelector<HTMLElement>('[data-web-dock-placeholder]');
  if (!dock) return [];
  const dockRect = dock.getBoundingClientRect();
  const left = dockRect.left + DOCK_LEFT_INSET;
  const width = dockRect.width - DOCK_LEFT_INSET;
  if (width <= 0 || dockRect.height <= 0) return [];
  const right = left + width;

  const findings: AirspaceAuditFinding[] = [];
  for (const el of Array.from(doc.body.querySelectorAll<HTMLElement>('*'))) {
    if (isSafeElement(el)) continue;
    const style = doc.defaultView?.getComputedStyle(el);
    if (!style || style.position !== 'fixed') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (!(rect.left < right && rect.right > left && rect.top < dockRect.bottom && rect.bottom > dockRect.top)) continue;
    findings.push({
      tag: el.tagName.toLowerCase(),
      className: (typeof el.className === 'string' ? el.className : '').slice(0, CLASS_NAME_MAX),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    });
  }
  return findings;
}

/**
 * 同一元素签名 2s 内只记一次。`now` 可注入，便于单测不依赖墙钟。
 * 签名刻意不含 rect：元素随动效平移时不应反复刷日志。
 */
export function createAirspaceAuditDeduper(
  now: () => number = Date.now,
): (finding: AirspaceAuditFinding) => boolean {
  const lastLogged = new Map<string, number>();
  return (finding) => {
    const signature = `${finding.tag}|${finding.className}`;
    const t = now();
    const previous = lastLogged.get(signature);
    if (previous !== undefined && t - previous < LOG_DEDUPE_MS) return false;
    lastLogged.set(signature, t);
    return true;
  };
}

/** App 顶层调用一次；非 DEV 构建为 no-op。 */
export function useAirspaceAudit(): void {
  useEffect(() => {
    if (!isAirspaceAuditEnabled()) return;

    const shouldLog = createAirspaceAuditDeduper();
    let timer: number | undefined;
    let lastRun = 0;
    let disposed = false;

    const scan = (): void => {
      if (disposed || document.hidden) return;
      for (const finding of findAirspaceAuditFindings(document)) {
        if (!shouldLog(finding)) continue;
        rlog.warn('airspace', 'fixed element intersects web dock', {
          tag: finding.tag,
          className: finding.className,
          rect: finding.rect,
        });
      }
    };

    // trailing throttle：首个变更排一次 300ms 后的扫描；扫描前的连续变更合并，
    // 扫描后的下一次变更再排下一拍。不会因为流式正文持续变更而永远饿死。
    const schedule = (): void => {
      if (disposed || timer !== undefined) return;
      const delay = Math.max(0, AUDIT_THROTTLE_MS - (Date.now() - lastRun));
      timer = window.setTimeout(() => {
        timer = undefined;
        lastRun = Date.now();
        scan();
      }, delay);
    };

    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
    window.addEventListener('resize', schedule);
    schedule();

    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);
}
