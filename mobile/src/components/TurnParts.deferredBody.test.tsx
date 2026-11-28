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
});
