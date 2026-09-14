/**
 * 弹出窗 chrome 工具条页脚本（原生 TS，不引 React）。
 * 参数经 query string 下发：sessionId / lang（zh|en）/ theme（dark|light|white）。
 * 通信全部走 preload 暴露的 window.cyberslots.* API（仅置顶 pin 新增 webPopupPin IPC）。
 */
import type { WebExternalOpenAsk, WebExternalOpenDecision, WebViewState } from '@shared/webBrowser';
import { escapeHtml } from '@shared/text';

const query = new URLSearchParams(location.search);
const sessionId = query.get('sessionId') ?? '';
const sessionTitle = query.get('sessionTitle') ?? '';
const lang = query.get('lang') === 'en' ? 'en' : 'zh';
const themeQuery = query.get('theme');
const theme = themeQuery === 'light' || themeQuery === 'white' ? themeQuery : 'dark';
// 内置小字典（不进渲染层 i18n.ts）：chrome 页与主窗渲染层生命周期独立
const I18N = {
  zh: {
    back: '后退',
    forward: '前进',
    reload: '刷新',
    annotate: '页面批注',
    dock: '回嵌到面板',
    pin: '窗口置顶',
    unpin: '取消置顶',
    addrPlaceholder: '输入网址，回车访问',
    devtools: 'DevTools',
    devtoolsMode: 'DevTools 位置',
    modeBottom: '底部停靠',
    modeRight: '右侧停靠',
    modeDetach: '独立窗口',
    debug: '调试数据（Console/Network）',
    debugOpened: '调试数据面板已在主窗「浏览器」面板打开',
    reportError: '发送报错给 Agent',
    tabNew: '新建标签页',
    tabClose: '关闭标签页',
    tabUntitled: '新标签页',
    tabLimit: '标签页已达上限（{n}）',
    tabFrozen: '已冻结（点击重新加载）',
    tabAgent: 'AI 页签',
    sessionPrefix: '所属对话',
    clickToFocusSession: '点击在主窗口中定位此对话',
    extTitle: '想要打开外部应用',
    extApp: '应用',
    extFrom: '来源页面',
    extLink: '链接',
    extOpen: '打开',
    extDeny: '拒绝',
    extAlwaysOpen: '本对话一律打开',
    extAlwaysDeny: '本对话一律拒绝',
    extRemember: '「一律」按 {scheme} 协议记住，仅本对话内生效',
  },
  en: {
    back: 'Back',
    forward: 'Forward',
    reload: 'Reload',
    annotate: 'Annotate page',
    dock: 'Dock back to panel',
    pin: 'Always on top',
    unpin: 'Disable always on top',
    addrPlaceholder: 'Enter a URL and press Enter',
    devtools: 'DevTools',
    devtoolsMode: 'DevTools placement',
    modeBottom: 'Dock to bottom',
    modeRight: 'Dock to right',
    modeDetach: 'Detached window',
    debug: 'Debug data (Console/Network)',
    debugOpened: "Debug panel opened in the main window's web panel",
    reportError: 'Report errors to Agent',
    tabNew: 'New tab',
    tabClose: 'Close tab',
    tabUntitled: 'New Tab',
    tabLimit: 'Tab limit reached ({n})',
    tabFrozen: 'Frozen (click to reload)',
    tabAgent: 'AI tab',
    sessionPrefix: 'Chat Session',
    clickToFocusSession: 'Click to locate this session in main window',
    extTitle: 'Open external application',
    extApp: 'App',
    extFrom: 'From page',
    extLink: 'Link',
    extOpen: 'Open',
    extDeny: 'Deny',
    extAlwaysOpen: 'Always open in this chat',
    extAlwaysDeny: 'Always deny in this chat',
    extRemember: '"Always" choices are remembered for {scheme} in this chat only',
  },
} as const;
const t = I18N[lang];

document.documentElement.dataset.theme = theme;
document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`popup chrome: #${id} missing`);
  return node as T;
}

const btnBack = el<HTMLButtonElement>('btn-back');
const btnForward = el<HTMLButtonElement>('btn-forward');
const btnReload = el<HTMLButtonElement>('btn-reload');
const btnAnnotate = el<HTMLButtonElement>('btn-annotate');
const btnDevtools = el<HTMLButtonElement>('btn-devtools');
const btnDevtoolsMode = el<HTMLButtonElement>('btn-devtools-mode');
const btnDebug = el<HTMLButtonElement>('btn-debug');
const btnError = el<HTMLButtonElement>('btn-error');
const btnPin = el<HTMLButtonElement>('btn-pin');
const btnDock = el<HTMLButtonElement>('btn-dock');
const addr = el<HTMLInputElement>('addr');
const hint = el<HTMLDivElement>('hint');
const tabStrip = el<HTMLDivElement>('tabs');

btnBack.title = t.back;
btnForward.title = t.forward;
btnReload.title = t.reload;
btnAnnotate.title = t.annotate;
btnDevtools.title = t.devtools;
btnDevtoolsMode.title = t.devtoolsMode;
btnDebug.title = t.debug;
btnError.title = t.reportError;
btnPin.title = t.pin;
btnDock.title = t.dock;
addr.placeholder = t.addrPlaceholder;

// DevTools 位置图标 = Chrome「Dock side」同款语义（实心块 = DevTools 停靠的一侧），
// 跟随 settings.browser.devtoolsMode 经状态推送切换；初始 HTML 内联的是 detach 图标。
const DEVTOOLS_MODE_SVG: Record<WebViewState['devtoolsMode'], string> = {
  bottom: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="5" y="13.5" width="14" height="4.5" rx="1" fill="currentColor" stroke="none"/></svg>',
  right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="14.5" y="6" width="4.5" height="12" rx="1" fill="currentColor" stroke="none"/></svg>',
  detach: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="9" width="11" height="9" rx="2"/><path d="M8 9V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3"/></svg>',
};
let devtoolsMode: WebViewState['devtoolsMode'] | null = null;

function applyDevtoolsMode(mode: WebViewState['devtoolsMode']): void {
  if (mode === devtoolsMode) return;
  devtoolsMode = mode;
  btnDevtoolsMode.innerHTML = DEVTOOLS_MODE_SVG[mode];
  const name = mode === 'bottom' ? t.modeBottom : mode === 'right' ? t.modeRight : t.modeDetach;
  btnDevtoolsMode.title = t.devtoolsMode + (lang === 'en' ? ': ' : '：') + name;
}

// 轻提示（2.4s 自动消失）：锚定触发按钮下方，横向钳制在窗口内。
let hintTimer = 0;
function showHint(text: string, anchor: HTMLElement): void {
  hint.textContent = text;
  const r = anchor.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  hint.style.left = `${Math.max(90, Math.min(window.innerWidth - 90, cx))}px`;
  hint.classList.add('show');
  window.clearTimeout(hintTimer);
  hintTimer = window.setTimeout(() => hint.classList.remove('show'), 2400);
}

// 本地批注态镜像：以主进程推送为准，点击时用镜像取反发指令
let annotating = false;

// ---------- 页签条 ----------
// 数据源 = 主进程 web:event 全量推送的 tabs / activeTabId（与 dock 面板 rail 同源），
// 无需新 IPC：点页签 = webTabActivate，关闭 = webTabClose，末尾「+」= webTabNew。
// 冻结 tab 显示雪花徽标（点击激活即走主进程既有的惰性重建路径）；agent 页签带机器人标识。
const TAB_SNOWFLAKE_SVG = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 2 0 20"/><path d="m2 12 20 0"/><path d="m4.93 4.93 14.14 14.14"/><path d="m4.93 19.07 14.14-14.14"/></svg>';
const TAB_BOT_SVG = '<svg class="icon owner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>';
const TAB_CLOSE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
const TAB_PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>';
const SESSION_ICON_SVG = '<svg class="session-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>';

/** 页签条渲染：全量重建（页签数受 tabLimit 约束，量级 ≤8，重建成本可忽略）。 */
function applyTabs(s: WebViewState): void {
  const tabs = s.tabs ?? [];
  const limit = s.tabLimit || 8;
  const frag = document.createDocumentFragment();
  if (sessionTitle) {
    const pill = document.createElement('button');
    pill.className = 'session-pill';
    pill.type = 'button';
    const shortTitle = sessionTitle.split(' · ')[0] || sessionTitle;
    pill.title = `${t.sessionPrefix}: ${sessionTitle}\n${t.clickToFocusSession}`;
    pill.innerHTML = `${SESSION_ICON_SVG}<span class="session-title">${escapeHtml(shortTitle)}</span>`;
    pill.addEventListener('click', () => {
      void window.cyberslots.webFocusSession(sessionId);
    });
    frag.appendChild(pill);
    const div = document.createElement('div');
    div.className = 'session-divider';
    frag.appendChild(div);
  }

  for (const tab of tabs) {
    const active = tab.id === s.activeTabId;
    const item = document.createElement('div');
    item.className = `tab${active ? ' active' : ''}${tab.frozen ? ' frozen' : ''}`;
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', active ? 'true' : 'false');
    const title = tab.title || tab.url || t.tabUntitled;
    // 冻结 / agent 徽标：与 dock 面板 rail 同语义（雪花 = 冻结，机器人 = AI 页签）
    item.innerHTML = (tab.frozen ? TAB_SNOWFLAKE_SVG : '') + (tab.owner === 'agent' ? TAB_BOT_SVG : '');
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = title;
    item.appendChild(label);
    const close = document.createElement('button');
    close.className = 'close';
    close.type = 'button';
    close.innerHTML = TAB_CLOSE_SVG;
    close.title = t.tabClose;
    // 关闭钮独立热区：阻止冒泡避免误触发切页签
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      void window.cyberslots.webTabClose(sessionId, tab.id);
    });
    item.appendChild(close);
    item.title = tab.frozen ? `${title}\n${t.tabFrozen}` : tab.owner === 'agent' ? `${title}\n${t.tabAgent}` : title;
    item.addEventListener('click', () => void window.cyberslots.webTabActivate(sessionId, tab.id));
    frag.appendChild(item);
  }
  const plus = document.createElement('button');
  plus.className = 'newtab';
  plus.type = 'button';
  plus.innerHTML = TAB_PLUS_SVG;
  const full = tabs.length >= limit;
  plus.disabled = full;
  plus.title = full ? t.tabLimit.replace('{n}', String(limit)) : t.tabNew;
  plus.addEventListener('click', () => void window.cyberslots.webTabNew(sessionId));
  frag.appendChild(plus);
  // 右侧留白吃掉剩余宽度（拖拽移动窗口）
  const spacer = document.createElement('div');
  spacer.className = 'tabs-spacer';
  frag.appendChild(spacer);
  tabStrip.replaceChildren(frag);
}

function applyState(s: WebViewState): void {
  btnBack.disabled = !s.canBack;
  btnForward.disabled = !s.canForward;
  annotating = s.annotating;
  btnAnnotate.classList.toggle('active', s.annotating);
  btnAnnotate.disabled = !s.annotateSupported;
  btnDebug.classList.toggle('has-dot', s.netErrorCount > 0);
  // 无 console/network 错误时「发送报错给 Agent」无内容可发，与主窗面板按钮同口径禁用。
  btnError.disabled = s.consoleErrorCount === 0 && s.netErrorCount === 0;
  applyDevtoolsMode(s.devtoolsMode);
  // 地址栏聚焦输入时不回写，避免覆盖用户正在敲的内容
  if (document.activeElement !== addr && addr.value !== s.url) addr.value = s.url;
  applyTabs(s);
}

btnBack.addEventListener('click', () => void window.cyberslots.webGoBack(sessionId));
btnForward.addEventListener('click', () => void window.cyberslots.webGoForward(sessionId));
btnReload.addEventListener('click', () => void window.cyberslots.webReload(sessionId, false));
btnAnnotate.addEventListener('click', () => void window.cyberslots.webAnnotate(sessionId, !annotating));
btnDevtools.addEventListener('click', () => void window.cyberslots.webOpenDevtools(sessionId));
btnDevtoolsMode.addEventListener('click', () => void window.cyberslots.webDevtoolsModeMenu(sessionId));
btnDebug.addEventListener('click', () => {
  void window.cyberslots.webDebugDrawerToggle(sessionId);
  // 抽屉开在主窗右侧「网页」面板（网页保持弹出，不回嵌）——给用户一个去向提示。
  showHint(t.debugOpened, btnDebug);
});
btnError.addEventListener('click', () => void window.cyberslots.webErrorReportSend(sessionId));
// 置顶 pin（V1.5）：状态存主进程 BrowserWindow 实例（isAlwaysOnTop），默认关、关窗即丢；
// 激活换 PinOff 图标 + .active 底色，沿用工具条既有按钮风格
const PIN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
const PIN_OFF_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/></svg>';
btnPin.addEventListener('click', () => {
  void window.cyberslots.webPopupPin(sessionId).then((on) => {
    btnPin.classList.toggle('active', on);
    btnPin.innerHTML = on ? PIN_OFF_SVG : PIN_SVG;
    btnPin.title = on ? t.unpin : t.pin;
  });
});
btnDock.addEventListener('click', () => void window.cyberslots.webPopToggle(sessionId));
addr.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const url = addr.value.trim();
  if (url) void window.cyberslots.webNavigate(sessionId, url);
});

// 状态同步：主进程全量推送（含本 popup 的 webContents），按 sessionId 过滤
window.cyberslots.onWebEvent((s) => {
  if (s.sessionId === sessionId) applyState(s);
});
// 主题同步：主窗切换明暗模式时，已打开的弹出窗 chrome 条实时跟随。
window.cyberslots.onWebTheme((mode) => {
  document.documentElement.dataset.theme = mode;
});
// 首帧：推送可能先于页面加载完成，主动拉一次当前态
void window.cyberslots.webGetState(sessionId).then(applyState);

// ---------- 「打开外部应用」确认模态（openExternal 自绘闸；主窗 React 版同款四键） ----------
const extOverlay = el<HTMLDivElement>('ext-overlay');
const extApp = el<HTMLSpanElement>('ext-app');
const extOrigin = el<HTMLSpanElement>('ext-origin');
const extRowOrigin = el<HTMLDivElement>('ext-row-origin');
const extUrl = el<HTMLSpanElement>('ext-url');
const extHint = el<HTMLDivElement>('ext-hint');

el<HTMLSpanElement>('ext-title').textContent = t.extTitle;
el<HTMLSpanElement>('ext-l-app').textContent = t.extApp;
el<HTMLSpanElement>('ext-l-from').textContent = t.extFrom;
el<HTMLSpanElement>('ext-l-link').textContent = t.extLink;
el<HTMLButtonElement>('ext-open').textContent = t.extOpen;
el<HTMLButtonElement>('ext-deny').textContent = t.extDeny;
el<HTMLButtonElement>('ext-always-open').textContent = t.extAlwaysOpen;
el<HTMLButtonElement>('ext-always-deny').textContent = t.extAlwaysDeny;

let extRequestId: string | null = null;

function showExternalAsk(ask: WebExternalOpenAsk): void {
  extRequestId = ask.requestId;
  extApp.textContent = ask.appName ? `${ask.appName}（${ask.scheme}://）` : `${ask.scheme}://`;
  extRowOrigin.style.display = ask.origin ? '' : 'none';
  extOrigin.textContent = ask.origin;
  extUrl.textContent = ask.url;
  extUrl.title = ask.url;
  extHint.textContent = t.extRemember.replace('{scheme}', `${ask.scheme}://`);
  extOverlay.classList.add('show');
}

function hideExternalAsk(): void {
  extRequestId = null;
  extOverlay.classList.remove('show');
}

function answerExternal(decision: WebExternalOpenDecision): void {
  const id = extRequestId;
  if (!id) return;
  hideExternalAsk();
  void window.cyberslots.webExternalOpenAnswer(id, decision).catch(() => undefined);
}

el<HTMLButtonElement>('ext-open').addEventListener('click', () => answerExternal('open'));
el<HTMLButtonElement>('ext-deny').addEventListener('click', () => answerExternal('deny'));
el<HTMLButtonElement>('ext-always-open').addEventListener('click', () => answerExternal('always-open'));
el<HTMLButtonElement>('ext-always-deny').addEventListener('click', () => answerExternal('always-deny'));
// 无输入框——X / 遮罩 / Esc 均按「拒绝（仅本次）」安全兑现。
el<HTMLButtonElement>('ext-x').addEventListener('click', () => answerExternal('deny'));
extOverlay.addEventListener('click', (e) => {
  if (e.target === extOverlay) answerExternal('deny');
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && extRequestId) answerExternal('deny');
});

// openExternal 确认推送：null = 主进程已了结收弹窗；按 sessionId 过滤归属。
window.cyberslots.onWebExternalOpenAsk((ask) => {
  if (!ask) { hideExternalAsk(); return; }
  if (ask.sessionId === sessionId) showExternalAsk(ask);
});
