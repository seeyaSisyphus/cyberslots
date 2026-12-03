/**
 * 弹出窗 chrome 工具条页脚本（原生 TS，不引 React）。
 * 参数经 query string 下发：sessionId / lang（zh|en）/ theme（dark|light|white）。
 * 通信全部走 preload 暴露的 window.cyberslots.* API（仅置顶 pin 新增 webPopupPin IPC）。
 */
import {
  WEB_TAB_LIMIT_DEFAULT,
  type WebDownloadItem,
  type WebPermissionAsk,
  type WebPermissionDecision,
  type WebTabOpenResult,
  type WebViewState,
} from '@shared/webBrowser';
import { escapeHtml } from '@shared/text';
import { popupTipLines, setPopupTip, unmountPopupTips } from './popupTip';

const query = new URLSearchParams(location.search);
const sessionId = query.get('sessionId') ?? '';
const sessionTitle = query.get('sessionTitle') ?? '';
let lang: 'zh' | 'en' = query.get('lang') === 'en' ? 'en' : 'zh';
const themeQuery = query.get('theme');
let theme = themeQuery === 'light' || themeQuery === 'white' ? themeQuery : 'dark';
// 内置小字典（不进渲染层 i18n.ts）：chrome 页与主窗渲染层生命周期独立
const I18N = {
  zh: {
    back: '后退',
    forward: '前进',
    reload: '刷新',
    annotate: '页面批注',
    annotateWithCount: '页面批注 · {n} 条待发送',
    annListBtn: '清单 {n}',
    annListTitle: '查看/收起待发送批注清单（{n} 条）',
    record: '录制操作',
    recordStop: '停止录制',
    recordStopPaused: '停止录制（已暂停）',
    recordReview: '查看录制结果 · {n} 步',
    recordPendingHint: '录制已停止 · {n} 步待复核（在主窗查看）',
    recordReviewOpened: '复核面板已在主窗「浏览器」面板打开',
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
    download: '下载',
    downloadActive: '下载 · {n} 项进行中',
    downloadUnread: '下载 · {n} 项未查看',
    downloadOpened: '下载面板已在主窗「浏览器」面板打开',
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
    extRemember: '「一律」按 {scheme} 协议记住，仅本对话内生效',
    permAllow: '允许',
    permDeny: '拒绝',
    permAlwaysAllow: '本对话一律允许',
    permAlwaysDeny: '本对话一律拒绝',
    permRememberType: '「一律」按此权限类型记住，仅本对话内生效',
    permPerm: '权限',
    permTitleGeolocation: '想要获取你的位置信息',
    permTitleNotifications: '想要发送通知',
    permTitleMediaAudio: '想要使用你的麦克风',
    permTitleMediaVideo: '想要使用你的摄像头',
    permTitleMediaBoth: '想要使用你的摄像头和麦克风',
    permTitlePointerLock: '想要锁定你的鼠标指针',
    permTitleFullscreen: '想要进入全屏',
    permTitleUnknown: '想要请求权限',
    windowClose: '关闭窗口',
    windowMinimize: '最小化',
    windowMaximize: '最大化',
    windowRestore: '还原窗口',
  },
  en: {
    back: 'Back',
    forward: 'Forward',
    reload: 'Reload',
    annotate: 'Annotate page',
    annotateWithCount: 'Annotate page · {n} pending',
    annListBtn: 'List {n}',
    annListTitle: 'Toggle pending annotations ({n})',
    record: 'Record actions',
    recordStop: 'Stop recording',
    recordStopPaused: 'Stop recording (paused)',
    recordReview: 'Review recording · {n} steps',
    recordPendingHint: 'Recording stopped · {n} steps to review (open in main window)',
    recordReviewOpened: "Review opened in the main window's web panel",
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
    download: 'Downloads',
    downloadActive: 'Downloads · {n} in progress',
    downloadUnread: 'Downloads · {n} new',
    downloadOpened: "Downloads opened in the main window's web panel",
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
    extRemember: '"Always" choices are remembered for {scheme} in this chat only',
    permAllow: 'Allow',
    permDeny: 'Deny',
    permAlwaysAllow: 'Always allow in this chat',
    permAlwaysDeny: 'Always deny in this chat',
    permRememberType: '"Always" choices are remembered for this permission in this chat only',
    permPerm: 'Permission',
    permTitleGeolocation: 'This page wants to know your location',
    permTitleNotifications: 'This page wants to send notifications',
    permTitleMediaAudio: 'This page wants to use your microphone',
    permTitleMediaVideo: 'This page wants to use your camera',
    permTitleMediaBoth: 'This page wants to use your camera and microphone',
    permTitlePointerLock: 'This page wants to lock the pointer',
    permTitleFullscreen: 'This page wants to enter fullscreen',
    permTitleUnknown: 'This page requests a permission',
    windowClose: 'Close window',
    windowMinimize: 'Minimize',
    windowMaximize: 'Maximize',
    windowRestore: 'Restore window',
  },
} as const;
const t = I18N[lang];

window.cyberslots.onWebTheme((next) => {
  theme = next;
  document.documentElement.dataset.theme = theme;
});
window.cyberslots.onWebChromeLocale((next) => {
  if (next === lang) return;
  const url = new URL(location.href);
  url.searchParams.set('lang', next);
  url.searchParams.set('theme', theme);
  location.replace(url.toString());
});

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
const btnAnnList = el<HTMLButtonElement>('btn-ann-list');
const btnRecord = el<HTMLButtonElement>('btn-record');
const btnDevtools = el<HTMLButtonElement>('btn-devtools');
const btnDevtoolsMode = el<HTMLButtonElement>('btn-devtools-mode');
const btnDebug = el<HTMLButtonElement>('btn-debug');
const btnDownload = el<HTMLButtonElement>('btn-download');
const dlBar = btnDownload.querySelector<HTMLSpanElement>('.dl-bar');
const dlBarFill = dlBar?.querySelector<HTMLElement>('i') ?? null;
const btnError = el<HTMLButtonElement>('btn-error');
const btnPin = el<HTMLButtonElement>('btn-pin');
const btnDock = el<HTMLButtonElement>('btn-dock');
const addr = el<HTMLInputElement>('addr');
const hint = el<HTMLDivElement>('hint');
const tabStrip = el<HTMLDivElement>('tabs');

setPopupTip(btnBack, t.back);
setPopupTip(btnForward, t.forward);
setPopupTip(btnReload, t.reload);
setPopupTip(btnAnnotate, t.annotate);
setPopupTip(btnRecord, t.record);
setPopupTip(btnDevtools, t.devtools);
setPopupTip(btnDevtoolsMode, t.devtoolsMode);
setPopupTip(btnDebug, t.debug);
setPopupTip(btnDownload, t.download);
setPopupTip(btnError, t.reportError);
setPopupTip(btnPin, t.pin);
setPopupTip(btnDock, t.dock);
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
  setPopupTip(btnDevtoolsMode, t.devtoolsMode + (lang === 'en' ? ': ' : '：') + name);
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

// 录制态镜像（同一份 WebViewState 推送）：工具条按「起录 → 停录 → 复核」三态切换。
// 复核层是主窗 React 面板（弹出态页面不回嵌），此处只做入口 + 去向提示。
let recActive = false;
let recPaused = false;
let recSteps = 0;
const REC_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/></svg>';
const REC_ON_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/></svg>';

// 下载态镜像（在途条目；进度条取最大进度）。抽屉本体住主窗「网页」面板 ——
// 与调试数据同款分工：本处只做入口 + 状态指示，不重复实现列表。
let lastState: WebViewState | null = null;
const dlActive = new Map<string, WebDownloadItem>();

function maxDownloadPercent(): number {
  let best = 0;
  for (const d of dlActive.values()) {
    // 总长未知（服务端没给 Content-Length）：给一段定宽，不假装百分比。
    best = Math.max(best, d.totalBytes > 0 ? Math.round((d.receivedBytes / d.totalBytes) * 100) : 40);
  }
  return Math.max(0, Math.min(100, best));
}

/** 快照在途标记：防「计数在有途、快照恰好为空」时按 IPC 往返速度自激重拉。 */
let dlSyncInFlight = false;

/** 快照拉齐（推送可能早于本页加载完成）：只在「有在途且镜像为空」时调用。 */
async function syncDownloads(): Promise<void> {
  dlSyncInFlight = true;
  try {
    const list = await window.cyberslots.webDownloadSnapshot(sessionId);
    dlActive.clear();
    for (const d of list) if (d.state === 'progressing' || d.state === 'paused') dlActive.set(d.id, d);
  } catch { /* noop */ } finally {
    dlSyncInFlight = false;
  }
  if (lastState) applyDownloadState(lastState);
}

function applyDownloadState(s: WebViewState): void {
  setPopupTip(btnDownload, s.downloadActive > 0
    ? t.downloadActive.replace('{n}', String(s.downloadActive))
    : s.downloadUnread > 0
      ? t.downloadUnread.replace('{n}', String(s.downloadUnread))
      : t.download);
  if (dlBar && dlBarFill) {
    dlBar.hidden = s.downloadActive <= 0;
    dlBarFill.style.width = `${maxDownloadPercent()}%`;
  }
  btnDownload.classList.toggle('has-unread', s.downloadUnread > 0);
  btnDownload.classList.toggle('is-failed', s.downloadFailed > 0);
  btnDownload.dataset.count = s.downloadUnread > 99 ? '99+' : String(s.downloadUnread);
  if (s.downloadActive > 0 && dlActive.size === 0 && !dlSyncInFlight) void syncDownloads();
}

// ---------- 窗口控制三键（Linux 自绘红绿灯，契约 144） ----------
// Linux 上 Electron 的 WCO 三键是固定单色形态（无法呈现主题红绿灯），主进程在 Linux
// 关掉了 titleBarOverlay（见 usesNativeWindowControls）—— 这里在页签条最左自绘；
// win32/darwin 由原生 WCO 承担，不渲染。失焦转灰、悬停整组显形符号（macOS 语义）。
// 符号几何与主窗 WindowControls 同源：12×12 盒（= 圆盘盒，居中为结构保证）、几何关于
// (6,6) 点对称、墨迹跨 ~6px（盘径 50%、边距 3px）、笔画 1.1（1x 下四瓣留空隙，不糊成实心菱形）。
const WC_GLYPH = {
  close: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><g stroke="currentColor" stroke-width="1.1" stroke-linecap="round"><path d="M3.4 3.4L8.6 8.6"/><path d="M8.6 3.4L3.4 8.6"/></g></svg>',
  minimize: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.6 6H8.4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
  maximize: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><g fill="currentColor"><path d="M6.1 3.1H8.9V5.9Z"/><path d="M5.9 8.9H3.1V6.1Z"/></g></svg>',
  restore: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><g fill="currentColor"><path d="M3.1 3.1H5.9V5.9Z"/><path d="M8.9 8.9H6.1V6.1Z"/></g></svg>',
} as const;

let wctlEl: HTMLDivElement | null = null;
/** 订阅后是否已收到过推送 —— 初值查询晚于推送返回时，不得用旧值覆盖新值。 */
let wctlPushed = false;

function applyWindowChromeState(s: { focused: boolean; maximized: boolean }): void {
  if (!wctlEl) return;
  wctlEl.dataset.focused = s.focused ? '1' : '0';
  const maxBtn = wctlEl.querySelector<HTMLButtonElement>('button[data-act="maximize"]');
  if (maxBtn) {
    const label = s.maximized ? t.windowRestore : t.windowMaximize;
    maxBtn.setAttribute('aria-label', label);
    setPopupTip(maxBtn, label, { preserve: true });
    const disc = maxBtn.firstElementChild;
    if (disc) disc.innerHTML = s.maximized ? WC_GLYPH.restore : WC_GLYPH.maximize;
  }
}

/** 创建（一次）并返回窗口控制组；非 Linux 返回 null（由原生 WCO 承担）。 */
function ensureWindowControls(): HTMLDivElement | null {
  if (window.cyberslots.platform !== 'linux') return null;
  if (wctlEl) return wctlEl;
  const wrap = document.createElement('div');
  wrap.className = 'wctl';
  wrap.dataset.focused = '1';
  wrap.innerHTML =
    `<button type="button" data-act="close" aria-label="${escapeHtml(t.windowClose)}"><span class="disc close">${WC_GLYPH.close}</span></button>` +
    `<button type="button" data-act="minimize" aria-label="${escapeHtml(t.windowMinimize)}"><span class="disc min">${WC_GLYPH.minimize}</span></button>` +
    `<button type="button" data-act="maximize" aria-label="${escapeHtml(t.windowMaximize)}"><span class="disc max">${WC_GLYPH.maximize}</span></button>`;
  for (const [action, label] of [['close', t.windowClose], ['minimize', t.windowMinimize], ['maximize', t.windowMaximize]] as const) {
    const button = wrap.querySelector<HTMLButtonElement>(`button[data-act="${action}"]`);
    if (button) setPopupTip(button, label, { preserve: true });
  }
  wrap.addEventListener('click', (e) => {
    const act = (e.target as HTMLElement).closest('button')?.dataset.act;
    if (act === 'close') void window.cyberslots.windowClose();
    else if (act === 'minimize') void window.cyberslots.windowMinimize();
    else if (act === 'maximize') void window.cyberslots.windowToggleMaximize();
  });
  window.cyberslots.onWindowChromeStateChanged((s) => {
    wctlPushed = true;
    applyWindowChromeState(s);
  });
  void window.cyberslots.windowChromeState().then((s) => {
    if (!wctlPushed) applyWindowChromeState(s);
  });
  wctlEl = wrap;
  return wrap;
}

// ---------- 页签条 ----------
// 数据源 = 主进程 web:event 全量推送的 tabs / activeTabId（与 dock 面板 rail 同源），
// 无需新 IPC：点页签 = webTabActivate，关闭 = webTabClose，末尾「+」= webTabNew。
// 冻结 tab 显示雪花徽标（点击激活即走主进程既有的惰性重建路径）；agent 页签带机器人标识。
const TAB_SNOWFLAKE_SVG = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 2 0 20"/><path d="m2 12 20 0"/><path d="m4.93 4.93 14.14 14.14"/><path d="m4.93 19.07 14.14-14.14"/></svg>';
const TAB_BOT_SVG = '<svg class="icon owner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>';
const TAB_CLOSE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
const TAB_PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>';
const SESSION_ICON_SVG = '<svg class="session-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>';

/** 页签条渲染：全量重建（页签数受 tabLimit 约束，量级 ≤50，重建成本可忽略）。 */
let lastTabSig = '';

function applyTabs(s: WebViewState): void {
  const tabs = s.tabs ?? [];
  const limit = s.tabLimit || WEB_TAB_LIMIT_DEFAULT;
  const sig = `${lang}|${sessionTitle}|${limit}|${s.activeTabId}|` +
    tabs.map((tab) => `${tab.id}\0${tab.title}\0${tab.url}\0${tab.frozen ? 1 : 0}\0${tab.owner}`).join('\x01');
  if (sig === lastTabSig) return;
  lastTabSig = sig;
  const frag = document.createDocumentFragment();
  // 窗口控制三键最左（Linux 自绘；非 Linux 为 null，由原生 WCO 承担）
  const wctl = ensureWindowControls();
  if (wctl) frag.appendChild(wctl);
  if (sessionTitle) {
    const pill = document.createElement('button');
    pill.className = 'session-pill';
    pill.type = 'button';
    const shortTitle = sessionTitle.split(' · ')[0] || sessionTitle;
    setPopupTip(
      pill,
      popupTipLines(`${t.sessionPrefix}: ${sessionTitle}`, t.clickToFocusSession),
      { ariaLabel: `${t.sessionPrefix}: ${sessionTitle} ${t.clickToFocusSession}` },
    );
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
    setPopupTip(close, t.tabClose);
    // 关闭钮独立热区：阻止冒泡避免误触发切页签
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      void window.cyberslots.webTabClose(sessionId, tab.id);
    });
    item.appendChild(close);
    const status = tab.frozen ? t.tabFrozen : tab.owner === 'agent' ? t.tabAgent : '';
    setPopupTip(
      label,
      status ? popupTipLines(title, status) : title,
      { onlyOverflow: !status, ariaLabel: status ? `${title} ${status}` : title },
    );
    item.addEventListener('click', () => void window.cyberslots.webTabActivate(sessionId, tab.id));
    frag.appendChild(item);
  }
  const plus = document.createElement('button');
  plus.className = 'newtab';
  plus.type = 'button';
  plus.innerHTML = TAB_PLUS_SVG;
  const full = tabs.length >= limit;
  plus.disabled = full;
  setPopupTip(plus, full ? t.tabLimit.replace('{n}', String(limit)) : t.tabNew);
  plus.addEventListener('click', () => {
    void Promise.resolve(window.cyberslots.webTabNew(sessionId)).then((res) => {
      const r = res as WebTabOpenResult | undefined;
      if (r && !r.ok && r.reason === 'tab-limit') {
        showHint(t.tabLimit.replace('{n}', String(r.limit ?? limit)), plus);
      }
    });
  });
  frag.appendChild(plus);
  // 右侧留白吃掉剩余宽度（拖拽移动窗口）
  const spacer = document.createElement('div');
  spacer.className = 'tabs-spacer';
  frag.appendChild(spacer);
  unmountPopupTips(tabStrip);
  tabStrip.replaceChildren(frag);
}

function applyState(s: WebViewState): void {
  lastState = s;
  applyDownloadState(s);
  btnBack.disabled = !s.canBack;
  btnForward.disabled = !s.canForward;
  annotating = s.annotating;
  const annCount = s.annotationCount ?? 0;
  btnAnnotate.classList.toggle('active', s.annotating);
  btnAnnotate.classList.toggle('has-count', annCount > 0);
  btnAnnotate.dataset.count = annCount > 99 ? '99+' : String(annCount);
  setPopupTip(btnAnnotate, annCount > 0 ? t.annotateWithCount.replace('{n}', String(annCount)) : t.annotate);
  btnAnnotate.disabled = !s.annotateSupported;
  btnAnnList.hidden = annCount === 0;
  btnAnnList.textContent = t.annListBtn.replace('{n}', String(annCount));
  setPopupTip(btnAnnList, t.annListTitle.replace('{n}', String(annCount)));
  btnDebug.classList.toggle('has-dot', s.netErrorCount > 0);
  // 无 console/network 错误时「发送报错给 Agent」无内容可发，与主窗面板按钮同口径禁用。
  btnError.disabled = s.consoleErrorCount === 0 && s.netErrorCount === 0;
  // 录制三态：录制中（红点）/ 停录待复核（计数徽标）/ 空闲（可起录）
  const wasRecording = recActive;
  recActive = s.recording.active;
  recPaused = s.recording.paused === true;
  recSteps = s.recording.stepCount ?? 0;
  btnRecord.disabled = !s.annotateSupported;
  btnRecord.classList.toggle('rec-on', recActive);
  btnRecord.classList.toggle('has-count', !recActive && recSteps > 0);
  btnRecord.dataset.count = String(recSteps);
  btnRecord.innerHTML = recActive ? REC_ON_SVG : REC_SVG;
  setPopupTip(btnRecord, recActive
    ? (recPaused ? t.recordStopPaused : t.recordStop)
    : recSteps > 0
      ? t.recordReview.replace('{n}', String(recSteps))
      : t.record);
  // 在弹出窗里刚停录（页内条「完成」/工具条停止）：复核入口在主窗面板，给一次去向提示
  if (wasRecording && !recActive && recSteps > 0) {
    showHint(t.recordPendingHint.replace('{n}', String(recSteps)), btnRecord);
  }
  applyDevtoolsMode(s.devtoolsMode);
  // 地址栏聚焦输入时不回写，避免覆盖用户正在敲的内容
  if (document.activeElement !== addr && addr.value !== s.url) addr.value = s.url;
  applyTabs(s);
}

btnBack.addEventListener('click', () => void window.cyberslots.webGoBack(sessionId));
btnForward.addEventListener('click', () => void window.cyberslots.webGoForward(sessionId));
btnReload.addEventListener('click', () => void window.cyberslots.webReload(sessionId, false));
btnAnnotate.addEventListener('click', () => void window.cyberslots.webAnnotate(sessionId, !annotating));
btnAnnList.addEventListener('click', () => void window.cyberslots.webAnnotateListToggle(sessionId));
btnRecord.addEventListener('click', () => {
  if (recActive) {
    void window.cyberslots.webRecord(sessionId, false);
    return;
  }
  if (recSteps > 0) {
    // 复核层住在主窗「浏览器」面板：登记请求 + 去向提示（与调试数据同一口径）
    void window.cyberslots.webRecordReview(sessionId);
    showHint(t.recordReviewOpened, btnRecord);
    return;
  }
  void window.cyberslots.webRecord(sessionId, true);
});
btnDevtools.addEventListener('click', () => void window.cyberslots.webOpenDevtools(sessionId));
btnDevtoolsMode.addEventListener('click', () => void window.cyberslots.webDevtoolsModeMenu(sessionId));
btnDebug.addEventListener('click', () => {
  void window.cyberslots.webDebugDrawerToggle(sessionId);
  // 抽屉开在主窗右侧「网页」面板（网页保持弹出，不回嵌）——给用户一个去向提示。
  showHint(t.debugOpened, btnDebug);
});
btnDownload.addEventListener('click', () => {
  void window.cyberslots.webDownloadDrawerToggle(sessionId);
  // 抽屉开在主窗「网页」面板（网页保持弹出，不回嵌）——给用户一个去向提示。
  showHint(t.downloadOpened, btnDownload);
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
    setPopupTip(btnPin, on ? t.unpin : t.pin);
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
// 下载明细增量（弹出态主进程会同时推给本页）：只留「在途」条目喂进度条。
// **只重绘下载指示**：进度事件 5Hz，走 applyState 会把标签条 DOM 一起重建
// （applyTabs 是 replaceChildren 全量重排）——下载期间点标签会被摘节点吞掉。
window.cyberslots.onWebDownloadEvent((evt) => {
  if (evt.sessionId !== sessionId) return;
  if (evt.item) {
    if (evt.item.state === 'progressing' || evt.item.state === 'paused') dlActive.set(evt.item.id, evt.item);
    else dlActive.delete(evt.item.id);
  }
  for (const id of evt.removed ?? []) dlActive.delete(id);
  if (lastState) applyDownloadState(lastState);
});
// 首帧：推送可能先于页面加载完成，主动拉一次当前态
void window.cyberslots.webGetState(sessionId).then(applyState);

// ---------- 网页权限确认模态（统一自绘闸；主窗 React 版同款四键） ----------
const extOverlay = el<HTMLDivElement>('ext-overlay');
const extTitle = el<HTMLSpanElement>('ext-title');
const extApp = el<HTMLSpanElement>('ext-app');
const extOrigin = el<HTMLSpanElement>('ext-origin');
const extRowApp = el<HTMLDivElement>('ext-row-app');
const extRowOrigin = el<HTMLDivElement>('ext-row-origin');
const extRowUrl = el<HTMLDivElement>('ext-row-url');
const extRowPerm = el<HTMLDivElement>('ext-row-perm');
const extPerm = el<HTMLSpanElement>('ext-perm');
const extUrl = el<HTMLSpanElement>('ext-url');
const extHint = el<HTMLDivElement>('ext-hint');
const extAllow = el<HTMLButtonElement>('ext-allow');

el<HTMLSpanElement>('ext-l-app').textContent = t.extApp;
el<HTMLSpanElement>('ext-l-from').textContent = t.extFrom;
el<HTMLSpanElement>('ext-l-link').textContent = t.extLink;
el<HTMLSpanElement>('ext-l-perm').textContent = t.permPerm;
el<HTMLButtonElement>('ext-deny').textContent = t.permDeny;
el<HTMLButtonElement>('ext-always-allow').textContent = t.permAlwaysAllow;
el<HTMLButtonElement>('ext-always-deny').textContent = t.permAlwaysDeny;

const PERM_TITLES: Record<string, string> = {
  geolocation: t.permTitleGeolocation,
  notifications: t.permTitleNotifications,
  pointerLock: t.permTitlePointerLock,
  fullscreen: t.permTitleFullscreen,
};

function permTitleOf(ask: WebPermissionAsk): string {
  if (ask.permission === 'openExternal') return t.extTitle;
  if (ask.permission === 'media') {
    const hasVideo = ask.mediaTypes?.includes('video') === true;
    const hasAudio = ask.mediaTypes?.includes('audio') === true;
    return hasVideo ? (hasAudio ? t.permTitleMediaBoth : t.permTitleMediaVideo) : t.permTitleMediaAudio;
  }
  return PERM_TITLES[ask.permission] ?? t.permTitleUnknown;
}

let extRequestId: string | null = null;

function showPermissionAsk(ask: WebPermissionAsk): void {
  extRequestId = ask.requestId;
  const isExternal = ask.permission === 'openExternal';
  extTitle.textContent = permTitleOf(ask);
  extAllow.textContent = isExternal ? t.extOpen : t.permAllow;
  // 应用/链接行仅 openExternal 展示；未知类型附权限原始名行
  extRowApp.style.display = isExternal ? '' : 'none';
  if (isExternal) {
    extApp.textContent = ask.appName
      ? `${ask.appName}${ask.scheme ? `(${ask.scheme}://)` : ''}`
      : (ask.scheme ? `${ask.scheme}://` : (ask.url ?? ''));
  }
  extRowUrl.style.display = isExternal && ask.url ? '' : 'none';
  if (isExternal && ask.url) {
    extUrl.textContent = ask.url;
    setPopupTip(extUrl, ask.url, { onlyOverflow: true });
  }
  extRowOrigin.style.display = ask.origin ? '' : 'none';
  extOrigin.textContent = ask.origin;
  const known = ask.permission in PERM_TITLES || isExternal || ask.permission === 'media';
  extRowPerm.style.display = known ? 'none' : '';
  if (!known) {
    extPerm.textContent = ask.permission;
    setPopupTip(extPerm, ask.permission, { onlyOverflow: true });
  }
  extHint.textContent = isExternal && ask.scheme
    ? t.extRemember.replace('{scheme}', `${ask.scheme}://`)
    : t.permRememberType;
  extOverlay.classList.add('show');
}

function hidePermissionAsk(): void {
  extRequestId = null;
  extOverlay.classList.remove('show');
}

function answerPermission(decision: WebPermissionDecision): void {
  const id = extRequestId;
  if (!id) return;
  hidePermissionAsk();
  void window.cyberslots.webPermissionAnswer(id, decision).catch(() => undefined);
}

extAllow.addEventListener('click', () => answerPermission('allow'));
el<HTMLButtonElement>('ext-deny').addEventListener('click', () => answerPermission('deny'));
el<HTMLButtonElement>('ext-always-allow').addEventListener('click', () => answerPermission('always-allow'));
el<HTMLButtonElement>('ext-always-deny').addEventListener('click', () => answerPermission('always-deny'));
// 无输入框——X / 遮罩 / Esc 均按「拒绝（仅本次）」安全兑现。
el<HTMLButtonElement>('ext-x').addEventListener('click', () => answerPermission('deny'));
extOverlay.addEventListener('click', (e) => {
  if (e.target === extOverlay) answerPermission('deny');
});
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.isComposing) return;
  if (extRequestId) { answerPermission('deny'); return; }
  if (document.activeElement === addr) { addr.blur(); return; }
  if (annotating) { e.preventDefault(); void window.cyberslots.webAnnotate(sessionId, false); }
});

// 权限确认推送：null = 主进程已了结收弹窗；按 sessionId 过滤归属。
window.cyberslots.onWebPermissionAsk((ask) => {
  if (!ask) { hidePermissionAsk(); return; }
  if (ask.sessionId === sessionId) showPermissionAsk(ask);
});
