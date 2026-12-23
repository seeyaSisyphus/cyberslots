/**
 * FilePreviewChrome — FilePreview 的顶部工具栏、状态横幅、更多菜单、外部打开菜单与未保存确认弹窗。
 * 与 FilePreview 主体的编辑器/读盘/监听状态机解耦，保持单文件复杂度在架构预算内。
 */

import { useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowLeft, Code2, Eye, ExternalLink, Lock, MessageSquarePlus, MoreHorizontal, Pencil, Save, TriangleAlert, WrapText, X } from 'lucide-react';

import {
  fileUrlFromPath,
  isBrowserDocumentPath,
  isBuiltinBrowserDocumentPath,
} from '@shared/localLinks';
import { useChatStore, type FilePreviewMode } from '../../store/chatStore';
import { useT } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { useLayerTransition } from '../../layers/useLayerTransition';
import { formatShortcutText } from '../../shortcuts';
import { BrandSpinner } from '../brand';
import { FileLabel } from '../changedFilePath';
import { Tip } from '../Tip';
import OverlaySurface from '../OverlaySurface';
import PopoverSurface from '../PopoverSurface';
import { OPEN_TARGETS } from '../openTargetIcons';
import { IconBtn } from './FilePreviewPanels';
import { UNSAVED_DIALOG_CARD_CLS, UnsavedDialogActions } from './UnsavedTabsDialog';

/** git 状态徽标配色（与文件树 GIT_COLORS 同语义）：新增绿 / 修改琥珀 / 删除红 / 重命名蓝。 */
const GIT_BADGE_CLS: Record<string, string> = {
  M: 'bg-warn/15 text-warn',
  A: 'bg-ok/15 text-ok',
  U: 'bg-ok/15 text-ok',
  D: 'bg-err/15 text-err',
  R: 'bg-info/15 text-info',
};

export interface FilePreviewHeaderProps {
  headerRef: RefObject<HTMLDivElement>;
  compact: boolean;
  hidden: boolean;
  hideClose: boolean;
  showListToggle: boolean;
  onShowList?: () => void;
  path: string;
  fileName: string;
  root: string;
  showRootName?: boolean;
  linkSessionId: string;
  mode: FilePreviewMode;
  canPreview: boolean;
  htmlScriptBlocked?: boolean;
  htmlLikelyEmpty?: boolean;
  imageUrl: string | null;
  binary: boolean;
  readOnly: boolean;
  readOnlyOutside?: boolean;
  archived: boolean;
  deleted: boolean;
  loadingFull: boolean;
  saving: boolean;
  dirty: boolean;
  wrap: boolean;
  gitStatus?: string;
  onToggleSource: () => void;
  onSwitchCanPreview: (targetMode: 'preview' | 'edit') => void;
  onEnterEdit: () => void;
  onToggleWrap: () => void;
  onSave: () => void;
  onAddToChat: () => void;
  onClose: () => void;
}

export function FilePreviewHeader({
  headerRef,
  compact,
  hidden,
  hideClose,
  showListToggle,
  onShowList,
  path,
  fileName,
  root,
  showRootName,
  linkSessionId,
  mode,
  canPreview,
  htmlScriptBlocked = false,
  htmlLikelyEmpty = false,
  imageUrl,
  binary,
  readOnly,
  readOnlyOutside = false,
  archived,
  deleted,
  loadingFull,
  saving,
  dirty,
  wrap,
  gitStatus,
  onToggleSource,
  onSwitchCanPreview,
  onEnterEdit,
  onToggleWrap,
  onSave,
  onAddToChat,
  onClose,
}: FilePreviewHeaderProps): JSX.Element {
  const t = useT();
  const isTextEditable = !readOnly && !imageUrl && !binary;
  const isTextPreviewable = canPreview && !imageUrl && !binary;

  return (
    <div
      ref={headerRef}
      data-file-preview-header=""
      className={`flex min-w-0 shrink-0 items-center gap-1.5 overflow-clip ${
        hideClose ? 'h-8 px-3' : 'px-3 pb-1 pt-2'
      }`}
    >
      {showListToggle && onShowList && (
        <Tip content={t('wsShowFileTree')}>
          <button
            type="button"
            data-action="show-list"
            aria-label={t('wsShowFileTree')}
            onClick={onShowList}
            className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <ArrowLeft size={13} />
          </button>
        </Tip>
      )}
      {/* 截断只发生在弱化目录前缀，文件名不足时再省略（与 ChangesList 同组件同口径）。
          orphan（磁盘已删）→ 划线 + 降透明（VS Code strikethrough 同款语义）。 */}
      <span className={`min-w-0 flex-1 font-mono text-[12px] text-ink-soft${deleted ? ' line-through opacity-60' : ''}`}>
        <FileLabel path={path} name={fileName} root={root} showRootName={showRootName} />
      </span>
      {compact ? (
        <>
          <FilePreviewMoreMenu
            hidden={hidden}
            path={path}
            sessionId={linkSessionId}
            mode={mode}
            canPreview={canPreview}
            htmlScriptBlocked={htmlScriptBlocked}
            htmlLikelyEmpty={htmlLikelyEmpty}
            imageUrl={imageUrl}
            binary={binary}
            readOnly={readOnly}
            readOnlyOutside={readOnlyOutside}
            archived={archived}
            deleted={deleted}
            loadingFull={loadingFull}
            saving={saving}
            dirty={dirty}
            wrap={wrap}
            gitStatus={gitStatus}
            onToggleSource={onToggleSource}
            onSwitchCanPreview={onSwitchCanPreview}
            onEnterEdit={onEnterEdit}
            onToggleWrap={onToggleWrap}
            onSave={onSave}
            onAddToChat={onAddToChat}
          />
          {!hideClose && (
            <IconBtn data-action="close" title={t('close')} onClick={onClose}>
              <X size={13} />
            </IconBtn>
          )}
        </>
      ) : (
        <>
          {gitStatus && (
            <span className={`shrink-0 rounded px-1.5 py-[1px] font-mono text-[10px] font-bold ${GIT_BADGE_CLS[gitStatus] ?? 'text-ink-faint'}`}>
              {gitStatus}
            </span>
          )}
          {readOnlyOutside && (
            <Tip content={t('fpReadOnlyOutsideTip')}>
              <span
                aria-hidden="true"
                data-readonly-badge="outside-workspace"
                className="inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded bg-bg-hover/80 px-1.5 text-[10.5px] font-medium text-ink-soft"
              >
                <Lock size={10} className="shrink-0" />
                {t('fpReadOnlyBadge')}
              </span>
            </Tip>
          )}
          {/* 只读 Markdown/HTML：保留只读预览⇄源码切换，不暴露编辑入口（契约 545）。 */}
          {isTextPreviewable && readOnly && (
            <IconBtn title={mode === 'preview' ? t('fpViewSource') : t('fpPreview')} onClick={onToggleSource}>
              {mode === 'preview' ? <Code2 size={13} /> : <Eye size={13} />}
            </IconBtn>
          )}
          {/* 可编辑 Markdown/HTML：二态分段切换 预览 ⇄ 编辑。 */}
          {isTextPreviewable && !readOnly && (
            <div
              data-md-switch=""
              className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-bg-hover/75 p-0.5"
            >
              <button
                type="button"
                data-md-mode="preview"
                aria-pressed={mode === 'preview'}
                onClick={() => onSwitchCanPreview('preview')}
                className={`shrink-0 rounded px-2 py-[1px] text-[11px] transition ${
                  mode === 'preview'
                    ? 'bg-bg font-medium text-ink shadow-sm'
                    : 'text-ink-soft hover:text-ink'
                }`}
              >
                {t('fpPreview')}
              </button>
              <button
                type="button"
                data-md-mode="edit"
                aria-pressed={mode === 'edit'}
                onClick={() => onSwitchCanPreview('edit')}
                className={`inline-flex shrink-0 items-center gap-1 rounded px-2 py-[1px] text-[11px] transition ${
                  mode === 'edit'
                    ? 'bg-bg font-medium text-ink shadow-sm'
                    : 'text-ink-soft hover:text-ink'
                }`}
              >
                {loadingFull && <BrandSpinner size={11} color="var(--accent)" />}
                {t('fpEdit')}
              </button>
            </div>
          )}
          {/* HTML 静态预览无法执行模块/外部脚本或联网资源时，紧邻预览切换给出清晰图标提示。 */}
          {isTextPreviewable && htmlScriptBlocked && (
            <Tip content={t('fpHtmlScriptHint')}>
              <span
                tabIndex={0}
                role="note"
                data-html-script-indicator={htmlLikelyEmpty ? 'empty' : 'blocked'}
                aria-label={t('fpHtmlScriptHint')}
                className={`inline-flex shrink-0 items-center justify-center rounded-md p-1 ${
                  htmlLikelyEmpty ? 'text-warn' : 'text-ink-faint'
                }`}
              >
                <TriangleAlert size={13} />
              </span>
            </Tip>
          )}
          {/* 截断大代码文件：尚未全量读取前停在只读源码，点铅笔先拉全量再进编辑。 */}
          {!canPreview && isTextEditable && mode !== 'edit' && (
            <IconBtn data-action="edit" title={t('fpEdit')} onClick={onEnterEdit}>
              {loadingFull ? <BrandSpinner size={13} color="var(--accent)" /> : <Pencil size={13} />}
            </IconBtn>
          )}
          {/* 编辑态工具：自动换行（Alt+Z） */}
          {isTextEditable && mode === 'edit' && (
            <IconBtn data-action="word-wrap" title={formatShortcutText(t('fpWordWrap'))} onClick={onToggleWrap} accent={wrap}>
              <WrapText size={13} />
            </IconBtn>
          )}
          {/* 保存按钮：编辑态或 Markdown/HTML 实时预览态均常驻可用（无改动置灰，有改动高亮）。 */}
          {isTextEditable && (mode === 'edit' || canPreview) && (
            <IconBtn
              data-action="save"
              title={saving ? t('fpSaving') : dirty ? formatShortcutText(t('fpSave')) : t('fpNoChanges')}
              onClick={onSave}
              disabled={saving || !dirty}
              accent={dirty && !saving}
            >
              {saving ? <BrandSpinner size={13} color="var(--accent)" /> : <Save size={13} />}
            </IconBtn>
          )}
          <IconBtn
            data-action="add-to-chat"
            title={archived ? t('archivedActionDisabled') : t('addToChat')}
            disabled={archived || deleted}
            onClick={onAddToChat}
          >
            <MessageSquarePlus size={13} />
          </IconBtn>
          <OpenInMenu path={path} sessionId={linkSessionId} hidden={hidden} />
          {!hideClose && (
            <IconBtn data-action="close" title={t('close')} onClick={onClose}>
              <X size={13} />
            </IconBtn>
          )}
        </>
      )}
    </div>
  );
}

export function FilePreviewBanners({
  readOnlyOutside = false,
  path,
  linkSessionId,
  hidden = false,
  showDraftPreviewBanner,
  truncated,
  error,
  conflict,
  deleted,
  dirty,
  saving,
  onSave,
  onLoadAiVersion,
  onKeepMine,
  onDiscardDeleted,
}: {
  readOnlyOutside?: boolean;
  path?: string;
  linkSessionId?: string;
  hidden?: boolean;
  showDraftPreviewBanner: boolean;
  truncated: boolean;
  error: string | null;
  conflict: string | null;
  deleted: boolean;
  dirty: boolean;
  saving: boolean;
  onSave: () => void;
  onLoadAiVersion: (diskText: string) => void;
  onKeepMine: (diskText: string) => void;
  onDiscardDeleted: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <>
      {readOnlyOutside && (
        <div
          data-readonly-banner="outside-workspace"
          className="flex shrink-0 items-center justify-between gap-2 bg-bg-hover/55 px-3 py-1 text-[11px] text-ink-soft"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Lock size={11} aria-hidden="true" className="shrink-0 text-ink-faint" />
            <span className="truncate">{t('fpReadOnlyOutsideBanner')}</span>
          </span>
          {path && linkSessionId && (
            <OpenInMenu
              path={path}
              sessionId={linkSessionId}
              hidden={hidden}
              label={t('fpReadOnlyOpenExternal')}
              dataAction="readonly-open-in"
              buttonClassName="inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 text-[10.5px] font-medium transition"
            />
          )}
        </div>
      )}
      {showDraftPreviewBanner && (
        <div
          data-md-draft-banner=""
          className="flex shrink-0 items-center justify-between gap-2 bg-accent-soft px-3 py-1 text-[11px] text-accent"
        >
          <span>{t('fpDraftPreviewBanner')}</span>
          <button
            type="button"
            data-action="md-draft-save"
            disabled={saving}
            onClick={onSave}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent px-2.5 py-0.5 text-[10.5px] font-medium text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {saving && <BrandSpinner size={11} color="#fff" />}
            {saving ? t('fpSaving') : formatShortcutText(t('fpSave'))}
          </button>
        </div>
      )}
      {truncated && <div className="bg-warn/10 px-2 py-1 text-[11px] text-warn">{t('fpTooLarge')}</div>}
      {error && <div className="bg-err/10 px-2 py-1 text-[11px] text-err">{error}</div>}
      {conflict !== null && (
        <div className="flex flex-wrap items-center gap-2 bg-warn/10 px-2 py-1.5 text-[11px] text-warn">
          <span className="min-w-0 flex-1">{t('fpConflict')}</span>
          <button
            onClick={() => onLoadAiVersion(conflict)}
            className="shrink-0 rounded-md bg-warn/20 px-2 py-0.5 font-medium hover:bg-warn/30"
          >
            {t('fpLoadAiVersion')}
          </button>
          <button onClick={() => onKeepMine(conflict)} className="shrink-0 rounded-md px-2 py-0.5 hover:bg-bg-hover">
            {t('fpKeepMine')}
          </button>
        </div>
      )}
      {deleted && (
        <div className="flex flex-wrap items-center gap-2 bg-err/10 px-2 py-1.5 text-[11px] text-err">
          <span className="min-w-0 flex-1">{dirty ? t('fpDeletedDirty') : t('fpDeletedClean')}</span>
          {dirty ? (
            <>
              <button
                onClick={onSave}
                disabled={saving}
                className="shrink-0 rounded-md bg-err/20 px-2 py-0.5 font-medium hover:bg-err/30 disabled:opacity-50"
              >
                {t('fpDeletedSave')}
              </button>
              <button onClick={onDiscardDeleted} className="shrink-0 rounded-md px-2 py-0.5 hover:bg-bg-hover">
                {t('fpDeletedDiscard')}
              </button>
            </>
          ) : (
            <button
              onClick={onDiscardDeleted}
              className="shrink-0 rounded-md bg-err/20 px-2 py-0.5 font-medium hover:bg-err/30"
            >
              {t('close')}
            </button>
          )}
        </div>
      )}
    </>
  );
}

function FilePreviewMoreMenu({
  hidden,
  path,
  sessionId,
  mode,
  canPreview,
  htmlScriptBlocked = false,
  htmlLikelyEmpty = false,
  imageUrl,
  binary,
  readOnly,
  readOnlyOutside = false,
  archived,
  deleted,
  loadingFull,
  saving,
  dirty,
  wrap,
  gitStatus,
  onToggleSource,
  onSwitchCanPreview,
  onEnterEdit,
  onToggleWrap,
  onSave,
  onAddToChat,
}: {
  hidden: boolean;
  path: string;
  sessionId: string;
  mode: FilePreviewMode;
  canPreview: boolean;
  htmlScriptBlocked?: boolean;
  htmlLikelyEmpty?: boolean;
  imageUrl: string | null;
  binary: boolean;
  readOnly: boolean;
  readOnlyOutside?: boolean;
  archived: boolean;
  deleted: boolean;
  loadingFull: boolean;
  saving: boolean;
  dirty: boolean;
  wrap: boolean;
  gitStatus?: string;
  onToggleSource: () => void;
  onSwitchCanPreview: (targetMode: 'preview' | 'edit') => void;
  onEnterEdit: () => void;
  onToggleWrap: () => void;
  onSave: () => void;
  onAddToChat: () => void;
}): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, () => setOpen(false));
  useEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);
  const close = (): void => setOpen(false);
  const run = (fn: () => void) => () => {
    close();
    fn();
  };

  const builtinOk = isBuiltinBrowserDocumentPath(path);
  const browserOk = isBrowserDocumentPath(path);
  const openBrowser = (): void => {
    close();
    if (builtinOk) void useChatStore.getState().webOpenInPanel(sessionId, fileUrlFromPath(path));
    else void window.cyberslots.openIn('browser', path);
  };

  const item = (
    action: string,
    label: string,
    icon: JSX.Element,
    onClick: () => void,
    disabled = false,
    hint?: string,
  ): JSX.Element => (
    <button
      key={action}
      type="button"
      role="menuitem"
      data-action={action}
      disabled={disabled}
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40"
    >
      <span className="flex w-4 shrink-0 items-center justify-center text-ink-soft">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="shrink-0 font-mono text-[10px] text-ink-faint">{hint}</span>}
    </button>
  );

  return (
    <>
      <Tip content={t('moreActions')}>
        <button
          ref={triggerRef}
          type="button"
          data-action="more-menu"
          aria-label={t('moreActions')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`shrink-0 rounded-md p-1 transition hover:bg-bg-hover hover:text-ink ${open ? 'text-ink' : 'text-ink-faint'}`}
        >
          <MoreHorizontal size={14} />
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={triggerRef}
        align="bottom-end"
        gap={4}
        fitViewport
        z="z-20"
        backdropZ="z-10"
        onDismiss={close}
        source="filePreviewMore"
        className="max-h-[min(70vh,var(--popover-avail-h,70vh))] w-max min-w-44 max-w-[min(18rem,calc(100vw-16px))] overflow-y-auto overscroll-contain scroll-quiet rounded-[14px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        <div data-menu="file-preview-more" role="menu" aria-label={t('moreActions')}>
          {gitStatus && (
            <div className="flex items-center justify-between gap-3 px-2 py-1 text-[11px] text-ink-faint">
              <span>Git</span>
              <span className="rounded bg-bg-hover px-1.5 py-0.5 font-mono text-[10px] font-bold text-ink-soft">{gitStatus}</span>
            </div>
          )}
          {readOnlyOutside && (
            <div
              data-readonly-badge="outside-workspace"
              className="mb-1 flex items-start gap-1.5 rounded-md bg-bg-hover/70 px-2 py-1.5 text-[11px] leading-snug text-ink-soft"
            >
              <Lock size={11} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-faint" />
              <span>{t('fpReadOnlyOutsideTip')}</span>
            </div>
          )}
          {canPreview && !imageUrl && !binary && htmlScriptBlocked && (
            <div
              data-html-script-indicator={htmlLikelyEmpty ? 'empty' : 'blocked'}
              className="mb-1 flex items-start gap-1.5 rounded-md bg-warn/10 px-2 py-1.5 text-[11px] leading-snug text-warn"
            >
              <TriangleAlert size={12} className="mt-0.5 shrink-0" />
              <span>{t('fpHtmlScriptHint')}</span>
            </div>
          )}
          {canPreview && readOnly && !imageUrl && !binary && item(
            'more-toggle-source',
            mode === 'preview' ? t('fpViewSource') : t('fpPreview'),
            mode === 'preview' ? <Code2 size={13} /> : <Eye size={13} />,
            run(onToggleSource),
          )}
          {canPreview && !readOnly && !imageUrl && !binary && item(
            mode === 'preview' ? 'more-edit' : 'more-preview',
            mode === 'preview' ? t('fpEdit') : t('fpPreview'),
            mode === 'preview'
              ? (loadingFull ? <BrandSpinner size={13} color="var(--accent)" /> : <Pencil size={13} />)
              : <Eye size={13} />,
            run(() => onSwitchCanPreview(mode === 'preview' ? 'edit' : 'preview')),
          )}
          {!canPreview && !readOnly && !imageUrl && !binary && mode !== 'edit' && item(
            'more-edit',
            t('fpEdit'),
            loadingFull ? <BrandSpinner size={13} color="var(--accent)" /> : <Pencil size={13} />,
            run(onEnterEdit),
          )}
          {!readOnly && !imageUrl && !binary && mode === 'edit' && item(
            'more-word-wrap',
            formatShortcutText(t('fpWordWrap')),
            <WrapText size={13} />,
            run(onToggleWrap),
            false,
            wrap ? formatShortcutText('Alt+Z') : undefined,
          )}
          {!readOnly && !imageUrl && !binary && (mode === 'edit' || canPreview) && item(
            'more-save',
            saving ? t('fpSaving') : dirty ? formatShortcutText(t('fpSave')) : t('fpNoChanges'),
            saving ? <BrandSpinner size={13} color="var(--accent)" /> : <Save size={13} />,
            run(onSave),
            saving || !dirty,
          )}
          <div className="my-1 border-t border-line/50" />
          {item(
            'more-add-to-chat',
            archived ? t('archivedActionDisabled') : t('addToChat'),
            <MessageSquarePlus size={13} />,
            run(onAddToChat),
            archived || deleted,
          )}
          <div className="my-1 border-t border-line/50" />
          <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-ink-faint">{t('railOpenIn')}</div>
          {browserOk && item(
            builtinOk ? 'more-open-in-panel' : 'more-open-in-browser',
            builtinOk ? t('railOpenInBuiltin') : t('railOpenInSystem'),
            <ExternalLink size={14} />,
            openBrowser,
          )}
          {OPEN_TARGETS.map((tg) => item(
            `more-open-in-${tg.id}`,
            tg.labelKey ? t(tg.labelKey) : tg.label,
            <tg.icon size={15} />,
            () => {
              close();
              void window.cyberslots.openIn(tg.id, path);
            },
          ))}
        </div>
      </PopoverSurface>
    </>
  );
}

function OpenInMenu({
  path,
  sessionId,
  hidden,
  label,
  dataAction = 'open-in',
  buttonClassName,
}: {
  path: string;
  sessionId: string;
  hidden: boolean;
  label?: string;
  dataAction?: string;
  buttonClassName?: string;
}): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, () => setOpen(false));
  useEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);
  const close = (): void => setOpen(false);
  const builtinOk = isBuiltinBrowserDocumentPath(path);
  const browserOk = isBrowserDocumentPath(path);
  const openBrowser = (): void => {
    close();
    if (builtinOk) void useChatStore.getState().webOpenInPanel(sessionId, fileUrlFromPath(path));
    else void window.cyberslots.openIn('browser', path);
  };
  return (
    <>
      <Tip content={label ?? t('railOpenIn')}>
        <button
          ref={triggerRef}
          type="button"
          data-action={dataAction}
          aria-label={label ?? t('railOpenIn')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={
            buttonClassName
              ? `${buttonClassName} ${open ? 'bg-bg-active text-accent' : 'text-ink hover:bg-bg-active'}`
              : `shrink-0 rounded-md p-1 transition hover:bg-bg-hover hover:text-ink ${open ? 'text-ink' : 'text-ink-faint'}`
          }
        >
          <ExternalLink size={label ? 11 : 13} className={label ? 'shrink-0' : undefined} />
          {label && <span>{label}</span>}
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={triggerRef}
        align="bottom-end"
        gap={4}
        fitViewport
        z="z-20"
        backdropZ="z-10"
        onDismiss={close}
        source="filePreviewOpenIn"
        className="min-w-36 max-h-[min(70vh,var(--popover-avail-h,70vh))] overflow-y-auto overscroll-contain scroll-quiet rounded-lg border border-line bg-bg-input py-1 shadow-lg"
      >
        <div data-menu="file-preview-open-in" role="menu" aria-label={t('railOpenIn')}>
          {browserOk && (
            <button
              type="button"
              role="menuitem"
              data-action="open-in-browser"
              onClick={openBrowser}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
            >
              <ExternalLink size={16} className="text-ink-softer" />
              {builtinOk ? t('railOpenInBuiltin') : t('railOpenInSystem')}
            </button>
          )}
          {OPEN_TARGETS.map((tg) => (
            <button
              key={tg.id}
              type="button"
              role="menuitem"
              data-action={`open-in-${tg.id}`}
              onClick={() => {
                close();
                void window.cyberslots.openIn(tg.id, path);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
            >
              <tg.icon size={16} />
              {tg.labelKey ? t(tg.labelKey) : tg.label}
            </button>
          ))}
        </div>
      </PopoverSurface>
    </>
  );
}

/** 未保存确认弹窗：保存 / 放弃修改 / 取消。保存中禁用按钮防重，失败不关文件。 */
export function UnsavedChangesDialog({
  variant,
  open,
  fileName,
  saving,
  onCancel,
  onDiscard,
  onSaveConfirm,
}: {
  variant: 'close' | 'exit';
  open: boolean;
  fileName: string;
  saving: boolean;
  onCancel: () => void;
  onDiscard: () => void;
  onSaveConfirm: () => void;
}): JSX.Element | null {
  const t = useT();
  useEffect(() => {
    if (!open) return;
    const onCaptureSave = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onCaptureSave, { capture: true });
    return () => window.removeEventListener('keydown', onCaptureSave, { capture: true });
  }, [open]);
  const { mounted, stage } = useLayerTransition(open, MODAL_DURATION);
  if (!mounted) return null;

  // 位于右侧栏（处于 ChatView column 作用域内），必须显式 mode="window" 覆盖全窗而非落进左侧对话列。
  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      source="workspace.fpUnsaved"
      onEscape={() => {
        if (!saving) onCancel();
      }}
      onClick={saving ? undefined : onCancel}
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-unsaved-changes-dialog=""
        onClick={(e) => e.stopPropagation()}
        className={`${UNSAVED_DIALOG_CARD_CLS} ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="text-sm font-semibold text-ink">{t('fpUnsavedTitle')}</div>
        <div className="mt-2 break-words text-[12px] leading-5 text-ink-soft">
          {t(variant === 'close' ? 'fpUnsavedHint' : 'fpUnsavedExitHint', { name: fileName })}
        </div>
        <UnsavedDialogActions
          saving={saving}
          discardLabel={t(variant === 'close' ? 'fpDiscardClose' : 'fpDiscardExit')}
          saveLabel={t(variant === 'close' ? 'fpSaveClose' : 'fpSaveExit')}
          onCancel={onCancel}
          onDiscard={onDiscard}
          onSave={onSaveConfirm}
        />
      </div>
    </OverlaySurface>
  );
}
