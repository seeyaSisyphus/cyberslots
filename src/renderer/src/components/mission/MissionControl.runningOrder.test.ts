// @vitest-environment jsdom
// 需要 jsdom：MissionControl 依赖链（chatStore → logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { byCompletionDesc, partitionBoardSessions, stableRunningOrder } from './MissionControl';

const meta = (id: string, updatedAt: number, completedAt?: number): SessionMeta => ({
  id,
  engine: 'kimi',
  title: `t-${id}`,
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  createdAt: 0,
  updatedAt,
  completedAt,
  pinned: false,
});

describe('stableRunningOrder · 进行中泳道稳定排序', () => {
  it('老成员 updatedAt 被重 bump 时不换位（并行回合开跑不打乱顺序）', () => {
    const a = meta('a', 100);
    const b = meta('b', 200);
    const c = meta('c', 300);
    const prev = [a, b, c];
    // b 新一轮开跑 → updatedAt 变最新（400），但早已在列内 → 相对顺序保持不变。
    const b2 = meta('b', 400);
    expect(stableRunningOrder(prev, [b2, a, c]).map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });

  it('老成员始终引用最新 meta 快照（列内状态推进时卡片不冻结）', () => {
    const a = meta('a', 100);
    const b = meta('b', 200);
    const prev = [a, b];
    // 同一会话对象已更新（如 session.status running 事件），旧 prev 快照仍是旧对象。
    const bRunning = meta('b', 300);
    bRunning.status = 'running';
    const next = stableRunningOrder(prev, [a, bRunning]);
    expect(next.map((s) => s.id)).toEqual(['a', 'b']);
    expect(next.find((s) => s.id === 'b')).toBe(bRunning);
  });

  it('新成员置顶（按 updatedAt 降序），老成员保持原位', () => {
    const a = meta('a', 100);
    const b = meta('b', 200);
    const prev = [a, b];
    const n1 = meta('n1', 500);
    const n2 = meta('n2', 400);
    expect(stableRunningOrder(prev, [a, b, n1, n2]).map((s) => s.id)).toEqual(['n1', 'n2', 'a', 'b']);
  });

  it('首帧 prev 为空 → 按 updatedAt 降序铺陈', () => {
    const c = meta('c', 300);
    const b = meta('b', 200);
    const a = meta('a', 100);
    expect(stableRunningOrder([], [c, a, b]).map((s) => s.id)).toEqual(['c', 'b', 'a']);
  });

  it('离开的成员被移除；重新加入视为新成员回到顶部', () => {
    const a = meta('a', 100);
    const b = meta('b', 200);
    const prev = [a, b];
    // b 结束离开 → 只剩 a。
    const only = stableRunningOrder(prev, [a]);
    expect(only.map((s) => s.id)).toEqual(['a']);
    // b 重新开跑（新成员）→ 顶部；a 保持原位。
    const back = stableRunningOrder(only, [a, b]);
    expect(back.map((s) => s.id)).toEqual(['b', 'a']);
  });
});

describe('stableRunningOrder · 家族时间戳由调用方按全量会话传入', () => {
  it('新成员排序用外部家族时间戳：不可见 sidechat 子孙活动把父行排到更前', () => {
    const a = meta('a', 100);
    const b = meta('b', 200);
    // a 自身时间旧，但其名下 sidechat 刚跑完（900）→ 家族时间戳把 a 顶到 b 前。
    const familyTimes = new Map([
      ['a', 900],
      ['b', 200],
    ]);
    expect(stableRunningOrder([], [b, a], familyTimes).map((s) => s.id)).toEqual(['a', 'b']);
  });
});

describe('partitionBoardSessions · 引擎启动态与对话进行中解耦', () => {
  it.each(['starting', 'idle', 'closed'] as const)('空对话在 %s 状态下不进入任何泳道', (status) => {
    const empty = { ...meta('empty', 10), status };
    expect(partitionBoardSessions([empty], {}, {})).toEqual({
      running: [], inbox: [], interrupted: [], done: [],
    });
  });

  it.each(['starting', 'idle', 'closed'] as const)('有完成记录的 %s 会话进入 done 桶', (status) => {
    const finished = { ...meta('finished', 20, 10), status };
    expect(partitionBoardSessions([finished], {}, {}).done).toEqual([finished]);
  });

  it('改名或配置变更刷新过时间也不能代替完成记录', () => {
    const empty = { ...meta('renamed', 100), status: 'idle' as const, title: '自定义标题' };
    expect(partitionBoardSessions([empty], {}, {}).done).toEqual([]);
  });

  it('待处理、错误、被打断和运行态不依赖完成记录，且优先于 done', () => {
    for (const completedAt of [undefined, 10]) {
      const awaiting = { ...meta('awaiting', 20, completedAt), status: 'awaiting' as const };
      const error = { ...meta('error', 20, completedAt), status: 'error' as const };
      const interrupted = { ...meta('interrupted', 20, completedAt), status: 'closed' as const, interrupted: { at: 20 } };
      const running = meta('running', 20, completedAt);
      const p = partitionBoardSessions([awaiting, error, interrupted, running], {}, {});
      expect(p.inbox).toEqual([awaiting, error]);
      expect(p.interrupted).toEqual([interrupted]);
      expect(p.running).toEqual([running]);
      expect(p.done).toEqual([]);
    }
  });

  it('starting 叠加发送或主进程投递在途仍按对话进行中进 running 桶', () => {
    const bySending = { ...meta('send', 10), status: 'starting' as const };
    const byDispatching = { ...meta('dispatch', 20), status: 'starting' as const };
    const p = partitionBoardSessions([bySending, byDispatching], { send: true }, { dispatch: true });
    expect(p.running.map((s) => s.id).sort()).toEqual(['dispatch', 'send']);
    expect(p.done).toEqual([]);
  });
});

describe('byCompletionDesc · 最近完成列按完成时刻降序', () => {
  it('刚完成的在队首，即使别的会话 updatedAt 更新（已读/改名/链冒泡）', () => {
    // a 完成得早（completedAt=100），但随后被查看标已读 → updatedAt=500；
    // b 刚完成（completedAt=400，updatedAt=400）。完成顺序 b 应在 a 前。
    const a = meta('a', 500, 100);
    const b = meta('b', 400, 400);
    expect([a, b].sort(byCompletionDesc).map((s) => s.id)).toEqual(['b', 'a']);
  });

  it('completedAt 缺省（旧数据）回落 updatedAt', () => {
    const a = meta('a', 100); // 无 completedAt → 按 updatedAt=100
    const b = meta('b', 400, 300); // completedAt=300
    expect([a, b].sort(byCompletionDesc).map((s) => s.id)).toEqual(['b', 'a']);
  });
});
