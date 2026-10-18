/**
 * 内置浏览器页面右键菜单真源（纯函数，契约 415）。
 *
 * Electron webContents 无自带右键菜单，必须由宿主监听 `context-menu` 事件并
 * 自行 `Menu.popup()`（原生菜单 —— 页面内容是 WebContentsView，渲染层 HTML 菜单
 * 会被 airspace 盖住，与 devtoolsModeMenu 同一约束）。本模块只负责
 * 「params 快照 → 声明式菜单项」，零 Electron 依赖，可单测；副作用执行映射在
 * WebBrowserService.showWebContextMenu。
 *
 * 优先级天然由 Chromium 保证：页面 preventDefault(contextmenu) 时不向宿主上报
 * context-menu 事件（网页自定义菜单优先）；批注/拾取模式的注入层 block 同理
 * 压住本菜单。菜单形态按命中上下文分流（Chrome 心智）：链接 / 媒体 / 可编辑 /
 * 选中 / 页面兜底导航，末尾恒定「检查」。
 */

export type WebContextMenuMedia = 'image' | 'audio' | 'video';

export type WebContextMenuAction =
  | 'openLinkInTab'
  | 'openLinkExternal'
  | 'copyLink'
  | 'openMediaInTab'
  | 'saveMedia'
  | 'copyImage'
  | 'copyMediaAddress'
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll'
  | 'back'
  | 'forward'
  | 'reload'
  | 'inspect';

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
  /** 命中可编辑区（input/textarea/contenteditable）。 */
  isEditable: boolean;
  /** 有选中文本（非空 trim 后）。 */
  hasSelection: boolean;
  editFlags: WebContextMenuEditFlags;
  canGoBack: boolean;
  canGoForward: boolean;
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
      { action: 'openLinkInTab', zh: '在新页签打开链接', en: 'Open Link in New Tab', enabled: http },
      { action: 'openLinkExternal', zh: '在系统浏览器打开', en: 'Open in System Browser', enabled: http },
      { action: 'copyLink', zh: '复制链接地址', en: 'Copy Link Address', enabled: true },
    ]);
  }

  // 媒体组（图链接 = 链接组 + 媒体组并存，与 Chrome 一致）。打开新页签限 http(s)
  // （blob:/data: 脱离源文档上下文打不开）；另存为走 downloadURL，src 非空即可。
  if (input.mediaType && input.srcURL) {
    const noun = MEDIA_NOUN[input.mediaType];
    const group: WebContextMenuEntry[] = [];
    if (HTTP_RE.test(input.srcURL)) {
      group.push({ action: 'openMediaInTab', zh: `在新页签打开${noun.zh}`, en: `Open ${noun.en} in New Tab`, enabled: true });
    }
    if (input.mediaType === 'image') {
      group.push({ action: 'copyImage', zh: '复制图片', en: 'Copy Image', enabled: true });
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
