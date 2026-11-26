import { describe, expect, it } from 'vitest';

import { collectTurnOutline, isTurnQuestionMessage, MIN_TURNS, type TurnOutlineSourceMessage } from './turnOutline';

describe('turnOutline — 跨端回合目录单一真源', () => {
  it('显示门槛常量固定为 2 轮（与桌面 TurnRail 对齐）', () => {
    expect(MIN_TURNS).toBe(2);
  });

  it('按 turnId 配对提问与首条回答标题/纯文本摘要，并剥除标题重复前缀', () => {
    const msgs: TurnOutlineSourceMessage[] = [
      { id: 'u1', kind: 'user', turnId: 1, text: '  第一问\n换行  ' },
      { id: 'th1', kind: 'thinking', turnId: 1, text: '思考过程' },
      { id: 't1', kind: 'text', turnId: 1, text: '## 根因分析\n滚动条占用了 **4px** 内容宽度，导致换行。' },
      { id: 'u2', kind: 'user', turnId: 2, text: '第二问' },
    ];
    const out = collectTurnOutline(msgs);
    expect(out).toEqual([
      {
        id: 'u1',
        turnIndex: 0,
        msgIndex: 0,
        question: '第一问 换行',
        heading: '根因分析',
        snippet: '滚动条占用了 4px 内容宽度，导致换行。',
      },
      {
        id: 'u2',
        turnIndex: 1,
        msgIndex: 3,
        question: '第二问',
      },
    ]);
  });

  it('turnId 为 0（远程直发/旧持久化历史）时退化为相邻提问之间的位置配对，互不串台', () => {
    const msgs: TurnOutlineSourceMessage[] = [
      { id: 'u1', kind: 'user', turnId: 0, text: 'Q1' },
      { id: 't1', kind: 'text', turnId: 0, text: 'A1 正文' },
      { id: 'u2', kind: 'user', turnId: 0, text: 'Q2' },
      { id: 't2', kind: 'text', turnId: 0, text: 'A2 正文' },
    ];
    const out = collectTurnOutline(msgs);
    // 若误把 turnId=0 写入 firstText Map，第二轮会串台读到 A1 正文 —— 此处锁住必须各自命中 A1 / A2。
    expect(out.map((x) => x.snippet)).toEqual(['A1 正文', 'A2 正文']);
  });

  it('乐观气泡（turnId=-1）与服务端已落账同文本提问重叠时去重，未落账时保留', () => {
    const msgs: TurnOutlineSourceMessage[] = [
      { id: 'u-server', kind: 'user', turnId: 1, text: '同一句提问' },
      { id: 'u-opt-dup', kind: 'user', turnId: -1, text: '同一句提问' },
      { id: 'u-opt-new', kind: 'user', turnId: -1, text: '刚发出的新提问' },
    ];
    const out = collectTurnOutline(msgs);
    expect(out.map((x) => x.id)).toEqual(['u-server', 'u-opt-new']);
  });

  it('排除赛马结果汇报（raceResult），保留纯图片与纯文档无文字提问并标 imageOnly', () => {
    const msgs: TurnOutlineSourceMessage[] = [
      { id: 'u-race', kind: 'user', turnId: 1, text: '赛马汇报', raceResult: { raceId: 'r1' } },
      { id: 'u-img', kind: 'user', turnId: 2, text: '', imageCount: 1 },
      { id: 'u-doc', kind: 'user', turnId: 3, text: '   ', documentNames: ['spec.pdf'] },
      { id: 'u-empty', kind: 'user', turnId: 4, text: '' },
    ];
    expect(isTurnQuestionMessage(msgs[0]!)).toBe(false);
    expect(isTurnQuestionMessage(msgs[1]!)).toBe(true);
    expect(isTurnQuestionMessage(msgs[2]!)).toBe(true);
    expect(isTurnQuestionMessage(msgs[3]!)).toBe(false);

    const out = collectTurnOutline(msgs);
    expect(out).toEqual([
      { id: 'u-img', turnIndex: 0, msgIndex: 1, question: '', imageOnly: true },
      { id: 'u-doc', turnIndex: 1, msgIndex: 2, question: '', imageOnly: true },
    ]);
  });

  it('纯批注空正文消息进入回合目录并显示批注指令（不退化为 imageOnly，不同乐观批注不误去重）', () => {
    const ann1 = { id: 'a1', kind: 'annotation', instruction: '把标题改大', url: 'http://localhost:5173' };
    const ann2 = { id: 'a2', kind: 'annotation', instruction: '调整底部间距', url: 'http://localhost:5173' };
    const msgs: TurnOutlineSourceMessage[] = [
      { id: 'u-ann-1', kind: 'user', turnId: 1, text: '', selections: [ann1] },
      { id: 't1', kind: 'text', turnId: 1, text: '已调整标题字号。' },
      { id: 'u-ann-2', kind: 'user', turnId: -1, text: '', selections: [ann2] },
    ];
    const out = collectTurnOutline(msgs);
    expect(out).toEqual([
      { id: 'u-ann-1', turnIndex: 0, msgIndex: 0, question: '🔖 把标题改大', snippet: '已调整标题字号。' },
      { id: 'u-ann-2', turnIndex: 1, msgIndex: 2, question: '🔖 调整底部间距' },
    ]);
  });
});
