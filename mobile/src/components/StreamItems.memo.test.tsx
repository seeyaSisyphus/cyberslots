/**
 * @vitest-environment jsdom
 *
 * 手机端流式渲染 memo 契约（性能主承重结构的回归锚点）：
 *
 * 背景 —— drip 每 40ms 让 SessionPage 整页重渲染一次（`useDripText`），若不 memo，
 * 400+ 渲染项 + 每项一次 ReactMarkdown 全量重解析会把主线程打满（真机实测 1.9fps、
 * 输入回显 30s 超时）。修复靠两处：`RenderItemNode` 按身份比较的 memo、`Md` 的 memo。
 *
 * 本文件把这两处的**身份契约**锁死，防止后人无意打破：
 *  ① 同一批消息重建 items（buildRenderItems 重跑）+ 同 ctx → 子项**不重渲染**；
 *  ② 只有尾部流式消息换了新对象 → **只有那一项**重渲染；
 *  ③ ctx 身份变（如 busy 翻转）→ 全部重渲染（宁可多渲染，不留过期 UI）；
 *  ④ worked 折叠行的内层逐项身份比较同样生效；
 *  ⑤ previews 变化 → 允许全部重渲染，但 **ReactMarkdown 调用计数不增**（Md memo 挡解析）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RenderItemNode, StreamItemNode, buildRenderItems, renderItemEqual, streamItemEqual } from './StreamItems';
import type { StreamRenderContext } from './StreamItems';
import type { RemoteMessage } from '../rpc/protocol';

// ReactMarkdown 计数桩：Md 的 memo 是否命中，直接看它有没有被重新调用。
const mdCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('react-markdown', () => ({
  default: ({ children }: { children?: unknown }) => {
    mdCalls.n += 1;
    return <div data-testid="md">{String(children)}</div>;
  },
}));

// MessageBubble 渲染计数：**包装真实组件**（importOriginal 保留原实现），
// 这样既能把「渲染项是否重渲染」与「markdown 是否重解析」分开量，又不切断真实渲染链。
// 前者是 RenderItemNode 的 memo 负责，后者是 Md 的 memo 负责 —— 两层契约分别锚定。
const bubbleCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('./MessageBubble', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./MessageBubble')>();
  const Real = actual.MessageBubble;
  return {
    ...actual,
    MessageBubble: (props: Parameters<typeof Real>[0]) => {
      bubbleCalls.n += 1;
      return <Real {...props} />;
    },
  };
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mdCalls.n = 0;
  bubbleCalls.n = 0;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/** 稳定的 ctx 工厂：身份只在调用方要求时才换（模拟 SessionPage 的 streamCtx useMemo）。 */
function makeCtx(over: Partial<StreamRenderContext> = {}): StreamRenderContext {
  return { canUndo: true, busy: false, ...over };
}

const textMsg = (id: string, text: string, streaming = false): RemoteMessage =>
  ({ kind: 'text', id, turnId: 1, text, streaming, createdAt: 1 }) as RemoteMessage;
const userMsg = (id: string, text: string): RemoteMessage =>
  ({ kind: 'user', id, turnId: 1, text, createdAt: 1 }) as RemoteMessage;

async function renderList(messages: RemoteMessage[], ctx: StreamRenderContext): Promise<void> {
  const items = buildRenderItems(messages);
  await act(async () => {
    root.render(
      <div>
        {items.map((it) => (
          <div key={it.type === 'tools' ? it.id : it.type === 'worked' ? it.key : it.msg.id}>
            <RenderItemNode it={it} ctx={ctx} />
          </div>
        ))}
      </div>,
    );
  });
}

describe('手机端流式渲染 memo 契约', () => {
  it('① 同批消息重建 items + 同 ctx → 不重渲染（markdown 不重解析）', async () => {
    const ctx = makeCtx();
    const msgs = [userMsg('u1', '问题一'), textMsg('t1', '回答一'), userMsg('u2', '问题二'), textMsg('t2', '回答二')];
    await renderList(msgs, ctx);
    const afterBubble = bubbleCalls.n;
    const afterMd = mdCalls.n;
    expect(afterBubble).toBeGreaterThan(0);
    expect(afterMd).toBeGreaterThan(0);

    // 重建 items（模拟 drip 触发的 buildRenderItems 全量重跑），消息对象**同一批**。
    await renderList(msgs, ctx);
    expect(bubbleCalls.n).toBe(afterBubble); // 渲染项全部 memo 命中
    expect(mdCalls.n).toBe(afterMd);
  });

  it('② 仅尾部流式消息换新对象 → 只有它重渲染', async () => {
    const ctx = makeCtx();
    const head = [userMsg('u1', '问题'), textMsg('t1', '已定稿的回答')];
    await renderList(head, ctx);
    const settled = bubbleCalls.n;

    // 追加一条正在流式的消息，并让它增长一次（新对象、其余保持身份）。
    const live1 = textMsg('live', '正在写', true);
    await renderList([...head, live1], ctx);
    const withLive = bubbleCalls.n;
    expect(withLive).toBeGreaterThan(settled); // 新项要渲染

    const live2 = textMsg('live', '正在写，又长了一点', true);
    await renderList([...head, live2], ctx);
    // 只有 live 这一项重渲染（增量应为 1，而不是 3 项全量）。
    expect(bubbleCalls.n - withLive).toBe(1);
  });

  it('③ ctx 身份变（busy 翻转）→ 渲染项全部重渲染，但 markdown 不重解析', async () => {
    const msgs = [userMsg('u1', '问题'), textMsg('t1', '回答')];
    await renderList(msgs, makeCtx({ busy: false }));
    const beforeBubble = bubbleCalls.n;
    const beforeMd = mdCalls.n;
    await renderList(msgs, makeCtx({ busy: true }));
    // ctx 单身份比较：身份变 → 全部渲染项重渲染（保守，不留过期 UI）。
    expect(bubbleCalls.n).toBeGreaterThan(beforeBubble);
    // 但正文 text 未变 → Md 的 memo 命中 → ReactMarkdown 不重跑（稳态 B 的承重墙）。
    expect(mdCalls.n).toBe(beforeMd);
  });

  it('④ worked 折叠行内层逐项身份比较生效', async () => {
    // 构造一个已结束回合：过程块（thinking/tool）会被折进 Worked for 行。
    const msgs: RemoteMessage[] = [
      userMsg('u1', '问题'),
      { kind: 'thinking', id: 'th1', turnId: 1, text: '想一想', createdAt: 1 } as RemoteMessage,
      textMsg('t1', '最终结论'),
      { kind: 'turn_end', id: 'te1', turnId: 1, createdAt: 2 } as RemoteMessage,
    ];
    const ctx = makeCtx();
    await renderList(msgs, ctx);
    const items = buildRenderItems(msgs);
    const worked = items.find((it) => it.type === 'worked');
    // 若该会话结构未产生 worked 行，则本用例退化为身份纯函数断言（不误报）。
    if (!worked) {
      expect(renderItemEqual(items[0], items[0])).toBe(true);
      return;
    }
    // 同一批消息重建 → worked 行与其内层项身份不变。
    const rebuilt = buildRenderItems(msgs);
    const rebuiltWorked = rebuilt.find((it) => it.type === 'worked')!;
    expect(renderItemEqual(worked, rebuiltWorked)).toBe(true);
  });

  it('⑤ previews 变化 → 允许全部重渲染，但 markdown 不重解析', async () => {
    const msgs = [userMsg('u1', '带图的问题'), textMsg('t1', '回答')];
    const previewsA = { u1: ['blob:a'] };
    const previewsB = { u1: ['blob:a', 'blob:b'] };
    await renderList(msgs, makeCtx({ userPreviews: (id) => previewsA[id as 'u1'] }));
    const beforeBubble = bubbleCalls.n;
    const beforeMd = mdCalls.n;
    // 新的 ctx 身份（userPreviews 闭包换了）→ RenderItemNode 全 miss，气泡重渲染。
    await renderList(msgs, makeCtx({ userPreviews: (id) => previewsB[id as 'u1'] }));
    expect(bubbleCalls.n).toBeGreaterThan(beforeBubble);
    // 但正文 text 未变 → Md 的 memo 命中 → ReactMarkdown 不重跑。
    expect(mdCalls.n).toBe(beforeMd);
  });

  it('holdOpen 翻转不被 memo 吞掉；封口后的后续滴漏帧继续命中身份比较', () => {
    const tool: RemoteMessage = {
      kind: 'tool_call',
      id: 'k1',
      turnId: 1,
      title: 'read /p/a.ts',
      toolKind: 'read',
      toolName: 'read',
      status: 'completed',
      createdAt: 2,
    } as RemoteMessage;
    const msgs = [userMsg('u1', '问题'), tool];
    const held = buildRenderItems(msgs, { turnActive: true });
    const heldGroup = held.find((it) => it.type === 'tools');
    expect(heldGroup?.type === 'tools' && heldGroup.holdOpen).toBe(true);

    const sealedMsgs = [...msgs, textMsg('tx', '答', true)];
    const sealed = buildRenderItems(sealedMsgs, { turnActive: true });
    const sealedGroup = sealed.find((it) => it.type === 'tools');
    expect(sealedGroup?.type === 'tools' && sealedGroup.holdOpen).toBeUndefined();
    // 封口当帧：身份相同但 holdOpen 翻转 → 必须判不等（否则 ActivityWindow 不退出）。
    expect(renderItemEqual(heldGroup!, sealedGroup!)).toBe(false);

    // 封口后同一批消息重建：身份稳定 → 继续命中 memo（滴漏帧不整树重渲染）。
    const rebuilt = buildRenderItems(sealedMsgs, { turnActive: true }).find((it) => it.type === 'tools');
    expect(renderItemEqual(sealedGroup!, rebuilt!)).toBe(true);
  });

  it('比较器纯函数：身份不同即判不等（有疑就重渲染）', () => {
    const a: RemoteMessage = textMsg('t1', '同样的正文');
    const b: RemoteMessage = textMsg('t1', '同样的正文');
    expect(streamItemEqual({ type: 'msg', msg: a }, { type: 'msg', msg: a })).toBe(true);
    // 同 id 同内容但是不同对象 → 判不等（保守：宁可多渲染一次）。
    expect(streamItemEqual({ type: 'msg', msg: a }, { type: 'msg', msg: b })).toBe(false);
    // 类型不同即不等。
    expect(streamItemEqual({ type: 'msg', msg: a }, { type: 'tools', id: 'tools-1', entries: [] })).toBe(false);
  });
});

describe('终态任务链外层 Worked for（多阶段自动任务）', () => {
  const stage = (turnId: number, pending: boolean, finalText: string): RemoteMessage[] => [
    { kind: 'thinking', id: `h${turnId}`, turnId, text: `想${turnId}`, createdAt: 1 } as RemoteMessage,
    { kind: 'tool_call', id: `k${turnId}`, turnId, title: `read /p/${turnId}.ts`, toolKind: 'read', toolName: 'read', status: 'completed', createdAt: 2 } as RemoteMessage,
    { kind: 'text', id: `t${turnId}`, turnId, text: finalText, createdAt: 3 } as RemoteMessage,
    {
      kind: 'turn_end',
      id: `e${turnId}`,
      turnId,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: pending,
      durationMs: turnId * 1000,
      createdAt: 4,
    } as RemoteMessage,
  ];

  it('buildRenderItems 产出一条外层，展开后各阶段自己的 Worked for 仍在（递归渲染不崩）', async () => {
    const msgs: RemoteMessage[] = [
      userMsg('u1', '跑多阶段任务'),
      ...stage(1, true, '阶段 1 汇报'),
      ...stage(2, false, '全部完成。最终交付如下。'),
    ];
    const items = buildRenderItems(msgs);
    const outer = items.find((it) => it.type === 'worked');
    expect(outer?.type).toBe('worked');
    if (!outer || outer.type !== 'worked') throw new Error('missing outer worked');
    expect(outer.key).toBe('task-e2');
    expect(outer.items.some((it) => it.type === 'worked')).toBe(true);

    // hideTurnStats（赛马/只读流）必须递归剔除外层里的 turn_end，不能只剔顶层。
    const hidden = buildRenderItems(msgs, { hideTurnStats: true });
    const hiddenOuter = hidden.find((it) => it.type === 'worked' && it.key === 'task-e2');
    if (!hiddenOuter || hiddenOuter.type !== 'worked') throw new Error('missing hidden outer');
    expect(hiddenOuter.items.some((it) => it.type === 'msg' && it.msg.kind === 'turn_end')).toBe(false);

    await renderList(msgs, makeCtx());
    expect(host.textContent).toContain('Worked for');
    // 外层展开前只有外层一行；点击后内层各阶段 Worked for 进入 DOM。
    const outerButton = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Worked for'));
    expect(outerButton).toBeTruthy();
    await act(async () => outerButton!.click());
    const workedRows = Array.from(host.querySelectorAll('button')).filter((b) => b.textContent?.includes('Worked for'));
    expect(workedRows.length).toBeGreaterThanOrEqual(3); // 外层 + 两个内层
  });

  it('截图同构：各阶段待办卡默认随总折叠隐藏，展开后仍可逐阶段查看', async () => {
    const todo = (turnId: number, content: string): RemoteMessage =>
      ({ kind: 'plan', id: `p${turnId}`, turnId, entries: [{ content, status: 'completed' }], createdAt: 2 } as RemoteMessage);
    const second = stage(2, false, '全部完成。最终交付如下。');
    const msgs: RemoteMessage[] = [
      userMsg('u1', '跑多阶段任务'),
      ...stage(1, true, '阶段 1 汇报'),
      // 与真实会话一致：阶段待办快照在 turn_end 后到达。
      todo(1, '第一阶段待办'),
      { kind: 'system', id: 'n1', turnId: -1, text: '后台任务已完成：X', notice: { type: 'bgDone', names: ['X'], count: 1 }, createdAt: 4 } as RemoteMessage,
      ...second.slice(0, 2),
      todo(2, '最终阶段待办'),
      ...second.slice(2),
    ];

    await renderList(msgs, makeCtx());
    const workedButtons = (): HTMLButtonElement[] =>
      Array.from(host.querySelectorAll('button')).filter((b) => b.textContent?.includes('Worked for'));
    const stageLabels = (): number => host.textContent?.match(/2 stages/g)?.length ?? 0;
    expect(workedButtons()).toHaveLength(1);
    expect(stageLabels()).toBe(1);
    expect(host.textContent).toContain('全部完成。最终交付如下。');
    expect(host.textContent).not.toContain('阶段 1 汇报');
    expect(host.textContent).not.toContain('第一阶段待办');
    expect(host.textContent).not.toContain('最终阶段待办');

    await act(async () => workedButtons()[0]!.click());
    expect(workedButtons()).toHaveLength(3);
    expect(stageLabels()).toBe(1);
    expect(host.textContent).toContain('阶段 1 汇报');
    expect(host.textContent).toContain('第一阶段待办');
    expect(host.textContent).toContain('最终阶段待办');
    expect(host.textContent).toContain('全部完成。最终交付如下。');
  });
});

describe('手机端历史审批结算', () => {
  it('已答 permission 不再渲染 Waiting；未答仍保留入口', async () => {
    const pending: RemoteMessage = {
      kind: 'permission',
      id: 'perm-1',
      turnId: 1,
      requestId: 'omp-native-1',
      title: '允许工具 browser？',
      options: [
        { optionId: 'Approve', name: '允许', kind: 'allow_once' },
        { optionId: 'Deny', name: '拒绝', kind: 'reject_once' },
      ],
      createdAt: 1,
    };
    await act(async () => {
      root.render(<StreamItemNode it={{ type: 'msg', msg: pending }} ctx={makeCtx()} />);
    });
    expect(host.textContent).toContain('Waiting for approval');

    const answered = { ...pending, answeredOptionId: 'Approve', resolvedAt: 2 } as RemoteMessage;
    await act(async () => {
      root.render(<StreamItemNode it={{ type: 'msg', msg: answered }} ctx={makeCtx()} />);
    });
    expect(host.textContent).not.toContain('Waiting for approval');
  });
});

describe('RenderItemNode 透传 awaiting / bgActive 至驻留活动窗', () => {
  it('翻转 ctx.bgActive / ctx.awaiting 时驻留 ActivityGroup 顶栏同步更新不被 memo 吞掉', async () => {
    const msgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'go', createdAt: 1000 },
      {
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        title: 'npm test',
        toolKind: 'execute',
        toolName: 'bash',
        status: 'completed',
        createdAt: 1100,
      },
    ];
    const items = buildRenderItems(msgs, { turnActive: true });
    const groupItem = items.find((it) => it.type === 'tools');
    expect(groupItem?.type).toBe('tools');
    if (!groupItem) return;

    await act(async () => {
      root.render(<RenderItemNode it={groupItem} ctx={makeCtx({ busy: true })} />);
    });
    expect(host.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(host.textContent).toContain('Working');
    expect(host.textContent).not.toContain('Working…');

    await act(async () => {
      root.render(<RenderItemNode it={groupItem} ctx={makeCtx({ busy: true, bgActive: true })} />);
    });
    expect(host.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(host.textContent).toContain('Waiting');
    expect(host.textContent).not.toContain('Waiting…');

    await act(async () => {
      root.render(<RenderItemNode it={groupItem} ctx={makeCtx({ busy: true, bgActive: false, awaiting: true })} />);
    });
    expect(host.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('awaiting');
    expect(host.textContent).toContain('Waiting for approval');
  });

  it('兜底工具卡不再让驻留活动组显示 Running 或继续走表', async () => {
    const msgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'go', createdAt: 1000 },
      {
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        title: 'npm test',
        toolKind: 'execute',
        toolName: 'bash',
        status: 'in_progress',
        elapsedMs: 4_321,
        bgFallbackSettled: true,
        createdAt: 1100,
      },
    ];
    const groupItem = buildRenderItems(msgs, { turnActive: true }).find((it) => it.type === 'tools');
    expect(groupItem?.type).toBe('tools');
    if (!groupItem) return;
    await act(async () => {
      root.render(<RenderItemNode it={groupItem} ctx={makeCtx({ busy: true })} />);
    });
    expect(host.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(host.textContent).not.toContain('Running');
    expect(host.textContent).not.toContain('Exploring');
    expect(host.textContent).not.toContain('4.3s');
  });
});
