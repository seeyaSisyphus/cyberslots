import { describe, expect, it } from 'vitest';
import type { RemoteMessage } from '../rpc/protocol';
import { applyStreamChunk, reconcileThinkingEndedWithItems, seedStreamEntry } from './streamBuffer';

describe('streamBuffer · 单调合流与中途缺口自愈', () => {
  it('连续带 offset 的增量无缝拼接，重叠/重复帧自动去重，常规 refetch 不抬高 floor', () => {
    const r1 = applyStreamChunk(undefined, { turnId: 1, append: 'Hello ', offset: 0 });
    expect(r1).toEqual({ next: { turnId: 1, text: 'Hello ' }, needResync: false });

    // 同回合常规快照领先（默认不抬 floor，防周期 refetch 把正在打字的 useDripText 拉跳）
    const seeded = seedStreamEntry(r1.next, { turnId: 1, text: 'Hello world' });
    expect(seeded).toEqual({ turnId: 1, text: 'Hello world' });

    // 显式 snapFloor=true（如回前台/首次订阅）才把 floor 抬到快照长度
    const snapped = seedStreamEntry(r1.next, { turnId: 1, text: 'Hello world' }, { snapFloor: true });
    expect(snapped).toEqual({ turnId: 1, text: 'Hello world', floor: 11 });

    // 滞后 flush 覆盖 [6..11)：完全重叠，不重复
    const dup = applyStreamChunk(snapped, { turnId: 1, append: 'world', offset: 6 });
    expect(dup.next).toBe(snapped);
    expect(dup.needResync).toBe(false);

    // 部分重叠 [8..15)：只追加非重叠后缀 "!!!"
    const partial = applyStreamChunk(snapped, { turnId: 1, append: 'rld!!!', offset: 8 });
    expect(partial.next.text).toBe('Hello world!!!');
    expect(partial.next.floor).toBe(11);
    expect(partial.needResync).toBe(false);
  });

  it('中途进入首帧 offset > 0：标记 needResync 暂存尾巴，快照到达后无缝缝合不丢字', () => {
    const gap1 = applyStreamChunk(undefined, { turnId: 2, append: 'world', offset: 6 });
    expect(gap1.needResync).toBe(true);
    expect(gap1.next.text).toBe('');
    expect(gap1.next.pendingOffset).toBe(6);
    expect(gap1.next.pendingTail).toBe('world');

    // 等快照期间又来了紧随其后的 chunk [11..12)
    const gap2 = applyStreamChunk(gap1.next, { turnId: 2, append: '!', offset: 11 });
    expect(gap2.needResync).toBe(false);
    expect(gap2.next.pendingTail).toBe('world!');

    // RPC 快照返回 [0..6) = "Hello "：精确缝合为 "Hello world!"，floor=6（新字 "world!" 打字机释放）
    const stitched = seedStreamEntry(gap2.next, { turnId: 2, text: 'Hello ' });
    expect(stitched).toEqual({ turnId: 2, text: 'Hello world!', floor: 6 });
  });

  it('后台恢复出现中段空洞（offset > cur.text.length）→ 触发 resync 并在快照到达后完整修复', () => {
    const base = { turnId: 1, text: 'ABCD' };
    const jumped = applyStreamChunk(base, { turnId: 1, append: 'IJ', offset: 8 });
    expect(jumped.needResync).toBe(true);
    expect(jumped.next.pendingOffset).toBe(8);
    expect(jumped.next.pendingTail).toBe('IJ');

    // 快照覆盖到 "ABCDEFGH"（len 8）→ 缝合成 "ABCDEFGHIJ"
    const healed = seedStreamEntry(jumped.next, { turnId: 1, text: 'ABCDEFGH' });
    expect(healed).toEqual({ turnId: 1, text: 'ABCDEFGHIJ', floor: 8 });
  });

  it('兼容老桌面（无 offset）、同回合思考分段 reset=true 与 ended=true 收口防复活', () => {
    const a = applyStreamChunk(undefined, { turnId: 1, append: '第一段', messageId: 'th-1' });
    const b = applyStreamChunk(a.next, { turnId: 1, append: '续写' });
    expect(b.next).toEqual({ turnId: 1, text: '第一段续写', messageId: 'th-1' });

    // 工具启动前收口帧（append='' + ended=true）：标记 ended=true 且保留已有文本
    const closed = applyStreamChunk(b.next, { turnId: 1, append: '', offset: b.next.text.length, ended: true });
    expect(closed.next).toEqual({ turnId: 1, text: '第一段续写', ended: true, messageId: 'th-1' });
    expect(closed.needResync).toBe(false);

    // 迟到的非 reset 帧不得复活已收口思考段
    const late = applyStreamChunk(closed.next, { turnId: 1, append: '迟到字', offset: 5 });
    expect(late.next).toBe(closed.next);

    // 下一思考段 reset=true：递增 segSeq 并开启新段
    const reset = applyStreamChunk(closed.next, { turnId: 1, append: '新思考段', offset: 0, reset: true, messageId: 'th-2' });
    expect(reset).toEqual({
      next: { turnId: 1, text: '新思考段', segSeq: 1, messageId: 'th-2' },
      needResync: false,
    });
  });

  it('reconcileThinkingEndedWithItems：尾窗无活跃思考且回合已进入工具/正文时收口陈旧思考', () => {
    const active = { turnId: 1, text: '思考中' };
    const stillStreaming: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 1 },
      { kind: 'thinking', id: 'th1', turnId: 1, text: '思考中', streaming: true, createdAt: 2 },
    ];
    expect(reconcileThinkingEndedWithItems(active, stillStreaming)).toBe(active);

    const movedToTool: RemoteMessage[] = [
      ...stillStreaming,
      { kind: 'tool_call', id: 'k1', turnId: 1, title: 'Bash', toolKind: 'execute', status: 'in_progress', createdAt: 3 },
    ];
    expect(reconcileThinkingEndedWithItems(active, movedToTool)).toEqual({ turnId: 1, text: '思考中', ended: true });

    const newerTurn: RemoteMessage[] = [
      { kind: 'user', id: 'u2', turnId: 2, text: 'next', createdAt: 10 },
    ];
    expect(reconcileThinkingEndedWithItems(active, newerTurn)).toEqual({ turnId: 1, text: '思考中', ended: true });
  });
});
