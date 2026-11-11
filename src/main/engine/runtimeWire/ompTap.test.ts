import { describe, expect, it } from 'vitest';

import { OmpTransport, type OmpFrame, type OmpTransportOptions } from '../omp/rpcTransport';

import { RuntimeWireRecorder } from './recorder';
import { createRuntimeRecordingOmpTransport, tapOmpTransportForRecording } from './ompTap';

function recorder(): RuntimeWireRecorder {
  return new RuntimeWireRecorder({ engine: 'omp', maxFrames: 20, now: () => 0 });
}

class FakeTransport {
  readonly sent: OmpFrame[] = [];
  readonly requested: OmpFrame[] = [];

  send(frame: OmpFrame): void {
    this.sent.push(frame);
  }

  async request(command: OmpFrame, _opts?: { timeoutMs?: number | null }): Promise<OmpFrame> {
    this.requested.push(command);
    return { type: 'response', success: true };
  }
}

describe('tapOmpTransportForRecording', () => {
  it('send / request 都记成 out 帧，且原实例行为不变（同实例返回）', async () => {
    const rec = recorder();
    const transport = new FakeTransport();
    const tapped = tapOmpTransportForRecording(transport, rec);
    expect(tapped).toBe(transport);

    transport.send({ type: 'steer', message: 'hello' });
    await transport.request({ type: 'get_state', id: 'p1' });

    expect(transport.sent).toHaveLength(1);
    expect(transport.requested).toHaveLength(1);
    const frames = rec.snapshot();
    expect(frames).toHaveLength(2);
    expect(frames.every((frame) => frame.direction === 'out' && frame.channel === 'rpc')).toBe(true);
    expect(frames[0]!.payload.type).toBe('steer');
    expect(frames[1]!.payload.type).toBe('get_state');
    // 脱敏：正文不落盘
    expect(JSON.stringify(frames)).not.toContain('hello');
  });

  it('采集抛错绝不影响真实发送/请求（旁路红线）', async () => {
    const rec = recorder();
    rec.record = () => {
      throw new Error('recorder exploded');
    };
    const transport = new FakeTransport();
    tapOmpTransportForRecording(transport, rec);

    expect(() => transport.send({ type: 'prompt' })).not.toThrow();
    await expect(transport.request({ type: 'get_state' })).resolves.toMatchObject({ success: true });
    expect(transport.sent).toHaveLength(1);
    expect(transport.requested).toHaveLength(1);
  });
});

describe('createRuntimeRecordingOmpTransport', () => {
  it('入站帧经 onFrame 记成 in 后仍原样交给适配器', () => {
    const rec = recorder();
    const delivered: OmpFrame[] = [];
    class Base extends OmpTransport {
      constructor(options: OmpTransportOptions) {
        super(options);
        // 模拟真实传输：构造期即开始推入站帧（启动期帧也不能丢）
        options.onFrame({ type: 'ready', protocolVersion: 2, message: 'secret-body' });
      }
      override send(): void {}
      override async request(): Promise<OmpFrame> {
        return { type: 'response' };
      }
      override async start(): Promise<void> {}
      override async dispose(): Promise<void> {}
      override get maxOutboundBytes(): number {
        return 1024;
      }
      override newId(): string {
        return 'p1';
      }
    }
    const factory = createRuntimeRecordingOmpTransport(Base, rec);
    const transport = factory({
      command: 'omp',
      args: [],
      cwd: '/tmp',
      env: {},
      onFrame: (frame: OmpFrame) => delivered.push(frame),
      onExit: () => undefined,
    });

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.type).toBe('ready');
    const frames = rec.snapshot();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.direction).toBe('in');
    expect(JSON.stringify(frames)).not.toContain('secret-body');
    // 出站仍可记账：返回的实例已挂 tap
    transport.send({ type: 'prompt' });
    expect(rec.snapshot()).toHaveLength(2);
  });
});
