/**
 * OmpAdapter 出站帧预算集成测试。
 *
 * 背景：omp 传输层 `maxFrameBytes` 实测 1MiB；`prompt` / `steer` 的 images 是
 * base64 内联，手机端 2048/q90 截图 base64 可达 1.6MB。旧实现把图原样塞进
 * `prompt`，传输层直接抛「出站帧超过 maxFrameBytes」，手机端只看到
 * `omp-prompt-send-failed`（2026-10-22 实测 1,680,966B）。
 *
 * 本文件钉住适配器层的预算接线：
 *   · prompt / steer 下发前按 `transport.maxOutboundBytes` 给图片留预算；
 *   · 整帧（含正文/JSON/尾随换行）不超过上限；
 *   · 图片压不下时按契约 465 降级 `[附件] path`，消息本身仍发出；
 *   · 正文自身超限时明确报错且不下发（不再让传输层抛裸错）。
 *
 * 真实压缩阶梯由 `src/main/engine/imageCap.test.ts` 覆盖；本文件用 mock 的
 * `readInlineImageCapped` 精确控制「拿到的预算 → 产出的 base64 长度」。
 *
 * 破坏性自检：把 `prepareOmpPayload` 里的 `maxTotalBase64Chars` 去掉，第一条
 * 的整帧断言即红；把 `maxTotalBase64Chars: 0` 的最终兜底删掉，第三条即红。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

interface CapCall {
  path: string;
  maxBase64Chars: number | undefined;
}

const capState = vi.hoisted(() => ({
  calls: [] as CapCall[],
  tooBig: new Set<string>(),
}));

vi.mock('../imageCap', () => ({
  ENGINE_INLINE_MAX_SIDE: 2048,
  readInlineImageCapped: (path: string, _maxSide: number, maxBase64Chars?: number) => {
    capState.calls.push({ path, maxBase64Chars });
    if (capState.tooBig.has(path)) return undefined;
    if (maxBase64Chars === undefined) {
      return { mediaType: 'image/jpeg', data: 'A'.repeat(2 * 1024 * 1024) };
    }
    if (maxBase64Chars <= 0) return undefined;
    return { mediaType: 'image/jpeg', data: 'A'.repeat(Math.max(1, maxBase64Chars - 10)) };
  },
}));

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { promptResultOk } from './fixtures/rpcSamples';
import { OmpAdapter } from './OmpAdapter';
import type { OmpFrame, OmpTransportLike, OmpTransportOptions } from './rpcTransport';

type Json = Record<string, unknown>;

interface TestTransport extends OmpTransportLike {
  sent: Json[];
  requests: Json[];
  disposed: number;
}

function frameBytes(frame: Json): number {
  return Buffer.byteLength(`${JSON.stringify(frame)}\n`, 'utf8');
}

const adapters: OmpAdapter[] = [];

async function makeAdapter(maxOutboundBytes = 1024 * 1024): Promise<{
  adapter: OmpAdapter;
  handleFrame: (frame: OmpFrame) => void;
  transport: TestTransport;
  events: EngineEvent[];
}> {
  const events: EngineEvent[] = [];
  let seq = 0;
  let transportOpts: OmpTransportOptions | undefined;
  const transport: TestTransport = {
    sent: [],
    requests: [],
    disposed: 0,
    maxOutboundBytes,
    pid: 424242,
    stderrTail: '',
    isExited: false,
    async start() {},
    send(frame) {
      this.sent.push(frame as Json);
    },
    async request(command) {
      const cmd = command as Json;
      transport.requests.push(cmd);
      if (cmd.type === 'get_state') {
        return { success: true, data: { sessionId: 'omp-ses-1', sessionFile: '/tmp/omp-ses-1.jsonl' } };
      }
      if (cmd.type === 'get_available_models') return { success: true, data: { models: [] } };
      if (cmd.type === 'get_commands') return { success: true, data: { commands: [] } };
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
  const adapter = new OmpAdapter(
    {
      cwd: '.',
      turnTimeoutMin: 0,
      createTransport: (opts) => {
        transportOpts = opts;
        return transport;
      },
    },
    (event) => events.push(event),
  );
  adapters.push(adapter);
  await adapter.start();
  return {
    adapter,
    handleFrame: (frame) => transportOpts!.onFrame(frame),
    transport,
    events,
  };
}

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omp-frame-budget-'));
  capState.calls = [];
  capState.tooBig.clear();
});

afterEach(async () => {
  for (const a of adapters.splice(0)) await a.dispose();
  rmSync(dir, { recursive: true, force: true });
});

function writeImage(name: string, bytes: number): string {
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(bytes, 1));
  return path;
}

describe('OmpAdapter 出站帧预算', () => {
  it('prompt 大图按预算压缩，整帧不超过 1MiB', async () => {
    const { adapter, handleFrame, transport } = await makeAdapter();
    const image = writeImage('photo.jpg', 1_000_000);

    const promise = adapter.prompt('看这张图', [image]);

    const frame = transport.requests.find((request) => request.type === 'prompt')!;
    expect(frame.images).toBeDefined();
    expect(frameBytes(frame)).toBeLessThanOrEqual(transport.maxOutboundBytes);
    expect(capState.calls.some((call) => call.path === image && (call.maxBase64Chars ?? 0) > 0)).toBe(true);

    handleFrame(promptResultOk(String(frame.id)));
    await promise;
  });

  it('steer 大图同样按预算收敛，整帧不超过 1MiB', async () => {
    const { adapter, handleFrame, transport } = await makeAdapter();
    const image = writeImage('photo.jpg', 1_000_000);
    handleFrame({ type: 'agent_start' });

    const ok = await adapter.steer('看这张图', [image]);

    expect(ok).toBe(true);
    const frame = transport.requests.find((request) => request.type === 'steer')!;
    expect(frame.images).toBeDefined();
    expect(frameBytes(frame)).toBeLessThanOrEqual(transport.maxOutboundBytes);
  });

  it('图片压不进预算：降级为 [附件] path，prompt 仍可发送', async () => {
    const { adapter, handleFrame, transport } = await makeAdapter();
    const image = writeImage('huge.jpg', 1_000_000);
    capState.tooBig.add(image);

    const promise = adapter.prompt('看这张图', [image]);

    const frame = transport.requests.find((request) => request.type === 'prompt')!;
    expect(frame.images).toBeUndefined();
    expect(frame.message).toBe(`看这张图\n[附件] ${image}`);
    expect(frameBytes(frame)).toBeLessThanOrEqual(transport.maxOutboundBytes);

    handleFrame(promptResultOk(String(frame.id)));
    await promise;
  });

  it('预算未知（Infinity）：保持旧口径，不压缩、原样下发', async () => {
    const { adapter, handleFrame, transport } = await makeAdapter(Number.POSITIVE_INFINITY);
    const image = writeImage('photo.jpg', 1000);

    const promise = adapter.prompt('看这张图', [image]);

    const frame = transport.requests.find((request) => request.type === 'prompt')!;
    const images = frame.images as Array<{ data: string }>;
    expect(images[0]!.data.length).toBe(2 * 1024 * 1024);

    handleFrame(promptResultOk(String(frame.id)));
    await promise;
  });

  it('正文自身超过帧上限：明确报错、不下发，并发出 omp-prompt-send-failed', async () => {
    const { adapter, transport, events } = await makeAdapter();
    const hugeText = 'x'.repeat(1024 * 1024 + 1024);

    await expect(adapter.prompt(hugeText)).rejects.toThrow(/单帧上限/);

    expect(transport.requests.some((request) => request.type === 'prompt')).toBe(false);
    expect(
      events.some(
        (event) => event.type === 'error' && event.code === 'omp-prompt-send-failed' && /单帧上限/.test(event.message),
      ),
    ).toBe(true);
  });

  it('steer 正文超过帧上限：返回 false、不下发', async () => {
    const { adapter, transport } = await makeAdapter();
    const hugeText = 'x'.repeat(1024 * 1024 + 1024);

    expect(await adapter.steer(hugeText)).toBe(false);
    expect(transport.requests.some((request) => request.type === 'steer')).toBe(false);
  });
});
