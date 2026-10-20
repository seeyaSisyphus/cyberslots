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
import { TowerPill } from './TowerPill';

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

  it('★ 底部有快照新鲜度标注（快照层只在塔动作时变，不得当实时）', async () => {
    const host = await render();
    expect(host.textContent).toContain('数据截至');
    expect(host.textContent).toContain('展开即刷新');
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

  it('★「汇报」为中性色（非 accent 金色）且右对齐 —— 与桌面同构', async () => {
    const host = await render();
    const btn = reportButton(host);
    // 中性色：旧实现是 var(--accent)（金色），且带一圈描边
    expect(btn.style.color).toBe('var(--ink-soft)');
    expect(btn.style.color).not.toContain('accent');
    // 右对齐：动作行容器必须 justify-end（旧实现把按钮塞在任务列表左缘）
    expect(btn.parentElement?.className).toContain('justify-end');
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

  it('★ 塔忙（有成员在跑）时收尾禁用，并给出原因', async () => {
    const onTeardown = vi.fn();
    const host = await render(vi.fn(), snap(), { onTeardown, runningMembers: 2 });
    const btn = buttonByText(host, '收尾…');
    expect(btn).toBeTruthy();
    expect(btn!.disabled).toBe(true);
    expect(host.textContent).toContain('塔在跑，暂不可收尾');
  });

  it('★ 空闲时收尾可点，且同样要过二次确认', async () => {
    const onTeardown = vi.fn();
    const host = await render(vi.fn(), snap(), { onTeardown });
    const btn = buttonByText(host, '收尾…')!;
    expect(btn.disabled).toBe(false);

    await act(async () => {
      btn.click();
    });
    expect(onTeardown).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText(dialogWith('收尾（拆除塔）？'), '收尾…')!.click();
    });
    expect(onTeardown).toHaveBeenCalledTimes(1);
  });

  it('★ 成员死亡解释：点标签弹出（触屏无 hover，旧实现无任何出口）', async () => {
    const s = snap({
      roster: [
        { name: 'survey-dead', kind: 'worker', missionId: 'M1', died: true, stoppedByUser: false },
        { name: 'survey-stopped', kind: 'worker', missionId: 'M2', died: true, stoppedByUser: true },
      ],
    });
    const host = await render(vi.fn(), s);
    expect(host.textContent).toContain('意外死亡');

    await act(async () => {
      buttonByText(host, '意外死亡')!.click();
    });
    // 正文与桌面 Tip 同一份文案（towerRosterDiedHint）
    expect(dialogWith('盲目复活会再次失败并破坏现场')).toBeTruthy();

    await act(async () => {
      buttonByText(host, '已停止')!.click();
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
    const sheet = dialogWith('scope-approved M3');
    expect(sheet.textContent).toContain('塔收件箱');
    expect(sheet.textContent).toContain('tower');
    expect(sheet.textContent).toContain('fix-ustf');
    expect(sheet.textContent).toContain('追加申请已批。');
    // 契约 91 / 66 / 234 / 357 规范断言
    const card = document.body.querySelector('.sheet-dock-in') as HTMLElement;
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
    expect(dialogWith('另有 10 条更早的消息未显示')).toBeTruthy();
  });

  it('★ 读失败如实说明原因，不假装空收件箱', async () => {
    const host = await render(vi.fn(), snap({ inboxCount: 3 }), {
      onLoadInbox: () => Promise.reject(new Error('boom')),
    });
    await act(async () => {
      buttonByText(host, '收件箱 3 条消息')!.click();
    });
    expect(dialogWith('读取收件箱失败')).toBeTruthy();
  });

  it('★ 未注入 loader → 条数退化为纯文本（不摆点了没反应的按钮）', async () => {
    const host = await render(vi.fn(), snap({ inboxCount: 5 }));
    expect(buttonByText(host, '收件箱 5 条消息')).toBeUndefined();
    expect(host.textContent).toContain('收件箱 5 条消息');
  });
});
