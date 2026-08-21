/**
 * 弹出窗 chrome 工具条页脚本（原生 TS，不引 React）。
 * 参数经 query string 下发：sessionId / lang（zh|en）/ theme（dark|light|white）。
 * 通信全部走 preload 暴露的 window.cyberslots.* API（仅置顶 pin 新增 webPopupPin IPC）。
 */
import type { WebViewState } from '@shared/webBrowser';

const query = new URLSearchParams(location.search);
const sessionId = query.get('sessionId') ?? '';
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
    devtoolsMode: 'DevTools 位置（底部 / 右侧 / 独立窗口）',
    debug: '调试数据（Console/Network）',
    reportError: '发送报错给 Agent',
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
    devtoolsMode: 'DevTools placement (bottom / right / detached)',
    debug: 'Debug data (Console/Network)',
    reportError: 'Report errors to Agent',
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

// 本地批注态镜像：以主进程推送为准，点击时用镜像取反发指令
let annotating = false;

function applyState(s: WebViewState): void {
  btnBack.disabled = !s.canBack;
  btnForward.disabled = !s.canForward;
  annotating = s.annotating;
  btnAnnotate.classList.toggle('active', s.annotating);
  btnAnnotate.disabled = !s.annotateSupported;
  // 地址栏聚焦输入时不回写，避免覆盖用户正在敲的内容
  if (document.activeElement !== addr && addr.value !== s.url) addr.value = s.url;
}

btnBack.addEventListener('click', () => void window.cyberslots.webGoBack(sessionId));
btnForward.addEventListener('click', () => void window.cyberslots.webGoForward(sessionId));
btnReload.addEventListener('click', () => void window.cyberslots.webReload(sessionId, false));
btnAnnotate.addEventListener('click', () => void window.cyberslots.webAnnotate(sessionId, !annotating));
btnDevtools.addEventListener('click', () => void window.cyberslots.webOpenDevtools(sessionId));
btnDevtoolsMode.addEventListener('click', () => void window.cyberslots.webDevtoolsModeMenu(sessionId));
btnDebug.addEventListener('click', () => void window.cyberslots.webDebugDrawerToggle(sessionId));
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
