/**
 * OmpAdapter 附件分拣单测（非图片附件不再被静默丢弃）。
 *
 * 背景：OMP 的 `prompt` / `steer` RPC 只接受 `images`，没有文件块。此前适配器把
 * 非图片附件直接丢掉（只留一条 debug 日志），而 SessionManager 的文档文本提取
 * 只覆盖 `nativeExtensions` 之外的扩展名 —— 命中 native 名单的文档仍以原路径
 * 下发，于是 `.txt/.md/.csv/.json/代码` 在 OMP 上对模型完全不可见；纯文档消息
 * 还会被「空消息」红线直接拒绝。
 *
 * 本文件钉住：
 *   · 非图片路径 → `[附件] path` 注记进正文（与 SessionManager goal 通道同格式）；
 *   · 纯文档消息不再被判空（prompt 不抛错 / steer 返回 true）；
 *   · 声明为图片但读不出内联数据（缺失 / 超大 / 损坏）同样降级为注记，不消失；
 *   · 无正文且无附件仍被前置拦截（红线 8 不放松）。
 *
 * 破坏性自检：把 `partitionAttachments` 的 `else notes.push(...)` 删掉，前三条即红。
 *
 * 时间：**不用真实定时器**。`prompt` 在 `transport.request` 之前就建好
 * `pendingPrompt`，而假 transport 的 `request` 同步记录出站帧 —— 出站帧与收口
 * 句柄在调用返回时都已在位，无需 flush。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { promptResultOk } from './fixtures/rpcSamples';
import { OmpAdapter } from './OmpAdapter';

type Json = Record<string, unknown>;

interface FakeTransport {
  sent: Json[];
  requests: Json[];
  disposed: number;
  readonly maxOutboundBytes: number;
  send(frame: Json): void;
  request(command: Json): Promise<Json>;
  newId(): string;
  dispose(reason?: Error): Promise<void>;
}

/** 测试需要替换的私有面（与 `OmpAdapter.test.ts` 同一手法）。 */
interface AdapterInternals {
  transport: FakeTransport | undefined;
  handleFrame(frame: Json): void;
}

function makeAdapter(): {
  adapter: OmpAdapter;
  internals: AdapterInternals;
  transport: FakeTransport;
} {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  let seq = 0;
  const transport: FakeTransport = {
    sent: [],
    requests: [],
    disposed: 0,
    get maxOutboundBytes() {
      return 1024 * 1024;
    },
    send(frame) {
      this.sent.push(frame);
    },
    async request(command) {
      transport.requests.push(command);
      return { success: true, data: {} };
    },
    newId() {
      seq += 1;
      return `p${seq}`;
    },
    async dispose() {
      transport.disposed += 1;
    },
  };
  const internals = adapter as unknown as AdapterInternals;
  internals.transport = transport;
  return { adapter, internals, transport };
}

describe('OmpAdapter 非图片附件 → 路径注记', () => {
  it('纯文档（无正文）：不再被判空，逐条注记 `[附件] path` 下发', async () => {
    const { adapter, internals, transport } = makeAdapter();
    const p = adapter.prompt('', ['/tmp/需求规格.pdf', '/tmp/notes.md']);

    const frame = transport.requests.find((r) => r.type === 'prompt')!;
    expect(frame.message).toBe('[附件] /tmp/需求规格.pdf\n[附件] /tmp/notes.md');
    expect(frame.images).toBeUndefined();

    internals.handleFrame(promptResultOk(String(frame.id)));
    await p;
    void adapter.dispose();
  });

  it('正文 + 文档：注记追加在正文之后（先诉求后路径）', async () => {
    const { adapter, internals, transport } = makeAdapter();
    const p = adapter.prompt('看下这份表', ['/tmp/报价.xlsx']);

    const frame = transport.requests.find((r) => r.type === 'prompt')!;
    expect(frame.message).toBe('看下这份表\n[附件] /tmp/报价.xlsx');

    internals.handleFrame(promptResultOk(String(frame.id)));
    await p;
    void adapter.dispose();
  });

  it('声明为图片但读不出内联数据（文件缺失）：降级为注记，而不是静默消失', async () => {
    const { adapter, internals, transport } = makeAdapter();
    const p = adapter.prompt('', ['/tmp/not-there.png']);

    const frame = transport.requests.find((r) => r.type === 'prompt')!;
    expect(frame.message).toBe('[附件] /tmp/not-there.png');
    expect(frame.images).toBeUndefined();

    internals.handleFrame(promptResultOk(String(frame.id)));
    await p;
    void adapter.dispose();
  });

  it('无正文且无附件：仍被前置拦截（红线 8 不放松）', async () => {
    const { adapter, transport } = makeAdapter();
    await expect(adapter.prompt('   ')).rejects.toThrow();
    expect(transport.requests.some((r) => r.type === 'prompt')).toBe(false);
    void adapter.dispose();
  });
});

describe('OmpAdapter steer 非图片附件 → 路径注记', () => {
  it('纯文档 steer：不再返回 false，注记随 message 下发', async () => {
    const { adapter, transport } = makeAdapter();
    const ok = await adapter.steer('', ['/tmp/spec.txt']);

    expect(ok).toBe(true);
    const frame = transport.requests.find((r) => r.type === 'steer')!;
    expect(frame.message).toBe('[附件] /tmp/spec.txt');
    void adapter.dispose();
  });

  it('正文 + 文档 steer：正文在前、注记在后', async () => {
    const { adapter, transport } = makeAdapter();
    const ok = await adapter.steer('换个方向', ['/tmp/a.json']);

    expect(ok).toBe(true);
    const frame = transport.requests.find((r) => r.type === 'steer')!;
    expect(frame.message).toBe('换个方向\n[附件] /tmp/a.json');
    void adapter.dispose();
  });

  it('无正文且无附件：仍返回 false（不下发命令）', async () => {
    const { adapter, transport } = makeAdapter();
    expect(await adapter.steer('   ')).toBe(false);
    expect(transport.requests.some((r) => r.type === 'steer')).toBe(false);
    void adapter.dispose();
  });
});
