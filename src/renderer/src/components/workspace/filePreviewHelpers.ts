/**
 * filePreviewHelpers — FilePreview 纯状态判定与快捷键仲裁函数。
 * 抽离纯逻辑：降低 FilePreview 组件分支复杂度并让 P0 守卫（直编模式归一、
 * 捕获阶段 Ctrl/Cmd+S 仲裁、外部改盘二进制/截断/脏草稿分类）可直接单测。
 */

export type FilePreviewMode = 'preview' | 'source' | 'edit';

const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'svg']);

export function isPreviewableDocExt(ext: string): boolean {
  return ext === 'md' || ext === 'markdown' || ext === 'html' || ext === 'htm';
}

export function isImageDocExt(ext: string): boolean {
  return IMG_EXTS.has(ext);
}

/** 二进制探测：首 8KB 含 NUL 字节即判二进制（UTF-16 同样按 UTF-8 读出 NUL，宁可只读不可编辑）。 */
export function isBinaryDiskText(text: string): boolean {
  return text.slice(0, 8192).includes('\0');
}

/** 最终 fail-closed 写盘闸门：阻止只读、未加载、二进制（含磁盘暂变二进制）及任何截断正文写盘。 */
export function isFilePreviewWritable(params: {
  readOnly: boolean;
  text: string | null;
  binary: boolean;
  diskBinary: boolean;
  truncated: boolean;
}): boolean {
  if (params.readOnly || params.text === null) return false;
  if (params.binary || params.diskBinary) return false;
  if (params.truncated) return false;
  return true;
}

/** 首次挂载或切换路径时推导期望视图模式（兼容 fork 剥草稿残留的 'source'）。 */
export function resolveInitialFileMode(params: {
  ext: string;
  readOnly: boolean;
  persistedMode?: FilePreviewMode;
  htmlPrefCode?: boolean;
}): FilePreviewMode {
  const { ext, readOnly, persistedMode, htmlPrefCode = false } = params;
  const isCanPreview = isPreviewableDocExt(ext);
  const fallback: FilePreviewMode = isImageDocExt(ext)
    ? 'preview'
    : isCanPreview
      ? readOnly && htmlPrefCode
        ? 'source'
        : 'preview'
      : !readOnly
        ? 'edit'
        : 'source';
  if (!persistedMode) return fallback;
  if (readOnly && persistedMode === 'edit') return fallback;
  if (!readOnly && isCanPreview && persistedMode === 'source') return 'preview';
  return persistedMode;
}

/** `fsRead` 文本成功落地后的模式收敛：大文件截断降级只读源码，非截断可编辑代码收敛直编。 */
export function resolveLoadedFileMode(params: {
  nextMode: FilePreviewMode;
  truncated: boolean;
  fullLoaded: boolean;
  readOnly: boolean;
  isCanPreview: boolean;
}): FilePreviewMode {
  const { nextMode, truncated, fullLoaded, readOnly, isCanPreview } = params;
  if (truncated && !fullLoaded && nextMode === 'edit') return 'source';
  if (!truncated && !readOnly && !isCanPreview && nextMode === 'source') return 'edit';
  return nextMode;
}

export type ReloadedDiskDecision =
  | { kind: 'binary-dirty-error' }
  | { kind: 'binary-clean' }
  | { kind: 'dirty-conflict' }
  | { kind: 'dirty-same' }
  | { kind: 'apply'; downgradeToSource: boolean };

/** 外部改盘 / 窗口聚焦重读磁盘后的纯裁决：统一守住二进制 NUL、脏草稿冲突与 >2MB 截断。 */
export function classifyReloadedDiskContent(
  disk: { text: string; truncated: boolean },
  state: {
    currentText: string | null;
    currentDraft: string;
    mode: FilePreviewMode;
  },
): ReloadedDiskDecision {
  const hasDirtyDraft = state.currentText !== null && state.currentDraft !== state.currentText;
  if (isBinaryDiskText(disk.text)) {
    return hasDirtyDraft ? { kind: 'binary-dirty-error' } : { kind: 'binary-clean' };
  }
  if (hasDirtyDraft) {
    // 磁盘超过 2MB 截断读取时，disk.text 仅为前 2MB 前缀，绝不等同于完整本地基线或草稿，必判冲突。
    if (disk.truncated) return { kind: 'dirty-conflict' };
    // 磁盘内容已与当前草稿一致（如跨挂载自保存刚落盘推送 fs:file-changed）：直接收口同步，绝不误报 AI 冲突。
    if (disk.text === state.currentDraft) {
      return {
        kind: 'apply',
        downgradeToSource: false,
      };
    }
    return disk.text !== state.currentText ? { kind: 'dirty-conflict' } : { kind: 'dirty-same' };
  }
  return {
    kind: 'apply',
    downgradeToSource: disk.truncated && state.mode === 'edit',
  };
}

/**
 * 捕获阶段 Ctrl/Cmd+S 仲裁：
 *  - `'ignore'`：放行给 CodeMirror / 终端 / 覆盖层 / 主 Composer 或 ChatView 新建 Sidechat；
 *  - `'consume-only'`：焦点在预览区但文件只读或干净，仅拦截防止误建 Sidechat；
 *  - `'save'`：拦截并触发保存。
 */
export function evaluatePreviewSaveShortcut(
  e: KeyboardEvent,
  ctx: {
    isMac: boolean;
    overlayOpen: boolean;
    container: HTMLElement | null;
    readOnly: boolean;
    dirty: boolean;
  },
): 'ignore' | 'consume-only' | 'save' {
  const primaryMod = ctx.isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!primaryMod || e.shiftKey || e.altKey || e.key.toLowerCase() !== 's') return 'ignore';
  const el = e.target instanceof Element ? e.target : null;
  if (
    el?.closest('.cm-editor') ||
    el?.closest('input, textarea, [contenteditable="true"]') ||
    el?.closest('.xterm')
  ) {
    return 'ignore';
  }
  if (ctx.overlayOpen) return 'ignore';
  const inPreviewPane = Boolean(
    el?.closest('[data-workspace-pane="preview"]') || (el && ctx.container?.contains(el)),
  );
  const isFallbackTarget = !el || el === document.body || el === document.documentElement;
  if (inPreviewPane) {
    return !ctx.readOnly && ctx.dirty ? 'save' : 'consume-only';
  }
  if (isFallbackTarget && !ctx.readOnly && ctx.dirty) {
    return 'save';
  }
  return 'ignore';
}
