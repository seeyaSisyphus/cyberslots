/**
 * turnFold × 技能提案卡回归锚点。
 *
 * 钉住：`toolKind='skill_proposal'` 是**用户待审的交互卡**——
 *  ① buildStream 不把它并进 explore/shell 折叠组；
 *  ② foldFinishedTurns 不把它折进「Worked for」，否则卡内保存入口被藏起来；
 *  ③ 同时不改动既有 trailing text 语义（最终结论仍保持可见）。
 */
import { describe, expect, it } from 'vitest';

import { buildStream, foldFinishedTurns, type StreamMsg } from '../src/shared/turnFold';

type Msg = StreamMsg & { id: string; turnId: number };

function msg(partial: Partial<Msg> & Pick<Msg, 'id' | 'turnId' | 'kind'>): Msg {
  return { createdAt: 1, ...partial } as Msg;
}

function read(id: string, turnId: number): Msg {
  return msg({ id, turnId, kind: 'tool_call', toolName: 'Read', toolKind: 'read', title: 'Read a.ts', status: 'completed' });
}

function proposal(id: string, turnId: number): Msg {
  return msg({
    id,
    turnId,
    kind: 'tool_call',
    toolName: 'propose_skills',
    toolKind: 'skill_proposal',
    title: 'alpha-skill',
    status: 'completed',
  });
}

describe('buildStream × skill_proposal', () => {
  it('不并入 explore 组：提案卡把前后两组切开', () => {
    const items = buildStream([read('r1', 1), proposal('p1', 1), read('r2', 1)]);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ type: 'tools', gkind: 'explore' });
    expect(items[1]).toMatchObject({ type: 'msg', msg: { id: 'p1', toolKind: 'skill_proposal' } });
    expect(items[2]).toMatchObject({ type: 'tools', gkind: 'explore' });
  });
});

describe('foldFinishedTurns × skill_proposal', () => {
  it('已收口回合：提案卡保持顶层可见，其余过程块正常折进 Worked for', () => {
    const messages: Msg[] = [
      msg({ id: 't1', turnId: 1, kind: 'thinking', text: 'think A', streaming: false }),
      read('r1', 1),
      proposal('p1', 1),
      msg({ id: 't2', turnId: 1, kind: 'thinking', text: 'think B', streaming: false }),
      msg({ id: 'x1', turnId: 1, kind: 'text', text: 'final answer', streaming: false }),
      msg({ id: 'e1', turnId: 1, kind: 'turn_end', durationMs: 1200, createdAt: 10 }),
    ];

    const rendered = foldFinishedTurns(buildStream(messages), messages);
    const worked = rendered.find((it) => it.type === 'worked');
    expect(worked).toBeDefined();
    const workedIds = worked && worked.type === 'worked'
      ? worked.items.flatMap((it) => (it.type === 'msg' ? [it.msg.id] : it.entries.map((e) => e.id)))
      : [];
    expect(workedIds).toContain('t1');
    expect(workedIds).toContain('r1');
    expect(workedIds).toContain('t2');
    expect(workedIds).not.toContain('p1');

    const topLevel = rendered.filter((it) => it.type === 'msg').map((it) => (it.type === 'msg' ? it.msg.id : ''));
    expect(topLevel).toContain('p1');
    expect(topLevel).toContain('x1');
  });

  it('提案卡单独出现时也不折叠（没有可折过程块时整体保持原样）', () => {
    const messages: Msg[] = [
      proposal('p1', 2),
      msg({ id: 'x1', turnId: 2, kind: 'text', text: 'done', streaming: false }),
      msg({ id: 'e1', turnId: 2, kind: 'turn_end', createdAt: 10 }),
    ];
    const rendered = foldFinishedTurns(buildStream(messages), messages);
    // turn_end 本身是 pinned 行（既有语义），故为 3 项而非 2 项。
    expect(rendered).toHaveLength(3);
    expect(rendered[0]).toMatchObject({ type: 'msg', msg: { id: 'p1' } });
    expect(rendered[1]).toMatchObject({ type: 'msg', msg: { id: 'x1' } });
    expect(rendered[2]).toMatchObject({ type: 'msg', msg: { id: 'e1' } });
  });
});
