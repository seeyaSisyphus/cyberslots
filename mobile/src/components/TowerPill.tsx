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
 * ## 与桌面的同构面 / 差异面
 *
 * **同构**（2026-10-09 收口）：展开区的**信息结构**与桌面 `TowerRail` 逐项对齐 ——
 * 「任务 / 成员 / 评审闸门」三个分组各有标题 + 计数胶囊，任务行带 `已完成/总数`
 * 进度与 blocker，成员行带存活/死亡标记与归属，收件箱与发现并列，底栏**单行**
 * 承载快照新鲜度（「最后同步 HH:MM」+ 可点的刷新按钮）与右对齐动作。
 * 判据/计数/文案映射仍全部来自 `@shared/towerRail`（契约 24），两端不各写一份。
 *
 * **动作能力也对齐**（2026-10-09 用户裁定「开关收尾手机也要」）：开塔 / 关塔 /
 * 收尾三个写动作手机端全部提供，**每个都过应用内二次确认**（触屏误触率高，
 * 而开塔会 `git checkout -b` 切走主检出）。汇报是只读语义，恒可用、不确认。
 *
 * **差异面（各有其因，非能力缺失）**：
 *  · **开塔不选 base**：主进程按「当前分支」解析（`assertTowerBaseSafe`：不给 base
 *    = 引擎用当前分支，安全），与官方 TUI `/tower on`、Web 🗼 同口径；桌面那份
 *    分支下拉留在桌面，手机端不引入第二个选择面。确认框把后果讲清。
 *  · 成员死亡的长解释（`towerRosterDiedHint` / `towerRosterStoppedHint`）桌面挂
 *    hover Tip，手机端改为**点按标签弹出**（触屏没有 hover，解释必须另有出口）。
 *  · 任务列表**不设上限**：展开区自身可滚动，长列表交给滚动而不是隐藏。
 *
 * 样式遵循 rails 行条范式（ShadowGitPill / ContextOverflowPill 同款）：20px 定宽
 * 居中图标槽 + gap-1.5，整行点按展开，左滑隐藏（SwipeRail）。
 */

import { useState, type ReactNode } from 'react';
import { ChevronRight, RefreshCw, X } from 'lucide-react';

import {
  buildTowerRailView,
  reviewGateClean,
  rosterUnexpectedDeath,
  towerDegradeKey,
  towerDegradeReason,
  towerMissionStatusKey,
  towerReviewMergeKey,
  towerReviewStatusKey,
  towerRosterKindKey,
  towerStatusEmoji,
  towerStatusSegments,
} from '@shared/towerRail';
import { stampLabel } from '@shared/dates';
import type { RemoteTowerInboxView, RemoteTowerSnapshot } from '../rpc/protocol';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { SwipeRail } from './SwipeRail';
import { ConfirmDialog } from './ConfirmDialog';
import { Sheet } from './Sheet';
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
  onTeardown,
  onRefresh,
  onLoadInbox,
}: {
  sessionId: string;
  tower: boolean | undefined;
  snapshot: RemoteTowerSnapshot | undefined;
  runningMembers?: number;
  separator?: boolean;
  /** 汇报动作（只读语义：让塔自报状态）。由宿主页注入 —— 保持本组件无副作用、
   *  不直接依赖 RPC 客户端（与 ShadowGitPill / ContextOverflowPill 同风格）。 */
  onReport?: () => void;
  /** 手动刷新塔看板（重读 `.tower/comms/state.json`）。由宿主注入 ——
   *  与 onReport / onLoadInbox 同风格，本组件不直接依赖 RPC 客户端。
   *  **必须在返回前把新快照落进 runtime**：主进程只在实质变化时推事件，
   *  无变化时没有事件到达，调用方不回写就「点了没反应」（年龄也不归零）。 */
  onRefresh?: () => Promise<void>;
  /** 收尾（让塔拆各任务检出目录）：与「汇报」同一条自然语言投递路径，由宿主注入。
   *  **开关塔不在这里** —— 行条只在塔**已开启**时渲染（`@shared/towerRail` 的
   *  可见性判定），开塔入口必须另有一处常驻可达面：手机端在 ＋ 菜单的 `TowerSwitch`
   *  （与桌面「开关在 Composer 工具条、行条只管汇报/收尾」同一分工）。 */
  onTeardown?: () => void;
  /** 读塔收件箱（`.tower/comms/inbox/*.md` 的只读投影）。由宿主注入 ——
   *  与 onReport / onTeardown 同风格，本组件不直接依赖 RPC 客户端。
   *  **只读**：实现方绝不写盘、绝不标已读（那只有引擎的 TowerInbox 工具能做）。 */
  onLoadInbox?: () => Promise<RemoteTowerInboxView>;
}): JSX.Element | null {
  const t = useT();
  const dismissed = useRemoteStore((s) => s.towerDismissed[sessionId]);
  const dismiss = useRemoteStore((s) => s.dismissTower);
  const [open, setOpen] = useState(false);
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  // 收尾二次确认开关 与 成员死亡解释目标。**必须在 early return 之前**
  // （hook 无条件顶层执行，hooks-guard 硬拦）。
  const [confirmTeardown, setConfirmTeardown] = useState(false);
  const [explain, setExplain] = useState<'died' | 'stopped' | null>(null);
  // 收件箱查看器：条数可点开（此前只有条数、没有读取入口 —— 那个数字是死路）。
  // **只读**：宿主注入的 loader 不推进引擎的已读水位线。
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inbox, setInbox] = useState<RemoteTowerInboxView | null>(null);
  // 手动刷新在途（按钮转圈）。**必须在任何 early return 之前**（hooks-guard 硬拦）。
  const [refreshing, setRefreshing] = useState(false);
  const showToast = useRemoteStore((s) => s.showToast);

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
  // 精确时间点（不是相对年龄）：相对时间没有主语，用户会读成「任务跑了 10 分钟」，
  // 且每秒变化会把整块看板拖着每秒重渲染。跨日自动补 `MM-DD`。
  const stamp = snapshot?.status === 'ok' ? stampLabel(snapshot.readAt) : null;
  // 塔忙（有成员在跑）→ 收尾禁用：与桌面同判据（投递式写操作会与塔正在做的事打架）。
  const towerBusy = view.runningMembers > 0;

  const handleDismiss = (): void => {
    if (dismissing) return;
    setDismissingSig(signature);
    setTimeout(() => {
      dismiss(sessionId, signature);
      setDismissingSig(null);
    }, 210);
  };

  /** 手动刷新（底栏按钮）：重读 state.json 并把新快照落进 runtime。
   *  失败必须出声 —— 静默失败会让用户以为「数据本来就没变」。 */
  const handleRefresh = (): void => {
    if (!onRefresh || refreshing) return;
    haptics.impact('light');
    setRefreshing(true);
    void onRefresh()
      .catch(() => showToast(t('failed')))
      .finally(() => setRefreshing(false));
  };

  return (
    <>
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
            <div className="px-3 pb-1.5 pl-[38px] text-[11px] leading-5">
              {/* 看板**限高滚动**（底栏刻意留在滚动区之外，恒可达）。
                  塔的看板是不设上限的列表（任务/成员/评审闸门都不截断，契约 346），
                  旧实现跟着内容无限长高 —— 行条贴在输入框上方，长高就是**一路顶到
                  屏幕顶端**（用户实拍报障），消息流被挤没。
                  限高取视口相对值：矮屏按比例收，大屏封顶 400px（与桌面
                  `max-h-[440px]` 同档）。用 `dvh` 而非 `vh` —— 浏览器工具栏
                  展开/收起时可视高度会变，`dvh` 跟随，`vh` 恒取「工具栏收起」
                  的大视口（矮态下算出来的上限会顶出屏幕）。
                  `.scroll-quiet`（触屏口径，契约 357 必选边）+ `.scrollbar-stable`
                  （槽位恒定，契约 96：内容在限高线上下抖动时宽度不跳）。 */}
              <div className="max-h-[min(46dvh,400px)] overflow-y-auto overscroll-contain scroll-quiet scrollbar-stable">
                {degrade ? (
                  <div>{t(towerDegradeKey(degrade))}</div>
                ) : !view.hasBoard ? (
                  <div>{t('towerRailNoBoard')}</div>
                ) : (
                  <div className="space-y-2">
                    {/* ---- 任务（分组标题 + 计数胶囊 + 逐任务进度）---- */}
                    {/* 任务列表**不设上限**：塔的 mission 表就是它的全貌，截断只会让
                        「我该做什么」看不全（2026-10-09 用户裁定「别自己给自己设限制」）。
                        展开区本身可滚动，长列表交给滚动而不是隐藏。 */}
                    <TowerSection title={t('towerSectionMissions')} n={counts.total}>
                      {snapshot?.missions.map((m) => {
                        const statusKey = towerMissionStatusKey(m.status);
                        const statusText = statusKey ? t(statusKey) : m.status;
                        return (
                        <div key={m.id}>
                          {/* ⚠ 基线对齐（**不是** `items-center`）：本行混了等宽（id/进度）
                              与无衬线（标题/状态）两种字体，ascent/descent 比例不同 ——
                              固定行高 + 居中只对齐**行盒**，基线仍差约 2px（桌面同型缺陷，
                              2026-10-09 用户实拍）。表情槽保留 `self-center` 做光学居中。 */}
                          <div className="flex items-baseline gap-1.5">
                            <span className="w-3.5 shrink-0 text-center">{towerStatusEmoji(m.status)}</span>
                            <span className="w-6 shrink-0 font-mono text-[10.5px]">{m.id}</span>
                            <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink)' }}>
                              {m.title}
                            </span>
                            {/* 任务进度：与桌面同口径 —— 只在真有任务清单时出，不编造 0/0。 */}
                            {m.tasksTotal > 0 && (
                              <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
                                {m.tasksDone}/{m.tasksTotal}
                              </span>
                            )}
                            <span className="w-[52px] shrink-0 truncate text-right text-[10.5px]">{statusText}</span>
                          </div>
                          {/* blocker 是**唯一需要人介入**的信号（塔自己解不开才会记它）：
                              只显「🔴 blocked」而不说卡在哪，看板就答不了「我该做什么」。 */}
                          {m.blocker && (
                            <div className="flex items-start gap-1.5 pl-[26px]">
                              <span className="shrink-0 text-[10.5px]" style={{ color: 'var(--warn)' }}>
                                {m.blockerCount > 1 ? t('towerBlockerMore', { n: m.blockerCount }) : t('towerBlocker')}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[10.5px]" style={{ color: 'var(--ink-soft)' }}>
                                {m.blocker}
                              </span>
                            </div>
                          )}
                        </div>
                        );
                      })}
                    </TowerSection>

                    {/* ---- 成员 ---- */}
                    {snapshot && snapshot.roster.length > 0 && (
                      <TowerSection title={t('towerSectionRoster')} n={snapshot.roster.length}>
                        {snapshot.roster.map((r) => {
                          const unexpected = rosterUnexpectedDeath(r);
                          const kindKey = towerRosterKindKey(r.kind);
                          const kindText = kindKey ? t(kindKey) : r.kind;
                          // 同任务行：等宽 + 无衬线混排走基线对齐。
                          return (
                            <div key={r.name} className="flex items-baseline gap-1.5">
                              <span className="w-3.5 shrink-0 text-center">
                                {r.died ? (r.stoppedByUser ? '🛑' : '💀') : '●'}
                              </span>
                              <span className="min-w-0 flex-1 truncate font-mono text-[11px]" style={{ color: 'var(--ink)' }}>
                                {r.name}
                              </span>
                              <span className="w-[46px] shrink-0 text-[10.5px]">{kindText}</span>
                              <span className="min-w-0 flex-1 truncate text-right text-[11px]">
                                {r.missionId ?? r.reviewTarget ?? '—'}
                              </span>
                              {/* 死亡性质：短标签 + **点按出解释**。桌面用 hover Tip，
                                  触屏没有 hover —— 解释必须另有出口，否则手机上只剩一个
                                  看不懂的词（契约 346：触屏动作必须常驻可达）。 */}
                              {unexpected && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    haptics.impact('light');
                                    setExplain('died');
                                  }}
                                  className="shrink-0 text-[10.5px] underline decoration-dotted underline-offset-2 active:opacity-60"
                                  style={{ color: 'var(--warn)' }}
                                >
                                  {t('towerRosterDied')}
                                </button>
                              )}
                              {r.stoppedByUser && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    haptics.impact('light');
                                    setExplain('stopped');
                                  }}
                                  className="shrink-0 text-[10.5px] underline decoration-dotted underline-offset-2 active:opacity-60"
                                  style={{ color: 'var(--ink-faint)' }}
                                >
                                  {t('towerRosterStopped')}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </TowerSection>
                    )}

                    {/* ---- 评审闸门 ---- */}
                    {snapshot && snapshot.reviewGate.length > 0 && (
                      <TowerSection title={t('towerSectionReview')} n={snapshot.reviewGate.length}>
                        {snapshot.reviewGate.map((g) => {
                          const statusKey = towerReviewStatusKey(g.status);
                          const statusText = statusKey ? t(statusKey) : g.status;
                          const mergeKey = towerReviewMergeKey(g.merge);
                          const mergeText = mergeKey ? t(mergeKey) : g.merge;
                          const gateSummary = `${statusText} · ${mergeText}`;
                          // 同任务行：等宽 + 无衬线混排走基线对齐。
                          return (
                            <div key={g.target} className="flex items-baseline gap-1.5">
                              <span className="w-3.5 shrink-0 text-center">{reviewGateClean(g.status) ? '✓' : '!'}</span>
                              <span className="min-w-0 flex-1 truncate font-mono text-[11px]" style={{ color: 'var(--ink)' }}>
                                {g.target}
                              </span>
                              <span className="shrink-0 font-mono text-[10.5px] tabular-nums">r{g.round}</span>
                              <span className="w-[78px] shrink-0 truncate text-right text-[11px]">
                                {gateSummary}
                              </span>
                            </div>
                          );
                        })}
                      </TowerSection>
                    )}

                    {/* ---- 收件箱 / 发现 ---- */}
                    {snapshot && (snapshot.inboxCount > 0 || snapshot.findingsCount > 0) && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px]">
                        {snapshot.inboxCount > 0 && (
                          // **「条消息」不是「条未读」**：塔自身的已读水位线在引擎侧不可得。
                          // 点开可读全文（只读，**不标已读**）。
                          onLoadInbox ? (
                            <button
                              type="button"
                              onClick={() => {
                                haptics.impact('light');
                                setInboxOpen(true);
                                setInbox(null);
                                void onLoadInbox()
                                  .then((v) => setInbox(v))
                                  .catch(() =>
                                    setInbox({ ok: false, reason: 'unreadable', messages: [], omitted: 0 }),
                                  );
                              }}
                              className="underline decoration-dotted underline-offset-2 active:opacity-60"
                            >
                              {t('towerInboxCount', { n: snapshot.inboxCount })}
                            </button>
                          ) : (
                            <span>{t('towerInboxCount', { n: snapshot.inboxCount })}</span>
                          )
                        )}
                        {snapshot.findingsCount > 0 && (
                          <span>{t('towerFindingsCount', { n: snapshot.findingsCount })}</span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 底栏**单行**：左「最后同步 + 刷新」，右「汇报 / 收尾」。
                  旧版是**三行**（新鲜度行 / 动作行 / 「塔在跑，暂不可收尾」独立提示行），
                  用户实拍报障「这两行很占空间」—— 手机纵向像素是最贵的资源，
                  而这两条信息一条是**面板属性**、一条是**按钮的禁用原因**，都不该
                  各占一整行。

                  · 文案用「最后同步」而不是「数据截至」：后者没有主语，用户会读成
                    「任务跑了 4s」「上个任务 4s 前结束」。
                  · 值是**精确时间点**（`stampLabel`：当日 `HH:MM`、跨日 `MM-DD HH:MM`）
                    而不是相对年龄 —— 相对时间仍然没有主语（「10m 30s 前」到底是
                    任务跑了多久还是数据多久没更新？），而且它每秒都变，会把整块
                    看板拖着每秒重渲染（契约 315 的每拍成本）。
                  · 「展开即刷新」删除 —— 用户已经在展开区里，那句话自相矛盾；改为
                    **可点的刷新按钮**（点了就地重读并让时间点前移）。
                  · 「塔在跑，暂不可收尾」不再常驻：顶栏摘要已经显示「N 在跑」，
                    重复说明纯属噪声。收尾按钮置灰但**仍可点**（`aria-disabled`
                    而非 `disabled`）—— 触屏没有 hover，点一下就 toast 出原因，
                    既省掉一行又保住了「为什么点不动」的出口（契约 346）。 */}
              <div
                className="mt-1.5 flex items-center gap-1 border-t pt-1.5 text-[10.5px]"
                style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}
              >
                {stamp !== null && <span className="shrink-0">{t('towerSnapshotAt', { time: stamp })}</span>}
                {onRefresh && (
                  <button
                    type="button"
                    aria-label={t('towerSnapshotRefresh')}
                    onClick={handleRefresh}
                    className="grid h-6 w-6 shrink-0 place-items-center rounded-full active:opacity-60"
                    style={{ color: 'var(--ink-faint)' }}
                  >
                    <RefreshCw size={11} className={refreshing ? 'animate-spin' : ''} />
                  </button>
                )}
                <span className="flex-1" />
                <button
                  type="button"
                  onClick={() => {
                    haptics.impact('light');
                    onReport?.();
                  }}
                  className="rounded-full px-2.5 py-1 text-[11.5px] font-medium active:opacity-60"
                  style={{ color: 'var(--ink-soft)' }}
                >
                  {t('towerRailReport')}
                </button>
                {onTeardown && (
                  <button
                    type="button"
                    aria-disabled={towerBusy}
                    onClick={() => {
                      haptics.impact('light');
                      // 塔忙：**不弹确认框**（弹了也没用，投递会与塔打架），
                      // 改为如实解释。禁用态仍可点，触屏才有关闭入口。
                      if (towerBusy) {
                        showToast(t('towerBusyHint'));
                        return;
                      }
                      setConfirmTeardown(true);
                    }}
                    className={`rounded-full px-2.5 py-1 text-[11.5px] font-medium active:opacity-60 ${towerBusy ? 'opacity-40' : ''}`}
                    style={{ color: 'var(--ink-soft)' }}
                  >
                    {t('towerTeardown')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      </SwipeRail>

      {/* 收尾二次确认：**应用内**弹层（契约 127 全面禁用原生 confirm/alert）；
          `portal` 到 body 顶层 —— 行条处在 rails 叠层与裁剪容器里，不 portal 会
          遮罩断层（契约 55）。开关塔的确认在 `TowerSwitch`（开关区），不在这里。 */}
      <ConfirmDialog
        open={confirmTeardown}
        portal
        danger
        title={t('towerTeardownConfirmTitle')}
        message={t('towerTeardownConfirmBody')}
        confirmLabel={t('towerTeardown')}
        onConfirm={() => {
          setConfirmTeardown(false);
          onTeardown?.();
        }}
        onClose={() => setConfirmTeardown(false)}
      />

      {/* 成员死亡解释：纯信息弹层 —— **不给 onConfirm**，于是只剩「关闭」一条出路
          （ConfirmDialog 的既定语义：没给确认动作就不渲染确认键）。 */}
      <ConfirmDialog
        open={explain !== null}
        portal
        title={explain === 'died' ? t('towerRosterDied') : t('towerRosterStopped')}
        message={explain === 'died' ? t('towerRosterDiedHint') : t('towerRosterStoppedHint')}
        cancelLabel={t('close')}
        onClose={() => setExplain(null)}
      />

      {/* 收件箱查看器（**只读**）：读 `.tower/comms/inbox/*.md` 的正文。
          在此之前只有条数、**没有任何读取入口**（2026-10-10 用户实问「收到消息我能
          查看吗？怎么查看？」）。用贴底通栏大抽屉（Sheet dock high）：这是**列表**，
          要能滚动读长正文（契约 42、66、91、234、357）。`portal` 到顶层（契约 55）。 */}
      <Sheet
        open={inboxOpen}
        onClose={() => setInboxOpen(false)}
        dock
        high
        portal
        cardClassName="flex flex-col"
      >
        {/* 顶部 Header：塔图标 + 标题 + 1:1 正圆关闭按钮（契约 234、契约 42、契约 91） */}
        <div
          className="flex shrink-0 items-center justify-between gap-2 px-4 py-3 select-none z-10 rounded-t-sheet"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <div className="flex items-center gap-2">
            <span className="shrink-0" style={{ color: 'var(--accent)' }}>
              <TowerGlyph size={14} />
            </span>
            <span className="text-[15px] font-semibold" style={{ color: 'var(--ink)' }}>
              {t('towerInboxTitle')}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setInboxOpen(false)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-95 active:bg-bg-hover active:text-ink"
            aria-label={t('close')}
          >
            <X size={16} />
          </button>
        </div>

        {/* 消息滚动列表（契约 357、66：min-h-0 flex-1 overflow-y-auto scroll-quiet） */}
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-4 pb-4 scroll-quiet">
          {inbox === null ? (
            <div className="py-8 text-center text-[12.5px]" style={{ color: 'var(--ink-faint)' }}>
              {t('towerInboxLoading')}
            </div>
          ) : !inbox.ok ? (
            <div className="py-8 text-center text-[12.5px] leading-5" style={{ color: 'var(--ink-faint)' }}>
              {t(inbox.reason === 'not-initialized' ? 'towerInboxNotInit' : 'towerInboxUnreadable')}
            </div>
          ) : inbox.messages.length === 0 ? (
            <div className="py-8 text-center text-[12.5px]" style={{ color: 'var(--ink-faint)' }}>
              {t('towerInboxEmpty')}
            </div>
          ) : (
            <>
              {inbox.messages.map((m) => (
                <div
                  key={m.file}
                  className="rounded-xl px-3 py-2.5"
                  style={{ background: 'var(--bg-panel)' }}
                >
                  <div
                    className="flex flex-wrap items-baseline gap-x-1.5 text-[11px]"
                    style={{ color: 'var(--ink-faint)' }}
                  >
                    <span className="font-mono" style={{ color: 'var(--ink-soft)' }}>
                      {m.from}
                    </span>
                    <span>→</span>
                    <span className="font-mono" style={{ color: 'var(--ink-soft)' }}>
                      {m.to}
                    </span>
                    <span className="flex-1" />
                    <span className="tabular-nums">{fmtInboxTime(m.sentAt)}</span>
                  </div>
                  <div className="mt-1 text-[13px] font-medium leading-5" style={{ color: 'var(--ink)' }}>
                    {m.subject}
                  </div>
                  {m.body && (
                    <pre
                      className="mt-1.5 whitespace-pre-wrap break-words font-sans text-[12px] leading-5"
                      style={{ color: 'var(--ink-soft)' }}
                    >
                      {m.body}
                    </pre>
                  )}
                </div>
              ))}
              {/* 截断**如实标注**（契约 345）：绝不静默少给几条。 */}
              {inbox.omitted > 0 && (
                <div className="pt-1 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
                  {t('towerInboxOmitted', { n: inbox.omitted })}
                </div>
              )}
            </>
          )}
        </div>
      </Sheet>
    </>
  );
}

/** 收件箱消息时间：今天只出 `HH:mm`，跨天补 `MM-DD`；解析失败原样透出
 *  （**不编造时间**）。 */
function fmtInboxTime(iso: string): string {
  const ts = Date.parse(iso);
  // 非法时间戳原样回显（如实标注，不编造一个「现在」）。
  return Number.isFinite(ts) ? stampLabel(ts) : iso || '—';
}

/** 分组标题行 + 计数胶囊（与桌面 `TowerSection` 同构的排版手法）。
 *  ⚠ 标题行用 `items-center`（不是 `items-baseline`）—— 与桌面同因：baseline 会让
 *  含定宽槽的行文字下沉。 */
function TowerSection({
  title,
  n,
  children,
}: {
  title: string;
  n: number;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-1.5 py-0.5 text-[11px] font-semibold" style={{ color: 'var(--ink-soft)' }}>
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span
          className="shrink-0 rounded-full px-1.5 font-mono text-[10px] tabular-nums"
          style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}
        >
          {n}
        </span>
      </div>
      {children}
    </div>
  );
}

/** 塔图标字形：与桌面 `TowerGlyph` 同一份几何（12 单位网格），
 *  手机端内联一份以免跨端 import 桌面组件（两端组件树不共享）。
 *  **导出**给 `TowerSwitch` 复用 —— 与桌面「Composer 的 TowerToggle 与 TowerRail
 *  共用同一字形」同因：两处各画一版必然视觉漂移。 */
export function TowerGlyph({ size = 12 }: { size?: number }): JSX.Element {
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
