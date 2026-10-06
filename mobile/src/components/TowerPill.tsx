/**
 * TowerPill — 输入框上方 rails 行条：kimi 塔（Tower）模式开启时浮现。
 *
 * ## 为什么是行条而不是消息
 *
 * 塔的工作循环是**回合碎片化**的（规划在回合 1、监督在回合 2、合并在回合 N），
 * 落成消息流聚合卡会被回合折叠卷走、且后续回合的 Tower* 卡落在流的两端。
 * 详见 `@shared/towerRail` 的模块头注释（双端共用同一份判定与签名）。
 *
 * ## 数据源
 *
 * `runtime.tower`（开关，tower.update 事件喂值）+ `runtime.towerSnapshot`
 * （只读快照，事件喂值 + 冷启动回落主进程缓存），与桌面 TowerRail 同源同语义。
 * 可见性/签名/计数/降级文案的唯一真源在 `@shared/towerRail`（契约 24）。
 *
 * ## 手机端与桌面的能力差异（有意为之）
 *
 * 手机端**只读展示**：不提供开关与「收尾」（塔是工作区级单例，开关属于桌面那种
 * 长驻操作；手机上误触开塔会切走用户主检出的基准分支语义）。「汇报」是只读语义
 * （让塔自报状态），故保留。
 *
 * 样式遵循 rails 行条范式（ShadowGitPill / ContextOverflowPill 同款）：20px 定宽
 * 居中图标槽 + gap-1.5，整行点按展开，左滑隐藏（SwipeRail）。
 */

import { useState } from 'react';
import { ChevronRight } from 'lucide-react';

import {
  buildTowerRailView,
  towerDegradeKey,
  towerDegradeReason,
  towerStatusEmoji,
  towerStatusSegments,
} from '@shared/towerRail';
import type { RemoteTowerSnapshot } from '../rpc/protocol';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { SwipeRail } from './SwipeRail';
import { haptics } from '../services/haptics';

/** 行条可见性（SessionPage 参与 rails 容器空壳守卫）：塔开着且未被关闭。
 *  **关闭态折进这里** —— 只看 `tower` 会让 SessionPage 在「本 pill 为唯一可见
 *  行条 + 已关闭」时留下一道零子节点的带边框空壳（桌面同型教训）。
 *  签名与视图**同源**（`view.signature`），不在组件里再算一遍。 */
export function useTowerPillView(
  sessionId: string,
  tower: boolean | undefined,
  snapshot: RemoteTowerSnapshot | undefined,
  runningMembers = 0,
): ReturnType<typeof buildTowerRailView> {
  const dismissed = useRemoteStore((s) => s.towerDismissed[sessionId]);
  const view = buildTowerRailView({ active: tower === true, snapshot, runningMembers });
  if (!view) return null;
  if (dismissed === view.signature) return null;
  return view;
}

export function TowerPill({
  sessionId,
  tower,
  snapshot,
  runningMembers = 0,
  separator = false,
  onReport,
}: {
  sessionId: string;
  tower: boolean | undefined;
  snapshot: RemoteTowerSnapshot | undefined;
  runningMembers?: number;
  separator?: boolean;
  /** 汇报动作（只读语义：让塔自报状态）。由宿主页注入 —— 保持本组件无副作用、
   *  不直接依赖 RPC 客户端（与 ShadowGitPill / ContextOverflowPill 同风格）。 */
  onReport?: () => void;
}): JSX.Element | null {
  const t = useT();
  const dismissed = useRemoteStore((s) => s.towerDismissed[sessionId]);
  const dismiss = useRemoteStore((s) => s.dismissTower);
  const [open, setOpen] = useState(false);
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);

  const active = tower === true;
  const view = buildTowerRailView({ active, snapshot, runningMembers });
  if (!view) return null;

  // 签名与视图同源（view.signature）；不在组件里再算一遍，避免判据分叉。
  const signature = view.signature;
  // 离场态派生自「正在关闭的签名」：塔真推进（签名变）时离场态自动失效，
  // 行条带新内容原地弹出（与 ShadowGitPill / ContextOverflowPill 同手法）。
  const dismissing = dismissingSig !== null && dismissingSig === signature;
  if (dismissed === signature) return null;

  const degrade = towerDegradeReason(snapshot);
  const counts = view.counts;
  const segments = towerStatusSegments(counts);

  const handleDismiss = (): void => {
    if (dismissing) return;
    setDismissingSig(signature);
    setTimeout(() => {
      dismiss(sessionId, signature);
      setDismissingSig(null);
    }, 210);
  };

  return (
    <SwipeRail
      onDismiss={handleDismiss}
      onUndoDismiss={() => {
        dismiss(sessionId, '');
        setDismissingSig(null);
      }}
      dismissToastText={t('towerDismissToast')}
      dismissing={dismissing}
      separator={separator}
    >
      <div className="flex flex-col" style={{ color: 'var(--ink-faint)' }}>
        <div className="flex items-center px-3 py-1 text-[11.5px]">
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              setOpen((v) => !v);
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left active:opacity-70 transition"
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center" style={{ color: 'var(--accent)' }}>
              <TowerGlyph size={12} />
            </span>
            <span className="shrink-0 font-medium leading-[20px]" style={{ color: 'var(--ink)' }}>
              {t('towerRailTitle')}
            </span>
            {snapshot?.base && (
              <span
                className="shrink-0 truncate rounded-md px-1.5 font-mono text-[10.5px] leading-[16px]"
                style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
              >
                {snapshot.base}
              </span>
            )}
            <span className="min-w-0 flex-1 truncate leading-[20px]">
              {/* 与桌面同口径：任务计数分段 + **在跑数**。
                  在跑数是实时的（tower.members 事件），必须显示 —— 否则「塔在跑着
                  worker 而手机说『尚无任务』」与桌面同一时刻互相矛盾（那是向用户撒谎）。
                  空闲文案只在**真的既无任务又无在跑**时才用。 */}
              {counts.total > 0 ? (
                <>
                  {t('towerRailMissions', { n: counts.total })}
                  {segments.length > 0 && ` · ${segments.map((s) => `${towerStatusEmoji(s.status)}${String(s.n)}`).join(' ')}`}
                  {runningMembers > 0 && ` · ${t('towerRailRunning', { n: runningMembers })}`}
                </>
              ) : runningMembers > 0 ? (
                t('towerRailRunning', { n: runningMembers })
              ) : (
                t('towerRailIdle')
              )}
            </span>
            <span className="flex h-5 w-5 shrink-0 items-center justify-center">
              <ChevronRight size={12} className={`transition-transform ${open ? 'rotate-90' : ''}`} />
            </span>
          </button>
        </div>
        <div className={`collapsible ${open ? 'open' : ''}`}>
          <div>
            <div className="space-y-0.5 px-3 pb-1.5 pl-[38px] text-[11px] leading-5">
              {degrade ? (
                <div>{t(towerDegradeKey(degrade))}</div>
              ) : !view.hasBoard ? (
                <div>{t('towerRailNoBoard')}</div>
              ) : (
                <>
                  {snapshot?.missions.slice(0, 12).map((m) => (
                    <div key={m.id} className="flex items-center gap-1.5">
                      <span className="w-3.5 shrink-0 text-center">{towerStatusEmoji(m.status)}</span>
                      <span className="w-6 shrink-0 font-mono text-[10.5px]">{m.id}</span>
                      <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink)' }}>
                        {m.title}
                      </span>
                      <span className="shrink-0 text-[10.5px]">{m.status}</span>
                    </div>
                  ))}                  {(snapshot?.missions.length ?? 0) > 12 && (
                    <div className="text-[10.5px]">{t('towerMoreMissions', { n: (snapshot?.missions.length ?? 0) - 12 })}</div>
                  )}
                  {(snapshot?.inboxCount ?? 0) > 0 && (
                    // **「条消息」不是「条未读」**：塔自身的已读水位线在引擎侧不可得。
                    <div className="pt-0.5 text-[10.5px]">{t('towerInboxCount', { n: snapshot?.inboxCount ?? 0 })}</div>
                  )}
                  {/* 动作出口：「汇报」是只读语义（让塔自报状态），手机上保留 ——
                      与桌面同一自然语言投递路径（塔没有 REST 面，官方 TUI/Web 也是这么做的）。
                      开塔/关塔/收尾属工作区级长驻操作，留在桌面（见模块头注释）。 */}
                  <button
                    type="button"
                    onClick={() => {
                      haptics.impact('light');
                      onReport?.();
                    }}
                    className="mt-0.5 rounded-full px-2 py-0.5 text-[11px] font-medium active:opacity-60"
                    style={{ color: 'var(--accent)', border: '1px solid var(--line)' }}
                  >
                    {t('towerRailReport')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </SwipeRail>
  );
}

/** 塔图标字形：与桌面 `TowerGlyph` 同一份几何（12 单位网格），
 *  手机端内联一份以免跨端 import 桌面组件（两端组件树不共享）。 */
function TowerGlyph({ size = 12 }: { size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden>
      <path
        d="M2.6 10.4 4.9 4.2M9.4 10.4 7.1 4.2M6 10.4V4.4"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
      <path d="M3.9 7.4h4.2" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
      <path d="M4.5 2.9a2.1 2.1 0 0 1 3 0" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
      <path
        d="M3.3 1.7a3.9 3.9 0 0 1 5.4 0"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinecap="round"
        opacity="0.55"
      />
    </svg>
  );
}

export default TowerPill;
