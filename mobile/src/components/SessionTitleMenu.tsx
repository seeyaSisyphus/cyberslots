/**
 * SessionTitleMenu — 手机端对话页标题操作菜单（从 SessionPage 抽离的叶子组件，契约 119 / 452）。
 *
 * 严格遵循四大功能区块：
 *  1. 基础配置与工作区（重命名 / 工作区与目录 / 文件与变更 / 终端 / 画面观测）
 *  2. 状态分支与生命周期（置顶 / 锁定 / 分支对话 / 复制并新建 / 归档）
 *  3. 定时任务自动化（新建 / 查看定时任务）
 *  4. 数据审阅、导出与统计（回合目录 / 导出对话 / 用量统计 —— 活跃态与归档态共用）
 */

import type { CSSProperties } from 'react';
import { FileDown, GitBranch, GitFork, ListOrdered, Lock, LockOpen, MonitorSmartphone, Pin, PinOff } from 'lucide-react';

import { MIN_TURNS } from '@shared/turnOutline';
import { worktreeIsolateIneligibleMessageSpec } from '@shared/worktreeIsolate';
import type { SessionSummary, WorktreeIsolatePrecheck } from '../rpc/protocol';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';

export interface SessionTitleMenuProps {
  open: boolean;
  onClose: () => void;
  getAnchorStyle: () => CSSProperties;
  session: SessionSummary | undefined;
  archivedView: boolean;
  liveCapable: boolean;
  forking: boolean;
  showTurnOutline: boolean;
  turnCount?: number;
  onRename: () => void;
  onOpenWorkspace: () => void;
  onOpenFiles: () => void;
  onOpenTerm: () => void;
  onOpenLive: () => void;
  onTogglePin: () => void;
  onToggleLock: () => void;
  onOpenSidechat: () => void;
  onForkChat: () => void;
  onArchive: () => void;
  onCreateCron: () => void;
  onViewCron: () => void;
  onOpenTurnOutline: () => void;
  onOpenExport: () => void;
  onOpenUsage: () => void;
  worktreeIsolatePrecheck?: WorktreeIsolatePrecheck | null;
  worktreeIsolateChecking?: boolean;
  onOpenWorktreeIsolate?: () => void;
}

const ITEM_CLS =
  'flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]';

export function SessionTitleMenu({
  open,
  onClose,
  getAnchorStyle,
  session,
  archivedView,
  liveCapable,
  forking,
  showTurnOutline,
  turnCount,
  onRename,
  onOpenWorkspace,
  onOpenFiles,
  onOpenTerm,
  onOpenLive,
  onTogglePin,
  onToggleLock,
  onOpenSidechat,
  onForkChat,
  onArchive,
  onCreateCron,
  onViewCron,
  onOpenTurnOutline,
  onOpenExport,
  onOpenUsage,
  worktreeIsolatePrecheck,
  worktreeIsolateChecking = false,
  onOpenWorktreeIsolate,
}: SessionTitleMenuProps): JSX.Element | null {
  const t = useT();
  const menu = useEnterLeave(open, 160);

  if (!menu.mounted) return null;

  return (
    <div
      className={`fixed inset-0 z-30 ${menu.leaving ? 'overlay-out' : 'overlay-in'}`}
      style={menu.leaving ? { pointerEvents: 'none' } : undefined}
      onClick={onClose}
    >
      <div
        style={{
          ...getAnchorStyle(),
          background: 'var(--bg)',
          transformOrigin: 'top left',
          pointerEvents: menu.leaving ? 'none' : undefined,
        }}
        className={`w-64 rounded-sheet p-2.5 shadow-2xl border border-white/10 ${menu.leaving ? 'pop-out' : 'pop-in'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-0.5">
          {!archivedView ? (
            <>
              {/* 组 1：基础配置与工作区 */}
              <button
                onClick={() => {
                  haptics.impact('light');
                  onRename();
                }}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">✏️</span>
                <span>{t('rename')}</span>
              </button>
              {session?.chatMode === 'work' && (
                <button
                  onClick={() => {
                    haptics.impact('light');
                    onOpenWorkspace();
                  }}
                  className={ITEM_CLS}
                >
                  <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">🗂</span>
                  <span>{t('menuWorkspaceAndDirs')}</span>
                </button>
              )}
              {session?.chatMode === 'work' && !session?.worktreeBranch && (() => {
                const checking = Boolean(worktreeIsolateChecking);
                const ineligible = Boolean(!checking && worktreeIsolatePrecheck && !worktreeIsolatePrecheck.eligible);
                const disabled = checking || ineligible;
                const spec =
                  ineligible && worktreeIsolatePrecheck
                    ? worktreeIsolateIneligibleMessageSpec(worktreeIsolatePrecheck)
                    : null;
                const reasonText = checking
                  ? t('worktreeIsolateChecking')
                  : spec
                    ? t(spec.key, spec.params)
                    : null;
                return (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      if (disabled) return;
                      haptics.impact('light');
                      onOpenWorktreeIsolate?.();
                    }}
                    className={`${ITEM_CLS}${disabled ? ' opacity-50 cursor-not-allowed disabled:active:scale-100 disabled:active:bg-transparent' : ''}`}
                  >
                    <span className="flex w-5 shrink-0 items-center justify-center">
                      {checking ? <BrandSpinner size={14} /> : <GitBranch size={14} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{t('worktreeIsolateMenu')}</span>
                      {reasonText && (
                        <span className="line-clamp-2 pb-0.5 text-[11px] leading-snug text-ink-faint">{reasonText}</span>
                      )}
                    </span>
                  </button>
                );
              })()}
              {session?.chatMode === 'work' && (
                <button
                  onClick={() => {
                    haptics.impact('light');
                    onOpenFiles();
                  }}
                  className={ITEM_CLS}
                >
                  <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">📄</span>
                  <span>{t('menuFilesAndChanges')}</span>
                </button>
              )}
              {session?.chatMode === 'work' && (
                <button
                  onClick={() => {
                    haptics.impact('light');
                    onOpenTerm();
                  }}
                  className={ITEM_CLS}
                >
                  <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">🖥</span>
                  <span>{t('menuTerminal')}</span>
                </button>
              )}
              {liveCapable && (
                <button
                  onClick={() => {
                    haptics.impact('light');
                    onOpenLive();
                  }}
                  className={ITEM_CLS}
                >
                  <span className="flex w-5 shrink-0 items-center justify-center">
                    <MonitorSmartphone size={14} />
                  </span>
                  <span>{t('liveMenuEntry')}</span>
                </button>
              )}

              <div className="my-1 mx-1 border-t border-line/40" />

              {/* 组 2：状态、分支与归档 */}
              <button
                onClick={() => {
                  haptics.impact('light');
                  onTogglePin();
                }}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">
                  {session?.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                </span>
                <span>{session?.pinned ? t('unpin') : t('pin')}</span>
              </button>
              <button
                onClick={() => {
                  haptics.impact('light');
                  onToggleLock();
                }}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">
                  {session?.locked ? <LockOpen size={14} /> : <Lock size={14} />}
                </span>
                <span>{session?.locked ? t('unlock') : t('lock')}</span>
              </button>
              <button
                onClick={() => {
                  haptics.impact('light');
                  onOpenSidechat();
                }}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">🌿</span>
                <span>{t('sidechatTitle')}</span>
              </button>
              <button
                onClick={() => {
                  haptics.impact('light');
                  onForkChat();
                }}
                disabled={forking}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">
                  {forking ? <BrandSpinner size={14} color="var(--accent)" /> : <GitFork size={14} />}
                </span>
                <span>{t('forkChat')}</span>
              </button>
              <button
                onClick={onArchive}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">🗃️</span>
                <span>{t('archive')}</span>
              </button>

              <div className="my-1 mx-1 border-t border-line/40" />

              {/* 组 3：定时任务 */}
              <button
                onClick={() => {
                  haptics.impact('light');
                  onCreateCron();
                }}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">➕</span>
                <span>{t('menuCreateCron')}</span>
              </button>
              <button
                onClick={() => {
                  haptics.impact('light');
                  onViewCron();
                }}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">⏰</span>
                <span>{t('menuViewCron')}</span>
              </button>

              <div className="my-1 mx-1 border-t border-line/40" />
            </>
          ) : (
            <>
              {/* 已归档会话可用只读菜单项 */}
              <button
                onClick={() => {
                  haptics.impact('light');
                  onViewCron();
                }}
                className={ITEM_CLS}
              >
                <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">⏰</span>
                <span>{t('menuViewCron')}</span>
              </button>
              <div className="my-1 mx-1 border-t border-line/40" />
            </>
          )}

          {/* 组 4：回合目录、数据导出与用量 */}
          {showTurnOutline && (
            <button
              data-title-menu-item="turn-outline"
              onClick={() => {
                haptics.impact('light');
                onOpenTurnOutline();
              }}
              className={ITEM_CLS}
            >
              <span className="flex w-5 shrink-0 items-center justify-center text-ink-soft">
                <ListOrdered size={15} />
              </span>
              <span className="min-w-0 flex-1 truncate">{t('turnOutline')}</span>
              {turnCount != null && turnCount >= MIN_TURNS && (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-faint">
                  {turnCount}
                </span>
              )}
            </button>
          )}
          <button
            onClick={() => {
              haptics.impact('light');
              onOpenExport();
            }}
            className={ITEM_CLS}
          >
            <span className="flex w-5 shrink-0 items-center justify-center text-[14px] text-accent">
              <FileDown size={15} />
            </span>
            <span className="font-medium text-ink">{t('exportChat')}</span>
          </button>
          <button
            onClick={() => {
              haptics.impact('light');
              onOpenUsage();
            }}
            className={ITEM_CLS}
          >
            <span className="flex w-5 shrink-0 items-center justify-center text-[14px]">📊</span>
            <span>{t('usageTitle')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
