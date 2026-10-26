/**
 * navProbe —— 导航就绪探针（叶子模块；C-4 热文件零增长，spec §4.4 减法）。
 *
 * 从 BrowserService 搬出：`gotoResolvingLostLifecycle` + `probeNavigatedDocument`
 * 只依赖 page.evaluate / sleep / withTimeout，没有服务状态 —— 放叶子才能让
 * BrowserService.ts 的字节棘轮不涨（P0-5 上传接线的预算来源）。
 */

import type { Page } from "playwright-core";

import { sleep, withTimeout } from "../util/async";

/** 探针轮询间隔（动作作用域 waitActionNavigated 复用同一节奏）。 */
export const NAV_READY_POLL_MS = 500;
/** 「新文档」年龄余量（见 probeNavigatedDocument 的 requireFresh）。 */
const NAV_READY_FRESH_MS = 250;
/** 单次探针预算：逐页 CDP 探测 1s（与宿主探测同档，防坏页挂死整条链路）。 */
const NAV_PROBE_TIMEOUT_MS = 1_000;

/** 导航与「文档就绪探针」赛跑。内置宿主（CDP 外接 Electron webContents）在跨域
 *  重定向链上会丢 Page.lifecycleEvent —— playwright 的 domcontentloaded 档位永远
 *  不满足，goto 必然等满超时并误报失败（2026-08-22 sample-web 会话实测：web.nav
 *  did-finish-load +0.2~1.6s，goto 四连 30s 超时；独立浏览器与 connectOverCDP
 *  探针均 <750ms 排除服务器慢）。探针走 page.evaluate 读当前文档状态 ——
 *  execution context 不依赖生命周期事件（同会话 goto 超时后 evaluate 秒回）。
 *  三条件齐备判「本次导航已完成」：
 *    1) 已落在目标 host —— 重定向中间跳的短暂 complete 被此挡住；
 *    2) readyState interactive/complete；
 *    3) 当前文档年龄 < goto 已耗时-余量 —— 文档须在本次导航开始后才出现，
 *       防同 host 慢导航时旧文档误判（前两条它同样满足）。
 *  探针命中即放弃 goto 的 promise；goto 自身先 settle 则以它为准 —— 真实网络
 *  错误照常抛出。 */
export async function gotoResolvingLostLifecycle(
  page: Page,
  url: string,
  timeoutMs: number,
): Promise<void> {
  let targetHost = "";
  try {
    targetHost = new URL(url).hostname.toLowerCase();
  } catch {
    targetHost = ""; // 不可解析 → 探针恒 false，交回 goto 自行报错
  }
  const startedAt = Date.now();
  const gotoPromise = page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: timeoutMs,
  });
  const gotoSettled = gotoPromise.then(
    () => true as const,
    () => true as const,
  );
  for (;;) {
    const settled = await Promise.race([
      gotoSettled,
      sleep(NAV_READY_POLL_MS).then(() => false as const),
    ]);
    if (settled) break;
    if (await probeNavigatedDocument(page, targetHost, Date.now() - startedAt)) {
      gotoPromise.catch(() => undefined); // 早退后其超时错误无人接 —— 显式吞掉防 unhandled rejection
      return;
    }
  }
  await gotoPromise;
}

/** 文档就绪探针：evaluate 挂了/超时/条件不齐一律视为「未就绪」（false）。
 *  requireFresh=false 供动作作用域使用：动作期已观察到 framenavigated（新文档
 *  必然在动作开始后出现），只需 host+readyState；沿用 goto 的「文档年龄」判据
 *  会把每次内置导航都拖到总预算（年龄≈动作耗时，恒大于 elapsed-余量）。 */
export async function probeNavigatedDocument(
  page: Page,
  targetHost: string,
  elapsedMs: number,
  requireFresh = true,
): Promise<boolean> {
  if (!targetHost) return false;
  try {
    const st = (await withTimeout(
      page.evaluate(
        `(() => { const nav = performance.getEntriesByType('navigation')[0];` +
          ` return { href: location.href, rs: document.readyState,` +
          ` ageMs: nav ? Math.round(performance.now() - nav.startTime) : null }; })()`,
      ),
      NAV_PROBE_TIMEOUT_MS,
      "导航就绪探针超时",
    )) as { href?: unknown; rs?: unknown; ageMs?: unknown } | undefined;
    if (!st || typeof st.href !== "string" || typeof st.rs !== "string")
      return false;
    let host = "";
    try {
      host = new URL(st.href).hostname.toLowerCase();
    } catch {
      return false;
    }
    if (host !== targetHost) return false;
    if (st.rs !== "interactive" && st.rs !== "complete") return false;
    if (
      requireFresh &&
      (typeof st.ageMs !== "number" ||
        st.ageMs > elapsedMs - NAV_READY_FRESH_MS)
    )
      return false;
    return true;
  } catch {
    return false;
  }
}
