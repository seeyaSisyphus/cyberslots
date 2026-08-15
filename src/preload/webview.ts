/**
 * webview preload — 内置浏览器 view（含 SSO 小窗）的密码管理器注入（V2）。
 *
 * 职责只有两件：
 *  ① 捕获：form submit / 提交按钮点击 / Enter / pagehide 时读取密码框所在
 *     容器（form 或最近祖先）里的用户名+密码，经 webPasswordCapture 上报主进程；
 *  ② 填充：dom-ready 后检测到密码框 → webPasswordFill 查该 origin 凭据 →
 *     native setter 赋值 + input/change 事件（兼容 React/Vue 受控组件）。
 *
 * 约束：
 *  - 沙箱 + contextIsolation 环境：只用 ipcRenderer 与 DOM API，无 node；
 *  - 不读页面内容、不注入任何页面可见浮层（填充后仅给密码框一个 title 提示）；
 *  - 明文密码在本文件里只作为 IPC 负载透传，不落任何持久态、不进 console
 *    （安全红线：永不进日志、永不进调试捕获、永不经任何 agent 消息通道）。
 *
 * 类型说明：preload 归 node 工程做类型检查（tsconfig.node.json 的 lib 无 DOM——
 * 实测给整个工程加 DOM lib 会让主进程的 fetch/ReadableStream 全局类型冲突）。
 * 本文件运行在 view 页面上下文（DOM 环境），此处只声明用到的最小 DOM 面
 * （同 index.ts 顶部 ThemeDocument 的手法）。
 */

import { ipcRenderer } from 'electron';

import type { WebPasswordCapture } from '@shared/webBrowser';

// 沙箱 preload 不能 require 构建产物里的相对 chunk（Electron 沙箱 require 仅放行
// electron 与少数内置模块）。因此这里不 import @shared/ipc（会与主窗 preload
// 抽公共 chunk），直接内联两个通道名；必须与 src/shared/ipc.ts 的
// webPasswordCapture / webPasswordFill 保持一致。
const IPC_WEB_PASSWORD_CAPTURE = 'web:password-capture';
const IPC_WEB_PASSWORD_FILL = 'web:password-fill';

// ---- 最小 DOM 面（input/form/普通元素并集，只列用到的成员） ----

interface CsEl {
  type?: string;
  value?: string;
  title?: string;
  parentElement?: CsEl | null;
  closest(selector: string): CsEl | null;
  querySelectorAll(selector: string): CsEl[];
  compareDocumentPosition(other: CsEl): number;
  getClientRects(): { length: number };
  dispatchEvent(ev: unknown): boolean;
}

interface CsContainer {
  querySelectorAll(selector: string): CsEl[];
}

interface CsDomEvent {
  target: CsEl | null;
  key?: string;
}

interface CsDoc extends CsContainer {
  readyState: string;
  addEventListener(type: string, listener: (e: CsDomEvent) => void, options?: unknown): void;
}

declare const document: CsDoc;
declare const window: {
  location: { href: string };
  addEventListener(type: string, listener: () => void): void;
};
declare const navigator: { language: string };
declare const Node: { DOCUMENT_POSITION_PRECEDING: number };
declare const Event: new (type: string, init?: { bubbles?: boolean }) => unknown;
declare const Element: new () => CsEl;
declare const HTMLFormElement: new () => CsEl;
declare const HTMLInputElement: { prototype: object };

/** 非 http(s) 页面（file/about:blank 等）完全不启用。 */
const pageOrigin = ((): string => {
  try {
    const u = new URL(window.location.href);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
})();

// ---------- 表单采集 ----------

/** 容器内的密码框列表（input.type 动态判定，不只看静态 attribute）。 */
function passwordFieldsIn(container: CsContainer): CsEl[] {
  return Array.from(container.querySelectorAll('input')).filter((i) => i.type === 'password');
}

const USERNAME_SELECTOR =
  'input[autocomplete="username"], input[autocomplete="email"], input[type="email"], input[type="text"], input[type="tel"]';

/** 同容器内用户名：取密码框之前（文档序）最近一个有值的候选；可为空（匿名密码也存）。 */
function usernameOf(container: CsContainer, pw: CsEl): string {
  const list = Array.from(container.querySelectorAll(USERNAME_SELECTOR)).filter((i) => i !== pw);
  const preceding = list.filter((i) => pw.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_PRECEDING);
  const hit = preceding.find((i) => i.value?.trim())
    ?? preceding[preceding.length - 1]
    ?? list.find((i) => i.value?.trim());
  return hit?.value?.trim() ?? '';
}

/** 密码框的归属容器：所在 form 优先；无 form（SPA 常见）向上找最近含密码框的祖先（封顶 6 层）。 */
function containerFor(el: CsEl): CsContainer {
  const form = el.closest('form');
  if (form) return form;
  let node: CsEl | null | undefined = el.parentElement;
  for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
    if (passwordFieldsIn(node).length > 0) return node;
  }
  return document;
}

/** 30s 签名去重：submit/click/Enter/pagehide 可能连环触发同一次登录。 */
let lastSent: { sig: string; at: number } = { sig: '', at: 0 };

function report(pw: CsEl, container: CsContainer): void {
  const password = pw.value ?? '';
  if (!password) return;
  const username = usernameOf(container, pw);
  const sig = `${username}\n${password}`;
  if (sig === lastSent.sig && Date.now() - lastSent.at < 30_000) return;
  lastSent = { sig, at: Date.now() };
  const payload: WebPasswordCapture = { origin: pageOrigin, username, password };
  ipcRenderer.send(IPC_WEB_PASSWORD_CAPTURE, payload);
}

/** 容器内有非空密码框则采集上报。 */
function collect(container: CsContainer): void {
  const pw = passwordFieldsIn(container).find((i) => i.value);
  if (pw) report(pw, container);
}

function startCapture(): void {
  // 真 form 提交
  document.addEventListener('submit', (e) => {
    if (e.target instanceof HTMLFormElement) collect(e.target);
  }, true);
  // SPA 兜底①：提交按钮/登录按钮点击（无真 submit 的现代框架表单）
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('button, input[type="submit"], input[type="button"], [role="button"]') : null;
    if (btn) collect(containerFor(btn));
  }, true);
  // SPA 兜底②：输入框内 Enter
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const el = e.target;
    if (el && typeof el.type === 'string') collect(containerFor(el));
  }, true);
  // 兜底③：页面隐藏/卸载前最后补采一次（无 form 无按钮的极端 SPA）
  window.addEventListener('pagehide', () => {
    for (const pw of passwordFieldsIn(document)) {
      if (pw.value) report(pw, containerFor(pw));
    }
  });
}

// ---------- 自动填充 ----------

/** 本文档内已填充过的密码框（防重试轮重复覆盖用户手改）。 */
const filledPw = new WeakSet<CsEl>();

/** native setter 赋值 + input/change：绕过 React/Vue 受控组件的 value tracker。 */
function setNativeValue(input: CsEl, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * 单轮填充尝试。true = 本轮已定案（已填充 / 无凭据），不再重试；
 * false = 页面上还没有密码框（SPA 未渲染到），等下一轮。
 */
async function tryFill(): Promise<boolean> {
  const pw = passwordFieldsIn(document).find((i) => !filledPw.has(i) && !i.value && i.getClientRects().length > 0);
  if (!pw) return false;
  const cred = (await ipcRenderer.invoke(IPC_WEB_PASSWORD_FILL, { origin: pageOrigin })) as
    { username: string; password: string } | null;
  if (!cred || !cred.password) return true; // 无凭据/功能关闭/safeStorage 不可用：本页不再重试
  filledPw.add(pw);
  const container = containerFor(pw);
  // 用户名密码成对填：仅当凭据带用户名且页面用户名框为空
  if (cred.username) {
    const user = Array.from(container.querySelectorAll(USERNAME_SELECTOR)).find((i) => i !== pw && !i.value);
    if (user) setNativeValue(user, cred.username);
  }
  setNativeValue(pw, cred.password);
  // 极轻视觉提示：只给 title（不做页面内浮层，控制注入范围）
  pw.title = navigator.language.toLowerCase().startsWith('zh')
    ? '已由 CyberSlots 密码管理器自动填充'
    : 'Auto-filled by CyberSlots password manager';
  return true;
}

/** dom-ready 起多轮重试（0/0.6/1.5/3/5s），覆盖 SPA 延迟渲染的登录框。 */
async function startFillLoop(): Promise<void> {
  for (const d of [0, 600, 1500, 3000, 5000]) {
    if (d > 0) await new Promise((r) => setTimeout(r, d));
    try {
      if (await tryFill()) return;
    } catch {
      /* 单轮失败（IPC 异常等）不致命，下轮再试 */
    }
  }
}

if (pageOrigin) {
  startCapture();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void startFillLoop(), { once: true });
  } else {
    void startFillLoop();
  }
}
