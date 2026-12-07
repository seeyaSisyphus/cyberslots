/**
 * messageOps 测试 —— 「消息落盘改增量日志」地基件的正确性锚点。
 *
 * 核心不变量：applyOps(prev, diffMessages(prev, next)) 必须与 next 逐条
 * 同引用且顺序一致（往返恒等）。用例 1–9 钉死各语义分支，用例 10 用
 * 固定种子伪随机做 200 组往返压测（种子固定 = 失败可复现，绝不引入
 * 真随机导致的偶发红了又绿）。
 */

import { describe, expect, it } from 'vitest';

import { applyOps, applyOpsTolerant, diffMessages, messagesDigest, type MessageOp } from './messageOps';
import { foldMessages, tryFoldTailAppend } from './messageFold';
import type { EngineEvent, UnifiedMessage } from './types';

/** 最简消息构造（kind='text' 变体的必填字段全集）。 */
function mk(id: string, text = 'x'): UnifiedMessage {
  return { kind: 'text', id, turnId: 1, text, streaming: false, createdAt: 1 };
}

/** 往返恒等断言：重放结果必须与 next 长度一致、逐条同引用、顺序一致。 */
function expectRoundtrip(prev: UnifiedMessage[], next: UnifiedMessage[]): MessageOp[] {
  const ops = diffMessages(prev, next);
  const replayed = applyOps(prev, ops);
  expect(replayed.length).toBe(next.length);
  for (let i = 0; i < next.length; i++) {
    expect(replayed[i]).toBe(next[i]);
  }
  return ops;
}

describe('diffMessages / applyOps', () => {
  it('空 diff：同引用数组 → []', () => {
    const msgs = [mk('a'), mk('b')];
    expect(diffMessages(msgs, msgs)).toEqual([]);
  });

  it('空 diff：新数组但每条引用相同 → []', () => {
    const a = mk('a');
    const b = mk('b');
    expect(diffMessages([a, b], [a, b].slice())).toEqual([]);
  });

  it('尾部追加 N 条 → N 个 put，afterId 链沿 next 顺序', () => {
    const a = mk('a');
    const b = mk('b');
    const c = mk('c');
    const ops = diffMessages([a], [a, b, c]);
    expect(ops).toEqual([
      { op: 'put', id: 'b', afterId: 'a', msg: b },
      { op: 'put', id: 'c', afterId: 'b', msg: c },
    ]);
    expectRoundtrip([a], [a, b, c]);
  });

  it('头部插入 → put afterId=null', () => {
    const a = mk('a');
    const x = mk('x');
    const ops = diffMessages([a], [x, a]);
    expect(ops).toEqual([{ op: 'put', id: 'x', afterId: null, msg: x }]);
    expectRoundtrip([a], [x, a]);
  });

  it('中间插入 → 单个 put，afterId 为前一条 id', () => {
    const a = mk('a');
    const b = mk('b');
    const x = mk('x');
    const ops = diffMessages([a, b], [a, x, b]);
    expect(ops).toEqual([{ op: 'put', id: 'x', afterId: 'a', msg: x }]);
    expectRoundtrip([a, b], [a, x, b]);
  });

  it('原位替换（同 id 新对象）→ put afterId=null，重放后位置不变', () => {
    const a = mk('a');
    const b = mk('b');
    const c = mk('c');
    const b2 = mk('b', 'edited');
    const ops = diffMessages([a, b, c], [a, b2, c]);
    expect(ops).toEqual([{ op: 'put', id: 'b', afterId: null, msg: b2 }]);
    const replayed = applyOps([a, b, c], ops);
    expect(replayed.map((m) => m.id)).toEqual(['a', 'b', 'c']);
    expect(replayed[1]).toBe(b2);
  });

  it('尾部截断 → 单条 truncate，afterId 为幸存最后一条', () => {
    const prev = [mk('a'), mk('b'), mk('c'), mk('d')];
    const ops = diffMessages(prev, prev.slice(0, 2));
    expect(ops).toEqual([{ op: 'truncate', afterId: 'b' }]);
    expectRoundtrip(prev, prev.slice(0, 2));
  });

  it('清空（prev 全灭、next 为空）→ truncate afterId 空串哨兵', () => {
    const prev = [mk('a'), mk('b')];
    const ops = diffMessages(prev, []);
    expect(ops).toEqual([{ op: 'truncate', afterId: '' }]);
    expectRoundtrip(prev, []);
  });

  it('中间删除（非后缀）→ 逐条 remove', () => {
    const a = mk('a');
    const b = mk('b');
    const c = mk('c');
    const d = mk('d');
    const ops = diffMessages([a, b, c, d], [a, d]);
    expect(ops).toEqual([
      { op: 'remove', id: 'b' },
      { op: 'remove', id: 'c' },
    ]);
    expectRoundtrip([a, b, c, d], [a, d]);
  });

  it('混合场景：追加 + 替换 + 截断同时发生，往返恒等', () => {
    const a = mk('a');
    const b = mk('b');
    const c = mk('c');
    const b2 = mk('b', 'edited');
    const x = mk('x');
    const next = [a, b2, x];
    const ops = diffMessages([a, b, c], next);
    // 截断先行（删 c），随后 put 替换 b、put 追加 x。
    expect(ops.map((o) => o.op)).toEqual(['truncate', 'put', 'put']);
    const replayed = applyOps([a, b, c], ops);
    expect(replayed.length).toBe(3);
    expect(replayed[0]).toBe(a);
    expect(replayed[1]).toBe(b2);
    expect(replayed[2]).toBe(x);
  });

  it('prev 全灭 + next 全新：truncate 先行清空再插入，往返恒等', () => {
    const prev = [mk('a'), mk('b')];
    const c = mk('c');
    const d = mk('d');
    const ops = diffMessages(prev, [c, d]);
    expect(ops[0]).toEqual({ op: 'truncate', afterId: '' });
    expectRoundtrip(prev, [c, d]);
  });

  it('防重排红线：既有 id 相对顺序颠倒 → 抛错', () => {
    const a = mk('a');
    const b = mk('b');
    const c = mk('c');
    expect(() => diffMessages([a, b, c], [a, c, b])).toThrow(/diffMessages: reorder detected/);
    // 换位发生在非相邻位置同样要炸。
    expect(() => diffMessages([a, b, c], [b, a, c])).toThrow(/reorder detected/);
    // 替换（同 id 新对象）不算重排，不炸。
    expect(() => diffMessages([a, b, c], [a, mk('b', 'v2'), c])).not.toThrow();
  });

  it('applyOps 锚丢失一律抛错（journal 必须全序可重放）', () => {
    const msgs = [mk('a')];
    expect(() => applyOps(msgs, [{ op: 'put', id: 'x', afterId: 'ghost', msg: mk('x') }])).toThrow(/anchor "ghost" not found/);
    expect(() => applyOps(msgs, [{ op: 'truncate', afterId: 'ghost' }])).toThrow(/anchor "ghost" not found/);
    expect(() => applyOps(msgs, [{ op: 'remove', id: 'ghost' }])).toThrow(/target "ghost" not found/);
  });

  it('applyOps 不修改入参数组', () => {
    const a = mk('a');
    const prev = [a];
    const next = applyOps(prev, [{ op: 'put', id: 'b', afterId: 'a', msg: mk('b') }]);
    expect(prev).toEqual([a]);
    expect(next).not.toBe(prev);
  });

  it('随机往返：固定种子 200 组（插入/删除/替换，不构造重排）', () => {
    // mulberry32：32 位种子伪随机，零依赖，失败可用同一种子复现。
    const mulberry32 = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };
    const rnd = mulberry32(20260920);
    const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)]!;

    // 公共池：宇宙内 id 的全序固定，prev/next 都从它的子序列构造 ——
    // 天然保证两端 id 相对顺序一致（只产生插入/删除，绝不重排）。
    // 每个 id 备两个对象变体，随机换用即产生「替换」。
    const universe = Array.from({ length: 30 }, (_, i) => `u${i}`);
    for (let round = 0; round < 200; round++) {
      const build = (): UnifiedMessage[] => {
        const out: UnifiedMessage[] = [];
        for (const id of universe) {
          if (rnd() < 0.5) continue;
          out.push(pick([mk(id, `${id}-v1`), mk(id, `${id}-v2`)]));
        }
        return out;
      };
      const prev = build();
      const next = build();
      const ops = diffMessages(prev, next);
      const replayed = applyOps(prev, ops);
      expect(replayed.length).toBe(next.length);
      for (let i = 0; i < next.length; i++) {
        expect(replayed[i]).toBe(next[i]);
      }
    }
  });
});

// ------------------------------------------------------------------ appendText 增量与宽容重放

describe('appendText 增量 op', () => {
  it('纯文本后缀增长降级为 appendText（只带增量），重放恒等', () => {
    const a = { kind: 'text', id: 't1', turnId: 1, text: '你好', streaming: true, createdAt: 1 } as UnifiedMessage;
    const b = { ...a, text: '你好，世界' } as UnifiedMessage;
    const ops = diffMessages([a], [b]);
    expect(ops).toEqual([{ op: 'appendText', id: 't1', text: '，世界' }]);
    expect(applyOps([a], ops)[0]).toEqual(b);
  });

  it('伴随其它字段变化（streaming 归 false）不降级，走 put', () => {
    const a = { kind: 'text', id: 't1', turnId: 1, text: '你好', streaming: true, createdAt: 1 } as UnifiedMessage;
    const b = { ...a, text: '你好，世界', streaming: false } as UnifiedMessage;
    const ops = diffMessages([a], [b]);
    expect(ops).toEqual([{ op: 'put', id: 't1', afterId: null, msg: b }]);
  });

  it('非文本类消息不降级', () => {
    const a = { kind: 'tool_call', id: 'c1', turnId: 1, toolCallId: 'x', title: 't', toolKind: 'other', status: 'in_progress', createdAt: 1 } as UnifiedMessage;
    const b = { ...a, title: 't2' } as UnifiedMessage;
    expect(diffMessages([a], [b])).toEqual([{ op: 'put', id: 'c1', afterId: null, msg: b }]);
  });

  it('appendText 目标缺失/类型不符抛错（journal 严格口径）', () => {
    expect(() => applyOps([], [{ op: 'appendText', id: 'ghost', text: 'x' }])).toThrow(/appendText/);
    const tool = { kind: 'tool_call', id: 'c1', turnId: 1, toolCallId: 'x', title: 't', toolKind: 'other', status: 'completed', createdAt: 1 } as UnifiedMessage;
    expect(() => applyOps([tool], [{ op: 'appendText', id: 'c1', text: 'x' }])).toThrow(/appendText/);
  });
});

describe('applyOpsTolerant（渲染层视图口径：永不抛错）', () => {
  it('put 缺锚不尾插，报告缺锚并等待强水合；其余容错规则不变', () => {
    const a = { kind: 'text', id: 'a', turnId: 1, text: 'a', streaming: false, createdAt: 1 } as UnifiedMessage;
    const b = { kind: 'text', id: 'b', turnId: 1, text: 'b', streaming: false, createdAt: 2 } as UnifiedMessage;
    const missing: string[] = [];
    const out = applyOpsTolerant([a], [
      { op: 'put', id: 'b', afterId: 'ghost-anchor', msg: b },
      { op: 'truncate', afterId: 'ghost' },
      { op: 'remove', id: 'ghost' },
      { op: 'appendText', id: 'ghost', text: 'x' },
    ], (op) => {
      if (op.op === 'put' && op.afterId) missing.push(op.afterId);
    });
    expect(out.map((m) => m.id)).toEqual(['a']);
    expect(missing).toEqual(['ghost-anchor']);
  });

  it('同 id 原位替换不受缺锚影响，仍不移动既有 id 顺序', () => {
    const a = { kind: 'text', id: 'a', turnId: 1, text: 'a', streaming: false, createdAt: 1 } as UnifiedMessage;
    const next = { ...a, text: 'a2' };
    const out = applyOpsTolerant([a], [{ op: 'put', id: 'a', afterId: 'missing', msg: next }]);
    expect(out).toEqual([next]);
  });

  it('非空视图缺失 id 且 afterId=null 时不头插，报告缺锚并等待重水合', () => {
    const a = { kind: 'text', id: 'a', turnId: 1, text: 'a', streaming: false, createdAt: 1 } as UnifiedMessage;
    const b = { kind: 'user', id: 'b', turnId: 2, text: 'b', createdAt: 2 } as UnifiedMessage;
    let reports = 0;
    const out = applyOpsTolerant([a], [{ op: 'put', id: 'b', afterId: null, msg: b }], () => {
      reports += 1;
    });
    expect(out).toEqual([a]);
    expect(reports).toBe(1);
    expect(applyOpsTolerant([], [{ op: 'put', id: 'b', afterId: null, msg: b }])).toEqual([b]);
  });
});

describe('messagesDigest（对账摘要覆盖 selections / webDebugCard）', () => {
  it('空正文批注消息带与不带 selections 时摘要必分叉，触发渲染层重水合', () => {
    const bare: UnifiedMessage = { kind: 'user', id: 'u1', turnId: 1, text: '', createdAt: 1 };
    const withAnn: UnifiedMessage = {
      kind: 'user',
      id: 'u1',
      turnId: 1,
      text: '',
      selections: [{ id: 'a1', kind: 'annotation', instruction: '改颜色', url: 'http://localhost:5173' }],
      createdAt: 1,
    };
    expect(messagesDigest([bare])).not.toBe(messagesDigest([withAnn]));
  });
});

describe('patchTool 增量 op（500KB+ 子代理工具卡防写放大）', () => {
  const bigTaskCard = (overrides?: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>>): Extract<UnifiedMessage, { kind: 'tool_call' }> => ({
    kind: 'tool_call',
    id: 'tc-1',
    turnId: 12,
    toolCallId: 'sub-1',
    title: 'Explore codebase',
    toolKind: 'task',
    toolName: 'task',
    status: 'in_progress',
    createdAt: 1000,
    content: {
      taskPrompt: 'P'.repeat(20_000),
      subagent: { agentType: 'explore', ids: ['a1'], transcriptIds: ['a1'], stats: { totalTokens: 1000, totalDurationMs: 5000, totalToolUseCount: 3 } },
      progress: {
        line: 'step 1',
        tail: Array.from({ length: 200 }, (_, i) => `line-${i}`),
        events: [{ kind: 'tool_call', title: 'read a.ts', ts: 10 }],
        activity: { at: 1000 },
        transcript: Array.from({ length: 50 }, (_, i) => ({
          seq: i + 1,
          kind: 'text' as const,
          text: `entry-${i}-${'x'.repeat(10_000)}`,
          ts: 1000 + i,
        })),
      },
    },
    ...overrides,
  });

  it('500KB 子代理卡更新 progress/subagent/transcript 后缀只产 <2KB patchTool 且 JSON 往返无损', () => {
    const prev = bigTaskCard();
    const prevTranscript = prev.content!.progress!.transcript!;
    const lastEntry = prevTranscript[prevTranscript.length - 1]!;
    const nextTranscript = [
      ...prevTranscript.slice(0, -1),
      { ...lastEntry, text: `${lastEntry.text}+增量后缀` },
      { seq: 51, kind: 'tool_call' as const, toolCallId: 'c51', toolName: 'bash', text: 'npm test', output: 'line1', streaming: true, ts: 2000 },
    ];
    const next: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...prev,
      content: {
        ...prev.content!,
        subagent: { ...prev.content!.subagent!, stats: { totalTokens: 1200, totalDurationMs: 6000, totalToolUseCount: 4 } },
        progress: {
          ...prev.content!.progress!,
          line: 'step 2',
          tail: [...prev.content!.progress!.tail!.slice(1), 'line-200'],
          events: [...prev.content!.progress!.events!, { kind: 'tool_result', title: 'ok', ts: 20 }],
          activity: { at: 2000 },
          transcript: nextTranscript,
        },
      },
    };

    const ops = diffMessages([prev], [next]);
    expect(ops).toHaveLength(1);
    expect(ops[0]!.op).toBe('patchTool');
    const serialized = JSON.stringify(ops);
    expect(serialized.length).toBeLessThan(2048);
    expect(JSON.stringify(next).length).toBeGreaterThan(500_000);

    const parsedOps = JSON.parse(serialized) as MessageOp[];
    expect(applyOps([prev], parsedOps)).toEqual([next]);
    expect(applyOpsTolerant([prev], parsedOps)).toEqual([next]);
    // 不得原地修改入参对象
    expect(prev.content!.progress!.transcript).toHaveLength(50);
    expect(prev.content!.progress!.line).toBe('step 1');
  });

  it('transcript output 流式追加与环形前移 transcriptDrop 往返无损', () => {
    const base = bigTaskCard({
      content: {
        subagent: { agentType: 'explore' },
        progress: {
          transcript: [
            { seq: 1, kind: 'text', text: 'old-drop', ts: 1 },
            { seq: 2, kind: 'tool_call', toolCallId: 'b1', toolName: 'bash', output: 'stdout-1', streaming: true, ts: 2 },
          ],
        },
      },
    });
    const next: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...base,
      content: {
        ...base.content!,
        progress: {
          transcript: [
            { seq: 2, kind: 'tool_call', toolCallId: 'b1', toolName: 'bash', output: 'stdout-1\nstdout-2', streaming: true, ts: 2 },
            { seq: 3, kind: 'text', text: 'done', ts: 3 },
          ],
        },
      },
    };
    const ops = diffMessages([base], [next]);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      op: 'patchTool',
      patch: {
        progress: {
          transcriptDrop: 1,
          transcriptAppend: [{ seq: 2, field: 'output', delta: '\nstdout-2' }],
          transcriptUpsert: [{ seq: 3, kind: 'text', text: 'done', ts: 3 }],
        },
      },
    });
    const roundtrip = JSON.parse(JSON.stringify(ops)) as MessageOp[];
    expect(applyOps([base], roundtrip)).toEqual([next]);
  });

  it('字段删除（bgFallbackSettled / durationMs）与未知字段变化安全回退 put', () => {
    const base = bigTaskCard({
      durationMs: 100,
      content: {
        bgFallbackSettled: true,
        subagent: { agentType: 'explore' },
        progress: { line: 'a' },
      },
    });
    const cleared: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...base,
      status: 'completed',
      durationMs: undefined,
      content: {
        subagent: { agentType: 'explore' },
        progress: { line: undefined },
      },
    };
    const ops = diffMessages([base], [cleared]);
    expect(ops[0]!.op).toBe('patchTool');
    const replayed = applyOps([base], JSON.parse(JSON.stringify(ops)) as MessageOp[])[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(replayed.status).toBe('completed');
    expect(replayed.durationMs).toBeUndefined();
    expect(replayed.content?.bgFallbackSettled).toBeUndefined();
    expect(replayed.content?.progress?.line).toBeUndefined();

    // 未知顶层字段变化 → 回退全量 put，绝不静默丢字段
    const unknownExt = { ...base, customExt: 42 } as unknown as UnifiedMessage;
    const fallbackOps = diffMessages([base], [unknownExt]);
    expect(fallbackOps[0]!.op).toBe('put');
    expect(applyOps([base], fallbackOps)[0]).toEqual(unknownExt);
  });

  it('patchTool 目标缺失/类型不符：严格模式抛错，宽容模式跳过', () => {
    const patchOp: MessageOp = { op: 'patchTool', id: 'ghost', patch: { status: 'completed' } };
    expect(() => applyOps([], [patchOp])).toThrow(/patchTool/);
    expect(applyOpsTolerant([], [patchOp])).toEqual([]);
    const txt = mk('t1', 'hello');
    expect(() => applyOps([txt], [{ op: 'patchTool', id: 't1', patch: { status: 'completed' } }])).toThrow(/patchTool/);
    expect(applyOpsTolerant([txt], [{ op: 'patchTool', id: 't1', patch: { status: 'completed' } }])).toEqual([txt]);
  });

  it('快路径防重排守卫：尾部重复 id 仍走通用路径并正确报错', () => {
    const a = mk('a');
    const b = mk('b');
    // next 长度比 prev 大 1，但尾部复用已有 id 'a' → 触发重排错误
    expect(() => diffMessages([a, b], [a, b, mk('a', 'dup')])).toThrow(/reorder detected/);
  });

  it('transcript 新增尾部含重复 seq 时安全回退整表替换，不静默覆盖丢条目', () => {
    const base = bigTaskCard({
      content: {
        subagent: { agentType: 'explore' },
        progress: {
          transcript: [{ seq: 1, kind: 'text', text: 'a', ts: 1 }],
        },
      },
    });
    const next: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...base,
      content: {
        ...base.content!,
        progress: {
          transcript: [
            { seq: 1, kind: 'text', text: 'a', ts: 1 },
            { seq: 5, kind: 'text', text: 'first', ts: 2 },
            { seq: 5, kind: 'text', text: 'second', ts: 3 },
          ],
        },
      },
    };
    const ops = diffMessages([base], [next]);
    const replayed = applyOps([base], JSON.parse(JSON.stringify(ops)) as MessageOp[]);
    expect(replayed).toEqual([next]);
    expect((replayed[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress?.transcript).toHaveLength(3);
  });

  it('外置转录卡波次复醒（清 transcriptRef/transcriptCount 并回填 transcript）：patchTool 往返恒等', () => {
    const offloaded = bigTaskCard({
      status: 'completed',
      content: {
        subagent: { agentType: 'explore' },
        progress: {
          line: 'done',
          transcriptRef: '0123456789abcdef0123456789abcdef.json',
          transcriptCount: 1,
        },
      },
    });
    const revived: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...offloaded,
      status: 'in_progress',
      content: {
        ...offloaded.content!,
        progress: {
          line: 'wave 2',
          transcript: [
            { seq: 1, kind: 'text', text: 'wave1', ts: 1 },
            { seq: 2, kind: 'text', text: 'wave2', ts: 2 },
          ],
        },
      },
    };
    const ops = diffMessages([offloaded], [revived]);
    expect(ops).toHaveLength(1);
    expect(ops[0]!.op).toBe('patchTool');
    const replayed = applyOps([offloaded], JSON.parse(JSON.stringify(ops)) as MessageOp[]);
    expect(replayed).toEqual([revived]);
    const card = replayed[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(card.content?.progress?.transcriptRef).toBeUndefined();
    expect(card.content?.progress?.transcriptCount).toBeUndefined();
    expect(card.content?.progress?.transcript).toHaveLength(2);
  });

  it('text.continued + plan.update 增量往返恒等且不重排：长正文仅单次 put，planEntriesEqual 零额外 op', () => {
    let seq = 0;
    const ctx = { now: () => 1000 + seq, uuid: () => `id-${seq++}` };
    const entries = [{ content: 'todo-1', status: 'pending' as const }];
    const longBody = '主方案正文'.repeat(400);

    let prev = foldMessages([], { type: 'plan.update', turnId: 1, entries } as EngineEvent, ctx);
    prev = foldMessages(prev, { type: 'text.delta', turnId: 1, text: longBody, messageId: 'msg-324' } as EngineEvent, ctx);

    const afterContinued = foldMessages(
      prev,
      { type: 'text.continued', turnId: 1, messageId: 'msg-324', reason: 'todo_reminder' } as EngineEvent,
      ctx,
    );
    const ops1 = expectRoundtrip(prev, afterContinued);
    expect(ops1).toHaveLength(1);
    expect(ops1[0]!.op).toBe('put');
    expect(afterContinued[1]).toMatchObject({ streaming: false, continuedAfterStop: 'todo_reminder' });

    // 紧接相同待办的 plan.update：零 op、原引用返回
    const afterPlan = foldMessages(afterContinued, { type: 'plan.update', turnId: 1, entries } as EngineEvent, ctx);
    expect(diffMessages(afterContinued, afterPlan)).toEqual([]);
  });

  it('tryFoldTailAppend 与 foldMessages+diffMessages 逐字段等价并在边界条件安全回落', () => {
    const base: UnifiedMessage[] = [
      { kind: 'text', id: 'm1', turnId: 1, text: 'hello', streaming: true, createdAt: 1, messageId: 'msg-1' },
    ];
    const ev: EngineEvent = { type: 'text.delta', turnId: 1, text: ' world', messageId: 'msg-1' };
    const fast = tryFoldTailAppend(base, ev);
    const slowNext = foldMessages(base, ev);
    const slowOps = diffMessages(base, slowNext);
    expect(fast).toBeDefined();
    expect(fast!.next).toEqual(slowNext);
    expect(fast!.ops).toEqual(slowOps);

    // 附带新 messageId（从 undefined → 有值）或 segmentBreak 时回落通用路径
    const noMsgId: UnifiedMessage[] = [
      { kind: 'text', id: 'm2', turnId: 1, text: 'a', streaming: true, createdAt: 1 },
    ];
    expect(tryFoldTailAppend(noMsgId, { type: 'text.delta', turnId: 1, text: 'b', messageId: 'msg-new' })).toBeUndefined();
    expect(tryFoldTailAppend(base, { type: 'text.delta', turnId: 1, text: 'b', messageId: 'msg-other' })).toBeUndefined();

    // thinking.delta 携带变更 durationMs 时回落通用路径
    const thinkBase: UnifiedMessage[] = [
      { kind: 'thinking', id: 't1', turnId: 1, text: 'hmm', streaming: true, createdAt: 1, durationMs: 10 },
    ];
    expect(tryFoldTailAppend(thinkBase, { type: 'thinking.delta', turnId: 1, text: '...', durationMs: 25 })).toBeUndefined();
    const thinkFast = tryFoldTailAppend(thinkBase, { type: 'thinking.delta', turnId: 1, text: '...' });
    expect(thinkFast?.ops).toEqual([{ op: 'appendText', id: 't1', text: '...' }]);
  });

  it('tool_call 内联转录 ↔ 侧车外置（transcriptRef/transcriptCount）双向 diffMessages/applyOps 精确往返', () => {
    const inlineMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'tx-bidir',
      turnId: 1,
      toolCallId: 'tc-bidir',
      title: 'subagent',
      toolKind: 'task',
      status: 'completed',
      content: {
        progress: {
          line: 'done',
          transcript: [
            { seq: 1, kind: 'text', text: 'step 1', ts: 1 },
            { seq: 2, kind: 'text', text: 'step 2', ts: 2 },
          ],
        },
      },
      createdAt: 1,
    };
    const offloadedMsg: UnifiedMessage = {
      ...inlineMsg,
      content: {
        progress: {
          line: 'done',
          transcriptRef: '0123456789abcdef0123456789abcdef.json',
          transcriptCount: 2,
        },
      },
    };
    // 正向：inline → offloaded（patchTool 构造新对象，按深等断言往返恒等）
    const forwardOps = diffMessages([inlineMsg], [offloadedMsg]);
    expect(forwardOps.length).toBe(1);
    expect(applyOps([inlineMsg], forwardOps)).toEqual([offloadedMsg]);
    // 反向：offloaded → inline
    const backwardOps = diffMessages([offloadedMsg], [inlineMsg]);
    expect(backwardOps.length).toBe(1);
    expect(applyOps([offloadedMsg], backwardOps)).toEqual([inlineMsg]);
  });
});
