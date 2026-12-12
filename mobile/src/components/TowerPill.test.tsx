// @vitest-environment jsdom
/**
 * TowerPill 双端同构契约（2026-10-09 用户实拍报障）
 *
 * ## 报障
 *
 * 桌面端塔行条展开后有「任务」「成员」两个分组（各带计数胶囊）、任务行带
 * `已完成/总数` 进度、成员行有名册、底部有快照新鲜度；**手机端这些全没有** ——
 * 展开区只有一列扁平任务，且「汇报」按钮**左置且染 accent 金色**（桌面是右对齐
 * 中性色）。用户原话：「怎么桌面端红圈圈起来的，在手机端都没有」。
 *
 * ## 为什么值得钉
 *
 * 数据侧本来是齐的（`RemoteTowerSnapshot` 与桌面 `TowerSnapshot` 逐字段同构，
 * 见 `mobile/src/rpc/protocol.ts` 的 R3 parity），**缺的只是渲染**。这类「投影齐、
 * 渲染缺」的漂移不会报错、不会红任何门禁，只有上手对比才看得见 —— 正是本仓
 * 反复踩的「双端同构」坑。故用断言把**结构**钉住：分组标题、计数胶囊、进度、
 * 名册、新鲜度、动作行的对齐与配色。
 *
 * ## 断言口径
 *
 * 全部断言都直接对应旧实现**确实没有**的东西（旧版无分组标题、无进度、无名册、
 * 按钮为 accent 金色且无 `justify-end` 容器），故改回旧渲染即当场红。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteTowerInboxView, RemoteTowerSnapshot } from '../rpc/protocol';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { resetMobileInteractionStateForTest } from '../store/interactionStateStore';
import { TowerPill } from './TowerPill';

beforeEach(() => {
  resetMobileInteractionStateForTest();
});

const SID = 's-tower-pill';

/** 挂载过的 root 统一持有：afterEach 必须 unmount（否则 vitest 记 unhandled error，
 *  用例全绿也把退出码打成 1 —— 见 Composer.goalRounds 事故）。 */
const roots: Root[] = [];

function snap(over: Partial<RemoteTowerSnapshot> = {}): RemoteTowerSnapshot {
  return {
    status: 'ok',
    base: 'main',
    missions: [
      {
        id: 'M1', title: 'usage token caliper audit USTK', kind: 'build', status: 'active',
        branch: 'b1', worktree: 'wt-1', deps: [], tasksDone: 0, tasksTotal: 6, tasksDropped: 0, blockerCount: 0,
      },
      {
        id: 'M2', title: 'usage timing metrics audit USTM', kind: 'build', status: 'active',
        branch: 'b2', worktree: 'wt-2', deps: [], tasksDone: 0, tasksTotal: 5, tasksDropped: 0, blockerCount: 0,
      },
    ],
    roster: [
      { name: 'survey-ustk', kind: 'worker', missionId: 'M1', died: false, stoppedByUser: false },
      { name: 'survey-ustm', kind: 'worker', missionId: 'M2', died: false, stoppedByUser: false },
    ],
    reviewGate: [],
    inboxCount: 0,
    findingsCount: 0,
    readAt: Date.now(),
    ...over,
  };
}

/** 可选的写动作接线（默认全关：只读场景 —— 与宿主未注入时的真实形态一致）。 */
interface RenderOpts {
  onTeardown?: () => void;
  runningMembers?: number;
  onLoadInbox?: () => Promise<RemoteTowerInboxView>;
  onRefresh?: () => Promise<void>;
}

async function render(
  onReport = vi.fn(),
  s: RemoteTowerSnapshot = snap(),
  opts: RenderOpts = {},
): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <TowerPill
        sessionId={SID}
        tower
        snapshot={s}
        runningMembers={opts.runningMembers ?? 0}
        onReport={onReport}
        onTeardown={opts.onTeardown}
        onLoadInbox={opts.onLoadInbox}
        onRefresh={opts.onRefresh}
      />,
    );
  });
  return host;
}

/** 按文案取按钮；`root` 传 `document.body` 可覆盖 portal 出来的弹层。 */
function buttonByText(root: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as
    | HTMLButtonElement
    | undefined;
}

/** 取 portal 到 body 的弹层（ConfirmDialog 的遮罩是 body 的直接子节点）。 */
function dialogWith(text: string): HTMLElement {
  const el = [...document.body.children].find((c) => c.textContent?.includes(text));
  if (!el) throw new Error(`未找到含「${text}」的弹层：确认框未渲染或文案漂移`);
  return el as HTMLElement;
}

/**
 * 等弹层出现（最多 2s）：`onLoadInbox` 是异步结算，点击后立刻断言在满载 / v8
 * 覆盖率插桩下会偶发「晚一拍」假红（同文件「读失败」用例已有同款宽限）。
 * 断言仍是「必须出现」，只是不再一次定生死。
 */
async function dialogWithEventually(text: string, ms = 2_000): Promise<HTMLElement> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const el = [...document.body.children].find((c) => c.textContent?.includes(text));
    if (el) return el as HTMLElement;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
  }
  return dialogWith(text);
}

function reportButton(host: HTMLElement): HTMLButtonElement {
  const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '汇报');
  if (!btn) throw new Error('未找到「汇报」按钮：文案漂移或动作行未渲染');
  return btn as HTMLButtonElement;
}

describe('TowerPill · 与桌面 TowerRail 的同构面', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ towerDismissed: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('★ 渲染「任务」分组标题与计数胶囊（旧实现只有扁平列表，无分组）', async () => {
    const host = await render();
    expect(host.textContent).toContain('任务');
    // 计数胶囊：分组标题行里的 rounded-full 数字槽
    const pills = [...host.querySelectorAll('span.rounded-full')].map((el) => el.textContent?.trim());
    expect(pills).toContain('2'); // 2 个 mission
  });

  it('★ 任务行带「已完成/总数」进度（旧实现完全没有）', async () => {
    const host = await render();
    expect(host.textContent).toContain('0/6');
    expect(host.textContent).toContain('0/5');
  });

  it('★ 渲染「成员」分组与名册行（旧实现完全没有成员区）', async () => {
    const host = await render();
    expect(host.textContent).toContain('成员');
    expect(host.textContent).toContain('survey-ustk');
    expect(host.textContent).toContain('survey-ustm');
    // 归属任务列（missionId）
    expect(host.textContent).toContain('M1');
    expect(host.textContent).toContain('M2');
  });

  it('★ 底栏单行承载快照新鲜度：「最后同步」+ 可点的刷新按钮', async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const host = await render(vi.fn(), snap(), { onRefresh });
    // 文案必须带动词：裸「4s 前」没有主语，会被读成「任务跑了 4s」。
    expect(host.textContent).toContain('最后同步');
    expect(host.textContent).not.toContain('数据截至');
    // 值是**精确时间点**（HH:MM），不是相对年龄 —— 相对时间仍无主语且每秒重渲染。
    expect(host.textContent).toMatch(/最后同步 \d{2}:\d{2}/);
    expect(host.textContent).not.toMatch(/最后同步 \S+ 前/);
    // 旧提示「展开即刷新」已删除 —— 用户已经在展开区里，那句话自相矛盾。
    expect(host.textContent).not.toContain('展开即刷新');
    // 真正的出口：刷新按钮（未注入 onRefresh 时不渲染 —— 不摆点了没反应的死按钮）。
    const refresh = host.querySelector('button[aria-label="刷新塔看板"]') as HTMLButtonElement | null;
    expect(refresh, '底栏必须有一颗刷新按钮').toBeTruthy();

    await act(async () => {
      refresh!.click();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('★ 看板限高滚动：滚动容器选边 .scroll-quiet 且底栏留在滚动区外（契约 357）', async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const host = await render(vi.fn(), snap(), { onRefresh, onTeardown: vi.fn() });
    // 展开
    await act(async () => {
      (host.querySelector('button') as HTMLButtonElement).click();
    });

    const scroller = [...host.querySelectorAll('div')].find((d) =>
      (d.className ?? '').includes('max-h-[min(46dvh,400px)]'),
    );
    expect(scroller, '看板必须有限高滚动容器（旧实现跟着内容长高，一路顶到屏幕顶端）').toBeTruthy();
    const cls = scroller!.className;
    expect(cls, '必须限高（视口相对，矮屏按比例收）').toContain('max-h-[min(46dvh,400px)]');
    expect(cls, '必须自身滚动').toContain('overflow-y-auto');
    expect(cls, '滚动链不得穿透到消息流').toContain('overscroll-contain');
    // 契约 357：内嵌滚动容器必须显式选边（触屏无 hover，默认滚动条会常驻显形）
    expect(cls, '内嵌滚动容器必须挂 .scroll-quiet（契约 357）').toContain('scroll-quiet');
    // 契约 96：槽位恒定，内容跨过限高线时不横向抖动
    expect(cls, '长列表滚动槽位必须恒定（契约 96）').toContain('scrollbar-stable');

    // 底栏（刷新 / 汇报 / 收尾）**必须在滚动区之外** —— 否则要滚到底才能点收尾。
    const refresh = host.querySelector('button[aria-label="刷新塔看板"]');
    expect(refresh).toBeTruthy();
    expect(scroller!.contains(refresh!)).toBe(false);
  });

  it('★ blocker 如实显示（塔自己解不开才记它，看板要答「我该做什么」）', async () => {
    const host = await render(
      vi.fn(),
      snap({
        missions: [
          {
            id: 'M1', title: 'blocked mission', kind: 'build', status: 'blocked',
            branch: 'b1', worktree: 'wt-1', deps: [], tasksDone: 1, tasksTotal: 4,
            tasksDropped: 0, blocker: '等待人工确认基准分支', blockerCount: 1,
          },
        ],
      }),
    );
    expect(host.textContent).toContain('卡在');
    expect(host.textContent).toContain('等待人工确认基准分支');
  });

  it('★「汇报」为中性色（非 accent 金色）且与新鲜度同处一行、动作右对齐 —— 与桌面同构', async () => {
    const host = await render(vi.fn(), snap(), { onTeardown: vi.fn() });
    const btn = reportButton(host);
    // 中性色：旧实现是 var(--accent)（金色），且带一圈描边
    expect(btn.style.color).toBe('var(--ink-soft)');
    expect(btn.style.color).not.toContain('accent');
    // **单行底栏**（2026-10-20 用户报障「这两行很占空间」）：新鲜度与动作必须在
    // 同一个容器里 —— 旧实现是「新鲜度行 + 动作行 + 忙碌提示行」三行各占高度。
    const row = btn.parentElement!;
    expect(row.textContent).toContain('最后同步');
    expect(row.textContent).toContain('收尾');
    // 右对齐：靠 flex-1 撑开器把动作推到右缘（与桌面同一手法）
    expect([...row.children].some((el) => el.className.includes('flex-1'))).toBe(true);
  });

  it('★ 点「汇报」回调仍被触发（同构改造不得打断既有出口）', async () => {
    const onReport = vi.fn();
    const host = await render(onReport);
    await act(async () => {
      reportButton(host).click();
    });
    expect(onReport).toHaveBeenCalledTimes(1);
  });
});

/**
 * 写动作与二次确认（2026-10-09 用户裁定：「开关收尾手机也要，有二次确认防误触即可」）。
 *
 * 两条硬约束：
 *  ① **未确认不得发写请求** —— 点「收尾」只弹框，回调必须等到确认键被按；
 *  ② **塔忙禁收尾** —— 有成员在跑时收尾与塔正在做的事打架（与桌面同判据）。
 *
 * 开关塔的确认不在此文件：行条只在塔**已开启**时渲染，开塔入口在 ＋ 菜单的
 * `TowerSwitch`（见 `SessionToolbar.towerSwitch.test.tsx`）。
 */
describe('TowerPill · 写动作与二次确认', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ towerDismissed: {}, toast: null });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('★ 任务列表不设上限：15 个任务全渲染（旧实现截断在 12 并提示「还有 N 个」）', async () => {
    const many = snap({
      missions: Array.from({ length: 15 }, (_, i) => ({
        id: `M${i + 1}`,
        title: `mission ${i + 1}`,
        kind: 'build',
        status: 'active',
        branch: `b${i + 1}`,
        worktree: `wt-${i + 1}`,
        deps: [],
        tasksDone: 0,
        tasksTotal: 3,
        tasksDropped: 0,
        blockerCount: 0,
      })),
    });
    const host = await render(vi.fn(), many);
    for (const i of [1, 12, 13, 15]) expect(host.textContent).toContain(`M${i}`);
    expect(host.textContent).not.toContain('还有');
  });

  it('★ 塔忙（有成员在跑）时收尾置灰但**仍可点**，点按如实解释原因', async () => {
    const onTeardown = vi.fn();
    const host = await render(vi.fn(), snap(), { onTeardown, runningMembers: 2 });
    const btn = buttonByText(host, '收尾')!;
    // `aria-disabled` 而非 `disabled`：触屏没有 hover，真 disabled 会让「为什么
    // 点不动」彻底失去出口；而常驻一行解释又太占纵向空间（用户报障原话）。
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.disabled).toBe(false);
    expect(btn.className).toContain('opacity-40');
    // 解释不再常驻（顶栏摘要已有「N 在跑」），但也不许消失。
    expect(host.textContent).not.toContain('塔在跑，暂不可收尾');

    await act(async () => {
      btn.click();
    });
    expect(onTeardown).not.toHaveBeenCalled();
    // 不弹确认框（弹了也没用），只 toast 出原因。
    expect(document.body.textContent).not.toContain('收尾（拆除塔）？');
    expect(useRemoteStore.getState().toast?.message).toBe('塔在跑，暂不可收尾');
  });

  it('★ 空闲时收尾可点，且同样要过二次确认', async () => {
    const onTeardown = vi.fn();
    const host = await render(vi.fn(), snap(), { onTeardown });
    const btn = buttonByText(host, '收尾')!;
    expect(btn.disabled).toBe(false);

    await act(async () => {
      btn.click();
    });
    expect(onTeardown).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText(dialogWith('收尾（拆除塔）？'), '收尾')!.click();
    });
    expect(onTeardown).toHaveBeenCalledTimes(1);
  });

  it('★ 成员死亡解释：点左侧图标弹出（契约 356：图形信号充足去同义文字，保右对齐）', async () => {
    const s = snap({
      roster: [
        { name: 'survey-dead', kind: 'worker', missionId: 'M1', died: true, stoppedByUser: false },
        { name: 'survey-stopped', kind: 'worker', missionId: 'M2', died: true, stoppedByUser: true },
      ],
    });
    const host = await render(vi.fn(), s);
    // 右侧不再堆叠破坏对齐的「意外死亡」/「已停止」文本
    expect(host.textContent).not.toContain('意外死亡');
    expect(host.textContent).not.toContain('已停止');

    // 点击骷髅图标弹出意外死亡解释
    await act(async () => {
      buttonByText(host, '💀')!.click();
    });
    expect(dialogWith('盲目复活会再次失败并破坏现场')).toBeTruthy();

    // 关闭弹层
    await act(async () => {
      buttonByText(document.body, '关闭')!.click();
    });

    // 点击停止图标弹出用户停止解释
    await act(async () => {
      buttonByText(host, '🛑')!.click();
    });
    expect(dialogWith('不会自动复活它')).toBeTruthy();
  });
});

/**
 * 收件箱查看器（2026-10-10 用户实问「收到消息我能查看吗？怎么查看？」）。
 *
 * 在此之前 UI 只显示「收件箱 N 条消息」，**没有任何读取入口** —— 那个数字是死路。
 * 钉住两件事：① 有条数时可点开读全文；② 没注入 loader 时退化为纯文本（不摆一颗
 * 点了没反应的按钮）。
 */
describe('TowerPill · 收件箱查看器', () => {
  const inbox = (over: Partial<RemoteTowerInboxView> = {}): RemoteTowerInboxView => ({
    ok: true,
    omitted: 0,
    messages: [
      {
        file: '20261009-tower-fix-ustf-scope-approved-m3.md',
        from: 'tower',
        to: 'fix-ustf',
        subject: 'scope-approved M3',
        sentAt: new Date().toISOString(),
        body: '追加申请已批。',
      },
    ],
    ...over,
  });

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ towerDismissed: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('★ 有条数且注入了 loader → 条数是可点按钮；点开渲染消息全文', async () => {
    const host = await render(vi.fn(), snap({ inboxCount: 1 }), {
      onLoadInbox: () => Promise.resolve(inbox()),
    });
    const btn = buttonByText(host, '收件箱 1 条消息');
    expect(btn).toBeTruthy();

    await act(async () => {
      btn!.click();
    });

    // 半屏 Sheet（portal 到 body）里应出现发件人/收件人/主题/正文
    const sheet = await dialogWithEventually('scope-approved M3');
    expect(sheet.textContent).toContain('塔收件箱');
    expect(sheet.textContent).toContain('tower');
    expect(sheet.textContent).toContain('fix-ustf');
    expect(sheet.textContent).toContain('追加申请已批。');
    // 契约 91 / 66 / 234 / 357 规范断言
    const card = document.body.querySelector('.sheet-layer') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.className).toContain('h-[88vh]');
    expect(card.className).toContain('overflow-hidden');
    expect(card.className).toContain('flex-col');

    const scrollBox = card.querySelector('.overflow-y-auto') as HTMLElement;
    expect(scrollBox).toBeTruthy();
    expect(scrollBox.className).toContain('min-h-0');
    expect(scrollBox.className).toContain('flex-1');
    expect(scrollBox.className).toContain('scroll-quiet');

    const closeBtn = card.querySelector('button[aria-label="关闭"]') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    expect(closeBtn.className).toContain('rounded-full');

    // 点击关闭按钮可正常关闭收件箱抽屉
    await act(async () => {
      closeBtn.click();
    });
    expect(document.body.querySelector('.sheet-dock-in')).toBeNull();
  });

  it('★ 截断如实标注：omitted > 0 时给出「另有 N 条未显示」', async () => {
    const host = await render(vi.fn(), snap({ inboxCount: 60 }), {
      onLoadInbox: () => Promise.resolve(inbox({ omitted: 10 })),
    });
    await act(async () => {
      buttonByText(host, '收件箱 60 条消息')!.click();
    });
    expect(await dialogWithEventually('另有 10 条更早的消息未显示')).toBeTruthy();
  });

  it('★ 读失败如实说明原因，不假装空收件箱', async () => {
    const host = await render(vi.fn(), snap({ inboxCount: 3 }), {
      onLoadInbox: () => Promise.reject(new Error('boom')),
    });
    await act(async () => {
      buttonByText(host, '收件箱 3 条消息')!.click();
    });
    // 失败弹层要等 loader 的 rejection 结算后才挂载：断言不放松，只给有界等待。
    expect(await dialogWithEventually('读取收件箱失败')).toBeTruthy();
  });

  it('★ 未注入 loader → 条数退化为纯文本（不摆点了没反应的按钮）', async () => {
    const host = await render(vi.fn(), snap({ inboxCount: 5 }));
    expect(buttonByText(host, '收件箱 5 条消息')).toBeUndefined();
    expect(host.textContent).toContain('收件箱 5 条消息');
  });
});

describe('TowerPill · 任务状态与角色国际化（契约 24/206）', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ towerDismissed: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('★ 中文下任务状态与成员角色完成本地化映射', async () => {
    const s = snap({
      missions: [
        {
          id: 'M1', title: 'task 1', kind: 'build', status: 'merged',
          branch: 'b1', worktree: 'wt-1', deps: [], tasksDone: 5, tasksTotal: 5, tasksDropped: 0, blockerCount: 0,
        },
        {
          id: 'M2', title: 'task 2', kind: 'build', status: 'completed',
          branch: 'b2', worktree: 'wt-2', deps: [], tasksDone: 18, tasksTotal: 18, tasksDropped: 0, blockerCount: 0,
        },
      ],
      roster: [
        { name: 'worker-1', kind: 'worker', missionId: 'M1', died: false, stoppedByUser: false },
        { name: 'reviewer-1', kind: 'reviewer', missionId: 'M2', died: false, stoppedByUser: false },
      ],
    });
    const host = await render(vi.fn(), s);
    expect(host.textContent).toContain('已合并');
    expect(host.textContent).toContain('已完成');
    expect(host.textContent).toContain('执行者');
    expect(host.textContent).toContain('评审者');
  });

  it('★ 英文下渲染为英文原语', async () => {
    useI18nStore.setState({ locale: 'en' });
    const s = snap({
      missions: [
        {
          id: 'M1', title: 'task 1', kind: 'build', status: 'merged',
          branch: 'b1', worktree: 'wt-1', deps: [], tasksDone: 5, tasksTotal: 5, tasksDropped: 0, blockerCount: 0,
        },
      ],
      roster: [
        { name: 'worker-1', kind: 'worker', missionId: 'M1', died: false, stoppedByUser: false },
      ],
    });
    const host = await render(vi.fn(), s);
    expect(host.textContent).toContain('merged');
    expect(host.textContent).toContain('worker');
  });
});

describe('TowerPill · 收起态右侧态势（方案 A：去彩球密码串 + 右对齐有效进度）', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ towerDismissed: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('★ 用户截图同款数据（7 合并/1 进行/1 规划/1 完成/1 放弃）：主行右对齐显示「已合并 7/10」，零彩球', async () => {
    const mk = (id: string, status: string) => ({
      id, title: `t-${id}`, kind: 'build' as const, status,
      branch: `b-${id}`, worktree: `wt-${id}`, deps: [], tasksDone: 0, tasksTotal: 0, tasksDropped: 0, blockerCount: 0,
    });
    const host = await render(
      vi.fn(),
      snap({
        missions: [
          ...Array.from({ length: 7 }, (_, i) => mk(`M${i + 1}`, 'merged')),
          mk('M8', 'active'),
          mk('M9', 'planned'),
          mk('M10', 'completed'),
          mk('M11', 'abandoned'),
        ],
      }),
    );
    const summary = host.querySelector('[data-tower-rail-summary="1"]') as HTMLElement | null;
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toBe('已合并 7/10');
    for (const emoji of ['✅', '🔵', '🟡', '🟢', '🚫', '🔴']) {
      expect(summary!.textContent).not.toContain(emoji);
    }
    // 契约 49 右对齐：summary 前置 flex-1 弹性留白，紧邻右侧 h-5 w-5 折叠箭头槽
    expect(summary!.previousElementSibling?.className).toContain('flex-1');
    expect(summary!.nextElementSibling?.className).toContain('w-5');
  });

  it('★ 阻塞预警 + 实时在跑 + 全部已合并着色与英文切换同构', async () => {
    const mk = (id: string, status: string) => ({
      id, title: `t-${id}`, kind: 'build' as const, status,
      branch: `b-${id}`, worktree: `wt-${id}`, deps: [], tasksDone: 0, tasksTotal: 0, tasksDropped: 0, blockerCount: 0,
    });
    const host = await render(
      vi.fn(),
      snap({ missions: [mk('M1', 'blocked'), mk('M2', 'active')] }),
      { runningMembers: 2 },
    );
    const summary = host.querySelector('[data-tower-rail-summary="1"]') as HTMLElement;
    expect(summary.textContent).toBe('阻塞 1 · 2 在跑 · 已合并 0/2');
    const spans = [...summary.querySelectorAll('span')];
    expect(spans.find((s) => s.textContent === '阻塞 1')?.style.color).toBe('var(--err)');
    expect(spans.find((s) => s.textContent === '2 在跑')?.style.color).toBe('var(--accent)');

    act(() => {
      useI18nStore.setState({ locale: 'en' });
    });
    const doneHost = await render(
      vi.fn(),
      snap({ missions: [mk('M1', 'merged'), mk('M2', 'merged'), mk('M3', 'abandoned')] }),
    );
    const doneSummary = doneHost.querySelector('[data-tower-rail-summary="1"]') as HTMLElement;
    expect(doneSummary.textContent).toBe('✓ 2 merged');
    expect(
      [...doneSummary.querySelectorAll('span')].find((s) => s.textContent === '✓ 2 merged')?.style.color,
    ).toBe('var(--ok)');
  });
});
