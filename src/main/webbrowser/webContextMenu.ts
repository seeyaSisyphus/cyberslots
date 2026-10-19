/**
 * 内置浏览器页面右键菜单真源（纯函数，契约 415）。
 *
 * Electron webContents 无自带右键菜单，必须由宿主监听 `context-menu` 事件并
 * 自行 `Menu.popup()`（原生菜单 —— 页面内容是 WebContentsView，渲染层 HTML 菜单
 * 会被 airspace 盖住，与 devtoolsModeMenu 同一约束）。本模块有两张纯表：
 * 「params → 声明式菜单项」与「动作 → 目标方法 + 实参」；宿主副作用经
 * WebContextMenuEffects 注入。零 Electron 依赖，可单测。
 *
 * 优先级天然由 Chromium 保证：页面 preventDefault(contextmenu) 时不向宿主上报
 * context-menu 事件（网页自定义菜单优先）；批注/拾取模式的注入层 block 同理
 * 压住本菜单。菜单形态按命中上下文分流（Chrome 心智）：链接 / 媒体 / 可编辑 /
 * 选中 / 页面兜底导航，末尾恒定「检查」。
 */

// type-only import：运行期完全擦除，模块仍零 Electron 依赖。
import type { WebBrowserSettings } from '../../shared/webBrowser';

export type WebContextMenuMedia = 'image' | 'audio' | 'video';

/** 动作全集：运行时数组是唯一真源（类型从它派生）。新增动作只要加在这里，
 *  执行表 `Record<WebContextMenuAction, …>` 就会在编译期强制同步（漏接直接 tsc 红），
 *  单测的 17 项完整调用序列再逐项钉死目标方法与实参。 */
export const WEB_CONTEXT_MENU_ACTIONS = [
  'openLinkInTab',
  'openLinkExternal',
  'copyLink',
  'openMediaInTab',
  'saveMedia',
  'copyImage',
  'copyMediaAddress',
  'undo',
  'redo',
  'cut',
  'copy',
  'paste',
  'selectAll',
  'back',
  'forward',
  'reload',
  'inspect',
] as const;

export type WebContextMenuAction = (typeof WEB_CONTEXT_MENU_ACTIONS)[number];

export interface WebContextMenuEditFlags {
  canUndo: boolean;
  canRedo: boolean;
  canCut: boolean;
  canCopy: boolean;
  canPaste: boolean;
  canSelectAll: boolean;
}

export interface WebContextMenuInput {
  /** 命中的链接地址（'' = 不在链接上）。 */
  linkURL: string;
  /** 命中的媒体类型（无媒体 = null；canvas/file/plugin 等一律按 null 收敛）。 */
  mediaType: WebContextMenuMedia | null;
  /** 媒体资源地址（'' = 无）。 */
  srcURL: string;
  /** 图片是否真有可拷贝的内容（Electron `params.hasImageContents`）。mediaType
   *  只描述命中节点的类型：404 / 懒加载未取到 / 被 CSP 拦掉的 <img> 仍是 'image'
   *  且 srcURL 非空，此时 copyImageAt 取不到位图、静默失败并把旧剪贴板留给用户，
   *  故「复制图片」的可点性必须按本字段置灰（置灰不隐藏，与编辑组同口径）。 */
  hasImageContents: boolean;
  /** 命中可编辑区（input/textarea/contenteditable）。 */
  isEditable: boolean;
  /** 有选中文本（非空 trim 后）。 */
  hasSelection: boolean;
  editFlags: WebContextMenuEditFlags;
  canGoBack: boolean;
  canGoForward: boolean;
  /** 还能否再开一个页签（组内 tab 数未达 tabLimit）。false 时「在新页签打开」
   *  两项置灰：newTab 超限只记 warn 并返回 null，菜单项若常亮就是纯空转，且与
   *  页签栏「+」按钮的 disabled 口径相反。 */
  canOpenInTab: boolean;
}

export interface WebContextMenuItem {
  action: WebContextMenuAction;
  zh: string;
  en: string;
  enabled: boolean;
}

/** 组间分隔符哨兵；组内编辑段也用它。 */
export type WebContextMenuEntry = WebContextMenuItem | 'separator';

const HTTP_RE = /^https?:\/\//i;

/** 媒体名词按类型取，避免三份近义文案各自漂移。 */
const MEDIA_NOUN: Record<WebContextMenuMedia, { zh: string; en: string }> = {
  image: { zh: '图片', en: 'Image' },
  video: { zh: '视频', en: 'Video' },
  audio: { zh: '音频', en: 'Audio' },
};

/** 页面右键菜单条目装配：按命中上下文分流，组间插单条分隔符，末尾恒定「检查」。 */
export function buildWebContextMenuEntries(input: WebContextMenuInput): WebContextMenuEntry[] {
  const groups: WebContextMenuEntry[][] = [];

  // 链接组：http(s) 才能「打开」；复制地址不受协议限制（mailto: 等也复制得出）。
  if (input.linkURL) {
    const http = HTTP_RE.test(input.linkURL);
    groups.push([
      { action: 'openLinkInTab', zh: '在新页签打开链接', en: 'Open Link in New Tab', enabled: http && input.canOpenInTab },
      { action: 'openLinkExternal', zh: '在系统浏览器打开', en: 'Open in System Browser', enabled: http },
      { action: 'copyLink', zh: '复制链接地址', en: 'Copy Link Address', enabled: true },
    ]);
  }

  // 媒体组（图链接 = 链接组 + 媒体组并存，与 Chrome 一致）。打开新页签限 http(s)
  // （blob:/data: 脱离源文档上下文打不开）；另存为走 downloadURL，src 非空即可
  // （加载失败的图仍会落一条下载记录，这是刻意保留的「能下就下」口径）。
  if (input.mediaType && input.srcURL) {
    const noun = MEDIA_NOUN[input.mediaType];
    const group: WebContextMenuEntry[] = [];
    if (HTTP_RE.test(input.srcURL)) {
      group.push({ action: 'openMediaInTab', zh: `在新页签打开${noun.zh}`, en: `Open ${noun.en} in New Tab`, enabled: input.canOpenInTab });
    }
    if (input.mediaType === 'image') {
      group.push({ action: 'copyImage', zh: '复制图片', en: 'Copy Image', enabled: input.hasImageContents });
    }
    group.push({ action: 'saveMedia', zh: `${noun.zh}另存为…`, en: `Save ${noun.en} As…`, enabled: true });
    group.push({ action: 'copyMediaAddress', zh: `复制${noun.zh}地址`, en: `Copy ${noun.en} Address`, enabled: true });
    groups.push(group);
  }

  // 可编辑组：按 editFlags 置灰不隐藏（位置稳定 = 肌肉记忆）；可编辑态下的复制
  // 由本组覆盖，不再出选中组。
  if (input.isEditable) {
    const f = input.editFlags;
    groups.push([
      { action: 'undo', zh: '撤销', en: 'Undo', enabled: f.canUndo },
      { action: 'redo', zh: '重做', en: 'Redo', enabled: f.canRedo },
      'separator' as const,
      { action: 'cut', zh: '剪切', en: 'Cut', enabled: f.canCut },
      { action: 'copy', zh: '复制', en: 'Copy', enabled: f.canCopy },
      { action: 'paste', zh: '粘贴', en: 'Paste', enabled: f.canPaste },
      'separator' as const,
      { action: 'selectAll', zh: '全选', en: 'Select All', enabled: f.canSelectAll },
    ]);
  } else if (input.hasSelection) {
    groups.push([
      { action: 'copy', zh: '复制', en: 'Copy', enabled: true },
      { action: 'selectAll', zh: '全选', en: 'Select All', enabled: true },
    ]);
  }

  // 页面兜底导航组只在「什么都没命中」时出现（链接/图片/输入框上不出 后退/前进/刷新）。
  if (groups.length === 0) {
    groups.push([
      { action: 'back', zh: '后退', en: 'Back', enabled: input.canGoBack },
      { action: 'forward', zh: '前进', en: 'Forward', enabled: input.canGoForward },
      { action: 'reload', zh: '重新加载', en: 'Reload', enabled: true },
    ]);
  }

  groups.push([{ action: 'inspect', zh: '检查', en: 'Inspect', enabled: true }]);

  const out: WebContextMenuEntry[] = [];
  for (const group of groups) {
    if (out.length > 0) out.push('separator');
    out.push(...group);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 动作执行映射（动作 → 目标方法 + 实参）
// ---------------------------------------------------------------------------

/** 执行层允许从 ContextMenuParams 读取的最小字段；其余字段只属于分流层。 */
export interface WebContextMenuActionParams {
  linkURL: string;
  srcURL: string;
  x: number;
  y: number;
}

/** 与 settings.browser.devtoolsMode 同源；type-only import，运行期完全擦除。 */
export type WebContextMenuDevtoolsMode = WebBrowserSettings['devtoolsMode'];

/** webContents 形状的鸭子类型：只列执行映射用到的方法。真实 wc 在 service 调用点直接传入。 */
export interface WebContextMenuTarget {
  downloadURL(url: string): void;
  copyImageAt(x: number, y: number): void;
  undo(): void;
  redo(): void;
  cut(): void;
  copy(): void;
  paste(): void;
  selectAll(): void;
  reload(): void;
  isDevToolsOpened(): boolean;
  openDevTools(options: { mode: WebContextMenuDevtoolsMode }): void;
  inspectElement(x: number, y: number): void;
  once(event: 'devtools-opened', listener: () => void): unknown;
  readonly navigationHistory: {
    goBack(): void;
    goForward(): void;
  };
}

/** webContents 之外、只能由宿主提供的副作用（service 侧一行一个接线）。 */
export interface WebContextMenuEffects {
  openNewTab(url: string): void;
  openExternal(url: string): void;
  writeClipboard(text: string): void;
  /** 惰性读取：只在 inspect 且 devtools 未开时求值（与原 `this.cfg().devtoolsMode` 同时机）。 */
  devtoolsMode(): WebContextMenuDevtoolsMode;
  /** 原 `tab.devtoolsOpen = true; this.pushState(g);`，仍同步落在 openDevTools 之后。 */
  markDevtoolsOpen(): void;
  /** 原 `log.info('web.ctxmenu', 'open link external', { sessionId, tabId })`，绝不含 URL。 */
  logOpenExternal(): void;
}

interface WebContextMenuRunContext {
  target: WebContextMenuTarget;
  params: WebContextMenuActionParams;
  effects: WebContextMenuEffects;
}

type WebContextMenuActionHandler = (ctx: WebContextMenuRunContext) => void;

/** 动作 → 目标方法 + 实参的唯一执行真源；Record 在编译期强制 17 个动作一个不漏。 */
const WEB_CONTEXT_MENU_ACTION_HANDLERS: Record<WebContextMenuAction, WebContextMenuActionHandler> = {
  openLinkInTab: ({ params, effects }) => effects.openNewTab(params.linkURL),
  openLinkExternal: ({ params, effects }) => {
    effects.logOpenExternal(); // 顺序与旧 switch 一致：先记摘要，再开系统浏览器
    effects.openExternal(params.linkURL);
  },
  copyLink: ({ params, effects }) => effects.writeClipboard(params.linkURL),
  openMediaInTab: ({ params, effects }) => effects.openNewTab(params.srcURL),
  saveMedia: ({ params, target }) => target.downloadURL(params.srcURL),
  copyImage: ({ params, target }) => target.copyImageAt(params.x, params.y),
  copyMediaAddress: ({ params, effects }) => effects.writeClipboard(params.srcURL),
  undo: ({ target }) => target.undo(),
  redo: ({ target }) => target.redo(),
  cut: ({ target }) => target.cut(),
  copy: ({ target }) => target.copy(),
  paste: ({ target }) => target.paste(),
  selectAll: ({ target }) => target.selectAll(),
  back: ({ target }) => target.navigationHistory.goBack(),
  forward: ({ target }) => target.navigationHistory.goForward(),
  reload: ({ target }) => target.reload(),
  inspect: ({ target, params, effects }) => {
    if (target.isDevToolsOpened()) {
      target.inspectElement(params.x, params.y);
      return;
    }
    target.openDevTools({ mode: effects.devtoolsMode() }); // 实参求值先于调用，同旧代码
    effects.markDevtoolsOpen();
    target.once('devtools-opened', () => target.inspectElement(params.x, params.y));
  },
};

/** 注入 target/params/effects 的唯一执行入口。纯函数，单测直接调用。
 *  旧 switch 对越界字符串是静默 no-op；这里显式保留同一语义（合法动作恒命中表项）。 */
export function executeWebContextMenuAction(
  action: WebContextMenuAction,
  target: WebContextMenuTarget,
  params: WebContextMenuActionParams,
  effects: WebContextMenuEffects,
): void {
  const handler: WebContextMenuActionHandler | undefined = WEB_CONTEXT_MENU_ACTION_HANDLERS[action];
  if (!handler) return;
  handler({ target, params, effects });
}
