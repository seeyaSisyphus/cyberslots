/**
 * windowOpenPolicy — 内置浏览器 window.open / target=_blank 决策（§8.1 扩展）。
 *
 * 纯函数模块（不依赖 electron，可单测）：把 HandlerDetails + 组状态折成一个
 * WindowOpenDecision，副作用执行全在 WebBrowserService 侧。
 *
 * 决策表（按序命中）：
 *  1. blank-like（about:blank / 空）→ 真实 popup 客窗（document.write 模式无法搬迁）
 *  2. blob: / data: → 真实 popup（只在创建进程内有效，无法搬迁）
 *  3. 带 postBody（表单 target=_blank 的 POST）→ 真实 popup（搬迁会丢请求体）
 *  4. javascript:/vbscript: → deny（防注入，历史上会漏进 openExternal）
 *  5. 其余无法 normalize 的 scheme（mailto:/tel:/自定义协议）→ 交系统
 *  6. SSO 特征（auth/sso/login/oauth/saml/cas + 尺寸 features）→ 真实 popup 520×720
 *  7. 对话框意图（disposition=new-window 且带尺寸/popup 标记）→ 真实 popup
 *  8. 同源 → 新 tab（超限回退当前 tab 导航）
 *  9. 工程本地跨源 → 当前 tab 导航
 * 10. 其余外链 → 应用内新 tab（超限回退系统浏览器）
 */

import type { WebOwnershipRule } from '@shared/webBrowser';
import { classifyWebUrl, normalizeNavUrl } from './urlClassify';

/** 每组同时存活的 popup 客窗上限（防页面脚本刷屏）。 */
export const POPUP_LIMIT = 4;

/** 非 SSO 客窗缺省尺寸（features 未指定时）。 */
export const POPUP_DEFAULT_SIZE = { width: 1024, height: 768 } as const;
/** SSO 小窗缺省尺寸（沿用旧三分类的 520×720）。 */
export const POPUP_SSO_SIZE = { width: 520, height: 720 } as const;

export interface WindowOpenInput {
  /** HandlerDetails.url（Chromium 已 resolve；window.open('') 归一为 about:blank）。 */
  url: string;
  features: string;
  disposition: string;
  /** details.postBody != null（表单 target=_blank 的 POST）。 */
  hasPostBody: boolean;
  /** opener 当前 URL（wc.getURL()），同源判定用。 */
  openerUrl: string;
  root: string;
  rules: WebOwnershipRule[];
  /** tabs.length >= tabLimit。 */
  tabFull: boolean;
  /** 客窗数 >= POPUP_LIMIT。 */
  popupFull: boolean;
}

export type WindowOpenDecision =
  | { kind: 'allow-popup'; width: number; height: number; x?: number; y?: number; sso: boolean }
  | { kind: 'new-tab'; target: string }
  | { kind: 'navigate-current'; target: string }
  | { kind: 'open-external'; url: string }
  | { kind: 'deny'; reason: string };

/** window.open features 串解析：`width=600,height=400,left=10,top=20,popup,noopener`。 */
export function parseWindowFeatures(features: string): {
  width?: number; height?: number; x?: number; y?: number; hasSize: boolean; popup: boolean;
} {
  let width: number | undefined;
  let height: number | undefined;
  let x: number | undefined;
  let y: number | undefined;
  let popup = false;
  for (const part of features.split(',')) {
    const eq = part.indexOf('=');
    const key = (eq >= 0 ? part.slice(0, eq) : part).trim().toLowerCase();
    const val = eq >= 0 ? part.slice(eq + 1).trim() : '';
    const num = /^\d{1,5}$/.test(val) ? Number(val) : undefined;
    if (key === 'width') width = num;
    else if (key === 'height') height = num;
    else if (key === 'left') x = num;
    else if (key === 'top') y = num;
    else if (key === 'popup') popup = val === '' || /^(yes|true|1)$/i.test(val);
  }
  return { width, height, x, y, hasSize: width !== undefined && height !== undefined, popup };
}

function sameOrigin(a: string, b: string): boolean {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

/** about:blank / 空串（含 #blocked 等 Chromium 内部变体）。 */
function isBlankLike(url: string): boolean {
  const u = url.trim().toLowerCase();
  return u === '' || u === 'about:blank' || u.startsWith('about:blank#');
}

// 沿用旧三分类的 SSO 识别：URL 含认证特征词 + features 带 width=…,height=… 相邻对。
const SSO_URL_RE = /auth|sso|login|oauth|saml|cas/i;
const SSO_SIZE_RE = /width=\d{2,4},height=\d{2,4}/i;

export function decideWindowOpen(input: WindowOpenInput): WindowOpenDecision {
  const { url, features, disposition, hasPostBody, openerUrl, root, rules, tabFull, popupFull } = input;
  const feat = parseWindowFeatures(features);

  const popup = (sso: boolean): WindowOpenDecision => {
    if (popupFull) return { kind: 'deny', reason: 'popup guest limit reached' };
    const dft = sso ? POPUP_SSO_SIZE : POPUP_DEFAULT_SIZE;
    return {
      kind: 'allow-popup', sso,
      width: feat.width ?? dft.width,
      height: feat.height ?? dft.height,
      ...(feat.x !== undefined ? { x: feat.x } : {}),
      ...(feat.y !== undefined ? { y: feat.y } : {}),
    };
  };

  if (isBlankLike(url)) return popup(false);
  if (/^(blob|data):/i.test(url)) return popup(false);
  if (hasPostBody) return popup(false);
  if (/^(javascript|vbscript):/i.test(url.trim())) return { kind: 'deny', reason: 'script scheme' };

  const target = normalizeNavUrl(url);
  // mailto: / tel: / 自定义协议等无法 normalize 的 scheme：维持交系统处理。
  if (!target) return { kind: 'open-external', url };

  if (SSO_URL_RE.test(url) && SSO_SIZE_RE.test(features)) return popup(true);
  if (disposition === 'new-window' && (feat.hasSize || feat.popup)) return popup(false);
  if (sameOrigin(openerUrl, target)) {
    return tabFull ? { kind: 'navigate-current', target } : { kind: 'new-tab', target };
  }
  if (classifyWebUrl(target, root, rules) === 'local') return { kind: 'navigate-current', target };
  // 外链弹窗留在应用内：新 tab；超限回退系统浏览器。
  return tabFull ? { kind: 'open-external', url: target } : { kind: 'new-tab', target };
}
