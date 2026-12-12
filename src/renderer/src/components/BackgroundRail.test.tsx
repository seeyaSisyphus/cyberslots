// @vitest-environment jsdom
/**
 * BackgroundRail 组件测试：图标对齐、隐藏悬浮与 Tip、右侧对齐守卫与折叠展开。
 * 契约 502：仅有 bgPending 计数、无任务级明细时也必须产出 counts-only 行条。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { BackgroundTaskView } from '@shared/backgroundTask';
import { DESKTOP_INTERACTION_HOST, readRailOpen } from '@shared/interactionState';
import { spacePx, widthPx } from '../test-utils/spacing';
import { BackgroundRail, useBackgroundRailData, type BackgroundRailData } from './BackgroundRail';
import { useChatStore } from '../store/chatStore';
import { resetInteractionStateForTest, useInteractionStateStore } from '../store/interactionStateStore';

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
    // 展开偏好按会话持久化在 Zustand，localStorage.clear 清不掉，逐用例显式清账。
    resetInteractionStateForTest();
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

  it('主行与展开行都经行壳原语：对称 pr-3（12px）且无右端空尾标槽', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });

    const mainRow = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(mainRow).not.toBeNull();
    expect(mainRow.className).toContain('pr-3');
    expect(mainRow.className).not.toContain('pr-8');

    const expandBtn = mainRow.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn.click();
    });

    // 展开行也走同一行壳（RailRow）：对称 pr-3，不再保留右端 16px 尾标占位
    const subRowBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b !== expandBtn && b.querySelector('[data-rail-lead]'),
    ) as HTMLElement;
    expect(subRowBtn).toBeTruthy();
    expect(subRowBtn.className).toContain('pr-3');
    expect(subRowBtn.querySelector('[data-rail-trail]')).toBeNull();
  });

  it('主行图标与展开行的子代理图标槽均具备 h-4 w-4 居中对齐结构', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });

    const expandBtn = host.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    await act(async () => {
      expandBtn.click();
    });

    // 主行与全部展开行都用同一个 16px 行首图标槽原语（RailLeadIcon）
    const leadSlots = host.querySelectorAll('[data-rail-lead]');
    expect(leadSlots.length).toBe(3); // 1 个主行 + 2 个展开行
    for (const span of leadSlots) {
      expect(span.className).toContain('h-4');
      expect(span.className).toContain('w-4');
      expect(span.className).toContain('items-center');
      expect(span.className).toContain('justify-center');
    }
  });

  it('隐藏按钮位于最右滑出槽（常态 w-0 opacity-0，hover 滑出 w-5 opacity-100），并配置 Tip 提示', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });

    const dismissSlot = host.querySelector('[data-rail-dismiss-slot]') as HTMLElement;
    expect(dismissSlot).not.toBeNull();
    expect(dismissSlot.className).toContain('w-0');
    expect(dismissSlot.className).toContain('-ml-2');
    expect(dismissSlot.className).toContain('opacity-0');
    expect(dismissSlot.className).toContain('group-hover:w-5');
    expect(dismissSlot.className).toContain('group-hover:opacity-100');

    const dismissBtn = host.querySelector('button[aria-label="隐藏这条后台任务栏（任务有变化后自动恢复）"]') as HTMLButtonElement;
    expect(dismissBtn).not.toBeNull();
    expect(dismissBtn.className).toContain('h-5');
    expect(dismissBtn.className).toContain('w-5');
    expect(dismissBtn.className).not.toContain('absolute');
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

  it('结构统一（设计 1）：行首是类别图标，折叠箭头紧跟标题后在主按钮内；同类数据落指标列', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });

    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    const expandBtn = host.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;

    // 行首第一项是 16px 类别图标槽
    const firstChild = expandBtn.firstElementChild as HTMLElement;
    expect(firstChild.hasAttribute('data-rail-lead')).toBe(true);
    expect(firstChild.querySelector('.lucide-activity')).not.toBeNull();

    // 折叠箭头紧跟标题/角标后，位于主行按钮内（右端不再单占尾标列）
    expect(header.querySelector('[data-rail-trail]')).toBeNull();
    const chevron = expandBtn.querySelector('[data-rail-chevron]') as SVGElement;
    expect(chevron).not.toBeNull();
    expect(chevron.classList.contains('rotate-90')).toBe(false);

    // 收起态主行：包含当前主任务标题，指标列事件数在耗时之前，整体落 RailMetrics（常态贴 R-12）。
    expect(header.textContent).toContain('npm run build');
    const mainMetrics = header.querySelector('[data-rail-metrics]') as HTMLElement;
    expect(mainMetrics).not.toBeNull();
    const mainTexts = Array.from(mainMetrics.children).map((el) => el.textContent ?? '');
    expect(mainTexts[0]).toContain('8 事件');
    expect(/\d+(\.\d+)?s/.test(mainTexts[mainTexts.length - 1] ?? '')).toBe(true);

    await act(async () => {
      expandBtn.click();
    });
    expect(chevron.classList.contains('rotate-90')).toBe(true);

    // 展开态主行只保留「后台任务 (2)」，隐藏单任务标题与事件/耗时（列表已在下方完整展示）。
    expect(header.textContent).toContain('后台任务');
    expect(header.textContent).toContain('(2)');
    expect(header.textContent).not.toContain('npm run build');
    expect(header.textContent).not.toContain('8 事件');
    expect(header.querySelector('[data-rail-metrics]')).toBeNull();

    // 展开行：类别图标 → 类别 Chip → 标题 → 指标列（4 事件 / 耗时）；右缘直接贴 pr-3
    const subBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b !== expandBtn && b.querySelector('[data-rail-lead]'),
    ) as HTMLButtonElement;
    const tagEl = Array.from(subBtn.children)[1] as HTMLElement;
    expect(tagEl.textContent?.trim()).toBe('子代理');
    // 类别 Chip：精细中性线框 Chip（border-line + text-ink-soft），不得复用 disabled 死灰底
    expect(tagEl.className).toContain('border-line');
    expect(tagEl.className).toContain('text-ink-soft');
    expect(tagEl.className).not.toContain('bg-bg-active');
    expect(tagEl.className).not.toContain('text-ink-faint');

    const subMetrics = subBtn.querySelector('[data-rail-metrics]') as HTMLElement;
    const subTexts = Array.from(subMetrics.children).map((el) => el.textContent ?? '');
    expect(subTexts[0]).toContain('4 事件');
    expect(/\d+(\.\d+)?s/.test(subTexts[subTexts.length - 1] ?? '')).toBe(true);
    expect(subBtn.querySelector('[data-rail-trail]')).toBeNull();

    // 再次收起：主行恢复展示当前任务标题与指标列
    await act(async () => {
      expandBtn.click();
    });
    expect(header.textContent).toContain('npm run build');
    expect(header.querySelector('[data-rail-metrics]')).not.toBeNull();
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
    // 不可展开只压有效值，不写用户偏好
    expect(readRailOpen(useInteractionStateStore.getState().railSnapshot, DESKTOP_INTERACTION_HOST, SID, 'background')).toBeUndefined();
    // 进行态星芒环绕仍正常
    expect(host.querySelector('svg.lucide-activity')).not.toBeNull();
  });

  it('展开详情提示与标题首字同列（36px，契约 542 统一口径）', async () => {
    await act(async () => {
      root.render(<BackgroundRail sessionId={SID} data={railData} />);
    });
    const mainRow = host.querySelector('[data-rail-header]') as HTMLElement;
    const expandBtn = mainRow.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    await act(async () => {
      expandBtn.click();
    });

    // 标题首字 = 行壳 pl (12) + 16px 类别图标槽 + 8px 间距 = 36（全行条唯一口径）
    const title = host.querySelector('[data-rail-first-text]') as HTMLElement;
    expect(title).not.toBeNull();
    const icon = expandBtn.querySelector('[data-rail-lead]') as HTMLElement;
    const titleInset = spacePx(mainRow.className, 'pl')
      + spacePx(expandBtn.className, 'pl')
      + widthPx(icon.className)
      + spacePx(expandBtn.className, 'gap');
    expect(titleInset).toBe(36);

    // 打开 task-2 的详情（有 progressText），提示必须与标题首字同列（36px）。
    const taskBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b !== expandBtn && b.textContent?.includes('npm run build'),
    );
    expect(taskBtn).toBeTruthy();
    await act(async () => {
      taskBtn!.click();
    });
    const hint = host.querySelector('[data-rail-hint]') as HTMLElement | null;
    expect(hint).not.toBeNull();
    expect(spacePx(hint!.className, 'pl')).toBe(36);
    expect(spacePx(hint!.className, 'pr')).toBe(12);
  });

  it('★ 仅宿主 XAgent 写过台账（engineStructuralRevision: 0）且已剪枝时，bgPending 仍回落 counts 行条（契约 502）', async () => {
    useChatStore.setState({
      ui: {
        [SID]: {
          messages: [],
          bgPending: { alive: 1, pending: 0 },
          backgroundTasks: { generation: 1, structuralRevision: 2, engineStructuralRevision: 0, tasks: [] },
        },
      },
    } as never);

    await act(async () => {
      root.render(<BackgroundRailSourceProbe />);
    });
    expect(host.textContent).toBe('counts:0:bgPending:1:0');
  });

  it('★ 无引擎台账且宿主 XAgent 与引擎后台卡并存时合并展示两者，且不重复派生 xagent 消息卡', async () => {
    const now = Date.now();
    useChatStore.setState({
      ui: {
        [SID]: {
          messages: [
            {
              kind: 'tool_call',
              id: 'msg-xagent',
              toolCallId: 'xagent:xa-1',
              toolName: 'xagent',
              toolKind: 'task',
              title: 'XAgent duplicate',
              status: 'in_progress',
              createdAt: now - 3000,
              content: { background: true, subagent: { agentType: 'Kimi' } },
            },
            {
              kind: 'tool_call',
              id: 'msg-sub',
              toolCallId: 'call-sub-1',
              toolName: 'invoke_subagent',
              toolKind: 'task',
              title: 'Native Auditor',
              status: 'in_progress',
              createdAt: now - 2000,
              content: { background: true, subagent: { agentType: 'self' } },
            },
          ],
          bgPending: { alive: 1, pending: 0 },
          backgroundTasks: {
            generation: 1,
            structuralRevision: 1,
            engineStructuralRevision: 0,
            tasks: [
              {
                id: 'xagent:xa-1',
                engine: 'kimi',
                kind: 'subagent',
                status: 'running',
                title: 'Kimi · reviewer',
                startedAt: now - 3000,
                updatedAt: now,
                cancellable: true,
                tracking: 'live',
                source: 'derived',
                owner: 'host',
              },
            ],
          },
        },
      },
    } as never);

    await act(async () => {
      root.render(<BackgroundRailDataProbe />);
    });
    expect(host.textContent).toBe('xagent:xa-1,msg-sub');
  });

  it('★ 原生台账任务仅带 link.toolCallId 时，点击展开行自动反查消息 id 并定位滚动', async () => {
    const anchor = document.createElement('div');
    anchor.setAttribute('data-msg-id', 'msg-sub-locate');
    const decoyGroup = document.createElement('div');
    decoyGroup.setAttribute('data-tool-group', '');
    decoyGroup.setAttribute('data-msg-id', 'msg-sub-locate');
    let scrolled = false;
    let decoyScrolled = false;
    anchor.scrollIntoView = () => {
      scrolled = true;
    };
    decoyGroup.scrollIntoView = () => {
      decoyScrolled = true;
    };
    document.body.appendChild(anchor);
    document.body.appendChild(decoyGroup);
    try {
      useChatStore.setState({
        ui: {
          [SID]: {
            messages: [
              {
                kind: 'tool_call',
                id: 'msg-sub-locate',
                toolCallId: 'call-sub-locate',
                toolName: 'invoke_subagent',
                toolKind: 'task',
                title: 'Auditor',
                status: 'in_progress',
                createdAt: Date.now() - 1000,
              },
            ],
          },
        },
      } as never);
      const dataByCallId: BackgroundRailData = {
        tasks: [
          {
            ...sampleTasks[0]!,
            id: 'subagent:call-sub-locate',
            title: 'Auditor',
            link: { toolCallId: 'call-sub-locate' },
          },
        ],
        signature: 'sig-locate',
        source: 'native',
      };
      await act(async () => {
        root.render(<BackgroundRail sessionId={SID} data={dataByCallId} />);
      });
      const expandBtn = host.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
      await act(async () => {
        expandBtn.click();
      });
      const subRow = Array.from(host.querySelectorAll('button')).find(
        (b) => b !== expandBtn && b.textContent?.includes('Auditor'),
      ) as HTMLButtonElement;
      await act(async () => {
        subRow.click();
      });
      expect(scrolled).toBe(true);
      expect(decoyScrolled).toBe(false);
      expect(useChatStore.getState().searchHighlight).toMatchObject({
        sessionId: SID,
        messageId: 'msg-sub-locate',
      });
    } finally {
      useChatStore.setState({ searchHighlight: null });
      anchor.remove();
      decoyGroup.remove();
    }
  });
});
