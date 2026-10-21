/**
 * TowerRail — 「塔（Tower）」行条（输入框上方 rails 区，与「N 个文件变更」
 * 「影子 git 判拒」同区同范式）。
 *
 * ## 为什么它是行条而不是对话流消息
 *
 * 塔的工作循环是**回合碎片化**的：`TowerInit`/`TowerPlan`/`TowerSpawn` 在回合 1，
 * `TowerInbox`/`TowerStatus` 在回合 2（worker 完成通知唤醒），`TowerMerge` 在回合 N。
 * 若做成消息流里的一张聚合卡（WorkflowCard 式），回合 1 一结束就被 `foldFinishedTurns`
 * 折进 `Worked for`，而后续回合的 Tower* 卡落在消息流两端 —— 用户滚到哪儿都看不全。
 * 故它住在**会话级常驻位**，随塔的开关状态存续。
 *
 * ## 数据是双速的，UI 必须如实标注
 *
 * · **实时层**（永远准）：塔开关、在跑成员数 —— 协议事件驱动。
 * · **快照层**（只在塔动作时变）：base / mission 表 / roster / 评审闸门 —— 只读
 *   `.tower/comms/state.json`。展开区底部标注「最后同步 HH:MM」（精确时间点），
 *   **绝不把快照当实时**（那正是本仓库反复踩过的「假实时」坑）。
 *
 * ## 可见性与关闭记忆
 *
 * 判定与签名唯一真源在 `@shared/towerRail`（双端共用，契约 24）。
 * **关闭态折进 `useTowerRailState`** —— 只看原始状态会让 TopRails 在「本行条为
 * 唯一可见行条 + 已关闭」时留下一道零子节点的带边框空壳（2026-09-30 审核实测）。
 */

import { useEffect, useState } from 'react';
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
  type TowerRailView,
} from '@shared/towerRail';
import { stampLabel } from '@shared/dates';
import type { TowerInboxView } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
/** 塔图标：与 Composer 的 TowerToggle 共用同一字形（`TowerGlyph`），
 *  避免两处画两个版本导致视觉漂移。 */
import TowerGlyph from './TowerGlyph';
import { CollapsibleGroup } from './CollapsibleGroup';
import DialogFrame from './DialogFrame';
import { Tip } from './Tip';

/** 行条可见性（由 TopRails 调用，参与容器空壳守卫）。
 *  **必须把关闭态折进这里**：行条自身在关闭态返回 null，若守卫只看 `tower`，
 *  TopRails 会在塔为唯一可见行条时留下一道零子节点的带边框空壳。
 *  与手机端 `useTowerPillView` 同口径。 */
export function useTowerRailState(sessionId: string): TowerRailView | null {
  const active = useChatStore((s) => s.ui[sessionId]?.tower === true);
  const snapshot = useChatStore((s) => s.ui[sessionId]?.towerSnapshot);
  const running = useChatStore((s) => s.ui[sessionId]?.towerRunning ?? 0);
  const dismissed = useChatStore((s) => s.dismissedTower[sessionId]);
  const view = buildTowerRailView({ active, snapshot, runningMembers: running });
  if (!view) return null;
  if (dismissed === view.signature) return null;
  return view;
}

export default function TowerRail({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const view = useTowerRailState(sessionId);
  const snapshot = useChatStore((s) => s.ui[sessionId]?.towerSnapshot);
  const dismiss = useChatStore((s) => s.dismissTower);
  const refreshTower = useChatStore((s) => s.refreshTower);
  const sendPromptTo = useChatStore((s) => s.sendPromptTo);
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
  // 塔忙（有成员在跑 / 会话回合在跑）→ 写操作禁用。
  // 新语义下投递 = steer 进当前回合（会与塔正在做的事打架），故忙时不投写指令。
  //
  // ⚠ 两个读数**必须各自独立订阅**，严禁写成 `useChatStore(A) || useChatStore(B)`：
  // `||` 短路求值会在 A 为真时**跳过 B 的 hook 调用**，前后两次渲染的 hook 数量不等
  // → React #311（Rendered fewer hooks than expected）→ 行条被错误边界隔离成
  // 「界面渲染出错」。2026-10-07 实测事故：点「汇报」→ 会话转 `running` → 第一个订阅
  // 由假变真 → 第二个被短路 → 输入框上方整条 rails 当场变报错卡。
  // 判据合并必须放在两个 hook **之后**（静态守卫 `scripts/hooks-guard.mjs` 规则 3 硬拦）。
  const sessionBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const membersRunning = useChatStore((s) => s.ui[sessionId]?.towerRunning ?? 0);
  const towerBusy = sessionBusy || membersRunning > 0;
  // 手动刷新在途（按钮转圈）。**必须顶层无条件执行**（hooks-guard 硬拦）。
  const [refreshing, setRefreshing] = useState(false);
  // 收件箱查看器：条数可点开（在此之前只有条数、没有任何读取入口 —— 那个数字是死路）。
  // **只读**：不推进引擎的已读水位线（见 shared/types 的 TowerInboxMessage 红线）。
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inbox, setInbox] = useState<TowerInboxView | null>(null);
  // 展开时强制重拉一次快照（用户主动看 = 要最新）。
  useEffect(() => {
    if (open) void refreshTower(sessionId);
  }, [open, sessionId, refreshTower]);

  if (!view) return null;
  // 签名与视图**同源**（view.signature 由 buildTowerRailView 内算出）——
  // 不再自己调一次 towerRailSignature，避免两处判据分叉。
  const signature = view.signature;
  const degrade = towerDegradeReason(snapshot);
  // 精确时间点（不是相对年龄）：相对时间没有主语，用户会读成「任务跑了 10 分钟」，
  // 且每秒变化会把整块看板拖着每秒重渲染。跨日自动补 `MM-DD`。
  const stamp = snapshot?.status === 'ok' ? stampLabel(snapshot.readAt) : null;
  const counts = view.counts;
  const segments = towerStatusSegments(counts);

  /** 手动刷新（底栏按钮）：重读 `.tower/comms/state.json` 并把新快照落 store。
   *  **用户主动点 = 要最新**，故即使内容无实质变化也要把 `readAt` 归零 ——
   *  `refreshTower` 用 IPC 返回值就地回写（主进程只在实质变化时推事件），
   *  否则按钮点了毫无反馈、时间点也不前移（「点了没反应」正是本仓库反复收口的坑）。 */
  const manualRefresh = (): void => {
    if (refreshing) return;
    setRefreshing(true);
    void refreshTower(sessionId).finally(() => setRefreshing(false));
  };

  /** 打开收件箱查看器（**只读**）。失败也把弹层打开并如实说明原因 ——
   *  静默不弹会让用户以为「点了没反应」。 */
  const openInbox = (): void => {
    setInboxOpen(true);
    setInbox(null);
    void window.cyberslots
      .sessionTowerInbox(sessionId)
      .then((v) => setInbox(v))
      .catch(() => setInbox({ ok: false, reason: 'unreadable', messages: [], omitted: 0 }));
  };

  /** 投递塔的官方提示词（与 kimi TUI/Web 的 `/tower status` 同款自然语言投递）：
   *  塔的 mission 数据没有 REST 面，官方两个客户端都是「让 agent 自己去调 TowerStatus」，
   *  故本程序沿用同一路径 —— 不自己发明塔的 API。 */
  const report = (): void => {
    if (archived) return;
    void sendPromptTo(sessionId, 'Report the current tower status: call TowerStatus and give a compact summary.');
  };

  /** 收尾（TowerTeardown）：同样走自然语言投递 —— 官方 `/tower teardown` 就是这么做的。
   *  引擎的 TowerTeardown 会保护在跑 agent 的 worktree（force 也不可覆盖）、
   *  保留分支与 `.tower/comms/`，故不是破坏性操作。 */
  const teardown = (): void => {
    if (archived || towerBusy) return;
    void sendPromptTo(
      sessionId,
      'Tear down the tower: call TowerTeardown and report what it did. It refuses to destroy dirty worktrees unless forced.',
    );
  };

  return (
    <div className="group border-b border-line bg-bg-panel">
      {/* pr-8 (32px) 为右侧 X 关闭按钮预留绝对定位槽位（与 PlanWidget / ChangesBar 等
          各类行条右侧对齐贯通，勿改）。 */}
      <div className="relative flex items-center gap-2 py-1.5 pl-3 pr-8 text-[12px]">
        <button
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight
            size={12}
            className={`shrink-0 self-center text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`}
          />
          <span className="shrink-0 self-center text-accent">
            <TowerGlyph size={12} />
          </span>
          <span className="shrink-0 font-medium leading-[19px] text-ink">{t('towerRailTitle')}</span>
          {snapshot?.base && (
            <span className="shrink-0 self-center rounded-md border border-line bg-bg-input px-1.5 font-mono text-[10.5px] leading-[16px] text-ink-soft">
              {snapshot.base}
            </span>
          )}
          {/* 摘要：任务计数分段 + 在跑数。**只显示真实的**：没有快照就只显示在跑数，
              绝不为「看起来完整」而编造 mission 计数。 */}
          <span className="min-w-0 flex-1 truncate leading-[19px] text-ink-faint">
            {counts.total > 0 && (
              <>
                {t('towerRailMissions', { n: counts.total })}
                {segments.length > 0 && ' · '}
                {segments.map((s) => `${towerStatusEmoji(s.status)}${String(s.n)}`).join(' ')}
                {view.runningMembers > 0 && ' · '}
              </>
            )}
            {view.runningMembers > 0 && (
              <span className="text-accent">{t('towerRailRunning', { n: view.runningMembers })}</span>
            )}
            {counts.total === 0 && view.runningMembers === 0 && t('towerRailIdle')}
          </span>
        </button>
        <Tip content={t('towerRailDismissHint')}>
          <button
            onClick={() => dismiss(sessionId, signature)}
            aria-label={t('towerRailDismissHint')}
            className="absolute right-1 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
          >
            <X size={12} />
          </button>
        </Tip>
      </div>

      <CollapsibleGroup expanded={open}>
        <div className="border-t border-line/60 px-3 pb-2.5 pt-2">
          {degrade ? (
            <div className="py-1 text-[11.5px] leading-5 text-ink-faint">{t(towerDegradeKey(degrade))}</div>
          ) : !view.hasBoard ? (
            <div className="py-1 text-[11.5px] leading-5 text-ink-faint">{t('towerRailNoBoard')}</div>
          ) : (
            <div className="-mr-3 max-h-[440px] space-y-3 overflow-y-auto overscroll-contain pr-3 scroll-quiet">
              {/* -mr-3 + pr-3 把滚动条推到卡片右边缘，同时给任务状态/成员归属等右对齐文字留出 12px 安全间距，
                  杜绝内容与滚动条贴合挨上；契约 357：内嵌滚动容器必须选边 .scroll-quiet。 */}
              {/* ---- 任务 ---- */}
              <TowerSection title={t('towerSectionMissions')} n={counts.total}>
                {snapshot?.missions.map((m) => {
                  const statusKey = towerMissionStatusKey(m.status);
                  const statusText = statusKey ? t(statusKey) : m.status;
                  return (
                    <div key={m.id}>
                    {/* ⚠ 行内对齐用 `items-baseline`（**不是** `items-center`）：本行混了
                        等宽（id / 进度）与无衬线（标题 / 状态）两种字体，二者 ascent/descent
                        比例不同 —— 固定 `leading-[18px]` + `items-center` 只把**行盒**居中，
                        基线仍差约 2px（2026-10-09 用户实拍：「M1、0/6 没和其他的水平对齐」）。
                        基线对齐后四列文字落在同一条水平线上。表情槽保留 `self-center`：
                        表情无基线语义，不参与基线对齐，仍需光学居中。 */}
                    <div className="flex items-baseline gap-2 py-0.5">
                      <span className="flex w-3.5 shrink-0 justify-center self-center text-[11px]">
                        {towerStatusEmoji(m.status)}
                      </span>
                      <span className="w-7 shrink-0 font-mono text-[10.5px] leading-[18px] text-ink-faint">{m.id}</span>
                      {/* 长标题截断必须有 Tip 兜住（Tooltip 契约：截断文本不得无可达全文）。 */}
                      <Tip content={m.title} onlyOverflow>
                        <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[18px] text-ink">
                          {m.title}
                        </span>
                      </Tip>
                      {m.tasksTotal > 0 && (
                        <span className="shrink-0 font-mono text-[10.5px] leading-[18px] tabular-nums text-ink-faint">
                          {m.tasksDone}/{m.tasksTotal}
                        </span>
                      )}
                      <span className="w-[74px] shrink-0 truncate text-right text-[11px] leading-[18px] text-ink-faint">
                        {statusText}
                      </span>
                    </div>
                    {/* blocker 是**唯一需要人介入**的信号（塔自己解不开才会记它），
                        必须显示 —— 只显「🔴 blocked」而不说卡在哪，看板就答不了
                        「我该做什么」。多条时按 blockerCount 标 +N。 */}
                    {m.blocker && (
                      <div className="flex items-start gap-2 pb-0.5 pl-[22px]">
                        <span className="shrink-0 text-[10.5px] leading-[16px] text-warn">
                          {m.blockerCount > 1 ? t('towerBlockerMore', { n: m.blockerCount }) : t('towerBlocker')}
                        </span>
                        <Tip content={m.blocker} onlyOverflow>
                          <span className="min-w-0 flex-1 truncate text-[10.5px] leading-[16px] text-ink-soft">
                            {m.blocker}
                          </span>
                        </Tip>
                      </div>
                    )}
                  </div>
                  );
                })}
              </TowerSection>
              {/* ---- 成员 ---- */}
              {view.snapshot && view.snapshot.roster.length > 0 && (
                <TowerSection title={t('towerSectionRoster')} n={view.snapshot.roster.length}>
                  {view.snapshot.roster.map((r) => {
                    const unexpected = rosterUnexpectedDeath(r);
                    const kindKey = towerRosterKindKey(r.kind);
                    const kindText = kindKey ? t(kindKey) : r.kind;
                    // 同任务行：等宽 + 无衬线混排必须走基线对齐（见上方长注释）。
                    return (
                      <div key={r.name} className="flex items-baseline gap-2 py-0.5">
                        <span className="flex w-3.5 shrink-0 justify-center self-center text-[11px]">
                          {r.died ? (r.stoppedByUser ? '🛑' : '💀') : '●'}
                        </span>
                        <Tip content={r.name} onlyOverflow>
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-[18px] text-ink">
                            {r.name}
                          </span>
                        </Tip>
                        <span className="w-[54px] shrink-0 text-[10.5px] leading-[18px] text-ink-faint">{kindText}</span>
                        <Tip content={r.missionId ?? r.reviewTarget ?? '—'} onlyOverflow>
                          <span className="min-w-0 flex-1 truncate text-right text-[11px] leading-[18px] text-ink-faint">
                            {r.missionId ?? r.reviewTarget ?? '—'}
                          </span>
                        </Tip>
                        {unexpected && (
                          <Tip content={t('towerRosterDiedHint')}>
                            <span className="shrink-0 cursor-help text-[10.5px] leading-[18px] text-warn">
                              {t('towerRosterDied')}
                            </span>
                          </Tip>
                        )}
                        {r.stoppedByUser && (
                          <Tip content={t('towerRosterStoppedHint')}>
                            <span className="shrink-0 cursor-help text-[10.5px] leading-[18px] text-ink-faint">
                              {t('towerRosterStopped')}
                            </span>
                          </Tip>
                        )}
                      </div>
                    );
                  })}
                </TowerSection>
              )}

              {/* ---- 评审闸门 ---- */}
              {view.snapshot && view.snapshot.reviewGate.length > 0 && (
                <TowerSection title={t('towerSectionReview')} n={view.snapshot.reviewGate.length}>
                  {view.snapshot.reviewGate.map((g) => {
                    const statusKey = towerReviewStatusKey(g.status);
                    const statusText = statusKey ? t(statusKey) : g.status;
                    const mergeKey = towerReviewMergeKey(g.merge);
                    const mergeText = mergeKey ? t(mergeKey) : g.merge;
                    const gateSummary = `${statusText} · ${mergeText}`;
                    // 同任务行：等宽 + 无衬线混排必须走基线对齐（见上方长注释）。
                    return (
                      <div key={g.target} className="flex items-baseline gap-2 py-0.5">
                        <span className="flex w-3.5 shrink-0 justify-center self-center text-[11px]">
                          {reviewGateClean(g.status) ? '✓' : '!'}
                        </span>
                        <Tip content={g.target} onlyOverflow>
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-[18px] text-ink">
                            {g.target}
                          </span>
                        </Tip>
                        <span className="shrink-0 font-mono text-[10.5px] leading-[18px] tabular-nums text-ink-faint">
                          r{g.round}
                        </span>
                        <Tip content={gateSummary} onlyOverflow>
                          <span className="w-[92px] shrink-0 truncate text-right text-[11px] leading-[18px] text-ink-faint">
                            {gateSummary}
                          </span>
                        </Tip>
                      </div>
                    );
                  })}
                </TowerSection>
              )}
              {/* ---- 收件箱 / 发现 ---- */}
              {view.snapshot && (view.snapshot.inboxCount > 0 || view.snapshot.findingsCount > 0) && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line/60 pt-1.5 text-[11px] leading-[18px] text-ink-faint">
                  {view.snapshot.inboxCount > 0 && (
                    // **「条消息」不是「条未读」**：塔自身的已读水位线在引擎侧不可得
                    //（caller 名 tower 不在 roster，markInboxRead 静默返回），
                    // 写「未读」就是造假。
                    <Tip content={t('towerInboxOpenHint')}>
                      <button
                        onClick={openInbox}
                        className="rounded underline decoration-dotted underline-offset-2 transition hover:text-ink"
                      >
                        {t('towerInboxCount', { n: view.snapshot.inboxCount })}
                      </button>
                    </Tip>
                  )}
                  {view.snapshot.findingsCount > 0 && (
                    <span>{t('towerFindingsCount', { n: view.snapshot.findingsCount })}</span>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 底栏**单行**：左「最后同步 + 刷新」，右「塔在跑提示 + 汇报 / 收尾」。
              旧版是两行（新鲜度行 + 动作行），各带一条分割线，纵向吃掉 ~34px ——
              用户实拍报障「这两行很占空间」。合并后只留一条顶部分割线。

              文案用「最后同步」而不是「数据截至」：后者没有主语，用户会读成
              「任务跑了 4s」「上个任务 4s 前结束」。带上动词即刻无歧义。
              值是**精确时间点**（`stampLabel`：当日 `HH:MM`、跨日 `MM-DD HH:MM`）
              而非相对年龄 —— 相对时间仍无主语（「10m 30s 前」是任务跑了多久还是
              数据多久没更新？），且每秒都变会把整块看板拖着每秒重渲染。

              「展开即刷新」已删除 —— 用户已经在展开区里，那句话既自相矛盾
              （展开才刷新，可你已经展开了），又把真正的出口藏了起来。改为
              **可点的刷新按钮**：点了就地重读并让时间点前移。 */}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line/60 pt-1.5 text-[10.5px] leading-[16px] text-ink-faint">
            {stamp !== null && <span className="shrink-0">{t('towerSnapshotAt', { time: stamp })}</span>}
            <Tip content={t('towerSnapshotRefresh')}>
              <button
                onClick={manualRefresh}
                aria-label={t('towerSnapshotRefresh')}
                className="grid h-5 w-5 shrink-0 place-items-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <RefreshCw size={11} className={refreshing ? 'animate-spin' : ''} />
              </button>
            </Tip>
            <span className="flex-1" />
            {towerBusy && (
              <span className="flex items-center gap-1">
                <BrandSpinner size={11} color="var(--ink-faint)" />
                {t('towerBusyHint')}
              </span>
            )}
            <button
              onClick={report}
              disabled={archived}
              className="rounded-full px-2.5 py-1 text-[11.5px] font-medium leading-[18px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
            >
              {t('towerRailReport')}
            </button>
            <Tip content={towerBusy ? t('towerTeardownBusy') : t('towerTeardownHint')}>
              <button
                onClick={teardown}
                disabled={archived || towerBusy}
                className="rounded-full border border-line px-2.5 py-1 text-[11.5px] font-medium leading-[18px] text-ink-soft transition hover:border-accent hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('towerTeardown')}
              </button>
            </Tip>
          </div>
        </div>
      </CollapsibleGroup>

      {/* 收件箱查看器（**只读**）：读 `.tower/comms/inbox/*.md` 的正文。
          在此之前 UI 只显示条数、**没有任何读取入口** —— 那个数字是死路
          （2026-10-10 用户实问「收到消息我能查看吗？怎么查看？」）。
          只读是硬边界：不写盘、**不推进引擎的已读水位线**（那只有 TowerInbox 工具能做，
          代读标已读会绕过 worker 的「未读未清不得 completed」闸门）。 */}
      <DialogFrame
        open={inboxOpen}
        onClose={() => setInboxOpen(false)}
        closeOnBackdrop
        ariaLabel={t('towerInboxTitle')}
        className="flex max-h-[76vh] w-[560px] flex-col rounded-2xl border border-line bg-bg p-4 shadow-2xl"
      >
        <div className="mb-2 flex items-center gap-2">
          <span className="shrink-0 text-accent">
            <TowerGlyph size={14} />
          </span>
          <span className="text-sm font-semibold text-ink">{t('towerInboxTitle')}</span>
          <span className="flex-1" />
          <button
            onClick={() => setInboxOpen(false)}
            aria-label={t('close')}
            className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={13} />
          </button>
        </div>
        {/* 契约 357：内嵌滚动容器必须选边 .scroll-quiet，pr-1 避免卡片贴紧滚动条 */}
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain pr-1 scroll-quiet">
          {inbox === null ? (
            <div className="text-[12px] text-ink-faint">{t('towerInboxLoading')}</div>
          ) : !inbox.ok ? (
            <div className="text-[12px] leading-5 text-ink-faint">
              {t(inbox.reason === 'not-initialized' ? 'towerInboxNotInit' : 'towerInboxUnreadable')}
            </div>
          ) : inbox.messages.length === 0 ? (
            <div className="text-[12px] text-ink-faint">{t('towerInboxEmpty')}</div>
          ) : (
            <>
              {inbox.messages.map((m) => (
                <div key={m.file} className="rounded-lg border border-line/60 bg-bg-input px-3 py-2">
                  <div className="flex flex-wrap items-baseline gap-x-2 text-[11px] leading-[16px] text-ink-faint">
                    <span className="font-mono text-ink-soft">{m.from}</span>
                    <span>→</span>
                    <span className="font-mono text-ink-soft">{m.to}</span>
                    <span className="flex-1" />
                    <span className="tabular-nums">{fmtInboxTime(m.sentAt)}</span>
                  </div>
                  <div className="mt-0.5 text-[12px] font-medium leading-[18px] text-ink">{m.subject}</div>
                  {m.body && (
                    <pre className="mt-1 whitespace-pre-wrap break-words font-sans text-[11.5px] leading-5 text-ink-soft">
                      {m.body}
                    </pre>
                  )}
                </div>
              ))}
              {/* 截断**如实标注**（契约 345）：绝不静默少给几条。 */}
              {inbox.omitted > 0 && (
                <div className="text-[11px] leading-[16px] text-ink-faint">
                  {t('towerInboxOmitted', { n: inbox.omitted })}
                </div>
              )}
            </>
          )}
        </div>
      </DialogFrame>
    </div>
  );
}

/** 收件箱消息时间：今天只出 `HH:mm`，跨天补 `MM-DD`；解析失败原样透出
 *  （**不编造时间** —— 读不到就说读不到）。与底栏「最后同步」共用 `stampLabel`。 */
function fmtInboxTime(iso: string): string {
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? stampLabel(ts) : iso || '—';
}

/** 分组标题行 + 计数胶囊 + 刚性列内容（照 TeamRosterCard 的排版手法）。
 *  ⚠ 标题行用 `items-center`（不是 `items-baseline`）—— 行首是含 svg 的定宽槽，
 *  用 baseline 会让文字下沉 2px（契约 18）。 */
function TowerSection({
  title,
  n,
  children,
}: {
  title: string;
  n: number;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-2 py-1 text-[12px] font-semibold text-ink-soft">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="shrink-0 rounded-full bg-bg-active/70 px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-faint">
          {n}
        </span>
      </div>
      {children}
    </div>
  );
}

/** 塔图标字形已抽到 `./TowerGlyph`（Composer 的 TowerToggle 共用同一份）。 */
