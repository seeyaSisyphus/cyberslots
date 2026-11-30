// @vitest-environment jsdom
/**
 * TowerRail · 「塔忙」两读数不得短路求值（React #311 回归）
 *
 * ## 事故（2026-10-07 用户实拍）
 *
 * 点行条里的「汇报」→ 投递把会话转成 `running` → 输入框上方整条 rails 变成
 * 「界面渲染出错（已隔离，应用仍在运行）· Minified React error #311」。
 *
 * 根因是 `towerBusy` 的写法把**两个 hook 调用**放进了 `||` 的两侧：
 *
 *     const towerBusy = useChatStore(A) || (useChatStore(B) > 0);
 *
 * `||` 短路：A 由假变真时 B 那次 `useChatStore` **根本不会被调用**，前后两次渲染的
 * hook 数量不等 → React 抛 #311（Rendered fewer hooks than expected）→ 行条被
 * ErrorBoundary 隔离成报错卡。**这不是「多渲染了一次」，是渲染期 hook 链表错位**。
 *
 * ## 本文件钉住什么
 *
 * ① **真复现**：会话由空闲转 `running`（正是点「汇报」后的状态迁移）必须不抛错，
 *    且行条正文仍在（不是被错误边界换掉的空壳）；
 * ② **反向锚点**：同一迁移下「收尾」必须转为禁用 —— 证明「不抛错」不是因为
 *    组件整条没渲染（那样断言会空过，正是契约 203 点名的恒真陷阱）。
 *
 * ## 为什么不用 ErrorBoundary 包一层再断言「boundary 没被触发」
 *
 * 那样测的是「错误边界好不好使」，而缺陷本身在渲染期。无边界时 React 会把渲染异常
 * 直接抛出，用例当场红 —— 信号更直接，也更难被写歪（边界未触发 ≠ 渲染正确）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionStatus, TowerSnapshot } from '@shared/types';

import { translate } from '../i18n';
import TowerRail from './TowerRail';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';

// 每个用例用**唯一 sessionId**：store 是模块级单例，跨用例复用同一 id 会让
// 上一个用例的 ui 条目（tower / towerRunning）串到下一个，造成与业务无关的假通过。
let SID = '';
let sidSeq = 0;

/** 挂载过的 root 统一持有：afterEach 必须 unmount。
 *  只清 `document.body.innerHTML` 而不卸载会让 React 记 unhandled error ——
 *  用例全绿也把退出码打成 1，直接阻断 npm test / pack:dir 的打包前闸门。 */
const roots: Root[] = [];

function mount(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<TowerRail sessionId={SID} />);
  });
  return { container, root };
}

/** 置会话状态 + 开塔。`tower: true` 是行条可见的前提（`buildTowerRailView`）。 */
function setSession(status: SessionStatus, extraUi: Record<string, unknown> = {}, lang?: 'zh' | 'en'): void {
  const language = lang ?? useChatStore.getState().settings?.language ?? 'zh';
  useChatStore.setState({
    settings: { language } as never,
    sessions: [{ id: SID, status } as never],
    ui: { [SID]: { tower: true, ...extraUi } } as never,
    dismissedTower: {},
  });
}

/** 取「收尾」按钮 —— 它带 border 类名，是操作行里唯一可据以定位的稳定锚点。 */
function teardownButton(container: HTMLElement): HTMLButtonElement {
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('收尾'));
  if (!btn) throw new Error('未找到「收尾」按钮：行条未渲染或文案漂移');
  return btn as HTMLButtonElement;
}

describe('TowerRail · 塔忙判据（条件 hook 回归）', () => {
  beforeEach(() => {
    SID = `s-tower-rail-${++sidSeq}`;
    useChatStore.setState({ settings: { language: 'zh' } as never, sessions: [], ui: {}, dismissedTower: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) root.unmount();
    document.body.innerHTML = '';
  });

  it('★ 空闲 → running 的重渲染不得抛 React #311（两个读数各自独立订阅）', () => {
    setSession('idle');
    const { container } = mount();
    // 正向锚点：行条真的渲染出来了（否则下面的断言会因「啥都没有」而空过）。
    expect(container.textContent).toContain('汇报');
    expect(container.textContent).toContain('塔');

    // 正是点「汇报」之后的迁移：投递 → 会话转 running。
    // 旧实现（`useChatStore(A) || useChatStore(B)`）在此短路掉第二个 hook → #311。
    act(() => {
      setSession('running');
    });

    expect(container.textContent).toContain('汇报');
    expect(container.textContent).not.toContain('渲染出错');
  });

  it('★ 会话转 running 后「收尾」转禁用（证明上面不是「整条没渲染」的假绿）', () => {
    setSession('idle');
    const { container } = mount();
    expect(teardownButton(container).disabled).toBe(false);

    act(() => {
      setSession('running');
    });

    expect(teardownButton(container).disabled).toBe(true);
    // 汇报是只读语义：恒可用（塔忙也不禁用）。
    const report = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('汇报'));
    expect(report?.disabled).toBe(false);
  });

  it('★ 塔成员在跑（towerRunning > 0）同样禁用收尾，且不抛错', () => {
    setSession('idle', { towerRunning: 2 });
    const { container } = mount();
    expect(teardownButton(container).disabled).toBe(true);
    expect(container.textContent).toContain('塔在跑');
  });

  it('★ 反向迁移：running → idle 恢复可收尾（hook 数量两个方向都稳定）', () => {
    setSession('running');
    const { container } = mount();
    expect(teardownButton(container).disabled).toBe(true);

    act(() => {
      setSession('idle');
    });

    expect(teardownButton(container).disabled).toBe(false);
    expect(container.textContent).toContain('汇报');
  });
});

/** 看板快照（任务行 + 成员行各一条，够覆盖两处混排行）。 */
function snap(): TowerSnapshot {
  return {
    status: 'ok',
    base: 'main',
    missions: [
      {
        id: 'M1', title: 'usage token caliper audit', kind: 'build', status: 'active',
        branch: 'b1', worktree: 'wt-1', deps: [], tasksDone: 0, tasksTotal: 6, tasksDropped: 0, blockerCount: 0,
      },
    ],
    roster: [{ name: 'survey-ustk', kind: 'worker', missionId: 'M1', died: false, stoppedByUser: false }],
    reviewGate: [],
    inboxCount: 0,
    findingsCount: 0,
    readAt: Date.now(),
  };
}

/**
 * 数据行的**基线对齐**契约（2026-10-09 用户实拍：「M1、0/6 没和其他的水平对齐」）。
 *
 * 行内混排了等宽（id / 进度）与无衬线（标题 / 状态）两种字体，二者 ascent/descent
 * 比例不同：固定 `leading-[18px]` + `items-center` 只把**行盒**居中，实测基线仍差
 * 约 2px（截图逐像素量过：M1 基线 y=17、状态基线 y=19）。故行容器必须 `items-baseline`。
 *
 * jsdom 无布局引擎（量不到像素），只能钉住**产生该几何的类名** —— 这与仓内既有
 * UI 契约测试同手法（如 `MessageBubble.bubblePadding` 钉 `px-3`/`py-2.5`）。
 */
describe('TowerRail · 数据行基线对齐', () => {
  beforeEach(() => {
    SID = `s-tower-rail-align-${++sidSeq}`;
    useChatStore.setState({ settings: { language: 'zh' } as never, sessions: [], ui: {}, dismissedTower: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) root.unmount();
    document.body.innerHTML = '';
  });

  /** 取含指定文本的元素所在的行容器。 */
  function rowOf(container: HTMLElement, text: string): HTMLElement {
    const cell = [...container.querySelectorAll('span')].find((s) => s.textContent?.trim() === text);
    if (!cell?.parentElement) throw new Error(`未找到文本为「${text}」的单元格：看板未渲染或结构漂移`);
    return cell.parentElement;
  }

  it('★ 任务行：items-baseline（不是 items-center），表情槽保留 self-center', () => {
    setSession('idle', { towerSnapshot: snap() });
    const { container } = mount();
    // 正向锚点：看板确实渲染（否则下面查不到行会空过）
    expect(container.textContent).toContain('任务');
    expect(container.textContent).toContain('M1');

    const row = rowOf(container, 'M1');
    expect(row.className).toContain('items-baseline');
    expect(row.className).not.toContain('items-center');
    // 表情无基线语义，必须继续光学居中（否则基线对齐会把它拽到基线上）
    expect((row.firstElementChild as HTMLElement).className).toContain('self-center');
  });

  it('★ 成员行：同样 items-baseline（等宽 + 无衬线混排）', () => {
    setSession('idle', { towerSnapshot: snap() });
    const { container } = mount();
    expect(container.textContent).toContain('成员');

    const row = rowOf(container, 'survey-ustk');
    expect(row.className).toContain('items-baseline');
    expect(row.className).not.toContain('items-center');
  });
});

/**
 * 看板滚动容器与滚动条间距契约（2026-10-10 用户实拍：「tower rail内容右侧和滚动条挨上了」）。
 *
 * 事故根因：
 *   展开看板父容器带 `px-3`，而内部列表直接使用了无内边距的滚动容器；当任务/名册行数
 *   超过限高（`max-h-[440px]`）触发纵向滚动时，右对齐的状态文字（`merged`/`active`）
 *   与计数徽标直接顶到滚动条左侧（0px 间距，视觉完全挨上贴死）。
 *
 * 修复与契约规范：
 *   ① `-mr-3 pr-3`：将滚动容器拉至卡片右边缘（负边距抵消父容器内缩），同时在内容区内
 *      注入 12px（`pr-3`）安全内边距，使内容右侧与 4px 滚动条保持 8px+ 充裕呼吸间隙，
 *      且与下方新鲜度/操作行右边缘像素级对齐。
 *   ② `scroll-quiet`：内嵌滚动容器必须选边静默滚动条（契约 357），交互淡显，杜绝系统粗滑块。
 *   ③ `overflow-y-auto` + `overscroll-contain`：仅允许纵向滚动，防止滚动链穿透到消息流。
 */
describe('TowerRail · 看板滚动容器与滚动条间距（契约 357 与防挨上守卫）', () => {
  beforeEach(() => {
    SID = `s-tower-rail-scroll-${++sidSeq}`;
    useChatStore.setState({ settings: { language: 'zh' } as never, sessions: [], ui: {}, dismissedTower: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) root.unmount();
    document.body.innerHTML = '';
  });

  it('★ 看板滚动容器必须带 -mr-3 pr-3 安全留白，且挂载 scroll-quiet 与 overscroll-contain（契约 357）', () => {
    setSession('idle', { towerSnapshot: snap() });
    const { container } = mount();
    // 点击展开行条
    const toggle = container.querySelector('button');
    expect(toggle, '未找到行条折叠切换按钮').not.toBeNull();
    act(() => {
      toggle!.click();
    });

    // 查找包含 440px 限高的滚动容器
    const scroller = [...container.querySelectorAll('div')].find((d) =>
      (d.className ?? '').includes('max-h-[440px]'),
    );
    expect(scroller, '未找到看板滚动容器：结构漂移或未展开').toBeDefined();

    const cls = scroller!.className;
    // 1. -mr-3 与 pr-3：右侧负边距贴齐卡片边框 + 内部留白，彻底根除内容贴紧滚动条
    expect(cls, '看板滚动容器必须挂载 -mr-3 将滚动条推到卡片右边缘').toContain('-mr-3');
    expect(cls, '看板滚动容器必须挂载 pr-3 为右侧文字提供 12px 安全呼吸空间').toContain('pr-3');

    // 2. 契约 357：内嵌滚动容器必须选边 .scroll-quiet
    expect(cls, '看板滚动容器必须显式声明 .scroll-quiet 契约类名（契约 357）').toContain('scroll-quiet');

    // 3. 溢出与防穿透控制
    expect(cls, '看板滚动容器必须使用 overflow-y-auto 单向纵向滚动').toContain('overflow-y-auto');
    expect(cls, '看板滚动容器必须使用 overscroll-contain 杜绝穿透到对话流').toContain('overscroll-contain');
  });
});

describe('TowerRail · 底栏单行（新鲜度 + 刷新 + 动作）', () => {
  beforeEach(() => {
    SID = `s-tower-rail-footer-${++sidSeq}`;
    useChatStore.setState({ settings: { language: 'zh' } as never, sessions: [], ui: {}, dismissedTower: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) root.unmount();
    document.body.innerHTML = '';
  });

  it('★ 新鲜度与动作同处一行，且「展开即刷新」已被可点的刷新按钮取代', () => {
    setSession('idle', { towerSnapshot: snap() });
    const { container } = mount();
    act(() => {
      container.querySelector('button')!.click();
    });

    // 文案必须带动词：裸「4s 前」没有主语，会被读成「任务跑了 4s」。
    expect(container.textContent).toContain('最后同步');
    expect(container.textContent).not.toContain('数据截至');
    // 值是**精确时间点**（HH:MM），不是相对年龄。
    expect(container.textContent).toMatch(/最后同步 \d{2}:\d{2}/);
    expect(container.textContent).not.toMatch(/最后同步 \S+ 前/);
    expect(container.textContent).not.toContain('展开即刷新');

    const refresh = container.querySelector('button[aria-label="刷新塔看板"]');
    expect(refresh, '底栏必须有一颗刷新按钮（旧实现只有一句「展开即刷新」的死文案）').not.toBeNull();

    // **单行**：新鲜度 + 刷新 + 汇报 + 收尾 必须是同一个容器的子节点
    //（旧实现是两行、两条分割线，纵向多吃 ~34px —— 用户报障「很占空间」）。
    const row = refresh!.parentElement!;
    expect(row.textContent).toContain('最后同步');
    expect(row.textContent).toContain('汇报');
    expect(row.textContent).toContain('收尾');
    expect([...row.children].some((el) => el.className.includes('flex-1'))).toBe(true);
  });
});

describe('TowerRail · 任务状态与角色国际化（契约 24/206）', () => {
  it('★ 中文下任务状态与成员角色完成本地化映射', () => {
    const s: TowerSnapshot = {
      ...snap(),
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
    };
    setSession('idle', { towerSnapshot: s });
    const { container } = mount();
    const toggle = container.querySelector('button');
    act(() => {
      toggle!.click();
    });
    expect(container.textContent).toContain('已合并');
    expect(container.textContent).toContain('已完成');
    expect(container.textContent).toContain('执行者');
    expect(container.textContent).toContain('评审者');
  });

  it('★ 英文下渲染为英文原语', () => {
    const s: TowerSnapshot = {
      ...snap(),
      missions: [
        {
          id: 'M1', title: 'task 1', kind: 'build', status: 'merged',
          branch: 'b1', worktree: 'wt-1', deps: [], tasksDone: 5, tasksTotal: 5, tasksDropped: 0, blockerCount: 0,
        },
      ],
      roster: [
        { name: 'worker-1', kind: 'worker', missionId: 'M1', died: false, stoppedByUser: false },
      ],
    };
    setSession('idle', { towerSnapshot: s }, 'en');
    const { container } = mount();
    const toggle = container.querySelector('button');
    act(() => {
      toggle!.click();
    });
    expect(container.textContent).toContain('merged');
    expect(container.textContent).toContain('worker');
  });

  it('★ 成员死亡与停止：左侧图标展示 💀 与 🛑，右侧不再堆叠文本保对齐（契约 356）', () => {
    const s: TowerSnapshot = {
      ...snap(),
      roster: [
        { name: 'worker-dead', kind: 'worker', missionId: 'M1', died: true, stoppedByUser: false },
        { name: 'reviewer-stopped', kind: 'reviewer', missionId: 'M2', died: true, stoppedByUser: true },
      ],
    };
    setSession('idle', { towerSnapshot: s });
    const { container } = mount();
    const toggle = container.querySelector('button');
    act(() => {
      toggle!.click();
    });
    // 图标在场
    expect(container.textContent).toContain('💀');
    expect(container.textContent).toContain('🛑');
    // 右侧不再堆叠「意外死亡」/「已停止」文本破坏对齐
    expect(container.textContent).not.toContain('意外死亡');
    expect(container.textContent).not.toContain('已停止');
  });
});

describe('TowerRail · 收起态右侧态势（方案 A：去彩球密码串 + 右对齐有效进度）', () => {
  beforeEach(() => {
    SID = `s-tower-rail-summary-${++sidSeq}`;
    useChatStore.setState({ settings: { language: 'zh' } as never, sessions: [], ui: {}, dismissedTower: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = '';
  });

  it('★ 混合多态看板：收起态主行右对齐显示「已合并 7/10」，不含任何彩球 Emoji 与「N 任务」', () => {
    const mk = (id: string, status: string) => ({
      id, title: `t-${id}`, kind: 'build' as const, status,
      branch: `b-${id}`, worktree: `wt-${id}`, deps: [], tasksDone: 0, tasksTotal: 0, tasksDropped: 0, blockerCount: 0,
    });
    const s: TowerSnapshot = {
      ...snap(),
      missions: [
        ...Array.from({ length: 7 }, (_, i) => mk(`M${i + 1}`, 'merged')),
        mk('M8', 'active'),
        mk('M9', 'planned'),
        mk('M10', 'completed'),
        mk('M11', 'abandoned'),
      ],
    };
    setSession('idle', { towerSnapshot: s });
    const { container } = mount();
    const summary = container.querySelector('[data-tower-rail-summary="1"]') as HTMLElement | null;
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toBe('已合并 7/10');
    for (const emoji of ['✅', '🔵', '🟡', '🟢', '🚫', '🔴']) {
      expect(summary!.textContent).not.toContain(emoji);
    }
    // 右对齐（契约 542）：summary 落在指标列（RailMetrics）里，指标列前必须有 flex-1
    // 弹性留白撑开器 —— 这样它才恒贴 R-56 那条竖线，而不是跟着文本长度浮动。
    const metrics = summary!.closest('[data-rail-metrics]') as HTMLElement | null;
    expect(metrics).not.toBeNull();
    expect(metrics!.previousElementSibling?.className).toContain('flex-1');
  });

  it('★ 阻塞 + 实时在跑并存：按「阻塞 1 · 2 在跑 · 已合并 0/2」着色输出，全部合并出绿色 ✓', () => {
    const mk = (id: string, status: string) => ({
      id, title: `t-${id}`, kind: 'build' as const, status,
      branch: `b-${id}`, worktree: `wt-${id}`, deps: [], tasksDone: 0, tasksTotal: 0, tasksDropped: 0, blockerCount: 0,
    });
    setSession('running', {
      towerRunning: 2,
      towerSnapshot: { ...snap(), missions: [mk('M1', 'blocked'), mk('M2', 'active')] },
    });
    const { container } = mount();
    const summary = container.querySelector('[data-tower-rail-summary="1"]')!;
    expect(summary.textContent).toBe('阻塞 1 · 2 在跑 · 已合并 0/2');
    expect(summary.querySelector('.text-err')?.textContent).toBe('阻塞 1');
    expect(summary.querySelector('.text-accent')?.textContent).toBe('2 在跑');

    act(() => {
      setSession('idle', {
        towerRunning: 0,
        towerSnapshot: { ...snap(), missions: [mk('M1', 'merged'), mk('M2', 'abandoned')] },
      });
    });
    expect(summary.textContent).toBe('✓ 已合并 1');
    expect(summary.querySelector('.text-ok')?.textContent).toBe('✓ 已合并 1');
  });

  it('★ 会话运行中点击「汇报」走统一等待队列而非裸发 sendPromptTo', async () => {
    const origSend = useChatStore.getState().sendPromptTo;
    const origEnqueue = useChatStore.getState().enqueueTo;
    const sendSpy = vi.fn(async (..._args: unknown[]) => undefined);
    const enqueueSpy = vi.fn(async (..._args: unknown[]) => true);
    useToastStore.setState({ active: null });
    try {
      setSession('running');
      useChatStore.setState({ sendPromptTo: sendSpy as never, enqueueTo: enqueueSpy as never });
      const { container } = mount();
      // 展开行条并点击「汇报」
      const headerBtn = container.querySelector('button');
      act(() => {
        headerBtn!.click();
      });
      const reportBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('汇报'));
      expect(reportBtn).toBeTruthy();
      await act(async () => {
        reportBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(sendSpy).not.toHaveBeenCalled();
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy.mock.calls[0]![0]).toBe(SID);
      expect(useToastStore.getState().active?.message).toBe(translate('queueAddedToast'));
    } finally {
      useChatStore.setState({ sendPromptTo: origSend, enqueueTo: origEnqueue });
      useToastStore.setState({ active: null });
    }
  });
});
