import { describe, expect, it } from 'vitest';

import { ToolCardRegistry, isTerminal } from './toolCardRegistry';

describe('ToolCardRegistry：终态只能 merge', () => {
  it('终态帧缺 diff 时保留开卡时的 diff（kimi 7b50f10b 事故形态）', () => {
    const registry = new ToolCardRegistry();
    registry.upsert('t1', 7, {
      toolKind: 'edit',
      title: 'Edit src/a.ts',
      status: 'in_progress',
      content: { diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' }, additions: 1, deletions: 1 },
      locations: ['src/a.ts'],
    });
    const settled = registry.settle('t1', 7, { status: 'completed', content: { text: 'done' } });
    expect(settled.content?.diff).toEqual({ path: 'src/a.ts', oldText: 'a', newText: 'b' });
    expect(settled.content?.additions).toBe(1);
    expect(settled.content?.text).toBe('done');
    expect(settled.locations).toEqual(['src/a.ts']);
    expect(settled.status).toBe('completed');
  });

  it('嵌套对象浅合并：终态只补 newText 也保留 path/oldText', () => {
    const registry = new ToolCardRegistry();
    registry.upsert('t2', 1, { content: { diff: { path: 'x.ts', oldText: 'old' } } });
    const settled = registry.settle('t2', 1, { status: 'completed', content: { diff: { path: 'x.ts', newText: 'new' } } });
    expect(settled.content?.diff).toEqual({ path: 'x.ts', oldText: 'old', newText: 'new' });
  });

  it('未开卡就 settle 必须抛错（终态不得从零重建）；单帧全量走 openAndSettle', () => {
    const registry = new ToolCardRegistry();
    expect(() => registry.settle('missing', 1, { status: 'completed' })).toThrow(/必须先开卡/u);
    const card = registry.openAndSettle('single', 1, { status: 'completed', toolName: 'Read' });
    expect(card.status).toBe('completed');
    expect(card.toolName).toBe('Read');
    expect(isTerminal(card.status)).toBe(true);
  });

  it('跨回合写同一 toolCallId 必须抛错（拿到旧 id 会开出重复卡）', () => {
    const registry = new ToolCardRegistry();
    registry.upsert('t3', 1, {});
    expect(() => registry.settle('t3', 2, { status: 'completed' })).toThrow(/跨回合/u);
    expect(() => registry.upsert('t3', 2, {})).toThrow(/跨回合/u);
  });

  it('终态之后迟到的非终态帧：内容照常合并，状态不回退', () => {
    const registry = new ToolCardRegistry();
    registry.upsert('t4', 1, { content: { text: 'a' } });
    registry.settle('t4', 1, { status: 'completed' });
    const late = registry.upsert('t4', 1, { status: 'in_progress', content: { text: 'b' } });
    expect(late.status).toBe('completed');
    expect(late.content?.text).toBe('b');
  });

  it('sweepOpen：在途卡收成 canceled / failed，终态卡不动', () => {
    const registry = new ToolCardRegistry();
    registry.upsert('open', 1, {});
    registry.upsert('done', 1, {});
    registry.settle('done', 1, { status: 'completed' });
    const swept = registry.sweepOpen('turn-end');
    expect(swept.map((card) => card.toolCallId)).toEqual(['open']);
    expect(registry.get('open')?.status).toBe('canceled');
    expect(registry.get('done')?.status).toBe('completed');
    expect(registry.snapshot().every((card) => card.terminal)).toBe(true);

    const registry2 = new ToolCardRegistry();
    registry2.upsert('x', 1, {});
    registry2.sweepOpen('error');
    expect(registry2.get('x')?.status).toBe('failed');
  });

  it('snapshot 每次返回新数组（副本），内部集合不被外部引用共享', () => {
    const registry = new ToolCardRegistry();
    registry.upsert('t5', 1, {});
    const first = registry.snapshot();
    const second = registry.snapshot();
    // 同一份内容、不同数组实例：外部 push/splice 改不到 registry 内部的 Map。
    expect(first).not.toBe(second);
    expect(first).toHaveLength(1);
    expect(second.map((card) => card.toolCallId)).toEqual(['t5']);
  });

  it('subagent 浅合并：后续帧不带 ids 时清除旧 ids，防止复活已结束的子代理引用', () => {
    const registry = new ToolCardRegistry();
    registry.upsert('task-1', 1, {
      toolKind: 'task',
      status: 'in_progress',
      content: {
        subagent: {
          ids: ['SubagentReply'],
          agentType: 'explore',
        },
      },
    });
    const settled = registry.settle('task-1', 1, {
      status: 'completed',
      content: {
        subagent: {
          agentType: 'explore',
          stats: { totalToolUseCount: 2 },
        },
      },
    });
    expect(settled.content?.subagent?.ids).toBeUndefined();
    expect(settled.content?.subagent?.agentType).toBe('explore');
    expect(settled.content?.subagent?.stats).toEqual({ totalToolUseCount: 2 });
  });
});
