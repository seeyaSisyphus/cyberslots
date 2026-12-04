/**
 * SettingsStorageCards — 设置页「数据目录、空间占用与文件守卫」卡片。
 */
import { useEffect, useRef, useState } from 'react';
import { ChevronRight, CircleCheck, FolderInput, Plus, Trash2, X } from 'lucide-react';
import type { FsGuardRule } from '@shared/types';
import type { DataDirInspect, DataDirMigrateProgress, StorageCategoryId, StorageUsage } from '@shared/ipc';
import { useT, type MsgKey } from '../i18n';
import { BrandSpinner } from './brand';
import { fmtBytes } from '@shared/format';
import { stripIpcError } from '@shared/ipcError';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { IconButton } from './IconButton';
import { Select } from './Select';
import { SettingInfoTip } from './SettingRow';
import { type PaneProps, Section } from './SettingsPrimitives';

/** 敏感目录权限控制表（settings.fsGuard）— 规则表格编辑器。
 *  本地草稿承载「添加后尚未输入 pattern」的编辑中行；提交时过滤空 pattern
 *  （主进程 sanitizeFsGuardRules 也会剔除）。settings 回流时仅在已提交内容
 *  与草稿不一致时才回灌，避免打字中被打断。空数组 = 无管控（合法）。 */
export function FsGuardSection({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const rules = settings.fsGuard ?? [];
  const [draft, setDraft] = useState<FsGuardRule[]>(rules);
  useEffect(() => {
    setDraft((cur) =>
      JSON.stringify(cur.filter((r) => r.pattern.trim())) === JSON.stringify(rules) ? cur : rules,
    );
  }, [rules]);
  const persist = (next: FsGuardRule[]): void => {
    setDraft(next);
    commit({ fsGuard: next.filter((r) => r.pattern.trim()) });
  };
  const patchRow = (id: string, p: Partial<FsGuardRule>): FsGuardRule[] =>
    draft.map((r) => (r.id === id ? { ...r, ...p } : r));
  // 至少保留一个管控动作 —— 空 ops 规则无意义且会被消毒剔除。
  const toggleOp = (row: FsGuardRule, op: 'edit' | 'delete'): void => {
    const ops = row.ops.includes(op) ? row.ops.filter((o) => o !== op) : [...row.ops, op];
    if (ops.length === 0) return;
    persist(patchRow(row.id, { ops }));
  };
  // pattern 失焦提交；清空后失焦 = 删除该行（空 pattern 不允许留存）。
  const commitPattern = (row: FsGuardRule): void => {
    persist(row.pattern.trim() ? draft : draft.filter((r) => r.id !== row.id));
  };
  return (
    <Section title={t('fsGuardSection')} hint={t('fsGuardHint')}>
      <div className="space-y-2">
        {draft.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2">
            <input
              value={r.pattern}
              placeholder={t('fsGuardPatternPlaceholder')}
              onChange={(e) => setDraft(patchRow(r.id, { pattern: e.target.value }))}
              onBlur={() => commitPattern(r)}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none placeholder:text-ink-faint"
            />
            <label className="flex cursor-pointer items-center gap-1 text-ui text-ink-soft">
              <input type="checkbox" checked={r.ops.includes('edit')} onChange={() => toggleOp(r, 'edit')} />
              {t('fsGuardOpEdit')}
            </label>
            <label className="flex cursor-pointer items-center gap-1 text-ui text-ink-soft">
              <input type="checkbox" checked={r.ops.includes('delete')} onChange={() => toggleOp(r, 'delete')} />
              {t('fsGuardOpDelete')}
            </label>
            <Select
              value={r.effect}
              onChange={(v) => persist(patchRow(r.id, { effect: v as FsGuardRule['effect'] }))}
              className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
            >
              <option value="deny">{t('fsGuardEffectDeny')}</option>
              <option value="approve">{t('fsGuardEffectApprove')}</option>
            </Select>
            <IconButton
              bare
              label={t('remove')}
              onClick={() => persist(draft.filter((x) => x.id !== r.id))}
              className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <X size={13} />
            </IconButton>
          </div>
        ))}
        <button
          onClick={() => setDraft([...draft, { id: crypto.randomUUID(), pattern: '', ops: ['edit', 'delete'], effect: 'deny' }])}
          className="flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <Plus size={13} /> {t('fsGuardAddRule')}
        </button>
      </div>
    </Section>
  );
}

/** 数据目录卡 — 自定义 userData 落盘位置。选目录后弹确认框：「迁移数据并重启」
 *  （主进程全量复制，跳过 Chromium 缓存）或「仅切换」写指针；指针写入后重启生效，
 *  目录不存在时主进程会在下次启动自动创建。
 *  迁移弹窗四态：checking（目标预检中：可写性 + 剩余空间比对，先亮窗再回填）→
 *  confirm（选择）→ migrating（不可关闭，进度条 + 总百分比）→ done（复制完成、
 *  指针已写，选删/留原目录后重启）。 */

/** 剥掉 ipcRenderer.invoke 的错误包装前缀，统一收口到 @shared/ipcError（保留公开导出）。 */
export { stripIpcError };

export function DataDirCard(): JSX.Element {
  const t = useT();
  const [current, setCurrent] = useState<string | null>(null);
  const [defaultDir, setDefaultDir] = useState('');
  const [pending, setPending] = useState('');
  const [isCustom, setIsCustom] = useState(false);
  const [needsRestart, setNeedsRestart] = useState(false);
  const [switchErr, setSwitchErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 迁移确认弹窗：migPath = 用户选择的原始入参（'' = 恢复默认），info = 主进程预览。
  const [migPath, setMigPath] = useState<string | null>(null);
  const [migInfo, setMigInfo] = useState<DataDirInspect | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [migFailed, setMigFailed] = useState(false);
  const [migErrorMsg, setMigErrorMsg] = useState<string | null>(null);
  // 预检失败（inspect IPC 异常）：复制根本没开始，不能复用「迁移失败，已保持原
  //  目录」的总结，单独一条提示 + 真实原因。
  const [migPreflightErr, setMigPreflightErr] = useState<string | null>(null);
  const [migProgress, setMigProgress] = useState<DataDirMigrateProgress | null>(null);
  // 前置检查不通过的业务提示（有任务进行中）；与 migFailed（IPC 异常）分开呈现。
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  // 迁移完成态：sourceDir = 原数据目录（删除确认）；beaconAtSource = 原目录
  // 含兜底指引（默认目录+打包版），提示用户勿手动整删。
  const [migDone, setMigDone] = useState<{ target: string; sourceDir: string; beaconAtSource: boolean } | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeFail, setRemoveFail] = useState(false);
  const modalOpen = migPath !== null || migDone !== null;
  const { mounted, stage } = useOverlayTransition(modalOpen, MOTION_MODAL);
  // 预检请求序号：目标目录预扫（逐层统计，GB 级目录可达数秒）期间弹窗先亮着，
  // 用户换目录/关窗时序号自增 → 在途结果作废，杜绝慢扫描回来重新点亮弹窗。
  const migSeq = useRef(0);
  const closeModal = (): void => {
    migSeq.current += 1;
    setMigPath(null);
  };
  useEscClose(modalOpen, () => {
    if (!migrating && !migDone) closeModal();
  });
  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const status = await window.cyberslots.dataDirStatus?.();
        if (cancelled) return;
        if (status && typeof status.current === 'string') {
          setCurrent(status.current);
          setDefaultDir(status.defaultDir ?? '');
          setPending(status.needsRestart ? status.pointer : '');
          setIsCustom(status.isCustom);
          setNeedsRestart(status.needsRestart);
          return;
        }
      } catch {
        /* fallback to legacy dataDirGet */
      }
      try {
        const dir = await window.cyberslots.dataDirGet();
        if (!cancelled && typeof dir === 'string') setCurrent(dir);
      } catch {
        /* ignore */
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);
  const apply = async (path: string): Promise<void> => {
    setBusy(true);
    setSwitchErr(null);
    try {
      const res = await window.cyberslots.dataDirSet(path);
      setCurrent(res.current);
      setPending(res.applied ? '' : res.pending);
      setNeedsRestart(!res.applied);
      setIsCustom(Boolean(res.pending) || !res.applied);
    } catch (err) {
      setSwitchErr(stripIpcError(err));
    } finally {
      setBusy(false);
    }
  };
  const beginSwitch = async (path: string): Promise<void> => {
    const seq = (migSeq.current += 1);
    // 先亮弹窗（migInfo=null = 预检中）再等主进程预扫：目标目录统计期间界面必须
    // 有反馈，否则点完选目录后到弹窗出现之间的静默期像卡死。
    setMigPath(path);
    setMigInfo(null);
    setMigFailed(false);
    setMigErrorMsg(null);
    setMigPreflightErr(null);
    setBusyMsg(null);
    setSwitchErr(null);
    try {
      const info = await window.cyberslots.dataDirInspect(path);
      if (seq !== migSeq.current) return;
      // 目标即当前目录：无数据可迁，直接写指针（用于撤销未重启的 pending 变更）。
      if (info.isCurrent) {
        setMigPath(null);
        void apply(path);
        return;
      }
      setMigInfo(info);
    } catch (err) {
      if (seq !== migSeq.current) return;
      // 预检本身失败（IPC 异常）：就地给真实原因，不留空弹窗、也不放行迁移。
      setMigPreflightErr(stripIpcError(err));
    }
  };
  const migrate = async (): Promise<void> => {
    if (migPath === null || migrating) return;
    const path = migPath;
    setMigrating(true);
    setMigFailed(false);
    setMigErrorMsg(null);
    setBusyMsg(null);
    setMigProgress(null);
    // 前置闸口：主进程拒绝（运行中会话/赛马/定时任务）→ 弹窗内提示，不进入复制。
    try {
      const busyNow = await window.cyberslots.dataDirMigrateCheck();
      const total = busyNow.runningSessions + busyNow.activeRaces + busyNow.runningCrons;
      if (total > 0) {
        const parts: string[] = [];
        if (busyNow.runningSessions > 0) parts.push(t('dataDirMigrateBusySessions', { n: busyNow.runningSessions }));
        if (busyNow.activeRaces > 0) parts.push(t('dataDirMigrateBusyRaces', { n: busyNow.activeRaces }));
        if (busyNow.runningCrons > 0) parts.push(t('dataDirMigrateBusyCrons', { n: busyNow.runningCrons }));
        setMigFailed(false);
        setBusyMsg(t('dataDirMigrateBusy', { desc: parts.join(t('punctListSep')) }));
        setMigrating(false);
        return;
      }
    } catch {
      /* 检查失败不阻断 —— 主进程 migrate 内还会再拦一道 */
    }
    const offProgress = window.cyberslots.onDataDirMigrateProgress(setMigProgress);
    try {
      const res = await window.cyberslots.dataDirMigrate(path);
      offProgress();
      // 复制完成、指针已写：同步外层卡状态（即使重启失败退回卡片也立即呈现「重启生效」），再切 done 态。
      const nextPointer = path.trim();
      setPending(nextPointer);
      if (!nextPointer && res.target) setDefaultDir(res.target);
      setNeedsRestart(true);
      setIsCustom(true);
      setMigPath(null);
      setMigInfo(null);
      setMigDone({ target: res.target, sourceDir: res.sourceDir, beaconAtSource: res.beaconAtSource });
      return;
    } catch (err) {
      setMigFailed(true);
      setMigErrorMsg(stripIpcError(err));
    } finally {
      offProgress();
      setMigrating(false);
    }
  };
  // done 态收尾：remove = 安排删除原目录（写待删标记，重启后从新目录启动时
  // 才真正进回收站——彼时旧目录无 Chromium 句柄）；随后重启。
  const finishMigrate = async (remove: boolean): Promise<void> => {
    if (!migDone || removing) return;
    const { sourceDir } = migDone;
    setRemoving(true);
    setRemoveFail(false);
    if (remove) {
      try {
        await window.cyberslots.dataDirRemoveOld(sourceDir);
      } catch {
        setRemoveFail(true);
        setRemoving(false);
        return;
      }
    }
    try {
      await window.cyberslots.appRelaunch();
    } catch {
      /* relaunch 失败：关弹窗退回手动重启提示（迁移本身已成功，指针已写，
         pending/needsRestart 变更在外层卡上以 dataDirRestart 呈现）。 */
      closeModal();
      setMigDone(null);
      setRemoving(false);
    }
  };
  const switchOnly = (): void => {
    if (migPath === null || migrating) return;
    const path = migPath;
    closeModal();
    void apply(path);
  };
  const changed = needsRestart || (!!pending && pending !== current);
  const canReset = isCustom || !!pending;
  const displayPath = needsRestart ? (pending || defaultDir || current || '') : (current || '');
  return (
    <div data-settings-row data-settings-hint={t('dataDirHint')} className="group/row rounded-xl border border-line bg-bg-panel/50 px-4 py-3.5">
      <div className="mb-2 flex items-center gap-1">
        <span className="text-[13px] font-semibold">{t('dataDir')}</span>
        <SettingInfoTip content={t('dataDirHint')} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={displayPath}>
          {displayPath || t('dataDirCurrent')}
        </span>
        <button
          onClick={() => {
            void window.cyberslots.dialogPickFolder().then((dir) => {
              if (dir) void beginSwitch(dir);
            });
          }}
          disabled={busy}
          className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
        >
          {busy ? <BrandSpinner size={12} color="var(--accent)" /> : t('dataDirPick')}
        </button>
        <button
          onClick={() => void beginSwitch('')}
          disabled={busy || !canReset}
          className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
        >
          {t('dataDirReset')}
        </button>
      </div>
      {changed && <div className="mt-2 text-[11px] leading-5 text-warn">{t('dataDirRestart')}</div>}
      {switchErr && <div className="mt-2 text-[11px] leading-5 text-err">{switchErr}</div>}
      {mounted && (migPath !== null || migInfo !== null || migDone !== null || migPreflightErr !== null) && (
        <div data-airspace-safe="settings-view-overlay" className={`fixed inset-0 z-40 flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
          <div
            className={`w-[440px] rounded-2xl border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
          >
            {migDone ? (
              /* ---------- done 态：迁移完成，删除/保留原目录二选一 ---------- */
              <div className="view-enter">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <CircleCheck size={15} className="text-ok" />
                  {t('dataDirMigrateDoneTitle')}
                </div>
                <div className="mt-3 space-y-1 rounded-lg border border-line bg-bg-panel px-3 py-2">
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 text-[11px] text-ink-faint">{t('dataDirModalTarget')}</span>
                    <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-soft" title={migDone.target}>
                      {migDone.target}
                    </span>
                  </div>
                </div>
                <div className="mt-2 text-[11px] leading-5 text-ink-faint">{t('dataDirMigrateDoneHint')}</div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate rounded-lg bg-bg-panel px-2 py-1.5 font-mono text-[10.5px] text-ink-faint" title={migDone.sourceDir}>
                    {migDone.sourceDir}
                  </span>
                </div>
                {migDone.beaconAtSource && (
                  <div className="mt-2 text-[11px] leading-5 text-warn">{t('dataDirMigrateDoneBeacon')}</div>
                )}
                {removeFail && <div className="mt-2 text-[11px] leading-5 text-err">{t('dataDirMigrateRemoveFail')}</div>}
                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    onClick={() => void finishMigrate(false)}
                    disabled={removing}
                    className="rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
                  >
                    {t('dataDirMigrateDoneKeep')}
                  </button>
                  <button
                    onClick={() => void finishMigrate(true)}
                    disabled={removing}
                    className="flex items-center gap-2 rounded-lg bg-err px-3 py-1.5 text-[12px] font-medium text-white transition hover:opacity-90 disabled:opacity-50"
                  >
                    {removing ? <BrandSpinner size={12} color="#fff" /> : <Trash2 size={13} className="self-center" />}
                    {t('dataDirMigrateDoneRemove')}
                  </button>
                </div>
              </div>
            ) : (
              /* ---------- confirm / migrating 态 ---------- */
              <div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-2 text-sm font-semibold">
                    <FolderInput size={15} />
                    {t('dataDirModalTitle')}
                  </span>
                  {/* 迁移进行中不可关闭 —— 关窗不中止主进程复制，半途而废毫无收益 */}
                  {!migrating && (
                    <button onClick={closeModal} aria-label={t('close')} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95">
                      <X size={16} />
                    </button>
                  )}
                </div>

                <div className="mt-3 space-y-1 rounded-lg border border-line bg-bg-panel px-3 py-2">
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 text-[11px] text-ink-faint">{t('dataDirCurrent')}</span>
                    <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-soft" title={current ?? ''}>
                      {current}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 text-[11px] text-ink-faint">{t('dataDirModalTarget')}</span>
                    <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-soft" title={migInfo?.target ?? migPath ?? ''}>
                      {migInfo?.target || migPath || '…'}
                    </span>
                  </div>
                </div>
                {migInfo === null && !migPreflightErr && (
                  <div className="mt-2 flex items-center gap-1.5 text-[11px] leading-5 text-ink-soft">
                    <BrandSpinner size={12} color="var(--accent)" />
                    {t('dataDirChecking')}
                  </div>
                )}
                {migPreflightErr && (
                  <div className="mt-2 text-[11px] leading-5 text-err">
                    <div>{t('dataDirPreflightFail')}</div>
                    <div className="mt-0.5 break-all font-mono text-[10.5px] text-err/90">{migPreflightErr}</div>
                  </div>
                )}
                {migInfo?.nonEmpty && !migrating && <div className="mt-2 text-[11px] leading-5 text-warn">{t('dataDirModalNonEmpty')}</div>}
                {migInfo?.writeError && !migrating && (
                  <div className="mt-2 text-[11px] leading-5 text-err">
                    {t('dataDirModalWriteErr')}{t('punctParenOpen')}{migInfo.writeError}{t('punctParenClose')}
                  </div>
                )}
                {migInfo?.insufficientSpace && !migrating && (
                  <div className="mt-2 text-[11px] leading-5 text-err">
                    {t('dataDirModalSpaceErr', {
                      free: (migInfo.freeBytes ? migInfo.freeBytes / (1024 * 1024 * 1024) : 0).toFixed(1),
                      req: (migInfo.requiredBytes / (1024 * 1024 * 1024)).toFixed(1),
                    })}
                  </div>
                )}
                {migFailed && (
                  <div className="mt-2 text-[11px] leading-5 text-err">
                    <div>{t('dataDirMigrateFail')}</div>
                    {migErrorMsg && <div className="mt-0.5 break-all font-mono text-[10.5px] text-err/90">{migErrorMsg}</div>}
                  </div>
                )}
                {busyMsg && !migrating && <div className="mt-2 text-[11px] leading-5 text-warn">{busyMsg}</div>}
                {migrating ? (
                  /* 迁移中：进度条 + 百分比 + 活性行。percent=null（预扫失败）→ 不定进度动画。 */
                  <div className="mt-4">
                    <div className="flex items-baseline gap-2">
                      <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                        <BrandSpinner size={13} color="var(--accent)" />
                        {t('dataDirMigrating')}
                      </span>
                      <span className="flex-1" />
                      {migProgress?.percent != null && (
                        <span className="font-mono text-[13px] font-semibold tabular-nums text-accent">{migProgress.percent}%</span>
                      )}
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-bg-hover">
                      {migProgress?.percent != null ? (
                        <div
                          className="h-full rounded-full bg-accent transition-[width] duration-300 ease-out"
                          style={{ width: `${Math.max(migProgress.percent, 1)}%` }}
                        />
                      ) : (
                        <div className="progress-indeterminate h-full rounded-full bg-accent" />
                      )}
                    </div>
                    <div className="mt-1.5 truncate font-mono text-[10.5px] leading-4 text-ink-faint">
                      {migProgress
                        ? migProgress.percent != null
                          ? t('dataDirMigrateProgress', { name: migProgress.current || '…', percent: migProgress.percent, items: migProgress.items })
                          : t('dataDirMigrateIndeterminate', { name: migProgress.current || '…', items: migProgress.items })
                        : t('dataDirMigrateCounting')}
                    </div>
                    <div className="mt-3 text-[11px] leading-5 text-ink-faint">{t('dataDirMigratingLockHint')}</div>
                    {/* 迁移中无任何按钮 —— 唯一路径是等完成进 done 态 */}
                  </div>
                ) : (
                  <div className="mt-4 space-y-1.5">
                    <button
                      onClick={() => void migrate()}
                      disabled={migrating || migInfo === null || migInfo.writable === false || migInfo.insufficientSpace}
                      className="flex w-full items-center gap-2 rounded-lg border border-line px-3 py-2 text-left transition hover:border-accent hover:bg-bg-hover disabled:opacity-50"
                    >
                      <FolderInput size={13} className="shrink-0 self-center text-accent" />
                      <span className="min-w-0">
                        <span className="block text-[12.5px] font-medium text-ink">{t('dataDirModalMigrate')}</span>
                        <span className="block text-[11px] leading-4 text-ink-faint">{t('dataDirModalMigrateHint')}</span>
                      </span>
                    </button>
                    <button
                      onClick={switchOnly}
                      disabled={migrating || migInfo === null || migInfo.writable === false}
                      className="flex w-full items-center gap-2 rounded-lg border border-line px-3 py-2 text-left transition hover:border-accent hover:bg-bg-hover disabled:opacity-50"
                    >
                      <ChevronRight size={13} className="shrink-0 self-center text-ink-soft" />
                      <span className="min-w-0">
                        <span className="block text-[12.5px] font-medium text-ink">{t('dataDirModalSwitchOnly')}</span>
                        <span className="block text-[11px] leading-4 text-ink-faint">{t('dataDirModalSwitchOnlyHint')}</span>
                      </span>
                    </button>
                  </div>
                )}

                {!migrating && (
                  <div className="mt-4 flex items-center justify-end">
                    <button
                      onClick={closeModal}
                      className="rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('cancel')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ----------------------------------------------------------------- storage usage

/** 占用分类 → 文案 key（与主进程 storageUsage 归并桶一一对应）。 */
export const STORAGE_CAT_KEYS: Record<StorageCategoryId, MsgKey> = {
  shadow: 'storageCatShadow',
  messages: 'storageCatMessages',
  changes: 'storageCatChanges',
  pasted: 'storageCatPasted',
  browser: 'storageCatBrowser',
  logs: 'storageCatLogs',
  skills: 'storageCatSkills',
  scratch: 'storageCatScratch',
  chromium: 'storageCatChromium',
  other: 'storageCatOther',
};

/** 堆叠条按序取色（分类数不定，循环使用品牌/语义色板）。 */
export const STORAGE_PALETTE = ['var(--accent)', 'var(--ok)', 'var(--warn)', 'var(--err)', 'var(--ink-soft)', 'var(--ink-faint)'];

/** 存储占用卡 — userData 分类占用一览 + 影子快照的孤儿清理 / 安全压缩。 */
export function StorageUsageCard(): JSX.Element {
  const t = useT();
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [scanning, setScanning] = useState(false);
  const [acting, setActing] = useState<'clean' | 'gc' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = (force: boolean): void => {
    setScanning(true);
    void window.cyberslots
      .storageUsageGet(force)
      .then(setUsage)
      .catch(() => undefined)
      .finally(() => setScanning(false));
  };
  useEffect(() => load(false), []);
  const run = async (kind: 'clean' | 'gc'): Promise<void> => {
    setActing(kind);
    setNote(null);
    try {
      if (kind === 'clean') {
        const r = await window.cyberslots.storageShadowClean();
        setNote(r.freedBytes > 0 ? t('storageCleanDone', { size: fmtBytes(r.freedBytes), repos: r.removedRepos, tmps: r.removedTmpPacks }) : t('storageCleanNoop'));
      } else {
        const r = await window.cyberslots.storageShadowGc();
        setNote(r ? t('storageGcDone', { before: fmtBytes(r.beforeBytes), after: fmtBytes(r.afterBytes) }) : t('storageCleanNoop'));
      }
      load(true); // 磁盘占用已变，重扫刷新
    } catch {
      /* 主进程已记日志 */
    } finally {
      setActing(null);
    }
  };
  // 混排对齐规范①②：行内容高定死 26px（按钮 = leading 24 + border 上下各 1），
  // 文本行 leading 跟随 26、items-baseline 锚定；按钮/色点/spinner 一律 self-center。
  const actionBtn = 'inline-flex shrink-0 items-center justify-center self-center rounded-lg border border-line px-2.5 text-[11px] leading-[24px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-50';
  return (
    <div data-settings-row data-settings-hint={t('storageUsageHint')} className="group/row rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-baseline gap-1.5">
        <span className="text-[13px] font-semibold leading-[26px]">{t('storageUsage')}</span>
        <SettingInfoTip content={t('storageUsageHint')} />
        <span className="flex-1" />
        {scanning && (
          <span className="self-center">
            <BrandSpinner size={12} color="var(--accent)" />
          </span>
        )}
        <button onClick={() => load(true)} disabled={scanning || acting !== null} className={actionBtn}>
          {t('storageRescan')}
        </button>
      </div>
      {!usage && scanning && (
        <div className="flex items-center gap-2 py-1.5 text-[11px] text-ink-faint">
          <BrandSpinner size={12} color="var(--accent)" /> {t('storageScanning')}
        </div>
      )}
      {usage && usage.total > 0 && (
        <>
          <div className="mt-2 flex items-baseline gap-3">
            {/* 总占用 = 各分类之和；右侧数值用 mono + accent 提层级 */}
            <span className="text-[11px] leading-5 text-ink-faint">{t('storageUsageTotal')}</span>
            <span className="flex-1" />
            <span className="font-mono text-[12px] font-semibold tabular-nums text-ink">{fmtBytes(usage.total)}</span>
          </div>
          <div className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full bg-bg-hover">
            {usage.categories.map((c, i) => (
              <div
                key={c.id}
                title={`${t(STORAGE_CAT_KEYS[c.id])} ${fmtBytes(c.bytes)}`}
                style={{ width: `${Math.max((c.bytes / usage.total) * 100, 0.4)}%`, background: STORAGE_PALETTE[i % STORAGE_PALETTE.length] }}
              />
            ))}
          </div>
          <div className="mt-2.5 space-y-1.5">
            {usage.categories.map((c, i) => (
              <div key={c.id} className="flex items-baseline gap-2 text-[12px] leading-[26px]">
                <span className="h-2 w-2 shrink-0 self-center rounded-full" style={{ background: STORAGE_PALETTE[i % STORAGE_PALETTE.length] }} />
                <span className="min-w-0 flex-1 truncate text-ink-soft">{t(STORAGE_CAT_KEYS[c.id])}</span>
                <span className="shrink-0 font-mono text-[11px] text-ink-faint">{fmtBytes(c.bytes)}</span>
                {c.id === 'shadow' && (
                  <span className="flex shrink-0 items-center gap-1.5 self-center">
                    <button onClick={() => void run('clean')} disabled={acting !== null} className={actionBtn}>
                      {acting === 'clean' ? <BrandSpinner size={11} color="var(--accent)" /> : t('storageShadowClean')}
                    </button>
                    <button onClick={() => void run('gc')} disabled={acting !== null} className={actionBtn}>
                      {acting === 'gc' ? <BrandSpinner size={11} color="var(--accent)" /> : t('storageShadowGc')}
                    </button>
                  </span>
                )}
              </div>
            ))}
          </div>
          {note && <div className="mt-2 text-[11px] leading-5 text-ok">{note}</div>}
        </>
      )}
    </div>
  );
}
