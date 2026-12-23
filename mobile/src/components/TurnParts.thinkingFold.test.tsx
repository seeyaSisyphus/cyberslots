// @vitest-environment jsdom
/**
 * ActivityGroup 思考展开状态跨越活动窗 ↔ 完成摘要边界的回归测试：
 * 用户手动展开一条已结束的 thinking 后，迟到的 thinking 流式开始→结束
 * 不应把用户展开的正文折回单行摘要。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ToolGroupItemOf } from '@shared/turnFold';
import { foldDefaults } from '@shared/transcriptFold';
import type { RemoteMessage } from '../rpc/protocol';
import { setJumpTarget } from '../services/jumpLockSignal';

type ToolGroupItem = ToolGroupItemOf<RemoteMessage>;
import { ActivityGroup } from './ActivityGroup';
import { StreamFoldContext } from './streamContext';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  setJumpTarget(null);
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers();
});

type Thinking = Extract<ToolGroupItem['entries'][number], { kind: 'thinking' }>;
type ReadTool = Extract<ToolGroupItem['entries'][number], { kind: 'tool_call' }>;

function thinking(id: string, streaming: boolean, text: string, createdAt: number): Thinking {
  return {
    kind: 'thinking',
    id,
    turnId: 1,
    text,
    streaming,
    createdAt,
    durationMs: streaming ? undefined : 1000,
  } as Thinking;
}

function readTool(id: string, status: 'completed' | 'in_progress' | 'failed', createdAt: number): ReadTool {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: id,
    title: id,
    toolKind: 'read',
    toolName: 'read',
    status,
    createdAt,
  } as ReadTool;
}

function executeTool(id: string, createdAt: number, groupSummary?: string): ReadTool {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: id,
    title: 'npm test',
    toolKind: 'execute',
    toolName: 'bash',
    status: 'completed',
    createdAt,
    ...(groupSummary ? { groupSummary } : {}),
  } as ReadTool;
}

function group(entries: ToolGroupItem['entries']): ToolGroupItem {
  return { type: 'tools', id: 'tools-t1', entries };
}

function clickButtonWithText(container: HTMLElement, text: string): void {
  const button = [...container.querySelectorAll('button')].find((el) => el.textContent?.includes(text));
  if (!button) throw new Error(`button containing ${JSON.stringify(text)} not found`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('mobile activity tail hold', () => {
  it('holdOpen 保持活动窗：工具间隙原位显示 Working（停扫停表保留时间），下一工具续写同一组', async () => {
    vi.setSystemTime(1000);
    const entries = [readTool('t1', 'completed', 1000)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).not.toContain('Exploring');
    expect(container.textContent).not.toContain('Read 1 file');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.textContent).not.toContain('1 step · 5s');

    await act(async () => {
      root.render(<ActivityGroup group={group([...entries, readTool('t2', 'in_progress', 1200)])} holdOpen />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('exploring');
    expect(container.textContent?.split('Exploring').length).toBe(2); // 只有一份顶栏
    expect(container.textContent).not.toContain('Working');
    expect(container.querySelector('.tool-scan')).toBeTruthy();
    expect(container.textContent).toContain('2 steps ·');
    expect(container.textContent).toContain('t2');
  });

  it('holdOpen 翻转 false：摘要立即接顶栏（静线收拢），220ms 后预览卸载，后续帧不再重开', async () => {
    const entries = [readTool('t1', 'completed', 1000)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.textContent).toContain('Working');

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen={false} />);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).not.toContain('t1');

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen={false} />);
    });
    expect(container.textContent?.split('Read 1 file').length).toBe(2);
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
  });

  it('超过三行的收拢过渡不显示查看全部入口，避免动画中反向展开', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => readTool(`collapse-${i}`, 'completed', 1000 + i));
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.querySelector('[data-activity-show-all]')).toBeTruthy();

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen={false} />);
    });
    expect(container.querySelector('[data-damped-collapse]')).toBeTruthy();
    expect(container.querySelector('[data-damped-collapse] [data-activity-show-all]')).toBeNull();
  });

  it('历史 / 冷启动（holdOpen 缺省且无在途条目）：首帧即静态摘要，不播活动窗', async () => {
    const entries = [readTool('t1', 'completed', 1000)];
    const { container } = await mount(<ActivityGroup group={group(entries)} />);
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).not.toContain('Exploring');
  });

  it('封口时用户正展开思考：落定到打开摘要，阅读现场不被收起', async () => {
    const entries = [readTool('t1', 'completed', 1000), thinking('th1', false, 'OLD REASONING BODY', 1100)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen={false} />);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });
});

describe('mobile thinking expand survives activity collapse', () => {
  it('keeps a user-expanded finished thought open when a later thinking ends', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const runningTool = readTool('t2', 'in_progress', 1200);
    const initial = group([doneTool, oldThought, runningTool]);

    const { container, root } = await mount(<ActivityGroup group={initial} />);

    // 活动窗内手动展开已结束的思考。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新的 thinking 正在流式写入同一工具组：不应覆盖用户展开的旧思考。
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, streamingThought])} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新 thinking 结束、工具组收拢为摘要：旧思考正文保持连续可见。
    const finishedTool = readTool('t2', 'completed', 1200);
    const finishedThought = thinking('th2', false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([doneTool, oldThought, finishedTool, finishedThought])} />);
    });
    expect(container.textContent).toContain('Read 2 files');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('keeps summary and thought expanded across a late streaming round-trip', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const initial = group([doneTool, oldThought]);

    const { container, root } = await mount(<ActivityGroup group={initial} />);

    // 完成态摘要：先展开摘要，再展开其中已结束的思考。
    clickButtonWithText(container, 'Read 1 file');
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到的 thinking 流式进入同一组：组重新切回活动窗，用户展开不能丢。
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, streamingThought])} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到 thinking 结束、组再次收拢为摘要：摘要与旧思考正文都保持展开。
    const finishedThought = thinking('th2', false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, finishedThought])} />);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('shows multiple user-expanded thoughts at the same time', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const runningTool = readTool('t2', 'in_progress', 1200);
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    const initial = group([doneTool, oldThought, runningTool, streamingThought]);

    const { container } = await mount(<ActivityGroup group={initial} />);

    // 默认全折叠（含流式）：流式思考只有同行单行预览，正文不自动展开。
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    const previews = [...container.querySelectorAll('[data-thinking-preview]')].map((el) => el.textContent);
    expect(previews).toContain('NEW REASONING BODY');
    const previewEl = container.querySelector('[data-thinking-preview]') as HTMLElement;
    expect(previewEl.style.maskImage || previewEl.style.webkitMaskImage).toBe('');
    expect(previewEl.className).toContain('truncate');

    // 先后展开历史思考和流式思考，两条正文应同时可见。
    clickButtonWithText(container, 'Thought for 1s');
    clickButtonWithText(container, 'Thinking');
    expect(container.textContent).toContain('OLD REASONING BODY');
    expect(container.textContent).toContain('NEW REASONING BODY');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(2);
  });

  it('活动窗内流式思考单行锁高：预览同行、窗口高度恒定，结束只换预览文案', async () => {
    const entries = [
      readTool('t1', 'completed', 1000),
      readTool('t2', 'completed', 1050),
      readTool('t3', 'completed', 1100),
      thinking('th1', true, '**第一段标题**\n内文\n\n**第二段标题**\n内文 B', 1200),
    ];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    const windowBox = (): HTMLElement | null => container.querySelector<HTMLElement>('[class*="transition-[height]"]');
    // 流式中：3 行视窗定高 60px，正文不自动展开，预览 = 最新已完成段落首行。
    // 能红：恢复「流式思考自动展开 / openInTail 解除定高」→ height 变为 ''，断言红。
    expect(windowBox()?.style.height).toBe('60px');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    expect(container.querySelector('[data-thinking-preview]')?.textContent).toBe('第二段标题');
    // 活动窗 ThinkRow 同样必须 w-full + min-w-0，长预览不得撑破 3 行视窗。
    const thinkRow = container.querySelector('[data-thinking-preview]')!.closest('button')!;
    expect(thinkRow.className).toContain('w-full');
    expect(thinkRow.className).toContain('min-w-0');

    // 思考结束：行外预览收拢不再外露，高度纹丝不动。
    const finished = [
      ...entries.slice(0, 3),
      thinking('th1', false, '**第一段标题**\n内文\n\n**第二段标题**\n内文 B', 1200),
    ];
    await act(async () => {
      root.render(<ActivityGroup group={group(finished)} holdOpen />);
    });
    expect(windowBox()?.style.height).toBe('60px');
    expect(container.querySelector('[data-thinking-preview]')).toBeNull();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
  });

  it('活动窗三行锁高，查看全部步骤后完整历史可达且可恢复（issue #49）', async () => {
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const entries = [...tools, thinking('th1', true, '标题\n正文', 2000)];
    const { container } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    const windowBox = (): HTMLElement | null => container.querySelector<HTMLElement>('[class*="transition-[height]"]');
    clickButtonWithText(container, 'Thinking');
    expect(container.textContent).toContain('正文');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(windowBox()?.style.height).toBe('60px');
    expect(windowBox()?.querySelectorAll('[data-msg-id]')).toHaveLength(3);
    expect(windowBox()?.style.maskImage || (windowBox()?.style as (CSSStyleDeclaration & { webkitMaskImage?: string }) | undefined)?.webkitMaskImage).toBeTruthy();
    expect(container.textContent).toContain('row-5');
    expect(container.textContent).not.toContain('row-3');
    expect(container.textContent).not.toContain('row-0');

    const showAll = container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!;
    expect(showAll.closest('[data-activity-mode]')).toBeTruthy();
    expect(showAll.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      showAll.click();
    });
    expect(showAll.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('row-0');
    expect(container.textContent).toContain('row-3');
    expect(windowBox()?.style.height).toBe('');
    expect(windowBox()?.style.maskImage || (windowBox()?.style as (CSSStyleDeclaration & { webkitMaskImage?: string }) | undefined)?.webkitMaskImage).toBeFalsy();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(windowBox()?.querySelector('[data-msg-id="th1"] [data-thinking-body]')).toBeTruthy();

    await act(async () => {
      showAll.click();
    });
    expect(showAll.getAttribute('aria-expanded')).toBe('false');
    expect(windowBox()?.style.height).toBe('60px');
    expect(container.textContent).not.toContain('row-0');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
  });

  it('查看全部步骤冻结当前窗口起点，直播新增条目不顶掉正在阅读的首行', async () => {
    const initial = Array.from({ length: 121 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-msg-id="row-1"]')).toBeTruthy();
    expect(container.querySelector('[data-msg-id="row-0"]')).toBeNull();

    await act(async () => {
      root.render(<ActivityGroup group={group([...initial, readTool('row-121', 'in_progress', 2000)])} holdOpen />);
    });
    expect(container.querySelector('[data-msg-id="row-1"]')).toBeTruthy();
    expect(container.querySelector('[data-msg-id="row-121"]')).toBeTruthy();
  });

  it('定位运行中活动组尾部之外的目标：自动展开全部步骤并保留精确节点', async () => {
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    setJumpTarget('row-0');
    const { container } = await mount(<ActivityGroup group={group(tools)} holdOpen />);
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-msg-id="row-0"]')).toBeTruthy();
    expect(container.textContent).toContain('row-5');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-msg-id="row-0"]')).toBeNull();
  });

  it('定位最近 120 行内的目标也冻结实际窗口起点，新增条目不顶走首行', async () => {
    const initial = Array.from({ length: 200 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    setJumpTarget('row-190');
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-msg-id="row-80"]')).toBeTruthy();
    expect(container.querySelector('[data-msg-id="row-190"]')).toBeTruthy();

    await act(async () => {
      root.render(<ActivityGroup group={group([...initial, readTool('row-200', 'in_progress', 3000)])} holdOpen />);
    });
    expect(container.querySelector('[data-msg-id="row-80"]')).toBeTruthy();
    expect(container.querySelector('[data-msg-id="row-200"]')).toBeTruthy();
  });

  it('展开全部步骤保留窗口外已展开思考的标题与正文', async () => {
    const oldThought = thinking('th-early', false, 'EARLY THINKING BODY', 1000);
    const tools = Array.from({ length: 120 }, (_, i) => readTool(`row-${i}`, 'completed', 1100 + i));
    const { container, root } = await mount(
      <ActivityGroup group={group([oldThought, readTool('seed', 'in_progress', 1050)])} holdOpen />,
    );
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    await act(async () => {
      root.render(<ActivityGroup group={group([oldThought, ...tools])} holdOpen />);
    });
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-msg-id="th-early"] [data-thinking-body]')).toBeTruthy();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(container.textContent).toContain('EARLY THINKING BODY');
  });

  it('多条展开思考按窗口内正文、窗口外标题正文的顺序排列', async () => {
    const oldThought = thinking('th-old', false, 'OLD BODY', 1000);
    const newThought = thinking('th-new', true, 'NEW BODY', 1100);
    const initial = [oldThought, readTool('t0', 'in_progress', 1050), newThought];
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    clickButtonWithText(container, 'Thinking');

    await act(async () => {
      root.render(
        <ActivityGroup
          group={group([
            oldThought,
            readTool('t0', 'completed', 1050),
            newThought,
            readTool('t1', 'completed', 1200),
            readTool('t2', 'in_progress', 1300),
          ])}
          holdOpen
        />,
      );
    });
    const bodies = [...container.querySelectorAll('[data-thinking-body]')].map((el) => el.textContent);
    expect(bodies).toEqual(['NEW BODY', 'OLD BODY']);
  });

  it('三行预览与全部展开往返切换时恢复正文内部滚动位置', async () => {
    const thought = thinking('th-switch', false, 'SWITCH BODY', 2000);
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const { container } = await mount(<ActivityGroup group={group([...tools, thought])} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    const initialBody = container.querySelector<HTMLElement>('[data-thinking-body] > div')!;
    initialBody.scrollTop = 60;
    await act(async () => {
      initialBody.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    const inlineBody = container.querySelector<HTMLElement>('[data-msg-id="th-switch"] [data-thinking-body] > div')!;
    expect(inlineBody.scrollTop).toBe(60);
    expect(inlineBody.style.maskImage || (inlineBody.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage).toBeTruthy();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    const previewBody = container.querySelector<HTMLElement>('[data-thinking-body] > div')!;
    expect(previewBody.scrollTop).toBe(60);
  });

  it('流式思考切换全部展开时恢复阅读位置且不被重新拉底', async () => {
    const thought = thinking('th-stream-switch', true, 'STREAM SWITCH BODY', 2000);
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const { container } = await mount(<ActivityGroup group={group([...tools, thought])} holdOpen />);
    clickButtonWithText(container, 'Thinking');
    const initialBody = container.querySelector<HTMLElement>('[data-thinking-body] > div')!;
    initialBody.scrollTop = 60;
    await act(async () => {
      initialBody.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    const inlineBody = container.querySelector<HTMLElement>('[data-msg-id="th-stream-switch"] [data-thinking-body] > div')!;
    expect(inlineBody.scrollTop).toBe(60);
    expect(inlineBody.style.maskImage || (inlineBody.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage).toBeTruthy();
  });

  it('展开思考从尾部滚出时恢复正文内部滚动位置', async () => {
    const oldThought = thinking('th-stable', false, 'STABLE THINKING BODY', 1000);
    const initial = [oldThought, readTool('t0', 'in_progress', 1100)];
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    const body = container.querySelector<HTMLElement>('[data-thinking-body] > div')!;
    body.scrollTop = 50;
    await act(async () => {
      body.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    await act(async () => {
      root.render(
        <ActivityGroup
          group={group([
            oldThought,
            readTool('t0', 'completed', 1100),
            readTool('t1', 'completed', 1200),
            readTool('t2', 'completed', 1300),
            readTool('t3', 'in_progress', 1400),
          ])}
          holdOpen
        />,
      );
    });
    const revealedBody = container.querySelector<HTMLElement>('[data-msg-id="th-stable"] [data-thinking-body] > div')!;
    expect(revealedBody.scrollTop).toBe(50);
  });

  it('手动展开全部后到达定位信号，同次定位仍允许第一次点击就收起', async () => {
    const tools = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 'completed', 1000 + i));
    const { container } = await mount(<ActivityGroup group={group(tools)} holdOpen />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      setJumpTarget('row-0');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!.click();
    });
    expect(container.querySelector('[data-activity-show-all]')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-msg-id="row-0"]')).toBeNull();
  });

  it('已展开思考滚出三行视窗后仍显示标题、定位属性并可折叠（issue #46）', async () => {
    const oldThought = thinking('th-revealed', false, 'REVEALED REASONING BODY', 1100);
    const initial = [oldThought, readTool('t0', 'in_progress', 1200)];
    const { container, root } = await mount(<ActivityGroup group={group(initial)} holdOpen />);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);

    await act(async () => {
      root.render(
        <ActivityGroup
          group={group([
            oldThought,
            readTool('t0', 'completed', 1200),
            readTool('t1', 'completed', 1300),
            readTool('t2', 'completed', 1400),
            readTool('t3', 'in_progress', 1500),
          ])}
          holdOpen
        />,
      );
    });
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(container.querySelector('[data-msg-id="th-revealed"] [data-thinking-body]')).toBeTruthy();
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    expect(container.textContent).not.toContain('REVEALED REASONING BODY');
  });

  it('活动窗内手动展开流式思考：流式结束 + 推进离场动画后正文仍不收起', async () => {
    const entries = [readTool('t1', 'completed', 1000), thinking('th1', true, '**排查思路**\n正文细节', 1200)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    clickButtonWithText(container, 'Thinking');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    const windowBox = container.querySelector<HTMLElement>('[class*="transition-[height]"]');
    expect(windowBox?.style.height).toBe('40px');
    expect(windowBox?.querySelectorAll('[data-msg-id]')).toHaveLength(2);

    const finished = [readTool('t1', 'completed', 1000), thinking('th1', false, '**排查思路**\n正文细节', 1200)];
    await act(async () => {
      root.render(<ActivityGroup group={group(finished)} holdOpen />);
    });
    // 推进超过 Collapsible 离场动画：若流式结束复位了用户展开态，正文此刻已卸载。
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).toContain('正文细节');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
  });

  it('摘要明细里的已结束思考：折叠态外层不再展示预览，点击展开全文', async () => {
    const entries = [readTool('t1', 'completed', 1000), thinking('th1', false, '第一行\n\n内文', 1100)];
    const { container } = await mount(<ActivityGroup group={group(entries)} />);
    clickButtonWithText(container, 'Read 1 file');
    // ToolSummary 明细里的 ThinkingBlock：折叠态外层不再展示预览，正文不渲染。
    expect(container.querySelector('[data-thinking-preview]')).toBeNull();
    // 行宽约束回归：button 必须 w-full + min-w-0（button 默认 fit-content，避免容器撑破）。
    const row = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('Thought'))!;
    expect(row.className).toContain('w-full');
    expect(row.className).toContain('min-w-0');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('内文');
  });

  it('多类别组：折叠 Used 2 tools + 1 failed + 单份引擎摘要；展开 breakdown 在摘要前，收起仍单份', async () => {
    const shell = executeTool('x1', 1000, '跑测试并修了两个用例');
    const failedRead = readTool('r1', 'failed', 1100);
    const { container } = await mount(<ActivityGroup group={group([shell, failedRead])} />);

    // 折叠态：真实调用数 + 失败数 + 引擎摘要各一份；分类不提前泄露。
    expect(container.textContent).toContain('Used 2 tools');
    expect(container.textContent).toContain('1 failed');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
    expect(container.querySelector('[data-tool-group-summary]')!.textContent).toBe('跑测试并修了两个用例');
    expect(container.querySelector('[data-activity-breakdown]')).toBeNull();

    clickButtonWithText(container, 'Used 2 tools');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
    const breakdown = container.querySelector<HTMLElement>('[data-activity-breakdown]');
    expect(breakdown, '展开后缺少分类明细').toBeTruthy();
    expect(breakdown!.textContent).toBe('1 command · 1 file read');
    expect(breakdown!.className).toContain('pl-[22px]');
    expect(breakdown!.className).toContain('whitespace-normal');
    expect(breakdown!.className).not.toContain('truncate');

    // 顺序：breakdown 在引擎摘要之前，摘要原文保持引擎投影。
    const summary = container.querySelector('[data-tool-group-summary]')!;
    expect(summary.textContent).toBe('跑测试并修了两个用例');
    expect(breakdown!.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // 再收起：引擎摘要仍只有一份。
    clickButtonWithText(container, 'Used 2 tools');
    expect(container.querySelectorAll('[data-tool-group-summary]')).toHaveLength(1);
  });

  it('亚 50ms 思考耗时：ActivityGroup ThinkRow 与独立 ThinkingBlock 均保留小数秒，0ms 不显示 for 0s', async () => {
    const doneTool = readTool('t1', 'completed', 1000);
    const fastThought = { ...thinking('th-fast', false, 'FAST', 1100), durationMs: 40 };
    const runningTool = readTool('t2', 'in_progress', 1200);
    const { container, root } = await mount(
      <ActivityGroup group={group([doneTool, fastThought, runningTool])} holdOpen />,
    );
    expect(container.textContent).toContain('Thought for 0.04s');
    expect(container.textContent).not.toContain('Thought for 0s');

    const zeroThought = { ...thinking('th-zero', false, 'ZERO', 1100), durationMs: 0 };
    const negThought = { ...thinking('th-neg', false, 'NEG', 1100), durationMs: -5 };
    await act(async () => {
      root.render(<ActivityGroup group={group([doneTool, zeroThought, runningTool])} holdOpen />);
    });
    expect(container.textContent).not.toContain('Thought for');
    expect(container.textContent).toContain('Thought');

    await act(async () => {
      root.render(<ActivityGroup group={group([doneTool, negThought, runningTool])} holdOpen />);
    });
    expect(container.textContent).not.toContain('Thought for');

    const { ThinkingBlock } = await import('./activityLeaves');
    await act(async () => {
      root.render(
        <>
          <ThinkingBlock msg={{ ...thinking('b-40', false, 'FAST', 2000), durationMs: 40 }} />
          <ThinkingBlock msg={{ ...thinking('b-12', false, 'MS', 2001), durationMs: 12 }} />
          <ThinkingBlock msg={{ ...thinking('b-2', false, 'TINY', 2002), durationMs: 2 }} />
          <ThinkingBlock msg={{ ...thinking('b-0', false, 'ZERO', 2003), durationMs: 0 }} />
        </>,
      );
    });
    expect(container.textContent).toContain('Thought for 0.04s');
    expect(container.textContent).toContain('Thought for 0.01s');
    expect(container.textContent).toContain('Thought for 0.002s');
    expect(container.textContent).not.toContain('Thought for 0s');
  });
});

describe('mobile ActivityGroup 4 态头部与选项 A 计时收敛', () => {
  const waitTool = (id: string, status: 'in_progress' | 'completed' = 'in_progress'): ReadTool =>
    ({
      kind: 'tool_call',
      id,
      turnId: 1,
      toolCallId: id,
      title: 'Wait for agents',
      toolKind: 'other',
      toolName: 'wait_agent',
      status,
      createdAt: 1000,
    }) as ReadTool;

  it('Running 只看当前在途命令：已完成 bash + 在途 read 切 Exploring 并走表', async () => {
    vi.setSystemTime(1000);
    const entries = [executeTool('b1', 1000), readTool('r1', 'in_progress', 1100)];
    const { container } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('exploring');
    expect(container.textContent).toContain('Exploring');
    expect(container.textContent).not.toContain('Running');
    expect(container.querySelector('.tool-scan')).toBeTruthy();
    expect(container.textContent).toContain('2 steps · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('2 steps · 5s');
  });

  it('在途 blocking wait 工具：显示 Waiting、静线分隔，时间保留显示且停表不动', async () => {
    vi.setSystemTime(1000);
    const entries = [executeTool('b1', 1000), waitTool('w1', 'in_progress')];
    const { container } = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(container.textContent).toContain('Waiting');
    expect(container.textContent).not.toContain('Waiting…');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('2 steps · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('2 steps · 0s');
    expect(container.textContent).not.toContain('5s');
  });

  it('holdOpen + bgActive=true 显示 Waiting；bgActive 变 false 原位切回 Working（均保留时间且冻结）', async () => {
    vi.setSystemTime(1000);
    const entries = [executeTool('b1', 1000)];
    const { container, root } = await mount(<ActivityGroup group={group(entries)} holdOpen bgActive />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(container.textContent).toContain('Waiting');
    expect(container.textContent).not.toContain('Waiting…');
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('1 step · 0s');

    await act(async () => {
      root.render(<ActivityGroup group={group(entries)} holdOpen bgActive={false} />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
    expect(container.textContent).not.toContain('Waiting');
    expect(container.textContent).toContain('1 step · 0s');
  });

  it('holdOpen + awaiting=true：静点 + 无流光 Waiting for approval + 静线 + 停表保留时间', async () => {
    vi.setSystemTime(1000);
    const entries = [executeTool('b1', 1000)];
    const { container } = await mount(<ActivityGroup group={group(entries)} holdOpen awaiting bgActive />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('awaiting');
    expect(container.querySelector('[data-activity-awaiting-dot]')).toBeTruthy();
    expect(container.querySelector('.activity-text')).toBeNull();
    expect(container.textContent).toContain('Waiting for approval');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('1 step · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.textContent).not.toContain('5s');
  });

  it('进行中走表到 5s 后切入 Working… 等待响应：右侧仍显示 5s 且时间冻结不动', async () => {
    vi.setSystemTime(1000);
    const { container, root } = await mount(
      <ActivityGroup group={group([readTool('r1', 'in_progress', 1000)])} holdOpen />,
    );
    expect(container.textContent).toContain('1 step · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 5s');

    await act(async () => {
      root.render(<ActivityGroup group={group([readTool('r1', 'completed', 1000)])} holdOpen />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('1 step · 5s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 5s');
    expect(container.textContent).not.toContain('10s');
  });
});

/** 「详细过程（CLI 风格）」· 手机端：同一份 FoldDefaults 经 Provider 注入。 */
describe('verbose transcript（CLI 风格）· 手机端默认展开', () => {
  const verbose = foldDefaults('verbose', 'mobile');
  const withVerbose = (ui: JSX.Element): JSX.Element => (
    <StreamFoldContext.Provider value={verbose}>{ui}</StreamFoldContext.Provider>
  );

  const shellTool = (id: string, createdAt: number): ReadTool =>
    ({
      kind: 'tool_call',
      id,
      turnId: 1,
      toolCallId: id,
      title: 'npm test',
      toolKind: 'execute',
      toolName: 'bash',
      status: 'completed',
      createdAt,
      command: 'npm test -- auth',
      detail: '12 passed',
      exitCode: 0,
    }) as ReadTool;

  it('思考正文 / 组摘要 / 命令卡默认展开；点一下各自仍可收起', async () => {
    const entries = [
      thinking('th1', false, 'THINK PREVIEW\nTHINK BODY DETAIL', 1000),
      shellTool('sh1', 1200),
    ];
    const { container } = await mount(withVerbose(<ActivityGroup group={group(entries)} />));

    expect(container.textContent).toContain('THINK BODY DETAIL');
    expect(container.textContent).toContain('Ran 1 command');
    expect(container.textContent).toContain('npm test -- auth');
    expect(container.textContent).toContain('12 passed');
    // 详细档思考正文限高 10 行（手机），流式/终态同一口径。
    const body = container.querySelector('[data-thinking-body] > div') as HTMLDivElement | null;
    expect(body?.style.maxHeight).toMatch(/^calc\(10\s*\*?\s*1?lh\)$/);

    clickButtonWithText(container, 'Thought for 1s');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(container.textContent).not.toContain('THINK BODY DETAIL');

    clickButtonWithText(container, 'npm test');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(container.textContent).not.toContain('12 passed');
  });

  it('活动窗详细档全量逐行（超过标准 3 行），不封顶也不挂顶部渐隐', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => readTool(`t${i}`, 'completed', 1000 + i));

    const standard = await mount(<ActivityGroup group={group(entries)} holdOpen />);
    const stdViewport = standard.container.querySelector('div[class*="transition-[height]"]') as HTMLDivElement;
    expect(stdViewport.style.height).toBe('60px');
    expect(
      stdViewport.style.maskImage ||
        (stdViewport.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage,
    ).toBeTruthy();

    const { container } = await mount(withVerbose(<ActivityGroup group={group(entries)} holdOpen />));
    const viewport = container.querySelector('div[class*="transition-[height]"]') as HTMLDivElement;
    expect(viewport.querySelectorAll('[data-msg-id]')).toHaveLength(5);
    expect(container.querySelector('[data-activity-show-all]')).toBeNull();
    expect(viewport.style.height).toBe('');
    expect(
      viewport.style.maskImage ||
        (viewport.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage,
    ).toBeFalsy();
    // 顶栏四态照旧（契约 560 的顶栏部分不变）。
    expect(container.querySelector('[data-activity-mode]')).toBeTruthy();
  });

  it('完成封口不播阻尼收拢（不渲染 DampedCollapse），标准档仍播（对照组）', async () => {
    const active = [readTool('t1', 'in_progress', 1000)];
    const settled = [readTool('t1', 'completed', 1000), readTool('t2', 'completed', 1200)];

    const std = await mount(<ActivityGroup group={group(active)} holdOpen />);
    await act(async () => {
      std.root.render(<ActivityGroup group={group(settled)} />);
    });
    expect(std.container.querySelector('[data-damped-collapse]')).toBeTruthy();

    const verboseMount = await mount(withVerbose(<ActivityGroup group={group(active)} holdOpen />));
    await act(async () => {
      verboseMount.root.render(withVerbose(<ActivityGroup group={group(settled)} />));
    });
    expect(verboseMount.container.querySelector('[data-damped-collapse]')).toBeNull();
    expect(verboseMount.container.textContent).toContain('Read 2 files');
  });
});
