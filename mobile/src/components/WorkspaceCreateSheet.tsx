/**
 * WorkspaceCreateSheet — 手机端「新建对话 → Workspace 卡」的命名多目录工作区创建。
 *
 * 与桌面 WorkspaceDialog 对齐：至少 2 个目录、首目录 = 新会话默认 cwd、
 * 目录集合在实体创建后不可编辑。目录经 FolderBrowser 远程浏览添加；
 * workspace.create 由桌面 SessionManager 唯一入口处理（路径规范化、嵌套
 * 拒绝、同集合指纹复用），创建成功后父级立即用 workspaceId 创建会话。
 *
 * 编辑类弹窗：不响应点击遮罩关闭，只允许 ✕ / 返回键关闭，防止误触丢失
 * 已选目录与名称。
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import type { RemoteWorkspaceCreateResult, RemoteWorkspaceEntry } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client, useRemoteStore } from '../store/remoteStore';
import { baseName } from '@shared/format';
import { workspaceDisplayName } from '@shared/workspaceName';
import { BrandSpinner } from './BrandSpinner';
import { FolderBrowser } from './FolderBrowser';
import { Sheet } from './Sheet';
import { Ic } from './TurnParts';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';

/** 跨平台目录比较键：去尾斜杠 + 正斜杠 + 小写（与 WorkspaceSheet 同口径）。 */
const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 两个目录相同或互相嵌套（任一方包含另一方）时不能共存于同一工作区。 */
function nestedOrSame(a: string, b: string): boolean {
  const x = normPath(a);
  const y = normPath(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

export function WorkspaceCreateSheet({
  open,
  onClose,
  onCreated,
  worktreeOn = false,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (workspace: RemoteWorkspaceEntry, reused: boolean) => Promise<boolean | void> | void;
  worktreeOn?: boolean;
}): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const [name, setName] = useState('');
  const [folders, setFolders] = useState<string[]>([]);
  const [primaryFolder, setPrimaryFolder] = useState<string>('');
  const [browserOpen, setBrowserOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyStep, setBusyStep] = useState<'workspace' | 'session'>('workspace');
  const [error, setError] = useState('');
  const busyRef = useRef(false);

  // 当前有效主目录：优先取用户主动指定的 primaryFolder；未指定或被删除时回退首项
  const activePrimary = (primaryFolder && folders.includes(primaryFolder)) ? primaryFolder : (folders[0] ?? '');

  // 提交与命名时的有序目录：主目录保证在 folders[0]，但列表视觉排布保持用户添加顺序不动
  const orderedFolders = useMemo(() => {
    if (!folders.length) return [];
    const prime = (primaryFolder && folders.includes(primaryFolder)) ? primaryFolder : folders[0]!;
    return [prime, ...folders.filter((f) => f !== prime)];
  }, [folders, primaryFolder]);

  // 自动名 = 与主进程落库、桌面弹窗预览同一真源（@shared/workspaceName）。
  const autoName = useMemo(() => (orderedFolders.length ? workspaceDisplayName(orderedFolders) : ''), [orderedFolders]);
  const canSubmit = !busy && folders.length >= 2;
  const submitAccent = canSubmit || busy;

  // 组件常驻保活挂动画状态机：每次打开都从空白表单开始，避免残留上次编辑。
  useEffect(() => {
    if (!open) {
      setBrowserOpen(false);
      setBusy(false);
      setBusyStep('workspace');
      busyRef.current = false;
      return;
    }
    setName('');
    setFolders([]);
    setPrimaryFolder('');
    setBrowserOpen(false);
    setBusy(false);
    setError('');
    setBusyStep('workspace');
  }, [open]);

  // 系统返回：busy 时不响应返回防止半途状态分叉；二级目录浏览器由 FolderBrowser 自身独立压栈拦截。
  useBackIntercept(
    open,
    () => {
      if (busy || busyRef.current) return;
      close();
    },
    { modal: 'workspace-create' },
  );

  const close = (): void => {
    if (busy || busyRef.current) return;
    setBrowserOpen(false);
    onClose();
  };

  const addFolders = (newDirs: string[]): void => {
    setBrowserOpen(false);
    if (!newDirs.length) return;

    let addedCount = 0;
    let hasDuplicate = false;
    let hasNested = false;

    setFolders((prev) => {
      const updated = [...prev];
      for (const dir of newDirs) {
        if (updated.some((f) => normPath(f) === normPath(dir))) {
          hasDuplicate = true;
          continue;
        }
        if (updated.some((f) => nestedOrSame(f, dir))) {
          hasNested = true;
          continue;
        }
        updated.push(dir);
        addedCount++;
      }
      return updated;
    });

    setPrimaryFolder((prev) => {
      if (prev && folders.includes(prev)) return prev;
      return newDirs[0] ?? '';
    });
    // 刻意**不**预填名称：名称留空 = 按目录集合自动命名（`alpha + beta`）。
    // 预填首目录名会让「留空将自动命名为…」这条提示与 placeholder 预览永远不可达，
    // 并让工作区名被钉成第一个目录的项目名（与 UI 承诺、桌面端行为分叉）。
    // 落库命名统一由主进程 resolveWorkspaceName（@shared/workspaceName）决定，本端只做预览。

    if (hasDuplicate && addedCount === 0) {
      showToast(t('workspaceDuplicateFolder'));
    } else if (hasNested && addedCount === 0) {
      showToast(t('workspaceNestedFolder'));
    }

    if (addedCount > 0) {
      haptics.selection();
    }
  };

  const removeFolder = (dir: string): void => {
    if (busy || busyRef.current) return;
    setFolders((prev) => {
      const next = prev.filter((f) => f !== dir);
      if (primaryFolder === dir) {
        setPrimaryFolder(next[0] ?? '');
      }
      return next;
    });
    haptics.selection();
  };

  const setPrimary = (dir: string): void => {
    if (busy || busyRef.current) return;
    setPrimaryFolder(dir);
    haptics.selection();
  };

  const submit = async (): Promise<void> => {
    if (busy || busyRef.current) return;
    if (orderedFolders.length < 2) {
      setError(t('workspaceNeedTwoFolders'));
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setBusyStep('workspace');
    setError('');
    try {
      const r = await client.call<RemoteWorkspaceCreateResult>(
        'workspace.create',
        { name: name.trim(), folders: orderedFolders },
        60_000,
      );
      setBusyStep('session');
      await onCreated(r.workspace, r.reused);
    } catch (err) {
      if (err instanceof RpcError) {
        if (err.code === -32601) setError(t('workspaceOldDesktop'));
        else if (err.code === -32000) setError(t('failed'));
        else setError(err.message || t('failed'));
      } else {
        setError(t('failed'));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      setBusyStep('workspace');
    }
  };

  return (
    <>
      <Sheet open={open} onClose={close} dismissable={false} dock>
        <div className="flex items-center justify-between px-4 pb-1 pt-3">
          <span className="text-[13px] font-semibold">{t('newWorkspace')}</span>
          <button
            onClick={close}
            disabled={busy}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full transition active:scale-90"
            style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)', opacity: busy ? 0.4 : 1 }}
          >
            <Ic name="x" size={13} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-2">
          {/* 名称：扁平输入条 + 自动命名预览 */}
          <div>
            <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
              {t('workspaceName')}
            </div>
            <div
              className="flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 transition"
              style={{
                border: '1px solid var(--line)',
                background: 'var(--bg-input)',
                boxShadow: name ? '0 0 0 1px color-mix(in srgb, var(--accent) 45%, transparent)' : undefined,
              }}
            >
              <span style={{ color: 'var(--accent)' }}>
                <Ic name="folder" size={15} />
              </span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value.slice(0, 80))}
                placeholder={autoName || t('workspaceNamePlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                style={{ color: 'var(--ink)' }}
              />
              {name && (
                <button
                  onClick={() => setName('')}
                  aria-label={t('close')}
                  className="flex h-4 w-4 items-center justify-center rounded-full text-white active:scale-90"
                  style={{ background: 'var(--ink-faint)' }}
                >
                  <Ic name="x" size={10} />
                </button>
              )}
            </div>
            <div className="mt-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                {name.trim() ? t('workspaceNameUse') : autoName ? t('workspaceAutoName', { name: autoName }) : t('workspaceNamePlaceholder')}
            </div>
          </div>

          {/* 目录集合：首目录徽章 + 路径 / 移除 / 再添加 */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
                {t('workspaceFoldersTitle')}
              </span>
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums"
                style={{
                  background: folders.length >= 2 ? 'var(--accent-soft)' : 'var(--bg-panel)',
                  color: folders.length >= 2 ? 'var(--accent)' : 'var(--ink-faint)',
                }}
              >
                {folders.length >= 2 ? `${folders.length} ✓` : `${folders.length}/2`}
              </span>
            </div>

            <div className="overflow-hidden rounded-2xl" style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}>
              {folders.length === 0 && (
                <div className="px-4 py-5 text-center text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
                  {t('workspaceNoFolders')}
                </div>
              )}
              {folders.map((f) => {
                const isPrimary = f === activePrimary;
                return (
                  <div
                    key={f}
                    onClick={() => {
                      if (!isPrimary) setPrimary(f);
                    }}
                    role={isPrimary ? undefined : 'button'}
                    tabIndex={isPrimary ? undefined : 0}
                    aria-label={isPrimary ? undefined : `${t('setAsDefaultFolder')}: ${baseName(f)}`}
                    className={`flex items-center gap-2.5 px-3 py-2.5 transition select-none ${
                      isPrimary ? '' : 'cursor-pointer active:bg-bg-panel/70'
                    }`}
                    style={{
                      borderBottom: '1px solid var(--line)',
                      background: isPrimary ? 'color-mix(in srgb, var(--accent-soft) 46%, var(--bg-input))' : 'transparent',
                    }}
                  >
                    <span className="shrink-0 text-[13px]" style={{ color: isPrimary ? 'var(--accent)' : 'var(--ink-faint)' }}>
                      📁
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[12.5px] font-medium">{baseName(f)}</span>
                        {isPrimary && (
                          <span
                            className="shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-semibold"
                            style={{ background: 'var(--accent)', color: '#fff' }}
                          >
                            {t('workspacePrimaryFolder')}
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                        {f}
                      </div>
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        removeFolder(f);
                      }}
                      disabled={busy}
                      aria-label={t('workspaceRemoveFolder')}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition active:scale-90"
                      style={{ background: 'var(--bg-hover)', color: 'var(--ink-faint)', opacity: busy ? 0.4 : 1 }}
                    >
                      <Ic name="x" size={11} />
                    </button>
                  </div>
                );
              })}
              <button
                onClick={() => setBrowserOpen(true)}
                disabled={busy}
                className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-[12px] font-medium transition active:bg-bg-hover"
                style={{ background: 'var(--bg-panel)', color: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
              >
                <span className="flex h-5 w-5 items-center justify-center rounded-full pb-0.5 text-[15px] leading-none text-white" style={{ background: 'var(--accent)' }}>
                  +
                </span>
                {t('workspaceAddFolder')}
              </button>
            </div>
          </div>

          {error && (
            <div className="view-enter rounded-xl px-3 py-2.5 text-[11.5px]" style={{ border: '1px solid var(--err)', background: 'var(--bg-input)', color: 'var(--err)' }}>
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2.5 px-4 pb-5 pt-2">
          <button
            onClick={close}
            disabled={busy}
            className="shrink-0 rounded-xl px-4 py-2 text-[12.5px] font-medium transition active:scale-[0.98]"
            style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)', opacity: busy ? 0.5 : 1 }}
          >
            {t('cancel')}
          </button>
          <button
            onClick={() => void submit()}
            disabled={!canSubmit}
            className="flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-[12.5px] font-semibold text-white transition active:scale-[0.98]"
            style={{
              background: submitAccent ? 'var(--accent)' : 'var(--bg-active)',
              color: submitAccent ? '#fff' : 'var(--ink-faint)',
              boxShadow: submitAccent ? '0 2px 10px color-mix(in srgb, var(--accent) 32%, transparent)' : undefined,
            }}
          >
            {busy ? (
              <>
                <BrandSpinner size={13} color="#fff" />
                <span className="truncate">
                  {busyStep === 'session'
                    ? (worktreeOn ? t('worktreePreparing') : t('startingSession'))
                    : t('workspaceCreating')}
                </span>
              </>
            ) : (
              t('workspaceCreateBtn')
            )}
          </button>
        </div>
      </Sheet>

      {/* 二级目录浏览器：始终叠在创建抽屉之上；onPick 只添加不清空表单 */}
      <FolderBrowser
        open={open && browserOpen}
        onClose={() => setBrowserOpen(false)}
        onPick={(dir, all) => addFolders(all && all.length > 0 ? all : [dir])}
      />
    </>
  );
}
