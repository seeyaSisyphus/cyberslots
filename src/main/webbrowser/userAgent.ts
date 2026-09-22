/**
 * userAgent — 内置浏览器对外网络身份的**唯一策略源**。
 *
 * 为什么需要：内置浏览器的 WebContentsView 默认拿 Electron 的 `app.userAgentFallback`
 * 当 UA，那串里明文带着 `<AppName>/<version>` 与 `Electron/<version>`。真机实测
 * （2026-09-22 / Electron 33.2.1）读到的是：
 *   ... (KHTML, like Gecko) CyberSlots/0.1.0 Chrome/130.0.6723.137 Electron/33.2.1 Safari/537.36
 * chat.deepseek.com 的 main bundle 里就一行
 *   navigator.userAgent.toLowerCase().includes('electron')
 * 命中即弹「使用环境异常」警告层（本地复现：ds-modal-content__title）。同类检测在大站只会
 * 越来越多 —— 一个「打开外站页面做验证」的浏览器被识别成异常环境，功能就是残的。
 *
 * **策略边界：只做到「不主动声明」，绝不「声称具备」。**
 *  - 只剥两段封装身份：`<AppName>/<ver>`（向每个第三方站点自曝应用名+版本，与本模块的
 *    隐私红线同类）与 `Electron/<ver>`。剥完仍是真话 —— 引擎确实还是同一串里的
 *    `Chrome/<ver>`；UA 本就是兼容协商串（Chrome 自称 Safari、Edge 自称 Chrome）。
 *  - **不伪造能力**：不动 UA-CH（`navigator.userAgentData.brands`）、不 shim
 *    `navigator.userAgentData`、不伪造 Widevine CDM。那些是「声称自己有不具备的能力」：
 *    站点一旦信了就会走 DRM 等真做不到的分支**静默卡死**（比明确拒绝难查得多），
 *    且 preload 覆写的 getter 用 `Function.prototype.toString` 一查即露。
 *    站点若改用这些挡，正解是「加载占位 + 一键系统浏览器打开」（open-external 通路），
 *    不是继续加伪造。详见 docs/features/04-features/04-40-builtin-browser-panel.md。
 *
 * **出口唯一性**：页面侧唯一调用点是 `WebBrowserService.sessionFor()` 的 partition 级
 * `setUserAgent` —— 覆盖该 partition 下全部外站内容出口（buildView 的 tab view、
 * popupWindowOptions 的 SSO 客窗；popOut 弹出窗承载的是同一个 view，UA 随 view 走）。
 * 新增加载外站内容的出口必须同样走 sessionFor，不要另建 session。
 * `builtinCdpBridge.versionPayload()` 复用同一函数，保证「页面实际收到的身份」与
 * 「playwright 经 Browser.getVersion 看到的身份」永远同一个（此前两处各自为政：
 * 桥侧已虚报纯 Chrome，页面侧仍裸奔 Electron）。
 */

/** 引擎封装标记：Electron 恒把它插进 UA（`Electron/<version>`）。 */
const ELECTRON_TOKEN = 'Electron';

/**
 * 绝不能当封装标记剥掉的 UA 词元。`appName` 万一被改成这些（如 package.json 的
 * productName 填成 "Chrome"），误剥会把 UA 本身弄坏 —— 宁可少剥也不要剥错。
 */
const RESERVED_TOKENS = new Set([
  'mozilla', 'applewebkit', 'khtml', 'gecko', 'chrome', 'chromium', 'safari', 'edge', 'edg',
]);

/** 正则字面量转义（`appName` 可能含 `.` `+` 等元字符）。 */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 剥掉 UA 里的封装标记（`<appName>/<ver>` 与 `Electron/<ver>`）。
 *
 * 纯字符串进出：`base` 传 `app.userAgentFallback`，`appName` 传 `app.getName()`。
 * **幂等** —— 已剥过的串再剥一次不变（同一次生命周期里可能被调多次）。
 * `appName` 命中保留词元或为空时只剥 Electron。
 */
export function stripWrapperTokens(base: string, appName = ''): string {
  const tokens = [ELECTRON_TOKEN];
  if (appName && !RESERVED_TOKENS.has(appName.toLowerCase())) tokens.push(appName);
  let out = base;
  for (const t of tokens) {
    // `\s*` 吃掉前导空格，否则剥完会留下双空格（本身也是可查的指纹差异）。
    out = out.replace(new RegExp(`\\s*${escapeRe(t)}/[^\\s]+`, 'g'), '');
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}
