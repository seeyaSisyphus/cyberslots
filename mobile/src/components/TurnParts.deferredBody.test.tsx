/**
 * @vitest-environment jsdom
 *
 * 手机端工具卡「大正文按需拉取」（defer）契约：
 *  投影对终态超阈值的 detail/command 只带 `*Deferred` 标记（不随帧下发），
 *  卡片点按时必须**先取回全文再展开**（fetch-then-open），且：
 *  ① 取回期间只替换既有固定尺寸槽位（chevron）的内容 → 卡头 DOM 子元素数与几何零变化；
 *  ② 取回成功后单次展开并渲染全文（内容不截断）；
 *  ③ 取回失败（旧桌面 method_not_found）→ 保持折叠、不崩、可重试；
 *  ④ 旧协议（正文内联、无标记）行为完全不变（向后兼容）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { useRemoteStore } from '../store/remoteStore';
import { taskProgressKey } from '../store/taskProgressOverlay';
import { ToolStandalone } from './TurnParts';
import { SessionIdContext } from './sessionScope';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const BODY = 'BODY-HEAD' + 'x'.repeat(8000) + 'BODY-TAIL';

const msg = (extra: Partial<ToolCallMsg>): ToolCallMsg =>
  ({
    kind: 'tool_call',
    id: 'm-defer',
    turnId: 1,
    title: 'npm run typecheck',
    toolKind: 'execute',
    status: 'completed',
    createdAt: 1,
    ...extra,
  }) as ToolCallMsg;

let host: HTMLDivElement;
let root: Root;
/** 按需拉取的替身：成功时把正文写进真实 store（从而走真实的缓存读取路径）。 */
let loadMessageBody: MockInstance<(sessionId: string, messageId: string) => Promise<boolean>>;

async function render(m: ToolCallMsg): Promise<HTMLElement> {
  await act(async () => {
    root.render(
      <SessionIdContext.Provider value="s-1">
        <ToolStandalone msg={m} />
      </SessionIdContext.Provider>,
    );
  });
  return host;
}

const cardButton = (el: HTMLElement): HTMLElement | null => el.querySelector('button');

beforeEach(() => {
  useRemoteStore.setState({ messageBodies: {}, taskProgressByKey: {} });
  loadMessageBody = vi
    .spyOn(useRemoteStore.getState(), 'loadMessageBody')
    .mockImplementation(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: { [`${sessionId}:${messageId}`]: { detail: BODY, progress: { transcript: [{ seq: 0, kind: 'text', text: BODY, ts: 0 }] } } },
      });
      return true;
    });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  loadMessageBody.mockRestore();
});

describe('工具卡大正文按需拉取（defer）', () => {
  it('未取回时点按 → 先拉正文、到位后展开并渲染全文（fetch-then-open）', async () => {
    const el = await render(msg({ detailDeferred: true }));

    // 标记在场、正文缺席：卡仍可展开（chevron 槽位存在），但展开区未渲染。
    expect(el.querySelector('pre')).toBeNull();
    expect(cardButton(el)).not.toBeNull();

    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 取回的是全文（不截断），且已展开可见。
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-defer');
    expect(el.textContent).toContain('BODY-HEAD');
    expect(el.textContent).toContain('BODY-TAIL');
  });

  it('取回失败（旧桌面无此方法）→ 保持折叠、不抛错、可重试', async () => {
    loadMessageBody.mockImplementation(async () => false);
    const el = await render(msg({ detailDeferred: true }));
    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).toHaveBeenCalledTimes(1);
    expect(el.textContent).not.toContain('BODY-HEAD');
    // 可重试：再点一次会再发一次（失败不缓存）。
    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).toHaveBeenCalledTimes(2);
  });

  it('取回期间只替换固定尺寸槽位内容：卡头子元素数量不变（无几何抖动）', async () => {
    let resolveLoad: ((v: boolean) => void) | undefined;
    loadMessageBody.mockImplementation(
      () => new Promise<boolean>((res) => { resolveLoad = res; }),
    );
    const el = await render(msg({ detailDeferred: true }));
    const before = cardButton(el)?.children.length;

    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 在途：卡头 DOM 结构零变化（子元素数量不变），只把槽位内容换成 spinner。
    expect(cardButton(el)?.children.length).toBe(before);

    await act(async () => {
      resolveLoad?.(true);
    });
  });

  it('兜底 ToolLine 仍先取回 deferred 正文，不被未知说明短路', async () => {
    const el = await render(msg({ toolKind: 'other', status: 'in_progress', bgFallbackSettled: true, detailDeferred: true }));
    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-defer');
    expect(el.textContent).toContain('BODY-HEAD');
    expect(el.textContent).toContain('closed when the turn ended');
  });

  it('deferred 取回失败仍可展开兜底说明，不吞掉结果未知事实', async () => {
    loadMessageBody.mockImplementation(async () => false);
    const el = await render(msg({ toolKind: 'other', status: 'in_progress', bgFallbackSettled: true, detailDeferred: true }));
    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('closed when the turn ended');
    expect(el.textContent).not.toContain('BODY-HEAD');
  });

  it('旧协议（正文内联、无标记）：不触发按需拉取，展开即见全文（向后兼容）', async () => {
    const el = await render(msg({ detail: BODY }));
    expect(loadMessageBody).not.toHaveBeenCalled();
    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).not.toHaveBeenCalled();
    expect(el.textContent).toContain('BODY-HEAD');
  });

  it('ShellCard 混合态（command 内联 + 输出 deferred）→ 必须取回输出再展开', async () => {
    // 回归锚点（审核发现的阻断）：shell 卡的**主导形态**就是「命令短（内联）+ 输出超阈值
    // （deferred）」。若判据写成 `cmd || out` 短路，这类卡会直接展开、只显示 Command 段，
    // 输出永远取不回（无 spinner、无重试入口）—— 内容可见性回归。
    const el = await render(msg({ command: 'npm run typecheck', detailDeferred: true }));
    expect(el.textContent).not.toContain('BODY-HEAD');

    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-defer');
    // 输出全文已渲染（defer 前它是内联可见的，现在取回后同样全文可见）。
    expect(el.textContent).toContain('BODY-HEAD');
    expect(el.textContent).toContain('BODY-TAIL');
  });

  it('ShellCard 全部内联（command + 输出都在帧内）→ 不触发取回', async () => {
    const el = await render(msg({ command: 'npm test', detail: BODY }));
    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).not.toHaveBeenCalled();
    expect(el.textContent).toContain('BODY-HEAD');
  });

  it('task 卡只 defer 了 transcript（detail 恒内联）→ 仍须先取回再展开', async () => {
    // 回归锚点：summary（=detail）恒内联，若把「卡里有内容」当作「过程流已就位」，
    // 这张卡会直接展开成空的且正文永不取回 —— 必须由 deferredMissing 判据拦住。
    const el = await render(
      msg({
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        detail: '卡面结果摘要（恒内联）',
        detailDeferred: undefined,
        task: { transcriptDeferred: true, progress: { line: 'L' } },
      } as Partial<ToolCallMsg>),
    );
    // 卡头用 title 渲染（summary 只在展开区/抽屉内），故折叠态断言 title。
    expect(el.textContent).toContain('审计代码');
    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-defer');
    // 取回成功后展开，取回的长正文直接全文渲染（不再经「展开长正文」二次折叠）。
    expect(el.textContent).toContain('BODY-HEAD');
    expect(el.textContent).toContain('BODY-TAIL');
  });

  it('task 卡终态 detail 超阈值（detailDeferred: true）→ 点按先拉取 body.detail 再展开渲染全文', async () => {
    loadMessageBody.mockImplementationOnce(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: { [`${sessionId}:${messageId}`]: { detail: BODY } },
      });
      return true;
    });
    const el = await render(
      msg({
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        detail: undefined,
        detailDeferred: true,
      } as Partial<ToolCallMsg>),
    );
    expect(el.textContent).not.toContain('BODY-HEAD');

    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-defer');
    expect(el.textContent).toContain('Summary');
    expect(el.textContent).toContain('BODY-HEAD');
    expect(el.textContent).toContain('BODY-TAIL');
  });

  it('task 卡 detailDeferred + detailMatchesTaskPrompt → 保持 briefOnly 语义，不重复渲染 Summary 段', async () => {
    const el = await render(
      msg({
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        detail: undefined,
        detailDeferred: true,
        task: {
          taskPrompt: BODY,
          detailMatchesTaskPrompt: true,
          progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: 'TX-MARKER', ts: 1 }] },
        },
      } as Partial<ToolCallMsg>),
    );

    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-defer');
    expect(el.textContent).toContain('TX-MARKER');
    expect(el.textContent).not.toContain('Summary');
  });

  it('已展开的在途 task 卡转为终态 detailDeferred: true → 自动补拉正文', async () => {
    loadMessageBody.mockImplementationOnce(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: { [`${sessionId}:${messageId}`]: { detail: BODY } },
      });
      return true;
    });
    const el = await render(
      msg({
        status: 'in_progress',
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        task: { progress: { line: '运行中', tail: ['step-1'] } },
      } as Partial<ToolCallMsg>),
    );
    await act(async () => {
      cardButton(el)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(loadMessageBody).not.toHaveBeenCalled();

    await render(
      msg({
        status: 'completed',
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        detail: undefined,
        detailDeferred: true,
      } as Partial<ToolCallMsg>),
    );
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-defer');
    expect(el.textContent).toContain('BODY-HEAD');
    expect(el.textContent).toContain('BODY-TAIL');
  });

  it('原卡多波次续跑：Wave 1 缓存的延迟正文在 Wave 2 进行中被屏蔽，Wave 2 完成后按 wave=2 重拉正文', async () => {
    useRemoteStore.setState({
      messageBodies: {
        's-1:m-defer-wave': {
          detail: 'STALE_WAVE1_REPORT',
          progress: { transcript: [{ seq: 1, kind: 'text', text: 'STALE_WAVE1_REPORT', ts: 1 }] },
        },
      },
      taskProgressByKey: {
        [taskProgressKey('s-1', 'm-defer-wave')]: {
          sessionId: 's-1',
          messageId: 'm-defer-wave',
          status: 'in_progress',
          wave: 2,
          transcript: [
            { seq: 1, kind: 'text', text: 'STALE_WAVE1_REPORT', ts: 1 },
            { seq: 2, kind: 'user', text: 'Wave 2 追问指令', ts: 2 },
          ],
          updatedAt: Date.now(),
        },
      },
    });
    const el = await render(
      msg({
        id: 'm-defer-wave',
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        status: 'completed',
        detail: 'STALE_WAVE1_MSG_DETAIL',
        detailDeferred: true,
        task: {
          subagent: { transcriptIds: ['c-wave'] },
          progress: { transcript: [{ seq: 1, kind: 'text', text: 'STALE_WAVE1_REPORT', ts: 1 }] },
        },
      } as Partial<ToolCallMsg>),
    );
    await act(async () => {
      cardButton(el)?.click();
    });
    expect(el.textContent).toContain('Wave 2 追问指令');
    expect(el.textContent).not.toContain('STALE_WAVE1_MSG_DETAIL');
    expect(el.textContent).not.toContain('结果摘要');

    // Wave 2 完结并带 wave: 2 + detailDeferred：必须按 wave: 2 重拉新报告而非复用 Wave 1 缓存
    loadMessageBody.mockImplementationOnce(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: {
          [`${sessionId}:${messageId}`]: {
            detail: 'FRESH_WAVE2_REPORT',
            subagent: { wave: 2 },
            progress: {
              transcript: [
                { seq: 1, kind: 'text', text: 'STALE_WAVE1_REPORT', ts: 1 },
                { seq: 2, kind: 'user', text: 'Wave 2 追问指令', ts: 2 },
              ],
            },
          },
        },
      });
      return true;
    });
    useRemoteStore.setState({ taskProgressByKey: {} });
    await render(
      msg({
        id: 'm-defer-wave',
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        status: 'completed',
        detail: undefined,
        detailDeferred: true,
        task: {
          subagent: { transcriptIds: ['c-wave'], wave: 2 },
          progress: {
            transcript: [
              { seq: 1, kind: 'text', text: 'STALE_WAVE1_REPORT', ts: 1 },
              { seq: 2, kind: 'user', text: 'Wave 2 追问指令', ts: 2 },
            ],
          },
        },
      } as Partial<ToolCallMsg>),
    );
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-defer-wave');
    expect(el.textContent).toContain('FRESH_WAVE2_REPORT');
  });

  it('Wave 2 overlayAhead 期间不预缓存半成品，且即使已缓存 Wave 2 途中无 detail 的 body 终态仍会补拉 detailDeferred', async () => {
    // 场景 A：Wave 1 带 transcriptDeferred，Wave 2 尚在 overlayAhead → 展开不得提前请求旧/半成品 body
    useRemoteStore.setState({
      messageBodies: {},
      taskProgressByKey: {
        [taskProgressKey('s-1', 'm-w2-body')]: {
          sessionId: 's-1',
          messageId: 'm-w2-body',
          status: 'in_progress',
          wave: 2,
          transcript: [{ seq: 2, kind: 'user', text: 'Wave 2 继续', ts: 2 }],
          updatedAt: 20,
        },
      },
    });
    const el = await render(
      msg({
        id: 'm-w2-body',
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        status: 'completed',
        detail: 'W1_OLD',
        task: {
          subagent: { transcriptIds: ['c-w2'] },
          transcriptDeferred: true,
        },
      } as Partial<ToolCallMsg>),
    );
    await act(async () => {
      cardButton(el)?.click();
    });
    expect(loadMessageBody).not.toHaveBeenCalled();

    // 场景 B：假设已缓存了 Wave 2 进行中 body（wave=2, detail: undefined），随后终态下发 detailDeferred: true → 必须重新拉取终态摘要
    useRemoteStore.setState({
      taskProgressByKey: {},
      messageBodies: {
        's-1:m-w2-body': {
          subagent: { wave: 2 },
          progress: { transcript: [{ seq: 2, kind: 'text', text: 'W2_STEP', ts: 3 }] },
        },
      },
    });
    loadMessageBody.mockImplementationOnce(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: {
          [`${sessionId}:${messageId}`]: {
            detail: 'W2_FINAL_DEFERRED_SUMMARY',
            subagent: { wave: 2 },
            progress: { transcript: [{ seq: 2, kind: 'text', text: 'W2_STEP', ts: 3 }] },
          },
        },
      });
      return true;
    });
    await render(
      msg({
        id: 'm-w2-body',
        toolKind: 'task',
        toolName: 'task',
        title: '审计代码',
        status: 'completed',
        detail: undefined,
        detailDeferred: true,
        task: {
          subagent: { transcriptIds: ['c-w2'], wave: 2 },
          progress: { transcript: [{ seq: 2, kind: 'text', text: 'W2_STEP', ts: 3 }] },
        },
      } as Partial<ToolCallMsg>),
    );
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-w2-body');
    expect(el.textContent).toContain('W2_FINAL_DEFERRED_SUMMARY');
  });

  it('Wave 2 拉取失败（返回 false）时不锁死 retriedWave / retriedDeferredSig，不回吐 Wave 1 旧缓存且可点击重试成功', async () => {
    useRemoteStore.setState({
      taskProgressByKey: {},
      messageBodies: {
        's-1:m-w2-fail': {
          detail: 'STALE_W1_POLLUTION',
          progress: { transcript: [{ seq: 1, kind: 'text', text: 'W1_TX', ts: 1 }] },
        },
      },
    });
    loadMessageBody.mockResolvedValueOnce(false);
    const cardMsg = msg({
      id: 'm-w2-fail',
      toolKind: 'task',
      toolName: 'task',
      title: '失败重拉测试',
      status: 'completed',
      detail: undefined,
      detailDeferred: true,
      task: {
        subagent: { transcriptIds: ['c-fail'], wave: 2 },
        progress: { transcript: [{ seq: 1, kind: 'text', text: 'W1_TX', ts: 1 }] },
      },
    } as Partial<ToolCallMsg>);

    const el = await render(cardMsg);
    // 第一次点击失败：不得锁死 retriedWave=2 也不得把 Wave 1 旧报告吐出
    await act(async () => {
      cardButton(el)?.click();
    });
    expect(loadMessageBody).toHaveBeenCalledTimes(1);
    expect(el.textContent).not.toContain('STALE_W1_POLLUTION');
    expect(el.textContent).toContain('Body unavailable');

    // 第二次重试成功：必须重新发请求并渲染 Wave 2 新报告
    loadMessageBody.mockImplementationOnce(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: {
          [`${sessionId}:${messageId}`]: {
            detail: 'RECOVERED_W2_REPORT',
            subagent: { wave: 2 },
            progress: { transcript: [{ seq: 1, kind: 'text', text: 'W1_TX', ts: 1 }] },
          },
        },
      });
      return true;
    });
    const retryBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry'),
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn?.click();
    });
    expect(loadMessageBody).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('RECOVERED_W2_REPORT');
  });

  it('ShellCard 已缓存残缺 body 时若仍带 commandDeferred，点击仍能触发补拉', async () => {
    useRemoteStore.setState({
      taskProgressByKey: {},
      messageBodies: {
        's-1:m-cmd-partial': { detail: 'PARTIAL_OUTPUT_ONLY' },
      },
    });
    loadMessageBody.mockImplementationOnce(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: {
          [`${sessionId}:${messageId}`]: {
            command: 'echo recovered_cmd',
            detail: 'PARTIAL_OUTPUT_ONLY',
          },
        },
      });
      return true;
    });
    const el = await render(
      msg({
        id: 'm-cmd-partial',
        toolKind: 'execute',
        toolName: 'bash',
        title: 'Run shell',
        status: 'completed',
        command: undefined,
        commandDeferred: true,
        detail: undefined,
      } as Partial<ToolCallMsg>),
    );
    await act(async () => {
      cardButton(el)?.click();
    });
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-cmd-partial');
    expect(el.textContent).toContain('echo recovered_cmd');
  });

  it('Wave 1 内联终态（无 *Deferred 标记）在 Wave 2 overlayAhead 终态后点击仍主动按需取回 Wave 2 报告', async () => {
    useRemoteStore.setState({
      messageBodies: {
        's-1:m-inline-w2': {
          detail: 'INLINE_W1_CACHED',
          subagent: { wave: 1 },
        },
      },
      taskProgressByKey: {
        [taskProgressKey('s-1', 'm-inline-w2')]: {
          sessionId: 's-1',
          messageId: 'm-inline-w2',
          status: 'completed',
          wave: 2,
          transcript: [
            { seq: 1, kind: 'text', text: 'W1_TX', ts: 1 },
            { seq: 2, kind: 'user', text: 'Wave 2 continue', ts: 2 },
            { seq: 3, kind: 'text', text: 'W2_TX', ts: 3 },
          ],
          updatedAt: 30,
        },
      },
    });
    loadMessageBody.mockImplementationOnce(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: {
          [`${sessionId}:${messageId}`]: {
            detail: 'INLINE_W2_SETTLED_REPORT',
            subagent: { wave: 2 },
            progress: {
              transcript: [
                { seq: 1, kind: 'text', text: 'W1_TX', ts: 1 },
                { seq: 2, kind: 'user', text: 'Wave 2 continue', ts: 2 },
                { seq: 3, kind: 'text', text: 'W2_TX', ts: 3 },
              ],
            },
          },
        },
      });
      return true;
    });

    // msg 仍停在 Wave 1 内联终态（无任何 *Deferred 标记）
    const el = await render(
      msg({
        id: 'm-inline-w2',
        toolKind: 'task',
        toolName: 'task',
        title: '内联续跑卡',
        status: 'completed',
        detail: 'INLINE_W1_OLD',
        task: {
          subagent: { transcriptIds: ['c-inline'] },
          progress: { transcript: [{ seq: 1, kind: 'text', text: 'W1_TX', ts: 1 }] },
        },
      } as Partial<ToolCallMsg>),
    );
    await act(async () => {
      cardButton(el)?.click();
    });
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-inline-w2');
    expect(el.textContent).toContain('INLINE_W2_SETTLED_REPORT');
    expect(el.textContent).not.toContain('INLINE_W1_CACHED');
    expect(el.textContent).not.toContain('INLINE_W1_OLD');
  });

  it('runEpoch overlayAhead 期间屏蔽 Epoch 1 缓存正文，终态后拉取 Epoch 2 新报告', async () => {
    useRemoteStore.setState({
      messageBodies: {
        's-1:m-epoch-ahead': {
          detail: 'STALE_EPOCH1_BODY',
          subagent: { runEpoch: 1 },
          progress: { transcript: [{ seq: 1, kind: 'text', text: 'E1_TX', ts: 1 }] },
        },
      },
      taskProgressByKey: {
        [taskProgressKey('s-1', 'm-epoch-ahead')]: {
          sessionId: 's-1',
          messageId: 'm-epoch-ahead',
          status: 'in_progress',
          runEpoch: 2,
          transcript: [{ seq: 1, kind: 'text', text: 'E2_LIVE', ts: 10 }],
          updatedAt: 10,
        },
      },
    });
    const staleCard = msg({
      id: 'm-epoch-ahead',
      toolKind: 'task',
      toolName: 'task',
      title: 'Epoch 领先屏蔽测试',
      status: 'completed',
      detail: 'STALE_EPOCH1_MSG',
      task: {
        subagent: { transcriptIds: ['c-ep'], runEpoch: 1 },
        progress: { transcript: [{ seq: 1, kind: 'text', text: 'E1_TX', ts: 1 }] },
      },
    } as Partial<ToolCallMsg>);

    const el = await render(staleCard);
    await act(async () => {
      cardButton(el)?.click();
    });
    expect(el.textContent).toContain('E2_LIVE');
    expect(el.textContent).not.toContain('STALE_EPOCH1_BODY');
    expect(el.textContent).not.toContain('STALE_EPOCH1_MSG');
    expect(loadMessageBody).not.toHaveBeenCalled();

    // Epoch 2 在 overlay 率先终态 → 已展开的卡自动拉取 Epoch 2 正文
    loadMessageBody.mockImplementationOnce(async (sessionId: string, messageId: string) => {
      useRemoteStore.setState({
        messageBodies: {
          [`${sessionId}:${messageId}`]: {
            detail: 'FRESH_EPOCH2_REPORT',
            subagent: { runEpoch: 2 },
            progress: { transcript: [{ seq: 1, kind: 'text', text: 'E2_DONE', ts: 12 }] },
          },
        },
      });
      return true;
    });
    await act(async () => {
      useRemoteStore.setState({
        taskProgressByKey: {
          [taskProgressKey('s-1', 'm-epoch-ahead')]: {
            sessionId: 's-1',
            messageId: 'm-epoch-ahead',
            status: 'completed',
            runEpoch: 2,
            transcript: [{ seq: 1, kind: 'text', text: 'E2_DONE', ts: 12 }],
            updatedAt: 20,
          },
        },
      });
    });
    expect(loadMessageBody).toHaveBeenCalledWith('s-1', 'm-epoch-ahead');
    expect(el.textContent).toContain('FRESH_EPOCH2_REPORT');
  });
});
