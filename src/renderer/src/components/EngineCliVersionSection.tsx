/**
 * EngineCliVersionSection — 设置页「引擎」总览页的「引擎版本」区块。
 *
 * 存在理由：本程序早就有版本探测与**以版本为闸的能力门**（opencode v1 拒启、
 * dsh 协议下限、claude `/goal` 与 `--forward-subagent-text`），但闸门拒绝时只抛
 * 一句「请升级：npm i -g …」把用户赶去终端。本区块把这条死胡同接上：逐引擎展示
 * 「当前 → 最新」，可升级的给一键升级。
 *
 * 三条呈现纪律：
 *  ① **只对 `outdated` / `delegated` 给升级按钮**。`ahead`（抢先通道）显示
 *     「领先 latest」而 **绝不提示更新** —— 否则点完升级会拿到「版本未变」，
 *     提示永远消不掉。`delegated` = 原生/PATH 安装且更新器没有 check-only 能力，
 *     或 check 失败/超时/不可解析：不谎报「有新版」，但给用户显式委托更新器的入口。
 *  ② **锚定路径必须可见**：升级只动「本程序实际在用的那一份」，用户有权看清是哪一份
 *     （多 npm 全局根是 Windows 常态，`npmGlobal.ts` 模块注释整段在讲这件事）。
 *  ③ **不可升级要如实说明原因**（非 npm 全局根 / 未声明自带更新器），而不是把
 *     按钮藏起来让人以为功能不存在。
 *  ④ **进度/取消/续传**：升级期间展示阶段、字节、速度、ETA；可取消（校验/安装阶段
 *     除外）；失败且分片已保留时给「继续下载」，而不是只能从 0 重试。
 *
 * 进度显示（2026-10-23 追加）：
 *  升级是分钟级动作，之前只有一句「升级中…」，用户既不知道在下什么、也不知道
 *  还剩多久。现在主进程按「能观测到的字节」推进度（直连下载逐块精确；厂商更新器
 *  轮询它写盘的临时文件），本区块只负责呈现 —— **没有字节就绝不编造百分比**。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import type {
  EngineCliUpdatePhase,
  EngineCliUpdateProgress,
  EngineCliUpdateResult,
  EngineCliVersionInfo,
  EngineCliVersionsSnapshot,
  EngineId,
} from '@shared/types';
import { fmtBytes } from '@shared/format';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { ENGINE_LABELS, EngineIcon } from './EngineIcon';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import { IconButton } from './IconButton';
import { EngineCliUpdateDialog } from './EngineCliUpdateDialog';

/** 状态 → 徽标样式与文案 key。SSOT：不要在 JSX 里再散写判据。 */
const STATE_BADGE: Record<
  EngineCliVersionInfo['state'],
  {
    cls: string;
    key:
      | 'cliStateOutdated'
      | 'cliStateCurrent'
      | 'cliStateAhead'
      | 'cliStateDelegated'
      | 'cliStateUnknown'
      | 'cliStateUnmanaged'
      | 'cliStateNotInstalled';
  }
> = {
  outdated: { cls: 'bg-warn/10 text-warn', key: 'cliStateOutdated' },
  current: { cls: 'bg-ok/10 text-ok', key: 'cliStateCurrent' },
  ahead: { cls: 'bg-ok/10 text-ok', key: 'cliStateAhead' },
  // 原生/PATH 安装且更新器没有 check-only 能力：不知道是否有新版，但可以委托。
  delegated: { cls: 'bg-accent/10 text-accent', key: 'cliStateDelegated' },
  unknown: { cls: 'bg-bg-hover text-ink-faint', key: 'cliStateUnknown' },
  unmanaged: { cls: 'bg-bg-hover text-ink-faint', key: 'cliStateUnmanaged' },
  'not-installed': { cls: 'bg-bg-hover text-ink-faint', key: 'cliStateNotInstalled' },
};

const CHANNEL_KEY: Record<NonNullable<EngineCliVersionInfo['channel']>, 'cliChannelNpm' | 'cliChannelNpmBun' | 'cliChannelNpmExternal' | 'cliChannelPath' | 'cliChannelNative' | 'cliChannelUnknown'> = {
  npm: 'cliChannelNpm',
  'npm-bun': 'cliChannelNpmBun',
  'npm-external': 'cliChannelNpmExternal',
  path: 'cliChannelPath',
  native: 'cliChannelNative',
  unknown: 'cliChannelUnknown',
};

/** 阶段 → 文案 key。SSOT：主进程只下发阶段枚举，文案在渲染层。 */
const PHASE_KEY: Record<
  EngineCliUpdatePhase,
  'cliPhasePreparing' | 'cliPhaseStopping' | 'cliPhaseDownloading' | 'cliPhaseVerifying' | 'cliPhaseInstalling' | 'cliPhaseDone'
> = {
  preparing: 'cliPhasePreparing',
  stopping: 'cliPhaseStopping',
  downloading: 'cliPhaseDownloading',
  verifying: 'cliPhaseVerifying',
  installing: 'cliPhaseInstalling',
  done: 'cliPhaseDone',
};

/** 引擎版本行网格列定义：图标+名称 / 版本号 / 渠道徽标 / 锚定路径 / 状态徽标 / 操作区。
 *  六列固定列宽与自适应路径槽位确保全引擎在任意屏幕宽度下严格水平对齐。 */
const ROW_GRID_CLS =
  'grid grid-cols-[116px_136px_68px_minmax(0,1fr)_104px_112px] items-center gap-3 px-4 py-2.5';

/** 弹窗里要展示的计划（含该引擎的可读名）。 */
interface PendingUpdate {
  info: EngineCliVersionInfo;
  /** 升级前版本，用于弹窗展示 from。 */
  from?: string;
  /** 从失败卡的「继续下载」进入（弹窗确认键文案跟着变）。 */
  resume?: boolean;
}

/** 就地失败详情：`resumable` = 分片已保留，按钮文案改成「继续下载」。 */
interface FailureInfo {
  message: string;
  resumable?: boolean;
  partialBytes?: number;
  totalBytes?: number;
  /** 用户主动取消（中性提示，不挂红色失败态）。 */
  cancelled?: boolean;
  /** 失败类别：`version-unchanged` 不给「重试下载」（会白下 214MB）。 */
  code?: EngineCliUpdateResult['code'];
}

export function EngineCliVersionSection(): JSX.Element {
  const t = useT();
  const [snap, setSnap] = useState<EngineCliVersionsSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingUpdate | null>(null);
  // 就地失败详情：挂在对应行下（不自动消失，用户看够了自行重试）。
  const [failures, setFailures] = useState<Partial<Record<EngineId, FailureInfo>>>({});
  // 实时进度：主进程节流推送；无字节可观测时字段缺省（走不确定态）。
  const [progress, setProgress] = useState<Partial<Record<EngineId, EngineCliUpdateProgress>>>({});
  // 升级终态后正在重拉快照的引擎：期间禁用升级/重试入口（防用旧读数再跑一次安装）。
  const [settling, setSettling] = useState<Set<EngineId>>(() => new Set());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // 已清理代次：主进程收尾后不再发，但已入队的 send 可能晚于 invoke 回复到达；
  // 用 updatedAt 与清理时刻比较，丢掉上一代的迟到事件，避免行卡在「升级中」。
  const clearedAt = useRef<Partial<Record<EngineId, number>>>({});

  // 本组件实例发起的升级：终态事件不重复收尾（runUpdate 的 finally 会做）。
  const runningHere = useRef<Set<EngineId>>(new Set());
  /** 本实例最近一次收尾时刻：事件若晚于 invoke 回复到达，靠它去重。 */
  const settledAt = useRef<Partial<Record<EngineId, number>>>({});

  // 请求代次：并发 load（例如取消排队后立刻重拉）时，旧响应不得覆盖新快照。
  const loadGen = useRef(0);
  const load = useCallback(
    async (force: boolean): Promise<void> => {
      // 卸载后不再发强制探测：omp 的 check 会和正在替换的 exe 抢句柄。
      if (!mounted.current) return;
      const gen = ++loadGen.current;
      setBusy(true);
      try {
        const next = await window.cyberslots.engineCliVersionsGet(force);
        if (!mounted.current || gen !== loadGen.current) return;
        setSnap(next);
      } catch {
        /* 失败保留旧快照（离线/主进程忙时不该把已有信息清空） */
      } finally {
        if (mounted.current && gen === loadGen.current) setBusy(false);
      }
    },
    [],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // 升级进度订阅：只覆盖「正在升级」的那一行，不触发整表重拉。
  useEffect(() => {
    const off = window.cyberslots.onEngineCliUpdateProgress?.((p) => {
      if (!mounted.current) return;
      if (p.updatedAt <= (clearedAt.current[p.engine] ?? 0)) return;
      setProgress((cur) => ({ ...cur, [p.engine]: p }));
    });
    return () => off?.();
  }, []);

  const clearProgress = useCallback((engine: EngineId): void => {
    clearedAt.current[engine] = Date.now();
    setProgress((cur) => {
      if (!(engine in cur)) return cur;
      const next = { ...cur };
      delete next[engine];
      return next;
    });
  }, []);

  const versions = snap?.versions ?? [];
  const updating = new Set(snap?.updating ?? []);
  const queued = new Set(snap?.queued ?? []);
  const updatable = versions.filter((v) => v.state === 'outdated');

  /** 升级完成后的统一收尾：重拉本区块 + 让引擎快照（可用性/配置卡片）跟手。 */
  const afterUpdate = useCallback(async (): Promise<void> => {
    if (!mounted.current) return;
    await Promise.allSettled([
      load(true),
      useChatStore.getState().refreshEngineConfigs(true),
    ]);
  }, [load]);

  const rememberFailure = useCallback((res: EngineCliUpdateResult): void => {
    // queued = 引擎忙，已入队等回合收尾；not-outdated = 重算后发现已最新。
    // 两者都既非失败也非成功，不挂任何卡。
    if (res.ok || res.queued || res.code === 'not-outdated') return;
    // 取消是用户主动动作：给中性提示（分片已保留时按钮是「继续下载」），不标红。
    if (res.code === 'cancelled') {
      setFailures((f) => ({
        ...f,
        [res.engine]: {
          message: res.message ?? '',
          cancelled: true,
          resumable: res.resumable,
          partialBytes: res.partialBytes,
          totalBytes: res.totalBytes,
          code: res.code,
        },
      }));
      return;
    }
    if (!res.message) return;
    setFailures((f) => ({
      ...f,
      [res.engine]: {
        message: res.message!,
        resumable: res.resumable,
        partialBytes: res.partialBytes,
        totalBytes: res.totalBytes,
        code: res.code,
      },
    }));
  }, []);

  const clearSettling = useCallback((engine: EngineId): void => {
    setSettling((cur) => {
      if (!cur.has(engine)) return cur;
      const next = new Set(cur);
      next.delete(engine);
      return next;
    });
  }, []);

  /** 终态统一收尾：摘「升级中/排队中」、成功时把读数推到校验到的新版本、
   *  锁住入口直到强制重拉完成。本实例发起的升级与重挂载实例的事件共用。 */
  const applyTerminal = useCallback(
    (res: EngineCliUpdateResult): void => {
      setSnap((cur) => {
        if (!cur) return cur;
        const versions =
          res.ok && res.to
            ? cur.versions.map((v) => {
                if (v.engine !== res.engine) return v;
                // 有已知目标版本的渠道才敢把 state 推到 current；delegated（无 check
                // 目标）只更新 current，避免把「可委托更新」伪造成「已是最新」。
                return v.latest !== undefined
                  ? { ...v, current: res.to, latest: res.to, state: 'current' as const }
                  : { ...v, current: res.to };
              })
            : cur.versions;
        return {
          ...cur,
          versions,
          updating: cur.updating.filter((e) => e !== res.engine),
          queued: cur.queued.filter((e) => e !== res.engine),
        };
      });
      // 重拉在途期间禁止再点升级/重试：否则会用旧读数再跑一次安装。
      setSettling((cur) => new Set(cur).add(res.engine));
      rememberFailure(res);
      clearProgress(res.engine);
    },
    [clearProgress, rememberFailure],
  );

  /** 重拉在途的入口锁：afterUpdate 最长要跑 omp check / registry（十几秒），
   *  给一个超时兜底，避免 IPC 悬挂时整行永远没有入口。 */
  const settleAfterReload = useCallback(
    (engine: EngineId): Promise<void> =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          clearSettling(engine);
          resolve();
        }, 20_000);
        void afterUpdate().finally(() => {
          clearTimeout(timer);
          clearSettling(engine);
          resolve();
        });
      }),
    [afterUpdate, clearSettling],
  );

  const runUpdate = useCallback(
    async (engine: EngineId): Promise<void> => {
      setPending(null);
      runningHere.current.add(engine);
      // 就地标记进行中（主进程也会回 updating，但先给即时反馈）。
      setSnap((cur) => (cur ? { ...cur, updating: [...cur.updating, engine] } : cur));
      setFailures((f) => ({ ...f, [engine]: undefined }));
      let res: EngineCliUpdateResult | undefined;
      try {
        res = await window.cyberslots.engineCliUpdate(engine);
      } catch (err) {
        setFailures((f) => ({ ...f, [engine]: { message: err instanceof Error ? err.message : String(err) } }));
      }
      if (res) {
        // 本实例也走同一套乐观收尾：成功立即显示新版本并锁住入口，不用等 15s 重拉。
        applyTerminal(res);
        settledAt.current[engine] = Date.now();
        // runningHere 保留到重拉结束：事件若在重拉期间到达，直接跳过（同一收尾）。
        await settleAfterReload(engine);
        runningHere.current.delete(engine);
      } else {
        runningHere.current.delete(engine);
        setSnap((cur) => (cur ? { ...cur, updating: cur.updating.filter((e) => e !== engine) } : cur));
        clearProgress(engine);
        void afterUpdate();
      }
    },
    [applyTerminal, afterUpdate, clearProgress, clearSettling, settleAfterReload],
  );

  /** 取消排队：主进程只删队列、不发终态事件 → 必须自己重拉快照，否则行停在「排队中」。 */
  const cancelQueued = useCallback(
    async (engine: EngineId): Promise<void> => {
      try {
        const cancelled = await window.cyberslots.engineCliUpdateCancel(engine);
        if (cancelled) await afterUpdate();
      } catch (err) {
        setFailures((f) => ({
          ...f,
          [engine]: { message: err instanceof Error ? err.message : String(err) },
        }));
      }
    },
    [afterUpdate],
  );

  /** 取消正在跑的升级：runUpdate 的 promise 收尾会重拉，这里不重复 reload。 */
  const cancelRunning = useCallback(async (engine: EngineId): Promise<void> => {
    try {
      await window.cyberslots.engineCliUpdateCancel(engine);
    } catch (err) {
      setFailures((f) => ({
        ...f,
        [engine]: { message: err instanceof Error ? err.message : String(err) },
      }));
    }
  }, []);

  // 升级状态推送（直接升级 + 排队收口 + 计划期变忙入队）：设置页仍挂载时接收。
  useEffect(() => {
    const off = window.cyberslots.onEngineCliUpdateDone?.((res) => {
      // 本实例发起的升级由 runUpdate 收尾（它拿得到 IPC 返回值），且 runningHere
      // 会保留到重拉结束；这里再收一次会并发两路 afterUpdate。
      if (runningHere.current.has(res.engine)) return;
      // 事件若晚于 invoke 回复到达（两路 IPC 投递顺序无契约），用时间窗去重。
      if (Date.now() - (settledAt.current[res.engine] ?? 0) < 5_000) return;
      applyTerminal(res);
      settledAt.current[res.engine] = Date.now();
      void settleAfterReload(res.engine);
    });
    return () => off?.();
  }, [applyTerminal, settleAfterReload]);

  return (
    <section data-settings-section>
      <div data-settings-section-title className="mb-2 flex items-center gap-2 text-[12px] font-semibold text-ink-soft">
        <span>{t('cliSectionTitle')}</span>
        <span className="min-w-0 flex-1" />
        <button
          onClick={() => void load(true)}
          // 升级期间禁止手动刷新：engineCliVersionsGet(true) 会再 spawn 一次 omp
          // `--version` / `update --check`，Windows 上会和替换 exe 的 rename 抢句柄。
          disabled={busy || updating.size > 0 || Object.keys(progress).length > 0}
          className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-0.5 text-[10.5px] font-normal text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
        >
          {busy ? <BrandSpinner size={11} color="var(--accent)" /> : <RefreshCw size={11} />}
          {t('cliCheckUpdates')}
        </button>
      </div>

      <div className="overflow-hidden rounded-xl border border-line bg-bg-panel">
        {versions.length === 0 ? (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-ui text-ink-faint">
            {busy ? <BrandSpinner size={13} color="var(--accent)" /> : null}
            {t('cliLoading')}
          </div>
        ) : (
          versions.map((info, i) => {
            const badge = STATE_BADGE[info.state];
            const live = progress[info.engine];
            // 排队升级被 flush 起来时，快照里的 updating 还没刷新（要等终态才重拉）：
            // 以实时进度为准把该行切到「升级中」，否则用户会一直看到「排队中」。
            const isUpdating = updating.has(info.engine) || (live !== undefined && live.phase !== 'done');
            const isQueued = queued.has(info.engine) && !isUpdating;
            // 终态事件已到、快照重拉在途：入口先锁住，别让旧读数再触发一次安装。
            const isSettling = settling.has(info.engine);
            const failure = failures[info.engine];
            const pct =
              live && live.receivedBytes != null && live.totalBytes
                ? Math.min(100, Math.max(0, Math.floor((live.receivedBytes / live.totalBytes) * 100)))
                : undefined;
            const canUpdate =
              (info.state === 'outdated' || info.state === 'delegated') &&
              !isUpdating &&
              !isQueued &&
              !isSettling;
            return (
              <div key={info.engine} className={i > 0 ? 'border-t border-line' : ''}>
                <div className={ROW_GRID_CLS}>
                  {/* 列 1：引擎图标与名称 */}
                  <div className="flex min-w-0 items-center gap-2.5">
                    <EngineIcon engine={info.engine} size={15} />
                    <span className="truncate text-ui">{ENGINE_LABELS[info.engine]}</span>
                  </div>

                  {/* 列 2：版本迁移串（当前值淡、目标值强调） */}
                  <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px]">
                    <span className="truncate text-ink-faint">{info.current ?? '—'}</span>
                    {info.latest && info.state === 'outdated' && (
                      <>
                        <span className="shrink-0 text-ink-faint">→</span>
                        <span className="shrink-0 font-semibold text-accent">{info.latest}</span>
                      </>
                    )}
                    {info.latest && info.state !== 'outdated' && (
                      <span className="shrink-0 text-ink-faint/70">/ {info.latest}</span>
                    )}
                  </div>

                  {/* 列 3：渠道徽标（决定升级是否可点，必须先于版本可见） */}
                  <div className="flex min-w-0 items-center">
                    <span className="inline-flex shrink-0 items-center rounded bg-bg-hover px-1.5 py-0.5 text-[9.5px] text-ink-faint">
                      {t(CHANNEL_KEY[info.channel] ?? 'cliChannelUnknown')}
                    </span>
                  </div>

                  {/* 列 4：锚定路径（让用户看清「升的是哪一份」；无路径时占位以保整列水平对齐） */}
                  <div className="min-w-0">
                    {info.anchorEntry ? (
                      <Tip content={info.anchorEntry} onlyOverflow>
                        <span className="block truncate font-mono text-[10px] text-ink-faint">
                          {info.anchorEntry}
                        </span>
                      </Tip>
                    ) : (
                      <span className="block" aria-hidden="true" />
                    )}
                  </div>

                  {/* 列 5：状态徽标 */}
                  <div className="flex min-w-0 items-center">
                    <span className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10px] ${badge.cls}`}>
                      {t(badge.key)}
                    </span>
                  </div>

                  {/* 列 6：操作区（固定宽且右对齐） */}
                  <div className="flex items-center justify-end">
                    {isUpdating ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-soft">
                        <BrandSpinner size={12} color="var(--accent)" />
                        {t('cliUpdating')}
                      </span>
                    ) : isQueued ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-soft">
                        <BrandSpinner size={12} color="var(--accent)" />
                        {t('cliQueued')}
                      </span>
                    ) : isSettling ? (
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-soft">
                        <BrandSpinner size={12} color="var(--accent)" />
                        {t('cliPhaseVerifying')}
                      </span>
                    ) : canUpdate ? (
                      <button
                        onClick={() => setPending({ info, from: info.current })}
                        className="whitespace-nowrap rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] text-accent transition hover:bg-accent/20"
                      >
                        {info.state === 'delegated' ? t('cliCheckAndUpdate') : t('cliUpdate')}
                      </button>
                    ) : (
                      <span className="text-[10.5px] text-ink-faint/70">
                        {info.state === 'unmanaged' ? t('cliManual') : ''}
                      </span>
                    )}
                  </div>
                </div>

                {/* 升级进度：字节/速度/ETA 只在主进程观测得到时出现。
                    没有 total 时不画百分比（不确定态走固定宽度脉冲条）。 */}
                {isUpdating && live && (
                  <div className="px-4 pb-2.5 pl-[45px]">
                    <div className="flex items-center gap-2">
                      <div
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct}
                        aria-valuetext={pct !== undefined ? `${pct}%` : t(PHASE_KEY[live.phase])}
                        className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-bg-hover"
                      >
                        <div
                          className={`h-full rounded-full bg-accent ${
                            pct !== undefined ? 'transition-[width] duration-200' : 'w-1/3 animate-pulse'
                          }`}
                          style={pct !== undefined ? { width: `${pct}%` } : undefined}
                        />
                      </div>
                      <span className="w-[34px] shrink-0 text-right font-mono text-[10px] tabular-nums text-ink-faint">
                        {pct !== undefined ? `${pct}%` : ''}
                      </span>
                    </div>
                    {/* 窄窗口必须允许换行：meta 项 + 取消按钮总宽可超过内容列，
                        取消入口不能被 overflow-hidden 裁掉。 */}
                    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] leading-4 text-ink-faint">
                      <span className="shrink-0">{t(PHASE_KEY[live.phase])}</span>
                      {live.via === 'direct' && (
                        <span className="shrink-0 rounded bg-accent/10 px-1 text-[9.5px] text-accent">
                          {t('cliDirectDownload')}
                        </span>
                      )}
                      {live.receivedBytes != null && live.totalBytes != null && (
                        <span className="shrink-0 font-mono tabular-nums">
                          {fmtBytes(live.receivedBytes)} / {fmtBytes(live.totalBytes)}
                        </span>
                      )}
                      {live.bytesPerSec != null && live.bytesPerSec > 0 && (
                        <span className="shrink-0 font-mono tabular-nums">{fmtBytes(live.bytesPerSec)}/s</span>
                      )}
                      {live.etaMs != null && live.etaMs > 0 && <span className="shrink-0">{fmtEta(t, live.etaMs)}</span>}
                      {live.resumedFrom != null && live.resumedFrom > 0 && (
                        <span className="shrink-0">{t('cliProgressResumed', { size: fmtBytes(live.resumedFrom) })}</span>
                      )}
                      {/* 校验/安装阶段取消会落在「旧文件已移走、新文件未就位」的窗口里，
                          直接不给入口（主进程也会拒绝）。 */}
                      {live.phase !== 'verifying' && live.phase !== 'installing' && (
                        <button
                          onClick={() => void cancelRunning(info.engine)}
                          className="ml-auto shrink-0 rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover"
                        >
                          {t('cliCancelUpdate')}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* 排队说明 + 取消：引擎忙时入队，回合收尾后自动执行。
                    必须给取消入口 —— 用户点完可能改主意，或不想在某个时刻被停引擎。 */}
                {isQueued && (
                  <div className="flex items-center gap-2 px-4 pb-2.5 pl-[45px] text-[10.5px] leading-4 text-ink-faint">
                    <span className="min-w-0 flex-1">{t('cliQueuedHint')}</span>
                    <button
                      onClick={() => void cancelQueued(info.engine)}
                      className="shrink-0 rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover"
                    >
                      {t('cliQueueCancel')}
                    </button>
                  </div>
                )}

                {/* 不可升级原因（原生安装 / 非 npm 全局根）——如实说明而非藏按钮。 */}
                {info.reason && !isUpdating && (
                  <div className="px-4 pb-2 pl-[45px] text-[10.5px] leading-4 text-ink-faint">{info.reason}</div>
                )}

                {/* 就地失败详情：不自动消失，配重试（分片已保留时是「继续下载」）。 */}
                {failure && !isUpdating && (
                  <div
                    className={
                      failure.cancelled
                        ? 'mx-4 mb-2.5 rounded-lg border border-line bg-bg-hover/40 px-2.5 py-2'
                        : 'mx-4 mb-2.5 rounded-lg border border-err/30 bg-err/5 px-2.5 py-2'
                    }
                  >
                    <div className="mb-1 flex items-center gap-2">
                      <span
                        className={
                          failure.cancelled
                            ? 'text-[11px] font-medium text-ink-soft'
                            : 'text-[11px] font-medium text-err'
                        }
                      >
                        {failure.cancelled ? t('cliUpdateCancelled') : t('cliUpdateFailed')}
                      </span>
                      <span className="min-w-0 flex-1" />
                      {failure.code === 'version-unchanged' ? (
                        // 新文件已就位、只是被别处遮蔽：再下一次 214MB 也没用。
                        <button
                          onClick={() => {
                            setFailures((f) => ({ ...f, [info.engine]: undefined }));
                            void afterUpdate();
                          }}
                          disabled={isSettling}
                          className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                        >
                          {t('cliRecheck')}
                        </button>
                      ) : (
                        <button
                          onClick={() => setPending({ info, from: info.current, resume: failure.resumable })}
                          disabled={isSettling}
                          className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                        >
                          {failure.resumable ? t('cliResumeAction') : t('cliRetry')}
                        </button>
                      )}
                      <IconButton
                        bare
                        label={t('cliDismiss')}
                        onClick={() => setFailures((f) => ({ ...f, [info.engine]: undefined }))}
                        className="rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                      >
                        <span className="text-[13px] leading-none">×</span>
                      </IconButton>
                    </div>
                    {failure.resumable && failure.partialBytes != null && failure.totalBytes != null && (
                      <div className="mb-1 font-mono text-[10px] tabular-nums text-ink-faint">
                        {t('cliResumeHint', {
                          done: fmtBytes(failure.partialBytes),
                          total: fmtBytes(failure.totalBytes),
                          pct: Math.min(
                            100,
                            Math.max(0, Math.floor((failure.partialBytes / failure.totalBytes) * 100)),
                          ),
                        })}
                      </div>
                    )}
                    <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] leading-4 text-ink-soft">
                      {failure.message}
                    </pre>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <p className="mt-2 text-[11px] leading-5 text-ink-faint">
        {t('cliSectionHint')}
        {updatable.length > 0 && <span className="text-warn"> {t('cliUpdatableCount', { n: updatable.length })}</span>}
      </p>

      <EngineCliUpdateDialog
        open={pending !== null}
        info={pending?.info}
        from={pending?.from}
        confirmLabel={pending?.resume ? t('cliResumeAction') : undefined}
        onCancel={() => setPending(null)}
        onConfirm={(engine) => void runUpdate(engine)}
      />
    </section>
  );
}

/** ETA 文案：分钟级给「m 分 s 秒」，一分钟内只给秒。 */
function fmtEta(t: ReturnType<typeof useT>, ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m <= 0) return t('cliProgressEtaSec', { s });
  return s > 0 ? t('cliProgressEtaMinSec', { m, s }) : t('cliProgressEtaMin', { m });
}
