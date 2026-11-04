// @vitest-environment jsdom
/**
 * BackgroundRail 组件测试：图标对齐、隐藏悬浮与 Tip、右侧对齐守卫与折叠展开。
 * 契约 502：仅有 bgPending 计数、无任务级明细时也必须产出 counts-only 行条。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { BackgroundTaskView } from '@shared/backgroundTask';
import { spacePx, widthPx } from '../test-utils/spacing';
import { BackgroundRail, useBackgroundRailData, type BackgroundRailData } from './BackgroundRail';
import { useChatStore } from '../store/chatStore';

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const SID = 's-bg-rail-test';

const sampleTasks: BackgroundTaskView[] = [
  {
    id: 'task-1',
    engine: 'claude',
    kind: 'subagent',
    status: 'running',
    title: 'subagent working on tests',
    startedAt: Date.now() - 5000,
    updatedAt: Date.now(),
    elapsedMs: 5000,
    eventCount: 4,
    cancellable: false,
    tracking: 'detached',
    source: 'engine',
    link: { messageId: 'msg-1' },
  },
  {
    id: 'task-2',
    engine: 'claude',
    kind: 'terminal',
    status: 'running',
    title: 'npm run build',
    startedAt: Date.now() - 10000,
    updatedAt: Date.now(),
    elapsedMs: 10000,
    eventCount: 8,
    cancellable: false,
    tracking: 'detached',
    source: 'engine',
    progressText: 'building...',
  },
];

const railData: BackgroundRailData = {
  tasks: sampleTasks,
  signature: 'sig-test-1',
  source: 'native',
};

function BackgroundRailDataProbe(): JSX.Element {
  const data = useBackgroundRailData(SID);
  return <>{data?.tasks.map((task) => task.id).join(',') ?? ''}</>;
}

/** 数据源探针：`<source>:<tasks.length>:<signature>`（无数据 = 空串）。 */
function BackgroundRailSourceProbe(): JSX.Element {
  const data = useBackgroundRailData(SID);
  return <>{data ? `${data.source}:${data.tasks.length}:${data.signature}` : ''}</>;
}

describe('BackgroundRail 对齐、隐藏与展开测试', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useChatStore.setState({
      settings: { language: 'zh' } as never,
      sessions: [{ id: SID, status: 'running', title: 't', cwd: '/workspace', engine: 'claude' } as never],
      ui: { [SID]: { backgroundTasks: { generation: 1, tasks: sampleTasks } } } as never,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('外层带有 group，且主行和展开行右侧均具有 pr-8 对齐守卫', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });

    const outer = host.firstElementChild as HTMLElement;
    expect(outer.className).toContain('group');

    // 主行
    const mainRow = outer.querySelector('.relative') as HTMLElement;
    expect(mainRow).not.toBeNull();
    expect(mainRow.className).toContain('pr-8');

    // 点击展开
    const expandBtn = mainRow.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn.click();
    });

    // 展开行也有 pr-8
    const taskButtons = outer.querySelectorAll('button.text-left');
    expect(taskButtons.length).toBeGreaterThan(1);
    const subRowBtn = taskButtons[1] as HTMLElement;
    expect(subRowBtn.className).toContain('pr-8');
  });

  it('主行图标与展开行的子代理图标槽均具备 h-4 w-4 居中对齐结构', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });

    const expandBtn = host.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    await act(async () => {
      expandBtn.click();
    });

    // 主行图标槽
    const mainIconSpan = host.querySelector('.relative button span.shrink-0') as HTMLElement;
    expect(mainIconSpan.className).toContain('h-4');
    expect(mainIconSpan.className).toContain('w-4');
    expect(mainIconSpan.className).toContain('items-center');
    expect(mainIconSpan.className).toContain('justify-center');

    // 展开行任务图标槽（各子任务第一项图标）
    const subtaskIconSpans = host.querySelectorAll('button.text-left span.h-4.w-4');
    expect(subtaskIconSpans.length).toBe(3); // 1 个主行 + 2 个展开行
    for (const span of subtaskIconSpans) {
      expect(span.className).toContain('h-4');
      expect(span.className).toContain('w-4');
      expect(span.className).toContain('items-center');
      expect(span.className).toContain('justify-center');
    }
  });

  it('隐藏按钮具备绝对定位与悬浮 opacity-0 样式，并配置 Tip 提示', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });

    const dismissBtn = host.querySelector('button[aria-label="隐藏这条后台任务栏（任务有变化后自动恢复）"]') as HTMLButtonElement;
    expect(dismissBtn).not.toBeNull();
    expect(dismissBtn.className).toContain('absolute');
    expect(dismissBtn.className).toContain('right-1');
    expect(dismissBtn.className).toContain('opacity-0');
    expect(dismissBtn.className).toContain('group-hover:opacity-100');
    // 隐藏动作的图形恒为 EyeOff（共享原语）；X 只属于弹窗关闭，绝不出现在行条隐藏槽。
    expect(dismissBtn.querySelector('[data-rail-hide-icon]')).not.toBeNull();
    expect(dismissBtn.querySelector('.lucide-eye-off')).not.toBeNull();
    expect(dismissBtn.querySelector('.lucide-x')).toBeNull();

    // 点击隐藏触发 store 更新
    await act(async () => {
      dismissBtn.click();
    });

    const state = useChatStore.getState();
    expect(state.ui[SID]?.backgroundRailDismissed).toBe('sig-test-1');
  });

  it('主行和展开行的数据排布顺序均为：事件数在耗时之前，最后是 Chevron', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });

    const expandBtn = host.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    await act(async () => {
      expandBtn.click();
    });

    // 主行按钮各子项顺序：标题 -> 8 事件 -> 耗时 -> Chevron
    const mainChildren = Array.from(expandBtn.children);
    const mainEventIdx = mainChildren.findIndex((el) => el.textContent?.includes('8 事件'));
    const mainElapsedIdx = mainChildren.findIndex((el) => /\d+(\.\d+)?s/.test(el.textContent ?? ''));
    expect(mainEventIdx).toBeGreaterThan(-1);
    expect(mainElapsedIdx).toBeGreaterThan(-1);
    expect(mainEventIdx).toBeLessThan(mainElapsedIdx);

    // 展开行的子任务 1 顺序：类别徽标 -> 标题 -> 4 事件 -> 耗时 -> ChevronRight
    const subBtn = host.querySelectorAll('button.text-left')[1] as HTMLButtonElement;
    const subChildren = Array.from(subBtn.children);
    const subEventIdx = subChildren.findIndex((el) => el.textContent?.includes('4 事件'));
    const subElapsedIdx = subChildren.findIndex((el) => /\d+(\.\d+)?s/.test(el.textContent ?? ''));
    expect(subEventIdx).toBeGreaterThan(-1);
    expect(subElapsedIdx).toBeGreaterThan(-1);
    expect(subEventIdx).toBeLessThan(subElapsedIdx);

    // 展开行的 ChevronRight 图标存在且尺寸为 12
    const chevronRights = host.querySelectorAll('svg.lucide-chevron-right');
    expect(chevronRights.length).toBe(2);
  });

  it('原生台账排除有专属 rail 的 workflow / Tower，普通后台任务仍保留', async () => {
    useChatStore.setState({
      ui: {
        [SID]: {
          backgroundTasks: {
            structuralRevision: 1,
            tasks: [
              { ...sampleTasks[0]!, id: 'workflow', kind: 'workflow' },
              { ...sampleTasks[0]!, id: 'tower', detail: { agentType: 'tower-worker' } },
              { ...sampleTasks[1]!, id: 'ordinary' },
            ],
          },
        },
      },
    } as never);

    await act(async () => {
      root.render(<BackgroundRailDataProbe />);
    });
    expect(host.textContent).toBe('ordinary');
  });

  it('★ 只有 bgPending 计数、无任务级明细时仍产出 counts 行条（不得与输入框 placeholder 分叉）', async () => {
    useChatStore.setState({
      ui: { [SID]: { messages: [], bgPending: { alive: 1, pending: 0 } } } as never,
    });

    await act(async () => {
      root.render(<BackgroundRailSourceProbe />);
    });
    expect(host.textContent).toBe('counts:0:bgPending:1:0');
  });

  it('★ 台账存在但条目全被专属 rail 过滤（workflow）→ 不再出 counts 死行条（dsh 实证）', async () => {
    useChatStore.setState({
      ui: {
        [SID]: {
          messages: [],
          bgPending: { alive: 1, pending: 0 },
          backgroundTasks: {
            generation: 1,
            structuralRevision: 1,
            tasks: [{ ...sampleTasks[0]!, id: 'wf-run', kind: 'workflow' }],
          },
        },
      },
    } as never);

    await act(async () => {
      root.render(<BackgroundRailSourceProbe />);
    });
    // 在途 workflow 已由专属 rail 承载；通用 rail 不得再出一行不可展开的「运行中」。
    expect(host.textContent).toBe('');
  });

  it('计数归零且台账权威为空 → 仍不渲染（旧「绝不回落派生」语义不变）', async () => {
    useChatStore.setState({
      ui: {
        [SID]: {
          messages: [],
          bgPending: { alive: 0, pending: 0 },
          backgroundTasks: { generation: 1, structuralRevision: 1, tasks: [] },
        },
      },
    } as never);

    await act(async () => {
      root.render(<BackgroundRailSourceProbe />);
    });
    expect(host.textContent).toBe('');
  });

  it('counts 行条：显示「运行中」与在途计数，且不提供展开（无明细可展开）', async () => {
    const countsData: BackgroundRailData = {
      tasks: [],
      signature: 'bgPending:2:1',
      source: 'counts',
      counts: { alive: 2, pending: 1 },
    };

    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={countsData} />);
    });

    expect(host.textContent).toContain('后台任务');
    expect(host.textContent).toContain('运行中');
    expect(host.textContent).toContain('(3)');
    // 无明细 → 无展开入口（不伪造一个点了没反应的 chevron）
    expect(host.querySelector('button[aria-label="展开后台任务"]')).toBeNull();
    // 进行态星芒环绕仍在
    expect(host.querySelector('svg.lucide-activity')).not.toBeNull();
  });

  it('展开详情提示与标题首字同列（36px，契约 256）', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });
    const mainRow = host.querySelector('.relative') as HTMLElement;
    const expandBtn = mainRow.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    await act(async () => {
      expandBtn.click();
    });

    // 标题首字 = 主行 pl + 按钮 pl + 16px 类别图标 + 按钮 gap。
    const title = host.querySelector('[data-rail-first-text]') as HTMLElement;
    expect(title).not.toBeNull();
    const icon = expandBtn.querySelector('span.h-4') as HTMLElement;
    const titleInset = spacePx(mainRow.className, 'pl')
      + spacePx(expandBtn.className, 'pl')
      + widthPx(icon.className)
      + spacePx(expandBtn.className, 'gap');
    expect(titleInset).toBe(36);

    // 打开 task-2 的详情（有 progressText），提示必须与标题首字同列。
    const taskBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.className.includes('pl-3 pr-8') && b.textContent?.includes('npm run build'),
    ) as HTMLButtonElement | undefined;
    expect(taskBtn).toBeTruthy();
    await act(async () => {
      taskBtn!.click();
    });
    const hint = host.querySelector('[data-rail-hint]') as HTMLElement | null;
    expect(hint).not.toBeNull();
    expect(spacePx(hint!.className, 'pl')).toBe(36);
  });
});
