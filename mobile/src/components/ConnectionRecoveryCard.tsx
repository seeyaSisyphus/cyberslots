/**
 * ConnectionRecoveryCard — 中继故障恢复 UI（方案 §2.7 / §5.4，S3）。
 *
 * 三件套（同文件收口，契约 202：不新增 HomeConnectState.tsx / connRecovery.ts）：
 *  · `ConnectionRecoveryCard`：纯 props 表现层（connect / sync 两变体）；
 *  · `HomeConnectState`：首页 `!sessionsLoaded` 分支的内联状态（等待 / connect 卡 / sync 卡）；
 *  · `ConnectRecoveryOverlay`：深链（session/archive/race）App 级覆盖层，createPortal 到 body。
 *
 * 状态纪律：
 *  · 连接失败相位由 store 的 8s 墙钟监督器发布（`connRecovery`），本文件**不重复计时**；
 *  · sync 变体（已 ready 但列表未到）是 UI 派生：以 `connReadyAt` 为锚点等
 *    `SYNC_STALL_DEADLINE_MS`，只影响渲染，不写 store 相位；
 *  · 恢复卡只由墙钟触发，不因「一轮探测/尝试耗尽」提前；出现时不杀在途连接。
 *
 * 所有 Hook 一律顶层无条件执行（AGENTS.md React Hook 规则）：变体分支只在 return 处。
 */

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { BrandHero } from './BrandHero';
import { BrandMark } from './BrandMark';
import { ConfirmDialog } from './ConfirmDialog';
import { ServerSelectSheet } from './ServerSelectSheet';
import { useT, type MobileMsgKey } from '../i18n';
import { orderRelayCandidates } from '../rpc/client';
import { useRemoteStore, type ConnRecoveryReason } from '../store/remoteStore';
import { haptics } from '../services/haptics';

/** 已 ready 但 `sessionsLoaded` 仍为 false 的「第二类无限 Logo」出口（方案 §2.2）。 */
export const SYNC_STALL_DEADLINE_MS = 8_000;

export interface ConnectionRecoveryCardProps {
  variant: 'connect' | 'sync';
  reason: ConnRecoveryReason;
  canSwitch: boolean;
  onRetry: () => void;
  onSwitch: () => void;
  onRepair: () => void;
  onRetrySync?: () => void;
}

/** 失败分类 → 文案键（方案 §5.5）；timeout / null / invalid 共用通用不可达提示。 */
function hintKeyFor(reason: ConnRecoveryReason): MobileMsgKey {
  switch (reason) {
    case 'host-offline':
      return 'connRecoveryHintHostOffline';
    case 'capacity':
      return 'connRecoveryHintCapacity';
    default:
      return 'connRecoveryHintUnreachable';
  }
}

/** 纯 props 表现层：不读 store、不发 RPC，动作全部由调用方注入（便于 T3 单测）。 */
export function ConnectionRecoveryCard({
  variant,
  reason,
  canSwitch,
  onRetry,
  onSwitch,
  onRepair,
  onRetrySync,
}: ConnectionRecoveryCardProps): JSX.Element {
  const t = useT();
  const isSync = variant === 'sync';
  const title = isSync ? t('connSyncFailedTitle') : t('connRecoveryTitle');
  const hint = isSync ? t('connSyncFailedHint') : t(hintKeyFor(reason));

  return (
    <div
      data-testid="connection-recovery-card"
      // scroll-quiet（契约 357）：本卡自己就是内嵌滚动容器（overflowY:auto），必须显式
      // 选边静默滚动条 —— 触屏无 hover，吃全局 12% 墨色滑块会常驻显形。
      className="scroll-quiet w-full max-w-[340px] rounded-2xl p-5 text-left"
      style={{
        background: 'var(--bg-panel)',
        border: '1px solid color-mix(in srgb, var(--line) 60%, transparent)',
        // 不撑破 HomePage 的 justify-center 滚动容器（A-15/D-8）；内部滚动兜底长文案。
        maxHeight: 'min(60vh, 320px)',
        overflowY: 'auto',
      }}
    >
      <div className="flex items-start gap-3">
        <BrandMark size={40} className="shrink-0" style={{ color: 'var(--accent)' }} />
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
            {title}
          </div>
          <p className="mt-1.5 text-[12px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
            {hint}
          </p>
        </div>
      </div>

      <div className="mt-4 flex flex-col gap-2">
        {isSync ? (
          <button
            type="button"
            onClick={onRetrySync}
            className="w-full rounded-xl px-4 py-2.5 text-[13px] font-semibold text-white transition active:scale-[0.98]"
            style={{ background: 'var(--accent)' }}
          >
            {t('connSyncRetry')}
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={onRetry}
              className="w-full rounded-xl px-4 py-2.5 text-[13px] font-semibold text-white transition active:scale-[0.98]"
              style={{ background: 'var(--accent)' }}
            >
              {t('retry')}
            </button>
            <button
              type="button"
              onClick={onSwitch}
              disabled={!canSwitch}
              className="w-full rounded-xl px-4 py-2.5 text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-40"
              style={{
                background: 'var(--bg-panel)',
                color: 'var(--ink)',
                border: '1px solid color-mix(in srgb, var(--line) 60%, transparent)',
              }}
            >
              {canSwitch ? t('connRecoverySwitch') : t('connRecoveryNoCandidates')}
            </button>
            <button
              type="button"
              onClick={onRepair}
              className="w-full rounded-xl px-4 py-2 text-[12.5px] font-medium transition active:scale-[0.98]"
              style={{ color: 'var(--ink-faint)' }}
            >
              {t('connRecoveryRepair')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** 首页内联与深链覆盖层共用的动作容器（读 store，挂抽屉与确认框）。 */
function RecoveryPanel({ variant }: { variant: 'connect' | 'sync' }): JSX.Element {
  const t = useT();
  const reason = useRemoteStore((s) => s.connRecoveryReason);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const candidates = useRemoteStore((s) => s.relayCandidates);
  const retryConnection = useRemoteStore((s) => s.retryConnection);
  const retrySync = useRemoteStore((s) => s.retrySync);
  const unpair = useRemoteStore((s) => s.unpair);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const canSwitch = orderRelayCandidates(relayUrl, candidates).length > 1;

  return (
    <>
      <ConnectionRecoveryCard
        variant={variant}
        reason={reason}
        canSwitch={canSwitch}
        onRetry={() => {
          haptics.impact('light');
          retryConnection();
        }}
        onSwitch={() => {
          haptics.impact('light');
          setSheetOpen(true);
        }}
        onRepair={() => {
          haptics.impact('light');
          setConfirmOpen(true);
        }}
        onRetrySync={() => {
          haptics.impact('light');
          retrySync();
        }}
      />
      <ServerSelectSheet open={sheetOpen} onClose={() => setSheetOpen(false)} />
      {/* 卡片位于带 mask-image 的滚动容器内（首页）或 fixed 覆盖层上（深链），
          确认框必须 portal 到 body（契约 55/127）；危险动作红键由 danger 兑现。 */}
      <ConfirmDialog
        open={confirmOpen}
        portal
        danger
        title={t('unpairBtn')}
        message={t('unpairConfirm')}
        confirmLabel={t('unpairBtn')}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          unpair();
          if (typeof location !== 'undefined') location.hash = '#pair';
        }}
      />
    </>
  );
}

/**
 * 首页 `!sessionsLoaded` 分支的内联状态机（方案 §2.7 判定顺序）：
 *  1. ready + 未加载 + 锚点已过 8s → sync 卡（只有「重新同步」）；
 *  2. 未 ready + 监督器已判 failed（8s 墙钟）→ connect 卡；
 *  3. 其它 → 等待态（BrandHero 56 + i18n 文案）。
 */
export function HomeConnectState(): JSX.Element {
  const t = useT();
  const connState = useRemoteStore((s) => s.connState);
  const connRecovery = useRemoteStore((s) => s.connRecovery);
  const connReadyAt = useRemoteStore((s) => s.connReadyAt);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const [now, setNow] = useState(() => Date.now());

  // sync 变体的 8s 锚点：只在「已 ready 但列表未到」时挂一个一次性 timer，
  // 到点重算 now 触发重渲染；卸载/相位变化即清理（T3-10 断言 timer 归零）。
  useEffect(() => {
    if (connState !== 'ready' || sessionsLoaded || connReadyAt == null) return;
    const remain = SYNC_STALL_DEADLINE_MS - (Date.now() - connReadyAt);
    if (remain <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), remain);
    return () => clearTimeout(timer);
  }, [connState, sessionsLoaded, connReadyAt]);

  const syncStalled =
    connState === 'ready' &&
    !sessionsLoaded &&
    connReadyAt != null &&
    now - connReadyAt >= SYNC_STALL_DEADLINE_MS;

  if (syncStalled) return <RecoveryPanel variant="sync" />;
  if (connState !== 'ready' && connRecovery === 'failed') return <RecoveryPanel variant="connect" />;

  return (
    <div className="flex flex-col items-center justify-center gap-3">
      <div className="hero-in">
        <BrandHero size={56} />
      </div>
      <span className="hero-in text-[12px]" style={{ color: 'var(--ink-faint)', animationDelay: '120ms' }}>
        {connState === 'ready' ? t('connSyncingSessions') : t('connWaitingDesktop')}
      </span>
    </div>
  );
}

/**
 * 深链 App 级恢复覆盖层（E18）：只在 `connRecovery === 'failed'` 时由 App 渲染。
 * portal 到 body + fixed inset-0，避免被页面包含块/transform 裁剪；不改路由，
 * 恢复后随 `connRecovery` 离开 failed 自动消失。
 *
 * **`sessionsLoaded` 门**（方案 §2.7 不变式）：`sessionsLoaded===true` 时**永不**出卡。
 * 覆盖层是整页 fixed，若只按 `connRecovery` 判定，已连上并加载完的会话/归档页会在
 * 断网 >8s 时被整页盖住（SessionPage 只在 `!listLoaded` 才显示等待态，已加载内容
 * 本可离线阅读；iOS PWA 无硬件返回键），属误伤既有能力。E18 的原文限定是「冷启动」，
 * 冷启动深链时 `sessionsLoaded` 仍为 false，覆盖范围不变。
 */
export function ConnectRecoveryOverlay(): JSX.Element | null {
  const connRecovery = useRemoteStore((s) => s.connRecovery);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  if (connRecovery !== 'failed' || sessionsLoaded) return null;
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      data-testid="connection-recovery-overlay"
      className="fixed inset-0 z-40 flex items-center justify-center px-6"
      style={{
        background: 'color-mix(in srgb, var(--bg) 92%, transparent)',
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
        paddingTop: 'max(24px, env(safe-area-inset-top, 0px))',
        paddingBottom: 'max(24px, env(safe-area-inset-bottom, 0px))',
      }}
    >
      <RecoveryPanel variant="connect" />
    </div>,
    document.body,
  );
}
