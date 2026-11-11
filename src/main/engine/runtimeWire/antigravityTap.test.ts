import { describe, expect, it } from 'vitest';

import { RuntimeWireRecorder } from './recorder';
import { createAntigravityRuntimeTap } from './antigravityTap';

function recorder(): RuntimeWireRecorder {
  return new RuntimeWireRecorder({ engine: 'antigravity', maxFrames: 20, now: () => 0 });
}

const bytes = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'utf8'));

describe('createAntigravityRuntimeTap', () => {
  it('onWrite 记 out、onRead 记 in，方向与脚本录制器一致', () => {
    const rec = recorder();
    const tap = createAntigravityRuntimeTap(rec);
    tap.onWrite(bytes(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`));
    tap.onRead(bytes(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } })}\n`));

    const frames = rec.snapshot();
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ channel: 'proc', direction: 'out' });
    expect(frames[1]).toMatchObject({ channel: 'proc', direction: 'in' });
    // 协议常量保留（jsonrpc 是硬约束，不能被占位化）
    expect(frames[0]!.payload.jsonrpc).toBe('2.0');
  });

  it('分片跨行仍能还原成整帧', () => {
    const rec = recorder();
    const tap = createAntigravityRuntimeTap(rec);
    const line = `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } } })}\n`;
    tap.onRead(bytes(line.slice(0, 10)));
    tap.onRead(bytes(line.slice(10, 45)));
    tap.onRead(bytes(line.slice(45)));
    expect(rec.size).toBe(1);
    expect(rec.snapshot()[0]!.payload.method).toBe('session/update');
  });

  it('非 JSON 分片只记长度（不落横幅原文）', () => {
    const rec = recorder();
    const tap = createAntigravityRuntimeTap(rec);
    tap.onRead(bytes('agy: session restored from /home/alice/.gemini/state\n'));
    expect(rec.size).toBe(1);
    expect(rec.snapshot()[0]!.payload.__non_json__).toBe(true);
    expect(JSON.stringify(rec.snapshot())).not.toContain('/home/alice');
  });

  it('脱敏：params 里的正文不落盘', () => {
    const rec = recorder();
    const tap = createAntigravityRuntimeTap(rec);
    tap.onRead(
      bytes(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { content: { type: 'text', text: 'SECRET_AGY' } } } })}\n`,
      ),
    );
    expect(JSON.stringify(rec.snapshot())).not.toContain('SECRET_AGY');
  });
});
