/**
 * streamItems 共享真源测试（纯逻辑，无 DOM / 无 React）。
 *
 * 覆盖 S1 下沉的四个出口：
 *  - `buildRenderItems`：折叠边界照旧 + `hideTurnStats` **递归**剥离（外层任务
 *    Worked for 的 items 里还套着各阶段的 turn_end —— 只剔顶层会漏，赛马/只读流
 *    展开外层时会重新看到统计行）；
 *  - `streamItemKey` / `streamItemEqual` / `renderItemEqual`：按身份比较、有疑判不等
 *    （契约 315 的 memo 身份语义，锚点另见 mobile StreamItems.memo.test.tsx）；
 *    `holdOpen` 必须参与比较（契约 515：封口翻转不被 memo 吞掉）。
 *
 * 能红自检（已执行一次并还原）：把 `buildRenderItems` 里的 `strip` 改成只
 * `filter` 顶层、不递归 `.map` → 本文件「递归」用例必红。
 *
 * 消息类型刻意用本地判别联合（不是桌面 `UnifiedMessage` / 手机 `RemoteMessage`），
 * 既证明泛型可被任意端内消息类型落地，也用 `marker` 字段证明 T 未被宽化。
 */

import { describe, expect, it } from 'vitest';

import { buildRenderItems, renderItemEqual, streamItemEqual, streamItemKey } from './streamItems';
import type { GroupEntryOf, RenderItemOf, StreamItemOf } from './turnFold';

type TestMsg =
  | { kind: 'user'; id: string; turnId: number; text: string; createdAt?: number; marker?: string }
  | { kind: 'text'; id: string; turnId: number; text: string; streaming?: boolean; planDoc?: boolean; createdAt?: number; marker?: string }
  | { kind: 'thinking'; id: string; turnId: number; text: string; streaming?: boolean; createdAt?: number }
  | {
      kind: 'tool_call';
      id: string;
      turnId: number;
      title: string;
      toolKind: string;
      toolName?: string;
      status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'canceled' | 'proposed';
      createdAt?: number;
    }
  | {
      kind: 'turn_end';
      id: string;
      turnId: number;
      stopReason: string;
      backgroundKind?: 'compact' | 'goal-idle' | 'task';
      backgroundPending?: boolean;
      durationMs?: number;
      createdAt?: number;
    };

type ThinkingMsg = Extract<TestMsg, { kind: 'thinking' }>;
type TextMsg = Extract<TestMsg, { kind: 'text' }>;
type ToolCallMsg = Extract<TestMsg, { kind: 'tool_call' }>;

const userMsg = (id: string, text: string): TestMsg => ({ kind: 'user', id, turnId: 0, text, createdAt: 0 });
const textMsg = (id: string, text: string, turnId = 1, streaming = false): TextMsg => ({
  kind: 'text',
  id,
  turnId,
  text,
  streaming,
  createdAt: 1,
});
const thinkingMsg = (id: string, text: string, turnId = 1): ThinkingMsg => ({
  kind: 'thinking',
  id,
  turnId,
  text,
  createdAt: 1,
});
const readTool = (id: string, turnId: number): ToolCallMsg => ({
  kind: 'tool_call',
  id,
  turnId,
  title: `read /p/${turnId}.ts`,
  toolKind: 'read',
  toolName: 'read',
  status: 'completed',
  createdAt: 2,
});

/** 一个物理回合：过程块（thinking + read）+ 最终结论 + turn_end。 */
const stage = (turnId: number, pending: boolean, finalText: string): TestMsg[] => [
  thinkingMsg(`h${turnId}`, `想${turnId}`, turnId),
  readTool(`k${turnId}`, turnId),
  textMsg(`t${turnId}`, finalText, turnId),
  {
    kind: 'turn_end',
    id: `e${turnId}`,
    turnId,
    stopReason: 'background',
    backgroundKind: 'task',
    backgroundPending: pending,
    durationMs: turnId * 1000,
    createdAt: 4,
  },
];

/** 两阶段自动接续任务链：终态会再包一层外层 Worked for（key = task-e2）。 */
const multiStage = (): TestMsg[] => [
  userMsg('u1', '跑多阶段任务'),
  ...stage(1, true, '阶段 1 汇报'),
  ...stage(2, false, '全部完成。最终交付如下。'),
];

/** 递归收集渲染项覆盖的全部消息（Worked for 逐层展开）。 */
function allMessages(items: Array<RenderItemOf<TestMsg>>): TestMsg[] {
  return items.flatMap((it) => {
    if (it.type === 'worked') return allMessages(it.items);
    if (it.type === 'msg') return [it.msg];
    return it.entries;
  });
}

describe('buildRenderItems', () => {
  it('默认保留 turn_end 统计行；单回合过程块折进 Worked for（折叠边界照旧）', () => {
    const msgs: TestMsg[] = [userMsg('u1', '问题'), ...stage(1, false, '结论')];
    const items = buildRenderItems(msgs);
    expect(items.some((it) => it.type === 'worked')).toBe(true);
    expect(items.some((it) => it.type === 'msg' && it.msg.kind === 'turn_end')).toBe(true);
  });

  it('hideTurnStats 剔顶层 turn_end，且不改变折叠结构', () => {
    const msgs: TestMsg[] = [userMsg('u1', '问题'), ...stage(1, false, '结论')];
    const hidden = buildRenderItems(msgs, { hideTurnStats: true });
    expect(hidden.some((it) => it.type === 'msg' && it.msg.kind === 'turn_end')).toBe(false);
    // 只影响最终列表：Worked for 折叠行仍在。
    expect(hidden.some((it) => it.type === 'worked')).toBe(true);
  });

  it('hideTurnStats 必须递归：外层任务 Worked for 内层的 turn_end 也要剔除', () => {
    const msgs = multiStage();
    const items = buildRenderItems(msgs);
    const outer = items.find((it) => it.type === 'worked' && it.key === 'task-e2');
    expect(outer).toBeDefined();
    if (!outer || outer.type !== 'worked') throw new Error('missing outer worked');
    // 默认：外层里保留各阶段自己的 turn_end（统计行可见）。
    expect(outer.items.some((it) => it.type === 'msg' && it.msg.kind === 'turn_end')).toBe(true);

    const hidden = buildRenderItems(msgs, { hideTurnStats: true });
    const hiddenOuter = hidden.find((it) => it.type === 'worked' && it.key === 'task-e2');
    expect(hiddenOuter).toBeDefined();
    if (!hiddenOuter || hiddenOuter.type !== 'worked') throw new Error('missing hidden outer');
    // 关键断言：递归后任何深度都不得再有 turn_end（只剔顶层时此处为 true → 红）。
    expect(allMessages(hiddenOuter.items).some((m) => m.kind === 'turn_end')).toBe(false);
    // 内层各阶段 Worked for 原样保留（递归剥离不破坏折叠结构）。
    expect(hiddenOuter.items.some((it) => it.type === 'worked')).toBe(true);
    expect(hidden.some((it) => it.type === 'msg' && it.msg.kind === 'turn_end')).toBe(false);
  });

  it('opts 透传折叠选项（allowTaskRunFold=false 时不出外层任务链）', () => {
    const items = buildRenderItems(multiStage(), { allowTaskRunFold: false });
    expect(items.some((it) => it.type === 'worked' && it.key === 'task-e2')).toBe(false);
  });

  it('opts 透传 turnActive：尾组写入 holdOpen，未传时输出保持旧形态', () => {
    const msgs: TestMsg[] = [userMsg('u1', '问题'), readTool('k1', 1)];
    const held = buildRenderItems(msgs, { turnActive: true });
    const group = held.find((it) => it.type === 'tools');
    expect(group?.type === 'tools' && group.holdOpen).toBe(true);
    // 无参 / turnActive=false：不写瞬态标记（golden 与旧调用不受影响）。
    expect(buildRenderItems(msgs).find((it) => it.type === 'tools')?.holdOpen).toBeUndefined();
    expect(buildRenderItems(msgs, { turnActive: false }).find((it) => it.type === 'tools')?.holdOpen).toBeUndefined();
    // 封口后（正文首字）不再驻留。
    const sealed = [...msgs, textMsg('tx', '答', 1, true)];
    expect(buildRenderItems(sealed, { turnActive: true }).find((it) => it.type === 'tools')?.holdOpen).toBeUndefined();
  });

  it('泛型保真：端内消息的私有字段仍可下钻（T 未被宽化成 StreamMsg）', () => {
    const msgs: TestMsg[] = [{ kind: 'text', id: 't1', turnId: 1, text: '正文', marker: '端内字段' }];
    const first = buildRenderItems(msgs)[0]!;
    if (first.type !== 'msg' || first.msg.kind !== 'text') throw new Error('unexpected item');
    expect(first.msg.marker).toBe('端内字段');
  });
});

describe('streamItemKey', () => {
  it('msg 用消息 id，工具组用组 id', () => {
    expect(streamItemKey({ type: 'msg', msg: userMsg('u1', '问题') })).toBe('u1');
    const group: StreamItemOf<TestMsg> = {
      type: 'tools',
      id: 'tools-k1',
      entries: [thinkingMsg('h1', '想'), readTool('k1', 1)],
    };
    expect(streamItemKey(group)).toBe('tools-k1');
  });
});

describe('streamItemEqual（按身份比较，有疑判不等）', () => {
  const a = textMsg('t1', '同样的正文');
  const b = textMsg('t1', '同样的正文');

  it('同一消息对象 → 相等；同 id 同内容但不同对象 → 不等', () => {
    expect(streamItemEqual({ type: 'msg', msg: a }, { type: 'msg', msg: a })).toBe(true);
    expect(streamItemEqual({ type: 'msg', msg: a }, { type: 'msg', msg: b })).toBe(false);
  });

  it('流项类型不同 → 不等', () => {
    expect(streamItemEqual({ type: 'msg', msg: a }, { type: 'tools', id: 'tools-1', entries: [] })).toBe(false);
  });

  it('holdOpen：undefined / false 等价，true / false 不等（封口翻转不被 memo 吞掉）', () => {
    const entries = [readTool('k1', 1)] as Array<GroupEntryOf<TestMsg>>;
    const base: StreamItemOf<TestMsg> = { type: 'tools', id: 'tools-k1', entries };
    expect(streamItemEqual(base, { ...base, holdOpen: false })).toBe(true);
    expect(streamItemEqual({ ...base, holdOpen: true }, { ...base, holdOpen: true })).toBe(true);
    expect(streamItemEqual({ ...base, holdOpen: true }, base)).toBe(false);
    expect(streamItemEqual(base, { ...base, holdOpen: true })).toBe(false);
    // renderItemEqual 走同一比较器，确保外层调用链也能感知翻转。
    expect(renderItemEqual({ ...base, holdOpen: true }, base)).toBe(false);
  });

  it('工具组按 id + 逐条 entries 身份比较', () => {
    const entries: Array<GroupEntryOf<TestMsg>> = [thinkingMsg('h1', '想'), readTool('k1', 1)];
    const group: StreamItemOf<TestMsg> = { type: 'tools', id: 'g1', entries };
    // 数组不同但条目身份相同 → 相等（buildStream 每次重建包装对象，不重建条目）。
    expect(streamItemEqual(group, { type: 'tools', id: 'g1', entries: [...entries] })).toBe(true);
    expect(streamItemEqual(group, { type: 'tools', id: 'g2', entries })).toBe(false);
    expect(streamItemEqual(group, { type: 'tools', id: 'g1', entries: [entries[0]!] })).toBe(false);
    expect(streamItemEqual(group, { type: 'tools', id: 'g1', entries: [entries[0]!, readTool('k1', 1)] })).toBe(false);
  });
});

describe('renderItemEqual（worked 行额外比 key / 耗时 / 内层递归身份）', () => {
  const a = textMsg('t1', '正文');
  const b = textMsg('t1', '正文');
  const inner: RenderItemOf<TestMsg> = { type: 'worked', key: '1#0', durationMs: 1000, items: [{ type: 'msg', msg: a }] };
  const outer: RenderItemOf<TestMsg> = { type: 'worked', key: 'task-e2', durationMs: 3000, stageCount: 2, items: [inner] };

  it('非 worked 项委托 streamItemEqual', () => {
    expect(renderItemEqual({ type: 'msg', msg: a }, { type: 'msg', msg: a })).toBe(true);
    expect(renderItemEqual({ type: 'msg', msg: a }, { type: 'msg', msg: b })).toBe(false);
  });

  it('worked 与流项类型不同 → 不等', () => {
    expect(renderItemEqual(inner, { type: 'msg', msg: a })).toBe(false);
  });

  it('key / 耗时 / 阶段数 / 内层条数任一不同 → 不等', () => {
    expect(renderItemEqual(inner, { ...inner, key: '2#0' })).toBe(false);
    expect(renderItemEqual(inner, { ...inner, durationMs: 2000 })).toBe(false);
    expect(renderItemEqual(outer, { ...outer, stageCount: 3 })).toBe(false);
    expect(renderItemEqual(inner, { ...inner, items: [] })).toBe(false);
    expect(renderItemEqual(inner, { ...inner })).toBe(true);
  });

  it('内层递归比较：嵌套 worked 的耗时变化必须判不等', () => {
    // 外层重建但内层仍是同一对象 → 相等。
    expect(renderItemEqual(outer, { ...outer, items: [inner] })).toBe(true);
    // 内层换了新对象且耗时不同 → 递归比较生效（只比长度的实现会误判相等 → 红）。
    expect(renderItemEqual(outer, { ...outer, items: [{ ...inner, durationMs: 9999 }] })).toBe(false);
    // 内层条数不同 → 不等。
    expect(renderItemEqual(outer, { ...outer, items: [inner, inner] })).toBe(false);
  });
});
