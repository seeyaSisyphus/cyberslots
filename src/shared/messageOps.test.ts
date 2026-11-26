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
import type { UnifiedMessage } from './types';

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
