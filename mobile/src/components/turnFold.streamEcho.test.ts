import { describe, expect, it } from 'vitest';

import { buildStream, type StreamItemOf } from '@shared/turnFold';
import { mergeStreamEcho, mergeThinkingEcho } from './turnFold';
import type { RemoteMessage } from '../rpc/protocol';

type StreamItem = StreamItemOf<RemoteMessage>;

type TextMsg = Extract<RemoteMessage, { kind: 'text' }>;
type ToolMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;
type ThinkingMsg = Extract<RemoteMessage, { kind: 'thinking' }>;

let seq = 0;
const text = (turnId: number, t: string, streaming = false): TextMsg => ({
  kind: 'text',
  id: `t${++seq}`,
  turnId,
  text: t,
  streaming,
  createdAt: 1000 + seq,
});
const tool = (turnId: number, status: ToolMsg['status'] = 'completed'): ToolMsg => ({
  kind: 'tool_call',
  id: `k${++seq}`,
  turnId,
  title: `cmd ${seq}`,
  toolKind: 'execute',
  toolName: 'bash',
  status,
  createdAt: 1000 + seq,
});
const user = (turnId: number): Extract<RemoteMessage, { kind: 'user' }> => ({
  kind: 'user',
  id: `u${++seq}`,
  turnId,
  text: 'q',
  createdAt: 1000 + seq,
});

const streamOf = (turnId: number, t: string) => ({ turnId, text: t });
const thinking = (turnId: number, streaming: boolean, t = '推理正文'): ThinkingMsg => ({
  kind: 'thinking',
  id: `h${++seq}`,
  turnId,
  text: t,
  streaming,
  createdAt: 1000 + seq,
});

describe('mergeStreamEcho', () => {
  it('无流 / 空流：原样返回', () => {
    const msgs = [user(1), text(1, 'a')];
    expect(mergeStreamEcho(msgs, null, 0)).toEqual({ base: msgs, live: null });
    expect(mergeStreamEcho(msgs, streamOf(1, '   \n'), 0)).toEqual({ base: msgs, live: null });
  });

  it('落盘段完整覆盖累积文本（快照领先）：无 live、无改写', () => {
    const s1 = text(1, 'S1');
    const s2 = text(1, 'S2');
    const msgs = [user(1), s1, tool(1), s2];
    const r = mergeStreamEcho(msgs, streamOf(1, 'S1\n\nS2'), 0);
    expect(r.live).toBeNull();
    expect(r.base).toBe(msgs); // 未改写 → 原引用
  });

  it('续写：最后落盘段是截断前缀 → 原位并入，不新增气泡', () => {
    const s1 = text(1, 'S1');
    const s2p = text(1, 'S2-par');
    const msgs = [user(1), s1, tool(1), s2p];
    const r = mergeStreamEcho(msgs, streamOf(1, 'S1\n\nS2-partial rest'), 0);
    expect(r.live).toBeNull();
    const merged = r.base.find((m) => m.kind === 'text' && m.text.includes('partial'));
    expect(merged).toMatchObject({ text: 'S2-partial rest', streaming: true });
    // 其他消息引用保持不变
    expect(r.base[0]).toBe(msgs[0]);
    expect(r.base[1]).toBe(s1);
  });

  it('新段：段分隔开头 → live 流式气泡追加，剥掉段分隔', () => {
    const s1 = text(1, 'S1');
    const msgs = [user(1), s1, tool(1)];
    const r = mergeStreamEcho(msgs, streamOf(1, 'S1\n\nS2 tail'), 42);
    expect(r.base).toBe(msgs);
    expect(r.live).toMatchObject({ kind: 'text', text: 'S2 tail', streaming: true, turnId: 1, createdAt: 42 });
  });

  it('尚无落盘正文段：整段作为 live 追加', () => {
    const msgs = [user(1), tool(1)];
    const r = mergeStreamEcho(msgs, streamOf(1, 'first words'), 0);
    expect(r.base).toBe(msgs);
    expect(r.live).toMatchObject({ text: 'first words' });
  });

  it('live 落后（冲刷滞后于落盘）：不产生重复', () => {
    const s1 = text(1, 'S1');
    const s2 = text(1, 'S2-full');
    const msgs = [user(1), s1, s2];
    const r = mergeStreamEcho(msgs, streamOf(1, 'S1'), 0);
    expect(r.live).toBeNull();
    expect(r.base).toBe(msgs);
  });

  it('内容分叉（碎段合并）：落盘原位保留、不置底、不重影', () => {
    const merged = text(1, 'S1S2');
    const msgs = [user(1), merged];
    const r = mergeStreamEcho(msgs, streamOf(1, 'S1\n\nS2'), 0);
    // 新语义：落盘是权威，合并段原位保留；末段在流里定位不到 → 静默等 refetch。
    expect(r.base).toBe(msgs);
    expect(r.base.find((m) => m.kind === 'text' && m.text === 'S1S2')).toBeDefined();
    expect(r.live).toBeNull();
  });

  it('回合开头丢块（后台跳块）：落盘段原位保留，不再整体置底', () => {
    const p0 = text(1, 'P0 开场白');
    const p1 = text(1, 'P1 中段结论');
    const msgs = [user(1), p0, tool(1), p1, tool(1, 'in_progress')];
    const r = mergeStreamEcho(msgs, streamOf(1, 'P1 中段结论'), 7);
    expect(r.base).toBe(msgs); // 全部落盘内容保持原位（含 in_progress 工具行）
    expect(r.live).toBeNull();
  });

  it('分叉但末段可定位：只把末段之后的新段置底', () => {
    const p0 = text(1, 'P0');
    const p1 = text(1, 'P1');
    const msgs = [user(1), p0, tool(1), p1, tool(1)];
    const r = mergeStreamEcho(msgs, streamOf(1, 'P1\n\n正在书写的新段'), 9);
    expect(r.base).toBe(msgs);
    expect(r.live).toMatchObject({ text: '正在书写的新段', streaming: true, turnId: 1, createdAt: 9 });
  });

  it('分叉模式下末段续写：原位并入末段，不新增气泡', () => {
    const p0 = text(1, 'P0');
    const p1 = text(1, 'P1-par');
    const msgs = [user(1), p0, tool(1), p1];
    const r = mergeStreamEcho(msgs, streamOf(1, 'P1-partial rest'), 0);
    expect(r.live).toBeNull();
    const merged = r.base.find((m) => m.id === p1.id);
    expect(merged).toMatchObject({ text: 'P1-partial rest', streaming: true });
  });

  it('末段文本是代码块子串：段边界守卫拒收，不乱接', () => {
    const p0 = text(1, 'P0');
    const code = text(1, 'code');
    const msgs = [user(1), p0, code];
    // 流里 'code' 只作为 ```ts 代码块内部行出现（前面是单 \n），守卫必须拒绝。
    const r = mergeStreamEcho(msgs, streamOf(1, '```ts\ncode\n```'), 0);
    expect(r.base).toBe(msgs);
    expect(r.live).toBeNull();
  });

  it('分叉兜底端到端：文字保持落盘时序原位，后续工具不被顶到文字上方', () => {
    const p0 = text(1, '前置段落'); // 流通道丢失（如手机后台期跳块）
    const p1 = text(1, '中段结论');
    const msgs = [user(1), p0, tool(1), p1, tool(1, 'in_progress')];
    const r = mergeStreamEcho(msgs, streamOf(1, '中段结论\n\n最新一段'), 7);
    expect(r.base).toBe(msgs);
    expect(r.live).toMatchObject({ text: '最新一段', streaming: true });
    const items: StreamItem[] = buildStream([...r.base, ...(r.live ? [r.live] : [])]);
    // user → text(P0) → tools → text(P1) → tools(in_progress) → text(最新一段)
    expect(items.map((it) => it.type)).toEqual(['msg', 'msg', 'tools', 'msg', 'tools', 'msg']);
    const textItems = items.filter((it) => it.type === 'msg' && it.msg.kind === 'text');
    expect(textItems.map((it) => (it.type === 'msg' && it.msg.kind === 'text' ? it.msg.text : ''))).toEqual([
      '前置段落',
      '中段结论',
      '最新一段',
    ]);
  });

  it('planDoc 段不参与对齐', () => {
    const plan = { ...text(1, 'plan-doc'), planDoc: true } as TextMsg;
    const msgs = [user(1), plan];
    const r = mergeStreamEcho(msgs, streamOf(1, 'plan-doc\n\nnext'), 0);
    // planDoc 不算已落盘段 → 整个累积文本作为新段追加
    expect(r.base).toBe(msgs);
    expect(r.live).toMatchObject({ text: 'next' });
  });

  it('端到端交错：文字+工具+文字+工具+流式尾按落盘时序渲染', () => {
    const s1 = text(1, 'S1');
    const s2p = text(1, 'S2-par');
    const msgs = [user(1), tool(1), s1, tool(1, 'in_progress'), tool(1), s2p];
    const r = mergeStreamEcho(msgs, streamOf(1, 'S1\n\nS2-partial rest'), 0);
    expect(r.live).toBeNull();
    const items: StreamItem[] = buildStream(r.base);
    const texts = items.filter((it) => it.type === 'msg').map((it) => (it.type === 'msg' ? it.msg : null));
    // 形态：user → tools → text(S1) → tools(含 in_progress) → text(S2 续写)
    expect(items.map((it) => it.type)).toEqual(['msg', 'tools', 'msg', 'tools', 'msg']);
    expect(texts[1]).toMatchObject({ kind: 'text', text: 'S1' });
    expect(texts[2]).toMatchObject({ kind: 'text', text: 'S2-partial rest' });
  });
  it('真实 bug 场景：已落盘前置文字在工具行前、流尾巴是另一段（手机端段序错位修复）', () => {
    // 桌面端：text 在前 → tool → 流尾巴"新结论"，按落盘时序原位渲染。
    // 手机端修复前：旧逻辑把整回合 text 段过滤 + 流尾巴置底，导致前置文字跑到工具后。
    const s1 = text(1, '前置中文结论');
    const msgs = [user(1), s1, tool(1, 'completed'), tool(1, 'completed')];
    const r = mergeStreamEcho(msgs, streamOf(1, '前置中文结论\n\n流式尾巴'), 7);
    expect(r.base).toBe(msgs); // 已落盘段不动，工具行不被顶到正文上方
    expect(r.live).toMatchObject({ text: '流式尾巴', id: 'stream-1', streaming: true, turnId: 1, createdAt: 7 });
    // 形态：user → text(前置) → tools → text(流尾巴)，顺序与桌面端对齐
    const items: StreamItem[] = buildStream([...r.base, ...(r.live ? [r.live] : [])]);
    expect(items.map((it) => it.type)).toEqual(['msg', 'msg', 'tools', 'msg']);
    const textItems = items.filter((it) => it.type === 'msg' && it.msg.kind === 'text');
    expect(textItems[0]).toMatchObject({ msg: { kind: 'text', text: '前置中文结论' } });
    expect(textItems[1]).toMatchObject({ msg: { kind: 'text', text: '流式尾巴' } });
  });

  it('已有更新回合落盘时，拒绝把陈旧旧回合流缓冲拼到列表尾', () => {
    const msgs = [user(1), text(1, '第一轮回答'), user(2), text(2, '第二轮回答')];
    const r = mergeStreamEcho(msgs, streamOf(1, '第一轮残留尾巴'), 99);
    expect(r.base).toBe(msgs);
    expect(r.live).toBeNull();
  });
});

describe('mergeStreamEcho 思考收尾（实时正文 = 收尾证据）', () => {
  it('实时正文一到，快照里仍在流式的思考就地收尾（不再等下一次 refetch）', () => {
    const th = thinking(1, true);
    const msgs = [user(1), th];
    const r = mergeStreamEcho(msgs, streamOf(1, '正文正文'), 42);
    expect(r.live).toMatchObject({ text: '正文正文', turnId: 1, streaming: true });
    const ended = r.base[1] as ThinkingMsg;
    expect(ended).toMatchObject({ kind: 'thinking', id: th.id, streaming: false });
    expect(ended.durationMs).toBeGreaterThan(0);
    expect(msgs[1]).toBe(th); // 原快照不被就地改写
  });

  it('无实时正文：思考保持流式（等 refetch 收口）', () => {
    const th = thinking(1, true);
    const msgs = [user(1), th];
    expect(mergeStreamEcho(msgs, null, 0).base).toBe(msgs);
    expect(mergeStreamEcho(msgs, streamOf(1, '   '), 0).base).toBe(msgs);
  });

  it('同回合后段思考（正文 → 思考2）：实时正文续写不误收尾', () => {
    const s1 = text(1, '正文前半');
    const th2 = thinking(1, true);
    const msgs = [user(1), s1, th2];
    const r = mergeStreamEcho(msgs, streamOf(1, '正文前半续写'), 0);
    expect(r.live).toBeNull();
    expect(r.base.find((m) => m.kind === 'text')).toMatchObject({ text: '正文前半续写' });
    expect(r.base.find((m) => m.kind === 'thinking')).toMatchObject({ id: th2.id, streaming: true });
  });

  it('落盘正文与累积文本全等（思考在后）：不收尾、不改写（原引用）', () => {
    const s1 = text(1, 'S1');
    const th2 = thinking(1, true);
    const msgs = [user(1), s1, th2];
    expect(mergeStreamEcho(msgs, streamOf(1, 'S1'), 0).base).toBe(msgs);
  });

  it('端到端：收尾后的思考经 buildStream 落到终态行、正文尾随其后', () => {
    const th = thinking(1, true);
    const msgs = [user(1), th];
    const r = mergeStreamEcho(msgs, streamOf(1, '正文正文'), 7);
    const items: StreamItem[] = buildStream([...r.base, ...(r.live ? [r.live] : [])]);
    const thinkItem = items.find((it) => it.type === 'msg' && it.msg.kind === 'thinking');
    expect(thinkItem).toMatchObject({ msg: { streaming: false } });
    expect(items[items.length - 1]).toMatchObject({ msg: { kind: 'text', streaming: true } });
  });
});

describe('buildStream 过滤裸围栏碎片', () => {
  it('跳过纯 ``` 文本，让相邻工具保持同组合并', () => {
    const items = buildStream([
      text(1, '```'),
      tool(1),
      text(1, '```'),
      tool(1),
    ]);
    expect(items.map((it) => it.type)).toEqual(['tools']);
    expect(items[0]).toMatchObject({ type: 'tools' });
    const group = items[0] as Extract<StreamItem, { type: 'tools' }>;
    expect(group.entries).toHaveLength(2);
  });

  it('包含正文的代码块不被误删', () => {
    const items = buildStream([
      text(1, '```js\nconst a = 1;\n```'),
      tool(1),
    ]);
    expect(items.map((it) => it.type)).toEqual(['msg', 'tools']);
  });
});

describe('mergeThinkingEcho · 思考流实时对齐', () => {
  it('尾部已有流式思考块：原位扩展正文并保持原 message id（不丢展开态）', () => {
    const th = thinking(1, true, '先分析');
    const msgs = [user(1), th];
    const res = mergeThinkingEcho(msgs, { turnId: 1, text: '先分析代码结构与依赖' }, 50);
    expect(res.liveThinking).toBeNull();
    expect(res.base).toHaveLength(2);
    expect(res.base[1]).toMatchObject({ kind: 'thinking', id: th.id, text: '先分析代码结构与依赖', streaming: true });
    expect(msgs[1]).toBe(th);
  });

  it('尚无落盘思考块且思考进行中：通过 liveThinking 单独返回（可复用权威 messageId）；已结束不再合成', () => {
    const msgs = [user(1)];
    const live = mergeThinkingEcho(msgs, { turnId: 1, text: '刚起步的思考', messageId: 'srv-th-1' }, 88);
    expect(live.base).toBe(msgs);
    expect(live.liveThinking).toMatchObject({
      kind: 'thinking',
      id: 'srv-th-1',
      turnId: 1,
      text: '刚起步的思考',
      streaming: true,
      createdAt: 88,
    });

    const ended = mergeThinkingEcho(msgs, { turnId: 1, text: '刚起步的思考', ended: true }, 88);
    expect(ended.base).toBe(msgs);
    expect(ended.liveThinking).toBeNull();
  });

  it('同回合前段思考后已进入工具行：按前缀/权威 messageId 去重，绝不在工具下方合成幽灵思考块', () => {
    const th: ThinkingMsg = { ...thinking(1, false, '分析完成，准备执行命令'), id: 'srv-th-2' };
    const msgs = [user(1), th, tool(1, 'in_progress')];
    // 即使 drip 还在吐前缀或携带相同权威 messageId，也不得在工具行后重复合成
    const byPrefix = mergeThinkingEcho(msgs, { turnId: 1, text: '分析完成' }, 90);
    expect(byPrefix.base).toBe(msgs);
    expect(byPrefix.liveThinking).toBeNull();

    const byId = mergeThinkingEcho(msgs, { turnId: 1, text: '改写过的文本', messageId: 'srv-th-2' }, 91);
    expect(byId.base).toBe(msgs);
    expect(byId.liveThinking).toBeNull();
  });

  it('与 mergeStreamEcho 组合：实时正文到达时仍能就地收尾思考', () => {
    const th = thinking(1, true, '思考前半');
    const msgs = [user(1), th];
    const withThink = mergeThinkingEcho(msgs, { turnId: 1, text: '思考前半+尾巴', ended: true }, 42);
    const merged = mergeStreamEcho(withThink.base, streamOf(1, '开始写正文'), 43);
    expect(merged.live).toMatchObject({ kind: 'text', text: '开始写正文', streaming: true });
    expect(merged.base[1]).toMatchObject({ kind: 'thinking', id: th.id, text: '思考前半+尾巴', streaming: false });
  });
});
