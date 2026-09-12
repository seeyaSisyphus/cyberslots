/**
 * RaceLaneSheet - 单角色执行过程抽屉（赛马泳道「实时输出」查看器）。
 *
 * 渲染口径与主对话完全一致：消息流走 StreamItems 同一条管线（buildStream -> 
 * foldFinishedTurns -> ThinkingBlock / ActivityGroup / ToolStandalone / MessageBubble），
 * 不再把 thinking / tool 拍平成纯文字行（桌面 RaceLane 复用 MessageList 的同构决策）。
 * 赛马泳道不显示 turn_end 统计行，token 汇总收进抽屉头部（与桌面 RaceLane 口径一致）。
 *
 * 数据源 = remoteStore.raceMessages（raceId:role 键）。本组件负责：
 *  - 打开期 2s 轮询该角色消息 tail 窗口，关闭即停；首次失败给可重试错误态，
 *    后续轮询失败保留旧缓存（近实时链路抖动不该把已读过程清空）；
 *  - 流式贴底跟随 + 上划解锁 + 「回到底部」悬浮钮；
 *  - 进离场动画期间沿用最后一份角色/消息渲染，抽屉内容不闪空；
 *  - 引擎等待审批时角色会话不可从侧栏进入，抽屉内提供直通应答入口
 *    （桌面 RaceLane 同款事故兜底：曾出现选手审批卡死 25 分钟）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, X } from 'lucide-react';

import type { RemoteMessage, RemoteRaceGroup, RemoteRaceRole } from '../rpc/protocol';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { renderItemHeadId, renderItemKey } from '../pages/messageWindow';
import { ApprovalCard } from './ApprovalCard';
import { BackToBottom } from './BackToBottom';
import { BrandHero } from './BrandHero';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { MOBILE_ROLE_KEYS, mobileMemberDotStyle, mobileMemberStatus } from './RaceStatusPill';
import { Sheet } from './Sheet';
import { RenderItemNode, buildRenderItems, type StreamRenderContext } from './StreamItems';

const EMPTY_MESSAGES: RemoteMessage[] = [];
const EMPTY_ITEMS: ReturnType<typeof buildRenderItems> = [];

type LaneState = 'running' | 'finished' | 'stopped' | 'waiting';

/** 四角星芒路径：中心点 + 四个尖角（凹菱形，供星轨行星绕转）。 */
function starPath(cx: number, cy: number, r: number): string {
  const q = r * 0.22;
  return `M ${cx} ${cy - r} Q ${cx + q} ${cy - q} ${cx + r} ${cy} Q ${cx + q} ${cy + q} ${cx} ${cy + r} Q ${cx - q} ${cy + q} ${cx - r} ${cy} Q ${cx - q} ${cy - q} ${cx} ${cy - r} Z`;
}

export default function RaceLaneSheet({
  raceId,
  race,
  role,
  onClose,
}: {
  raceId: string;
  race: RemoteRaceGroup | undefined;
  /** 当前打开的角色；关闭动画期间为 null（内容沿用最后一份）。 */
  role: RemoteRaceRole | null;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const raceMessages = useRemoteStore((s) => s.raceMessages);
  const loadRaceMessages = useRemoteStore((s) => s.loadRaceMessages);
  const approvals = useRemoteStore((s) => s.approvals);

  // 离场动画期间 role 已置 null：沿用最后一份角色 + 缓存消息，避免标题/正文闪空。
  const lastRoleRef = useRef<RemoteRaceRole | null>(null);
  if (role) lastRoleRef.current = role;
  const shownRole = role ?? lastRoleRef.current;
  const laneKey = shownRole ? `${raceId}:${shownRole}` : '';
  const messages = shownRole ? raceMessages[laneKey] ?? EMPTY_MESSAGES : EMPTY_MESSAGES;

  const [fetch, setFetch] = useState<{ key: string; state: 'loading' | 'ready' | 'failed' }>({ key: '', state: 'loading' });
  const [reloadNonce, setReloadNonce] = useState(0);

  // 打开期 2s 轮询该角色消息 tail 窗口，关闭即停。
  useEffect(() => {
    if (!role) return;
    const key = `${raceId}:${role}`;
    let alive = true;
    setFetch({ key, state: 'loading' });
    const load = async (): Promise<void> => {
      const ok = await loadRaceMessages(raceId, role);
      if (!alive) return;
      setFetch((prev) => (prev.key === key && prev.state === 'ready' ? prev : { key, state: ok ? 'ready' : 'failed' }));
    };
    void load();
    const timer = window.setInterval(() => void load(), 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [raceId, role, loadRaceMessages, reloadNonce]);

  // key 不匹配说明新角色首帧还没发起拉取：按 loading 渲染，防止闪一帧空态。
  const fetchState = fetch.key === laneKey ? fetch.state : 'loading';

  const view = shownRole ? race?.roleViews[shownRole] : undefined;
  const cfg = shownRole ? race?.roles[shownRole] : undefined;
  const sessionId = shownRole ? race?.sessions[shownRole] : undefined;
  const state: LaneState = shownRole
    ? race?.stage === 'done' && sessionId
      ? 'finished'
      : mobileMemberStatus(view, !!sessionId)
    : 'waiting';

  const items = useMemo(
    () => (messages.length > 0 ? buildRenderItems(messages, { hideTurnStats: true }) : EMPTY_ITEMS),
    [messages],
  );

  // 角色会话等待审批：手机侧唯一应答入口（角色会话不入侧栏）。
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const laneApprovals = useMemo(
    () => (approvals ?? []).filter((a) => !!sessionId && a.sessionId === sessionId),
    [approvals, sessionId],
  );
  const approvalCard =
    (approvalId ? laneApprovals.find((a) => a.requestId === approvalId) : undefined) ?? laneApprovals[0];

  useEffect(() => {
    if (!role) {
      setApprovalOpen(false);
      setApprovalId(null);
    }
  }, [role]);

  useBackIntercept(!!role, onClose, { modal: 'race-lane' });
  useBackIntercept(approvalOpen, () => setApprovalOpen(false), { modal: 'race-lane-approval' });

  // 流式贴底跟随：新消息到达且用户未上划时自动贴底；上划（距底 > 48px）即解锁。
  const bodyRef = useRef<HTMLDivElement>(null);
  const pinRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  useEffect(() => {
    pinRef.current = true;
    setAtBottom(true);
  }, [laneKey]);
  useEffect(() => {
    const el = bodyRef.current;
    if (el && pinRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, laneKey]);

  const onBodyScroll = (e: React.UIEvent<HTMLDivElement>): void => {
    const el = e.currentTarget;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    pinRef.current = bottom;
    setAtBottom(bottom);
  };
  const scrollToBottom = (): void => {
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinRef.current = true;
    setAtBottom(true);
  };

  const ctx: StreamRenderContext = {
    sessionEngine: cfg?.engine,
    sessionModelId: cfg?.modelId,
    onToast: showToast,
    onOpenApproval: (requestId) => {
      setApprovalId(requestId);
      setApprovalOpen(true);
    },
    onCopyUserPrompt: (text) => {
      void navigator.clipboard
        .writeText(text)
        .then(() => showToast(t('copied')))
        .catch(() => showToast(t('copyFailed')));
    },
    canUndo: false,
    busy: state === 'running',
  };

  const stateText =
    state === 'finished'
      ? `${t('racePillFinished')} 🏁`
      : state === 'running'
        ? t('racePillRunningShort')
        : state === 'stopped'
          ? t('racePillStopped')
          : t('racePillWaiting');
  const stateColor = state === 'running' ? 'var(--accent)' : state === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)';
  const meta = [cfg?.engine, cfg?.modelId, cfg?.effort].filter(Boolean).join(' · ');
  const roleLabel = shownRole ? t(MOBILE_ROLE_KEYS[shownRole]) : '';
  const firstLoad = fetchState === 'loading';
  const planDock = Boolean(approvalCard?.planReview || approvalCard?.planDocument);

  return (
    <>
      <Sheet open={!!role} onClose={onClose} dock cardClassName="h-[82vh] p-0">
        <div className="shrink-0 border-b" style={{ borderColor: 'color-mix(in srgb, var(--line) 55%, transparent)' }}>
          <div className="flex items-start justify-between gap-2 px-4 pt-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
                  state === 'running' ? 'ring-1.5 ring-accent/35 shadow-sm' : ''
                }`}
                style={{
                  border: '1px solid var(--line)',
                  background: state === 'running' ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-hover))' : 'var(--bg-hover)',
                }}
                aria-hidden
              >
                {cfg ? (
                  <EngineIcon engine={cfg.engine} size={15} />
                ) : (
                  <span className="text-[13px] font-semibold text-ink-soft">
                    {roleLabel.slice(-1)}
                  </span>
                )}
                {state === 'running' && (
                  <div className="pointer-events-none absolute -inset-1 flex items-center justify-center">
                    <svg width="40" height="40" viewBox="0 0 40 40" fill="none" className="overflow-visible">
                      {/* 淡淡的金色引力星轨 */}
                      <circle
                        cx="20"
                        cy="20"
                        r="17.5"
                        stroke="var(--accent)"
                        strokeWidth="0.8"
                        strokeDasharray="1.5 2.5"
                        opacity="0.35"
                      />
                      {/* 顺时针公转星芒群 */}
                      <g className="engine-orbit-ring" style={{ transformOrigin: '20px 20px' }}>
                        {/* 主星芒 (12点) */}
                        <path
                          className="brand-sparkle"
                          style={{ animationDelay: '0s' }}
                          d={starPath(20, 2.5, 3.4)}
                          fill="var(--brand-star, #cea54b)"
                        />
                        {/* 次星芒 (4点 120° 间距) */}
                        <path
                          className="brand-sparkle"
                          style={{ animationDelay: '-0.8s' }}
                          d={starPath(32.55, 27.25, 2.6)}
                          fill="var(--brand-star, #cea54b)"
                        />
                        {/* 伴星芒 (8点 240° 间距) */}
                        <path
                          className="brand-sparkle"
                          style={{ animationDelay: '-0.4s' }}
                          d={starPath(7.45, 27.25, 2.2)}
                          fill="var(--brand-star, #cea54b)"
                        />
                      </g>
                    </svg>
                  </div>
                )}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[14px] font-semibold text-ink">
                    {roleLabel} · {t('racePageLaneMessages')}
                  </span>
                </div>
                {meta && (
                  <div className="mt-0.5 truncate font-mono text-[10.5px] text-ink-faint">
                    {meta}
                  </div>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
              aria-label={t('close')}
            >
              <X size={15} />
            </button>
          </div>
          <div className="flex items-center gap-1.5 px-4 pb-2.5 pt-1.5 text-[10.5px]">
            {state !== 'running' && <span style={mobileMemberDotStyle(state)} />}
            <span style={{ color: stateColor, fontWeight: state === 'running' ? 500 : 400 }}>{stateText}</span>
            {(view?.inputTokens != null || view?.outputTokens != null) && (
              <span className="ml-auto shrink-0 font-mono tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                 {(view?.inputTokens ?? 0).toLocaleString()} ↑ · ↓ {(view?.outputTokens ?? 0).toLocaleString()}
              </span>
            )}
          </div>
        </div>

        <div className="relative min-h-0 flex-1">
          <div
            ref={bodyRef}
            onScroll={onBodyScroll}
            className="h-full overflow-y-auto overflow-x-hidden px-4 py-3"
          >
            {laneApprovals.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setApprovalId(laneApprovals[0]!.requestId);
                  setApprovalOpen(true);
                }}
                className="mb-2.5 flex w-full items-center gap-2 rounded-xl border px-3 py-2 text-left transition active:scale-[0.99]"
                style={{
                  borderColor: 'color-mix(in srgb, var(--warn) 35%, transparent)',
                  background: 'color-mix(in srgb, var(--warn) 10%, transparent)',
                }}
              >
                <CircleAlert size={14} className="shrink-0" style={{ color: 'var(--warn)' }} />
                <span className="min-w-0 flex-1">
                  <span className="block text-[12px] font-medium" style={{ color: 'var(--ink)' }}>
                    {t('approvalTitle')}
                  </span>
                  <span className="block truncate text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                    {laneApprovals[0]!.title}
                  </span>
                </span>
                <span className="shrink-0 text-[11px] font-medium" style={{ color: 'var(--warn)' }}>
                  {t('reviewApproval')} {'›'} 
                </span>
              </button>
            )}

            {messages.length > 0 ? (
              <div key={laneKey} className="view-enter space-y-2 text-[13px]" style={{ overflowWrap: 'anywhere' }}>
                {items.map((it) => {
                  const key = renderItemKey(it);
                  return (
                    <div key={key} data-msg-id={renderItemHeadId(it) ?? key}>
                      <RenderItemNode it={it} ctx={ctx} />
                    </div>
                  );
                })}
              </div>
            ) : fetchState === 'failed' ? (
              <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                <span>{t('raceLaneLoadFailed')}</span>
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="rounded-lg border px-3 py-1"
                  style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
                >
                  {t('raceRetry')}
                </button>
              </div>
            ) : firstLoad || state === 'running' ? (
              <div className="flex h-full min-h-40 flex-col items-center justify-center gap-3">
                <BrandHero size={firstLoad && state !== 'running' ? 44 : 48} />
                <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                  {firstLoad && state !== 'running' ? t('loading') : t('raceWaitingOutput')}
                </span>
              </div>
            ) : (
              <div className="flex h-full min-h-40 items-center justify-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
                {t('raceNoOutput')}
              </div>
            )}
          </div>
          <BackToBottom show={!atBottom && messages.length > 0} onClick={scrollToBottom} />
        </div>
      </Sheet>

      {/* 等待审批直通应答（嵌套 Sheet 盖在执行过程之上；应答成功后 approval.resolved
          推送把卡片移出列表，本层随之自动收起）。 */}
      <Sheet
        open={approvalOpen && !!approvalCard}
        onClose={() => setApprovalOpen(false)}
        dock={planDock}
        cardClassName={planDock ? 'h-[85vh] max-h-[88vh] flex flex-col p-0' : ''}
      >
        {approvalCard && (
          <ApprovalCard
            key={approvalCard.requestId}
            card={approvalCard}
            dock={planDock}
            onClose={() => setApprovalOpen(false)}
            onDone={() => undefined}
          />
        )}
      </Sheet>
    </>
  );
}
