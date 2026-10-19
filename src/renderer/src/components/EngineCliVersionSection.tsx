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
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import type { EngineCliVersionInfo, EngineCliVersionsSnapshot, EngineId } from '@shared/types';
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

/** 弹窗里要展示的计划（含该引擎的可读名）。 */
interface PendingUpdate {
  info: EngineCliVersionInfo;
  /** 升级前版本，用于弹窗展示 from。 */
  from?: string;
}

export function EngineCliVersionSection(): JSX.Element {
  const t = useT();
  const [snap, setSnap] = useState<EngineCliVersionsSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingUpdate | null>(null);
  // 就地失败详情：挂在对应行下（不自动消失，用户看够了自行重试）。
  const [failures, setFailures] = useState<Partial<Record<EngineId, string>>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (force: boolean): Promise<void> => {
      setBusy(true);
      try {
        const next = await window.cyberslots.engineCliVersionsGet(force);
        if (mounted.current) setSnap(next);
      } catch {
        /* 失败保留旧快照（离线/主进程忙时不该把已有信息清空） */
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const versions = snap?.versions ?? [];
  const updating = new Set(snap?.updating ?? []);
  const queued = new Set(snap?.queued ?? []);
  const updatable = versions.filter((v) => v.state === 'outdated');

  /** 升级完成后的统一收尾：重拉本区块 + 让引擎快照（可用性/配置卡片）跟手。 */
  const afterUpdate = useCallback(async (): Promise<void> => {
    await Promise.allSettled([
      load(true),
      useChatStore.getState().refreshEngineConfigs(true),
    ]);
  }, [load]);

  const runUpdate = useCallback(
    async (engine: EngineId): Promise<void> => {
      setPending(null);
      // 就地标记进行中（主进程也会回 updating，但先给即时反馈）。
      setSnap((cur) => (cur ? { ...cur, updating: [...cur.updating, engine] } : cur));
      setFailures((f) => ({ ...f, [engine]: undefined }));
      try {
        const res = await window.cyberslots.engineCliUpdate(engine);
        // queued = 引擎忙，已入队等回合收尾；not-outdated = 重算后发现已最新。
        // 两者都既非失败也非成功，不挂红色失败卡。
        if (!res.ok && !res.queued && res.code !== 'not-outdated' && res.message) {
          setFailures((f) => ({ ...f, [engine]: res.message }));
        }
      } catch (err) {
        setFailures((f) => ({ ...f, [engine]: err instanceof Error ? err.message : String(err) }));
      } finally {
        await afterUpdate();
      }
    },
    [afterUpdate],
  );

  /** 取消排队（引擎忙时入队的升级）。 */
  const cancelQueued = useCallback(
    async (engine: EngineId): Promise<void> => {
      await window.cyberslots.engineCliUpdateCancel(engine).catch(() => undefined);
      await afterUpdate();
    },
    [afterUpdate],
  );

  // 排队升级的终态推送：用户点下按钮后可能已离开设置页，主进程执行完主动推。
  useEffect(() => {
    const off = window.cyberslots.onEngineCliUpdateDone?.((res) => {
      if (!res.ok && res.code !== 'not-outdated' && res.message) {
        setFailures((f) => ({ ...f, [res.engine]: res.message }));
      }
      void afterUpdate();
    });
    return () => off?.();
  }, [afterUpdate]);

  return (
    <section data-settings-section>
      <div data-settings-section-title className="mb-2 flex items-center gap-2 text-[12px] font-semibold text-ink-soft">
        <span>{t('cliSectionTitle')}</span>
        <span className="min-w-0 flex-1" />
        {busy && <BrandSpinner size={12} color="var(--accent)" />}
        <button
          onClick={() => void load(true)}
          disabled={busy}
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
            const isUpdating = updating.has(info.engine);
            const isQueued = queued.has(info.engine);
            const failure = failures[info.engine];
            const canUpdate =
              (info.state === 'outdated' || info.state === 'delegated') && !isUpdating && !isQueued;
            return (
              <div key={info.engine} className={i > 0 ? 'border-t border-line' : ''}>
                <div className="flex items-center gap-3 px-4 py-2.5">
                  <EngineIcon engine={info.engine} size={15} />
                  <span className="w-[86px] shrink-0 truncate text-ui">{ENGINE_LABELS[info.engine]}</span>

                  {/* 版本迁移串：当前值淡、目标值强调。 */}
                  <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[11px]">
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
                  </span>

                  {/* 渠道徽标：决定升级是否可点，必须先于版本可见。 */}
                  <span className="shrink-0 rounded bg-bg-hover px-1.5 py-0.5 text-[9.5px] text-ink-faint">
                    {t(CHANNEL_KEY[info.channel])}
                  </span>

                  {/* 锚定路径：让用户看清「升的是哪一份」。列表行文本必须 onlyOverflow。 */}
                  {info.anchorEntry && (
                    <Tip content={info.anchorEntry} onlyOverflow>
                      <span className="hidden max-w-[180px] shrink-0 truncate font-mono text-[10px] text-ink-faint xl:inline">
                        {info.anchorEntry}
                      </span>
                    </Tip>
                  )}

                  <span className={`shrink-0 rounded-md px-1.5 text-[10px] ${badge.cls}`}>{t(badge.key)}</span>

                  <span className="flex w-[112px] shrink-0 justify-end">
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
                  </span>
                </div>

                {/* 排队说明 + 取消：引擎忙时入队，回合收尾后自动执行。
                    必须给取消入口 —— 用户点完可能改主意，或不想在某个时刻被停引擎。 */}
                {isQueued && (
                  <div className="flex items-center gap-2 px-4 pb-2 pl-[45px] text-[10.5px] leading-4 text-ink-faint">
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

                {/* 就地失败详情：不自动消失，配重试。 */}
                {failure && !isUpdating && (
                  <div className="mx-4 mb-2.5 rounded-lg border border-err/30 bg-err/5 px-2.5 py-2">
                    <div className="mb-1 flex items-center gap-2">
                      <span className="text-[11px] font-medium text-err">{t('cliUpdateFailed')}</span>
                      <span className="min-w-0 flex-1" />
                      <button
                        onClick={() => setPending({ info, from: info.current })}
                        className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover"
                      >
                        {t('cliRetry')}
                      </button>
                      <IconButton
                        bare
                        label={t('cliDismiss')}
                        onClick={() => setFailures((f) => ({ ...f, [info.engine]: undefined }))}
                        className="rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                      >
                        <span className="text-[13px] leading-none">×</span>
                      </IconButton>
                    </div>
                    <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] leading-4 text-ink-soft">
                      {failure}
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
        onCancel={() => setPending(null)}
        onConfirm={(engine) => void runUpdate(engine)}
      />
    </section>
  );
}
