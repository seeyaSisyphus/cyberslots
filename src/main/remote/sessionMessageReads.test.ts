import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '@shared/types';
import { sliceRemoteMessages } from './sessionMessageReads';

function makeMessages(count: number, startIdx = 0): UnifiedMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: i % 2 === 0 ? 'user' : 'text',
    id: `msg-${startIdx + i}`,
    turnId: Math.floor((startIdx + i) / 2) + 1,
    text: `content-${startIdx + i}`,
    streaming: false,
    createdAt: 1_000 + startIdx + i,
  })) as UnifiedMessage[];
}

describe('sliceRemoteMessages — beforeId 锚点定位与下标漂移自愈', () => {
  it('按 beforeId 直接定位紧邻前页并回传真实 start（无视陈旧 offset 漂移）', () => {
    // 模拟活跃回合插删导致客户端以为 msg-10 在下标 8，而服务端真实在下标 10
    const all = makeMessages(20);
    const res = sliceRemoteMessages(all, { offset: 3, limit: 6, beforeId: 'msg-10' }, 'zh');
    expect(res.anchorMissing).toBeUndefined();
    expect(res.total).toBe(20);
    expect(res.start).toBe(5);
    // limit=6 表示前插 5 条 + 末尾 1 条锚点
    expect(res.items.map((m) => m.id)).toEqual(['msg-5', 'msg-6', 'msg-7', 'msg-8', 'msg-9', 'msg-10']);
  });

  it('锚点前不足一页或已在队首（下标 0）时如实回传短页与 start=0', () => {
    const all = makeMessages(10, 100);
    const nearHead = sliceRemoteMessages(all, { offset: 50, limit: 10, beforeId: 'msg-102' }, 'zh');
    expect(nearHead.start).toBe(0);
    expect(nearHead.items.map((m) => m.id)).toEqual(['msg-100', 'msg-101', 'msg-102']);

    const atHead = sliceRemoteMessages(all, { offset: 20, limit: 10, beforeId: 'msg-100' }, 'zh');
    expect(atHead.start).toBe(0);
    expect(atHead.items.map((m) => m.id)).toEqual(['msg-100']);
  });

  it('锚点已被压缩或回退移除时返回 anchorMissing: true 供客户端重拉尾窗', () => {
    const all = makeMessages(5, 200);
    const res = sliceRemoteMessages(all, { offset: 0, limit: 5, beforeId: 'msg-deleted' }, 'zh');
    expect(res).toEqual({ total: 5, anchorMissing: true, items: [] });
  });
});
