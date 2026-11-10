/**
 * claude **出站**公开管线（构造期进程接缝）：真实 Node 假协议子进程 + 真实适配器
 * 的 start/prompt/setModel/setMode/setPlanMode/steer/cancel/dispose，断言 stdin 上
 * 实际下发的帧（image block / set_model / set_permission_mode / steer uuid）。
 *
 * 与 `engineCompatibility.claude.test.ts` 的分工：那一份用 `ingestStreamLine` 只验
 * 入站解析；本份不做任何私有字段访问，也不 mock `child_process` —— 假 agent 由
 * `ClaudeAdapterOptions.createProcess` 注入，但仍走适配器原顺序的协议握手。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));

import type { EngineEvent } from '@shared/types';

import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import {
  createClaudeFakeAgent,
  type ClaudeFakeAgent,
  type ClaudeFakeAgentOptions,
} from '../helpers/engineCompatibility/claudeFakeAgent';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';

const roots: string[] = [];
const fakes: ClaudeFakeAgent[] = [];
const adapters: ClaudeAdapter[] = [];

interface Pipeline {
  fake: ClaudeFakeAgent;
  adapter: ClaudeAdapter;
  driver: EngineTestDriver;
  root: string;
}

function makePipeline(fakeOptions: ClaudeFakeAgentOptions = {}): Pipeline {
  const root = mkdtempSync(join(tmpdir(), 'claude-outbound-'));
  roots.push(root);
  electronState.userData = join(root, 'user-data');
  mkdirSync(join(root, 'user-data', 'logs'), { recursive: true });
  const fake = createClaudeFakeAgent(fakeOptions);
  fakes.push(fake);
  const source = createEngineEventSource();
  const adapter = new ClaudeAdapter(
    {
      cwd: root,
      cliEntry: fake.cliEntry,
      createProcess: fake.createProcess,
      permissionMode: 'default',
      turnTimeoutMin: 0,
    },
    source.emit,
  );
  adapters.push(adapter);
  const driver = new EngineTestDriver({
    adapter,
    engine: 'claude',
    sessionId: 'claude-outbound',
    cwd: root,
    eventSource: source,
  });
  return { fake, adapter, driver, root };
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

/** 恢复顺序：先结清适配器（杀假子进程），再删它的 tmp 目录。 */
afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose().catch(() => undefined);
  for (const fake of fakes.splice(0)) fake.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  electronState.userData = '';
});

describe('claude 出站公开管线（createProcess 注入的真实假协议子进程）', () => {
  it('prompt 附件：user 消息内联 image block（base64），空正文+图片不产生空 text 块', async () => {
    const { fake, driver, root } = makePipeline();
    // 1x1 透明 PNG（真实图片字节；readInlineImage 只按扩展名 + 字节 base64 内联）。
    const pngPath = join(root, 'x.png');
    writeFileSync(
      pngPath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    const expectedData = readFileSync(pngPath).toString('base64');

    await driver.start();
    await driver.prompt('hi', [pngPath]);
    await driver.prompt('', [pngPath]);
    await driver.settleChanges();

    const users = fake.requests().filter((frame) => frame.type === 'user');
    expect(users).toHaveLength(2);
    // 文本 + 图片：按真实实现顺序（text 在前，image 在后）。
    expect(users[0]?.message).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: expectedData } },
      ],
    });
    // 空正文 + 图片：只有 image 块，绝不补空 text 块（空 text 块会被上游 400）。
    expect(users[1]?.message).toEqual({
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: expectedData } }],
    });

    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(2);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('setModel：出站 control_request{subtype:set_model, model}', async () => {
    const { fake, driver } = makePipeline();
    await driver.start();
    await driver.setModel('claude-sonnet-4-5');

    await vi.waitFor(() => {
      expect(
        fake.requests().some((frame) => frame.type === 'control_request' && frame.request?.subtype === 'set_model'),
      ).toBe(true);
    }, { timeout: 15_000 });

    const frame = fake
      .requests()
      .find((candidate) => candidate.type === 'control_request' && candidate.request?.subtype === 'set_model');
    expect(frame?.request).toEqual({ subtype: 'set_model', model: 'claude-sonnet-4-5' });
    expect(typeof frame?.request_id).toBe('string');
    expect(frame?.request_id).toMatch(/^model-/);

    // 接缝收到的启动面与真实 spawn 同源：node + 假脚本 + 生产旗标。
    const spawnCall = fake.spawnCalls()[0];
    expect(spawnCall?.command).toBe(process.execPath);
    expect(spawnCall?.args[0]).toBe(fake.scriptPath);
    expect(spawnCall?.args).toContain('--input-format');
    expect(spawnCall?.shell).toBe(false);

    expect(driver.finalize().violations).toEqual([]);
  });

  it('setMode/setPlanMode：plan 与权限档两轴不互相覆写（plan 期间引擎置 plan，退出恢复权限档）', async () => {
    const { fake, driver } = makePipeline();
    await driver.start();
    await driver.setMode('auto');
    await driver.setPlanMode(true);
    await driver.setMode('yolo');
    await driver.setPlanMode(false);

    const permissionFrames = () =>
      fake.requests().filter((frame) => frame.type === 'control_request' && frame.request?.subtype === 'set_permission_mode');
    await vi.waitFor(() => {
      expect(permissionFrames()).toHaveLength(4);
    }, { timeout: 15_000 });

    expect(permissionFrames().map((frame) => frame.request?.mode)).toEqual([
      'acceptEdits', // setMode('auto')
      'plan', // setPlanMode(true)：引擎只看到 plan，权限档仅记账
      'plan', // setMode('yolo') 在 plan 期间：plan 不被权限档覆写
      'bypassPermissions', // setPlanMode(false)：恢复已记的 yolo
    ]);

    // 本地两轴记账同步正交：current 始终是权限档，planMode 是独立布尔。
    const modes = eventsOf(driver.events, 'modes.update');
    expect(modes.at(-1)).toMatchObject({ current: 'yolo', planMode: false });
    expect(modes.some((event) => event.current === 'auto' && event.planMode === true)).toBe(true);
    expect(modes.some((event) => event.current === 'yolo' && event.planMode === true)).toBe(true);

    expect(driver.finalize().violations).toEqual([]);
  });

  it('steer：活跃回合内带 uuid 下发 user 帧并得到 started 确认；无活跃回合返回 false', async () => {
    const { fake, driver } = makePipeline({ holdTurnUntilSteer: true });
    await driver.start();
    const prompt = driver.prompt('开始');
    // init 到达 = msg_lifecycle_v1 能力位就绪，且假 agent 已把本回合挂起等 steer。
    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'session.meta').some((event) => event.patch.engineSessionId === 'sess-fake')).toBe(true);
    }, { timeout: 15_000 });

    expect(await driver.steer('x', undefined, 'claude-steer-outbound-1')).toBe(true);
    await vi.waitFor(() => {
      expect(fake.requests().some((frame) => frame.type === 'user' && typeof frame.uuid === 'string')).toBe(true);
    }, { timeout: 15_000 });

    const steerFrame = fake.requests().find((frame) => frame.type === 'user' && typeof frame.uuid === 'string');
    expect(steerFrame?.message).toEqual({ role: 'user', content: [{ type: 'text', text: 'x' }] });
    expect(steerFrame?.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);
    }, { timeout: 15_000 });

    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);

    // 回合已收尾且无注入回合：steer 如实返回 false（调用方走排队降级）。
    expect(await driver.steer('after', undefined, 'claude-steer-outbound-2')).toBe(false);
    const userFrames = fake.requests().filter((frame) => frame.type === 'user');
    expect(userFrames).toHaveLength(2); // 原始 prompt + 第一条 steer；第二条根本没写 stdin

    expect(driver.finalize().violations).toEqual([]);
  });
});
