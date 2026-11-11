/**
 * 引擎兼容性 · 附件/图片公开管线。
 *
 * 断言对象是「prompt / steer 发出后引擎实际收到的附件块」，经各引擎 driver 的
 * 公开注入点（FakeQoderChannel / FakePiChannel / FakeOmpTransport / FakeKapServer）
 * 捕获，不碰适配器私有字段。
 *
 * 平台替身：图片内联经真实 `readInlineImageCapped`，它依赖 Electron `nativeImage`；
 * 单测环境没有 Electron，故按真实 PNG 字节的 IHDR 给出宽高（1x1），其余路径
 * （原字节 base64 内联）仍走生产实现。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** 1x1 透明 PNG 的真实字节（IHDR width=height=1）。 */
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const electronState = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => ({
      isEmpty: () => bytes.length < 24,
      // 真实 PNG 的 IHDR：宽度/高度在 16/20 偏移。
      getSize: () => ({
        width: bytes.length >= 24 ? bytes.readUInt32BE(16) : 0,
        height: bytes.length >= 24 ? bytes.readUInt32BE(20) : 0,
      }),
      resize: () => ({ toJPEG: () => bytes }),
      toJPEG: () => bytes,
    }),
  },
}));

vi.mock('../../src/main/engine/dsh/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/protocol')>();
  return { ...actual, dshRpc: vi.fn() };
});
vi.mock('../../src/main/engine/dsh/resolveDsh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/resolveDsh')>();
  return { ...actual, warmDshProbe: () => undefined };
});

import { foldMessages } from '@shared/messageFold';

import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { createAntigravityHarness, type AntigravityHarness } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import { dshRpc, type DshRpcCall } from '../../src/main/engine/dsh/protocol';
import { toRemoteMessages } from '../../src/main/remote/settingsProjection';
import {
  readClaudeControlInbound,
  writeClaudeControlFakeCli,
} from '../helpers/engineCompatibility/claudeControlFakeCli';
import {
  readCodexInbound,
  writeCodexFakeAppServer,
} from '../helpers/engineCompatibility/codexFakeAppServer';
import {
  createEngineEventSource,
  EngineTestDriver,
} from '../helpers/engineCompatibility/driver';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';
import {
  FakeKapServer,
  startKimiPublicPipeline,
  type FakeKapRecordedHttp,
  type KimiPublicPipeline,
} from '../helpers/engineCompatibility/kimiDriver';
import {
  createOmpTestHarness,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';
import { OpencodeTestDriver } from '../helpers/engineCompatibility/opencodeDriver';
import { PiTestDriver } from '../helpers/engineCompatibility/piDriver';
import { QoderTestDriver } from '../helpers/engineCompatibility/qoderDriver';
import type {
  TranscriptOp,
  TranscriptStep,
  TranscriptTurn,
  TranscriptTurnState,
} from '../../src/main/engine/kimi/kapTranscriptTypes';

const roots: string[] = [];
/** 每个用例登记的清理动作（driver dispose / kimi rig teardown）。 */
const cleanups: Array<() => Promise<void>> = [];
let root = '';
let cwd = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-engine-attachments-'));
  roots.push(root);
});

beforeEach(() => {
  cwd = mkdtempSync(join(root, 'work-'));
  electronState.userData = join(root, 'user-data');
  // logger 的 dirReady 是模块级单例；跨测试换 userData 后它不会再 mkdir。
  mkdirSync(join(electronState.userData, 'logs'), { recursive: true });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    try {
      await cleanup();
    } catch {
      // 清理失败不改变断言结论
    }
  }
  vi.unstubAllGlobals();
  vi.mocked(dshRpc).mockReset();
});

afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writePng(name = 'tiny.png'): string {
  const path = join(cwd, name);
  writeFileSync(path, Buffer.from(PNG_1X1_BASE64, 'base64'));
  return path;
}

function makeQoderDriver(): QoderTestDriver {
  const driver = new QoderTestDriver({ cwd });
  cleanups.push(async () => {
    try {
      await driver.dispose();
    } finally {
      await driver.settleChanges().catch(() => undefined);
    }
  });
  return driver;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** `session/prompt` 的 params（公开通道记录），返回内容块数组。 */
function qoderPromptBlocks(driver: QoderTestDriver): unknown[] {
  const call = driver.channel.calls.findLast((entry) => entry.method === 'session/prompt');
  const params = call?.params;
  if (!isRecord(params) || !Array.isArray(params.prompt)) {
    throw new Error('qoder: session/prompt 没有内容块');
  }
  return params.prompt;
}

describe('qoder 附件公开管线', () => {
  it('图片附件：prompt 以 ACP image 块内联真实 PNG 字节（base64 + mimeType）', async () => {
    const driver = makeQoderDriver();
    await driver.start();

    const png = writePng();
    const prompt = driver.prompt('描述这张图', [png]);
    await vi.waitFor(() => expect(driver.promptPending).toBe(true), { timeout: 15_000 });

    expect(qoderPromptBlocks(driver)).toEqual([
      { type: 'text', text: '描述这张图' },
      { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
    ]);

    driver.completeTurn('end_turn');
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });

  it('非图片附件：文本走 resource_link 原生通道；白名单外图片退化为 resource_link 不丢失', async () => {
    const driver = makeQoderDriver();
    await driver.start();

    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 会议纪要\n', 'utf8');
    const unsupported = writePng('diagram.bmp');
    const prompt = driver.prompt('看附件', [note, unsupported]);
    await vi.waitFor(() => expect(driver.promptPending).toBe(true), { timeout: 15_000 });

    expect(qoderPromptBlocks(driver)).toEqual([
      { type: 'text', text: '看附件' },
      { type: 'resource_link', uri: pathToFileURL(note).href, name: basename(note) },
      { type: 'resource_link', uri: pathToFileURL(unsupported).href, name: basename(unsupported) },
    ]);

    driver.completeTurn('end_turn');
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });

  it('空文本 + 只有图片：不产生空 text 块，图片块仍送达', async () => {
    const driver = makeQoderDriver();
    await driver.start();

    const png = writePng();
    const prompt = driver.prompt('', [png]);
    await vi.waitFor(() => expect(driver.promptPending).toBe(true), { timeout: 15_000 });

    const blocks = qoderPromptBlocks(driver);
    expect(blocks).toEqual([{ type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' }]);
    expect(blocks.some((block) => isRecord(block) && block.type === 'text')).toBe(false);

    driver.completeTurn('end_turn');
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });

  it('空正文 + 纯文档：resource_link 照发；无正文且无附件：拒发且不开回合', async () => {
    const driver = makeQoderDriver();
    await driver.start();
    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');

    const docOnly = driver.prompt('', [note]);
    await vi.waitFor(() => expect(driver.promptPending).toBe(true), { timeout: 15_000 });
    expect(qoderPromptBlocks(driver)).toEqual([
      { type: 'resource_link', uri: pathToFileURL(note).href, name: basename(note) },
    ]);
    driver.completeTurn('end_turn');
    await docOnly;
    await driver.settleChanges();

    const turnsBefore = driver.events.filter((event) => event.type === 'turn.started').length;
    await expect(driver.prompt('', [])).rejects.toThrow(/空内容|empty content/i);
    expect(driver.events.filter((event) => event.type === 'turn.started')).toHaveLength(turnsBefore);
    expect(driver.finalize().violations).toEqual([]);
  });
});

function makePiDriver(): PiTestDriver {
  const sessionDir = join(cwd, '.pi-sessions');
  mkdirSync(sessionDir, { recursive: true });
  const driver = new PiTestDriver({ cwd, sessionDir });
  cleanups.push(async () => {
    try {
      await driver.dispose();
    } finally {
      await driver.settleChanges().catch(() => undefined);
    }
  });
  return driver;
}

/** 最近一条出站命令（公开 `FakePiChannel.sent` 记录）。 */
function piCommand(driver: PiTestDriver, type: 'prompt' | 'steer'): Record<string, unknown> {
  const command = driver.channel.last(type);
  if (!command) throw new Error(`pi: 没有出站 ${type} 命令`);
  return command;
}

/** `images` 字段（Pi `ImageContent[]`）；缺省表示未内联任何图片。 */
function piImages(command: Record<string, unknown>): unknown[] {
  const images = command.images;
  if (images === undefined) return [];
  if (!isUnknownArray(images)) throw new Error('pi: images 不是数组');
  return images;
}

async function waitForPiTurnStarted(driver: PiTestDriver): Promise<void> {
  await vi.waitFor(
    () => {
      expect(driver.events.some((event) => event.type === 'turn.started')).toBe(true);
    },
    { timeout: 15_000 },
  );
}

describe('pi 附件公开管线', () => {
  it('图片附件：prompt 走 images 内联真实 PNG 字节，message 不含路径注记', async () => {
    const driver = makePiDriver();
    await driver.start();
    const png = writePng();

    const prompt = driver.prompt('描述这张图', [png]);
    await waitForPiTurnStarted(driver);

    const command = piCommand(driver, 'prompt');
    expect(command.message).toBe('描述这张图');
    expect(piImages(command)).toEqual([
      { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
    ]);

    driver.emitAssistantText('一张 1x1 的透明图');
    driver.settleTurn(false);
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });

  it('非图片附件：白名单外（含 .bmp）按文本路径注记，不静默丢弃', async () => {
    const driver = makePiDriver();
    await driver.start();
    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    const unsupported = writePng('diagram.bmp');

    const prompt = driver.prompt('看附件', [note, unsupported]);
    await waitForPiTurnStarted(driver);

    const command = piCommand(driver, 'prompt');
    // 两类附件都不进 images：pi 没有文件块，只能以路径注记交给 read 工具。
    expect(piImages(command)).toEqual([]);
    expect(command.message).toContain('附件');
    expect(command.message).toContain(note);
    expect(command.message).toContain(unsupported);

    driver.emitAssistantText('已读取');
    driver.settleTurn(false);
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });

  it('空文本 + 只有图片：message 为空串但 images 完整，不产生空 text 块', async () => {
    const driver = makePiDriver();
    await driver.start();
    const png = writePng();

    const prompt = driver.prompt('', [png]);
    await waitForPiTurnStarted(driver);

    const command = piCommand(driver, 'prompt');
    expect(command.message).toBe('');
    expect(piImages(command)).toEqual([
      { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
    ]);

    driver.emitAssistantText('收到');
    driver.settleTurn(false);
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });

  it('steer 与 prompt 的附件块形状一致（同回合两条路径）', async () => {
    const driver = makePiDriver();
    await driver.start();
    const png = writePng();

    const prompt = driver.prompt('首问', [png]);
    await waitForPiTurnStarted(driver);
    const promptImages = piImages(piCommand(driver, 'prompt'));

    await expect(driver.steer('补充：再看一次', [png])).resolves.toBe(true);
    const steer = piCommand(driver, 'steer');
    expect(steer.message).toBe('补充：再看一次');
    expect(piImages(steer)).toEqual(promptImages);

    driver.emitAssistantText('已看过');
    driver.settleTurn(false);
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });
});

function makeOmpHarness(): OmpTestHarness {
  const sessionDir = join(cwd, 'omp-sessions');
  mkdirSync(sessionDir, { recursive: true });
  const harness = createOmpTestHarness({ cwd, sessionDir });
  cleanups.push(async () => {
    await harness.driver.settleChanges().catch(() => undefined);
    await harness.driver.dispose().catch(() => undefined);
  });
  return harness;
}

/** 最近一条出站 `prompt` RPC（公开 `FakeOmpTransport.requests` 记录）。 */
function ompPromptFrame(harness: OmpTestHarness): Record<string, unknown> {
  const frame = harness.fake.requests.findLast((request) => request.type === 'prompt');
  if (!frame) throw new Error('omp: 没有出站 prompt');
  return frame;
}

function ompImages(frame: Record<string, unknown>): unknown[] {
  const images = frame.images;
  if (images === undefined) return [];
  if (!isUnknownArray(images)) throw new Error('omp: images 不是数组');
  return images;
}

describe('omp 附件公开管线', () => {
  it('图片附件：prompt RPC 以 images 内联真实 PNG 字节', async () => {
    const harness = makeOmpHarness();
    await harness.start();
    const png = writePng();

    await harness.driver.prompt('描述这张图', [png]);

    const frame = ompPromptFrame(harness);
    expect(frame.message).toBe('描述这张图');
    expect(ompImages(frame)).toEqual([
      { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
    ]);

    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('非图片附件：白名单外（含 .bmp）转正文 [附件] 路径注记，不静默丢弃', async () => {
    const harness = makeOmpHarness();
    await harness.start();
    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    const unsupported = writePng('diagram.bmp');

    await harness.driver.prompt('看附件', [note, unsupported]);

    const frame = ompPromptFrame(harness);
    expect(ompImages(frame)).toEqual([]);
    expect(frame.message).toBe(`看附件\n[附件] ${note}\n[附件] ${unsupported}`);

    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('空文本 + 只有图片：message 为空串、images 完整，不产生空 text 块', async () => {
    const harness = makeOmpHarness();
    await harness.start();
    const png = writePng();

    await harness.driver.prompt('', [png]);

    const frame = ompPromptFrame(harness);
    expect(frame.message).toBe('');
    expect(ompImages(frame)).toEqual([
      { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
    ]);

    // 空正文 + 纯文档：注记即正文，照常下发；无正文且无附件：前置拒发。
    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    await harness.driver.prompt('', [note]);
    expect(ompPromptFrame(harness).message).toBe(`[附件] ${note}`);
    expect(ompImages(ompPromptFrame(harness))).toEqual([]);
    const turnsBefore = harness.driver.events.filter((event) => event.type === 'turn.started').length;
    await expect(harness.driver.prompt('', [])).rejects.toThrow(/空消息|Empty message/i);
    expect(harness.driver.events.filter((event) => event.type === 'turn.started')).toHaveLength(turnsBefore);

    expect(harness.driver.finalize().violations).toEqual([]);
  });
});

const KIMI_WIRE = { turnId: 't1', stepId: 't1.0', frameId: 't1.0.f1' } as const;

function makeKimiTurn(state: TranscriptTurnState): TranscriptTurn {
  return {
    kind: 'turn',
    turnId: KIMI_WIRE.turnId,
    triggerPromptId: 'fake-kap-prompt',
    ordinal: 1,
    state,
    origin: { kind: 'user' },
    steps: [],
    startedAt: new Date().toISOString(),
    ...(state === 'running' ? {} : { endedAt: new Date().toISOString() }),
  };
}

function makeKimiStep(state: 'running' | 'completed'): TranscriptStep {
  return {
    kind: 'step',
    stepId: KIMI_WIRE.stepId,
    turnId: KIMI_WIRE.turnId,
    ordinal: 0,
    state,
    frames: [],
  };
}

/** 一回合的 transcript ops：running（正文帧）→ completed。 */
function kimiTurnOps(): { running: TranscriptOp[]; completed: TranscriptOp[] } {
  return {
    running: [
      { op: 'turn.upsert', turn: makeKimiTurn('running') },
      { op: 'step.upsert', turnId: KIMI_WIRE.turnId, step: makeKimiStep('running') },
      {
        op: 'frame.upsert',
        turnId: KIMI_WIRE.turnId,
        stepId: KIMI_WIRE.stepId,
        frame: { kind: 'text', frameId: KIMI_WIRE.frameId, text: 'kimi 附件回合', role: 'assistant' },
      },
    ],
    completed: [
      { op: 'step.upsert', turnId: KIMI_WIRE.turnId, step: makeKimiStep('completed') },
      { op: 'turn.upsert', turn: makeKimiTurn('completed') },
    ],
  };
}

async function makeKimiRig(
  recordedHttp?: readonly FakeKapRecordedHttp[],
): Promise<KimiPublicPipeline> {
  const server = await FakeKapServer.start(recordedHttp === undefined ? {} : { recordedHttp });
  const rig = await startKimiPublicPipeline({ cwd, server });
  cleanups.push(() => rig.teardown());
  return rig;
}

function kimiContent(request: { body: unknown }): unknown[] {
  if (!isRecord(request.body) || !isUnknownArray(request.body.content)) {
    throw new Error('kimi: POST /prompts 没有 content 块');
  }
  return request.body.content;
}

/** prompt 出站 → 断言 → 用真实 transcript ops 收尾（prompt 只在回合结束时 resolve）。 */
async function finishKimiTurn(
  rig: KimiPublicPipeline,
  prompt: Promise<void>,
  assertContent: (content: unknown[]) => void,
): Promise<void> {
  const request = await rig.server.waitForPrompt();
  assertContent(kimiContent(request));
  const ops = kimiTurnOps();
  rig.server.sendOps(ops.running);
  rig.server.sendOps(ops.completed);
  await prompt;
  await rig.driver.settleChanges();
}

describe('qoder 附件负例', () => {
  it('读取失败的图片（路径不存在）退化为 resource_link，不静默丢弃', async () => {
    const driver = makeQoderDriver();
    await driver.start();

    const missing = join(cwd, 'gone.png');
    const prompt = driver.prompt('看这张图', [missing]);
    await vi.waitFor(() => expect(driver.promptPending).toBe(true), { timeout: 15_000 });

    expect(qoderPromptBlocks(driver)).toEqual([
      { type: 'text', text: '看这张图' },
      { type: 'resource_link', uri: pathToFileURL(missing).href, name: basename(missing) },
    ]);

    driver.completeTurn('end_turn');
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- claude

function makeClaudeControlDriver(): {
  fake: ReturnType<typeof writeClaudeControlFakeCli>;
  driver: EngineTestDriver;
} {
  const fake = writeClaudeControlFakeCli(cwd);
  const source = createEngineEventSource();
  const adapter = new ClaudeAdapter(
    { cwd, cliEntry: fake.cliEntry, permissionMode: 'default', turnTimeoutMin: 0 },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'claude',
    sessionId: 'claude-attachments',
    cwd,
    eventSource: source,
  });
  cleanups.push(async () => {
    await driver.dispose();
    await driver.settleChanges();
  });
  return { fake, driver };
}

function claudeUserFrames(fake: ReturnType<typeof writeClaudeControlFakeCli>): unknown[] {
  return readClaudeControlInbound(fake.inboundPath)
    .filter((frame) => frame.type === 'user')
    .map((frame) => frame.message);
}

function messageContent(message: unknown): unknown[] {
  if (!isRecord(message) || !isUnknownArray(message.content)) {
    throw new Error('claude: user 消息没有 content 块');
  }
  return message.content;
}

describe('claude 附件公开管线（生产 spawn 的真实假 CLI）', () => {
  it('图片内联 image 块、非图片/白名单外/读取失败退化为路径文本、空正文+图片不产生空 text 块', async () => {
    const { fake, driver } = makeClaudeControlDriver();
    await driver.start();

    const png = writePng();
    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    const bmp = writePng('diagram.bmp');
    const missing = join(cwd, 'gone.png');

    const first = driver.prompt('描述这张图', [png]);
    await vi.waitFor(() => expect(claudeUserFrames(fake)).toHaveLength(1), { timeout: 15_000 });
    expect(messageContent(claudeUserFrames(fake)[0])).toEqual([
      { type: 'text', text: '描述这张图' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: PNG_1X1_BASE64 },
      },
    ]);
    writeFileSync(fake.finishPath, '1', 'utf8');
    await first;
    await driver.settleChanges();

    // 空正文 + 图片：绝不能补空 text 块（上游 400）。
    const second = driver.prompt('', [png]);
    await vi.waitFor(() => expect(claudeUserFrames(fake)).toHaveLength(2), { timeout: 15_000 });
    expect(messageContent(claudeUserFrames(fake)[1])).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: PNG_1X1_BASE64 },
      },
    ]);
    await second;
    await driver.settleChanges();

    // 非图片附件 + 白名单外图片 + 读取失败的 png：全部退化为路径引用，顺序不乱。
    const third = driver.prompt('看附件', [note, bmp, missing]);
    await vi.waitFor(() => expect(claudeUserFrames(fake)).toHaveLength(3), { timeout: 15_000 });
    expect(messageContent(claudeUserFrames(fake)[2])).toEqual([
      {
        type: 'text',
        text: `看附件\n[附件] ${note}\n[附件] ${bmp}\n[附件] ${missing}`,
      },
    ]);
    await third;
    await driver.settleChanges();

    // 空正文 + 纯文档：退化后的注记就是正文，不得被空消息红线误杀。
    const fourth = driver.prompt('', [note]);
    await vi.waitFor(() => expect(claudeUserFrames(fake)).toHaveLength(4), { timeout: 15_000 });
    expect(messageContent(claudeUserFrames(fake)[3])).toEqual([
      { type: 'text', text: `[附件] ${note}` },
    ]);
    await fourth;
    await driver.settleChanges();

    const ends = driver.events.filter((event) => event.type === 'turn.ended');
    expect(ends).toHaveLength(4);
    expect(ends.every((event) => event.stopReason === 'end_turn')).toBe(true);
    expect(driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- codex

function makeCodexAppServerDriver(): {
  fake: ReturnType<typeof writeCodexFakeAppServer>;
  driver: EngineTestDriver;
} {
  const fake = writeCodexFakeAppServer(cwd);
  const source = createEngineEventSource();
  const adapter = new CodexAdapter(
    {
      cwd,
      cliEntry: fake.cliEntry,
      modelId: 'gpt-fake-a',
      permissionMode: 'default',
      turnTimeoutMin: 0,
    },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'codex',
    sessionId: 'codex-attachments',
    cwd,
    eventSource: source,
    modelId: 'gpt-fake-a',
  });
  cleanups.push(async () => {
    await driver.dispose();
    await driver.settleChanges();
  });
  return { fake, driver };
}

function codexTurnInputs(fake: ReturnType<typeof writeCodexFakeAppServer>): unknown[] {
  return readCodexInbound(fake.inboundPath)
    .filter((frame) => frame.method === 'turn/start')
    .map((frame) => frame.params?.input);
}

describe('codex 附件公开管线（生产 spawn 的真实假 app-server）', () => {
  it('空正文+图片只发 localImage；非图片与白名单外退化为 [附件] 文本；缺失 png 同样降级为文本', async () => {
    const { fake, driver } = makeCodexAppServerDriver();
    await driver.start();

    const png = writePng();
    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    const bmp = writePng('diagram.bmp');
    const missing = join(cwd, 'gone.png');

    const first = driver.prompt('', [png]);
    await vi.waitFor(() => expect(codexTurnInputs(fake)).toHaveLength(1), { timeout: 15_000 });
    expect(codexTurnInputs(fake)[0]).toEqual([{ type: 'localImage', path: png }]);
    writeFileSync(fake.finishPath, '1', 'utf8');
    await first;
    await driver.settleChanges();

    const second = driver.prompt('看图', [png, note, bmp, missing]);
    await vi.waitFor(() => expect(codexTurnInputs(fake)).toHaveLength(2), { timeout: 15_000 });
    expect(codexTurnInputs(fake)[1]).toEqual([
      { type: 'text', text: '看图' },
      { type: 'localImage', path: png },
      { type: 'text', text: `[附件] ${note}` },
      { type: 'text', text: `[附件] ${bmp}` },
      // 契约 465：路径不可读的图片不再发 localImage，降级为路径注记。
      { type: 'text', text: `[附件] ${missing}` },
    ]);
    await second;
    await driver.settleChanges();

    // 空正文 + 纯文档：注记即正文，仍正常下发（不被空消息判死）。
    const third = driver.prompt('', [note]);
    await vi.waitFor(() => expect(codexTurnInputs(fake)).toHaveLength(3), { timeout: 15_000 });
    expect(codexTurnInputs(fake)[2]).toEqual([{ type: 'text', text: `[附件] ${note}` }]);
    await third;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- opencode

function makeOpencodeDriver(): OpencodeTestDriver {
  const driver = new OpencodeTestDriver({ cwd });
  cleanups.push(async () => {
    await driver.dispose();
    await driver.settleChanges();
  });
  return driver;
}

function opencodePromptBody(driver: OpencodeTestDriver): Record<string, unknown> {
  const call = driver.http.calls.findLast(
    (entry) => entry.path === `/api/session/${driver.sessionId}/prompt`,
  );
  if (!call || !isRecord(call.body)) throw new Error('opencode: 没有 prompt body');
  return call.body;
}

describe('opencode 附件公开管线（真实 hub + 假 HTTP/SSE）', () => {
  it('图片/文本类走 files{uri,name}，白名单外走 [附件] 文本；空正文+图片仍按必填 text 字段发送', async () => {
    const driver = makeOpencodeDriver();
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();

    const png = writePng();
    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    const bmp = writePng('diagram.bmp');

    const first = driver.prompt('看图', [png, note, bmp]);
    await vi.waitFor(
      () => expect(driver.http.calls.some((entry) => entry.path.endsWith('/prompt'))).toBe(true),
      { timeout: 15_000 },
    );
    expect(opencodePromptBody(driver)).toEqual({
      text: `看图\n[附件] ${bmp}`,
      files: [
        { uri: pathToFileURL(png).href, name: basename(png) },
        { uri: pathToFileURL(note).href, name: basename(note) },
      ],
    });
    driver.succeedTurn();
    await first;
    await driver.settleChanges();

    // v2 的 prompt body 只有必填 text（没有 content 块数组）；空正文时不得另造空块。
    const second = driver.prompt('', [png]);
    await vi.waitFor(
      () => expect(driver.http.calls.filter((entry) => entry.path.endsWith('/prompt'))).toHaveLength(2),
      { timeout: 15_000 },
    );
    expect(opencodePromptBody(driver)).toEqual({
      text: '',
      files: [{ uri: pathToFileURL(png).href, name: basename(png) }],
    });
    driver.succeedTurn();
    await second;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });

  it('读取失败的 png：当前仍按文件 URI 下发（现状记录，契约 465 待产品裁决）', async () => {
    const driver = makeOpencodeDriver();
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();

    const missing = join(cwd, 'gone.png');
    const prompt = driver.prompt('看这张图', [missing]);
    await vi.waitFor(
      () => expect(driver.http.calls.some((entry) => entry.path.endsWith('/prompt'))).toBe(true),
      { timeout: 15_000 },
    );
    // 现状：buildAttachments 只按扩展名分流，不 stat 路径 → 缺失图片仍发 file URI。
    // 这与契约 465（读不出内联数据的图片降级为 `[附件] <path>`）不一致；
    // OpenCodeAdapter 不在本次改动面内，故这里只钉住**现状**，不把它写成正确行为。
    // 待产品裁决：v2 由服务端按 URI 嗅探，是否要求客户端先做存在性检查。
    expect(opencodePromptBody(driver)).toEqual({
      text: '看这张图',
      files: [{ uri: pathToFileURL(missing).href, name: basename(missing) }],
    });
    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- antigravity

function makeAntigravityDriver(): {
  harness: AntigravityHarness;
  driver: EngineTestDriver;
} {
  const source = createEngineEventSource();
  const harness = createAntigravityHarness({
    eventSink: source.emit,
    promptHandler: `result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });`,
  });
  const driver = new EngineTestDriver({
    adapter: harness.adapter,
    engine: 'antigravity',
    sessionId: 'agy-attachments',
    cwd: harness.dir,
    eventSource: source,
    modelId: 'gemini-4-argon-medium',
  });
  cleanups.push(async () => {
    await driver.dispose();
    await harness.cleanup();
  });
  return { harness, driver };
}

function antigravityPromptBlocks(harness: AntigravityHarness): unknown[] {
  const request = harness.requests().findLast((entry) => entry.method === 'session/prompt');
  const params = request?.params;
  if (!isRecord(params) || !isUnknownArray(params.prompt)) {
    throw new Error('antigravity: session/prompt 没有内容块');
  }
  return params.prompt;
}

describe('antigravity 附件公开管线（真实 ACP stdio fake agent）', () => {
  it('图片内联 image part，非图片/白名单外/读取失败走 resource_link，空正文+图片不产生空 text', async () => {
    const { harness, driver } = makeAntigravityDriver();
    await driver.start();

    const png = join(harness.dir, 'tiny.png');
    writeFileSync(png, Buffer.from(PNG_1X1_BASE64, 'base64'));
    const note = join(harness.dir, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    const bmp = join(harness.dir, 'diagram.bmp');
    writeFileSync(bmp, Buffer.from(PNG_1X1_BASE64, 'base64'));
    const missing = join(harness.dir, 'gone.png');

    await driver.prompt('描述这张图', [png, note, bmp, missing]);
    expect(antigravityPromptBlocks(harness)).toEqual([
      { type: 'text', text: '描述这张图' },
      { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
      { type: 'resource_link', uri: pathToFileURL(note).href, name: basename(note) },
      { type: 'resource_link', uri: pathToFileURL(bmp).href, name: basename(bmp) },
      { type: 'resource_link', uri: pathToFileURL(missing).href, name: basename(missing) },
    ]);

    await driver.prompt('', [png]);
    expect(antigravityPromptBlocks(harness)).toEqual([
      { type: 'image', data: PNG_1X1_BASE64, mimeType: 'image/png' },
    ]);

    await driver.prompt('', [note]);
    expect(antigravityPromptBlocks(harness)).toEqual([
      { type: 'resource_link', uri: pathToFileURL(note).href, name: basename(note) },
    ]);

    await expect(driver.prompt('', [])).rejects.toThrow(/空内容|empty prompt/i);

    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- dsh

const dshRpcCalls: Array<{ endpoint: string; args: Record<string, unknown> }> = [];

function installDshRpc(): void {
  vi.mocked(dshRpc).mockImplementation(
    async (_conn, endpoint, args): Promise<DshRpcCall> => {
      dshRpcCalls.push({ endpoint, args });
      switch (endpoint) {
        case 'session/create':
          return { ok: true, value: { sessionId: 'dsh-attach-session' } };
        case 'session/modelCatalog':
          return { ok: true, value: { groups: [] } };
        case 'agentPresets/list':
          return { ok: true, value: { presets: [] } };
        case 'commands/list':
        case 'pluginManager/listBundles':
          return { ok: true, value: [] };
        case 'commands/execute':
          return { ok: true, value: { result: { kind: 'success', text: 'ok' } } };
        case 'session/projections':
          return {
            ok: true,
            value: { values: { contextPressure: { projectedTokens: 14_554, contextWindow: 1_000_000 } } },
          };
        default:
          return { ok: true, value: undefined };
      }
    },
  );
}

function makeDshDriver(): DshTestDriver {
  const driver = new DshTestDriver({ sessionId: 'dsh-attach-session', cwd });
  cleanups.push(async () => {
    await driver.dispose();
    await driver.settleChanges();
  });
  return driver;
}

function dshPromptContent(call: { args: Record<string, unknown> } | undefined): unknown[] {
  const request = call?.args.request;
  if (!isRecord(request) || !isUnknownArray(request.content)) {
    throw new Error('dsh: session/prompt 没有 content 块');
  }
  return request.content;
}

describe('dsh 附件公开管线（真实 adapter + FakeDshHost）', () => {
  it('图片内联 image part，非图片/白名单外/读取失败走 [附件] 文本；空正文+图片不发空 text', async () => {
    installDshRpc();
    const driver = makeDshDriver();
    await driver.start();

    const png = writePng();
    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    const bmp = writePng('diagram.bmp');
    const missing = join(cwd, 'gone.png');

    const first = driver.prompt('看图', [png, note, bmp, missing]);
    await vi.waitFor(
      () => expect(dshRpcCalls.some((call) => call.endpoint === 'session/prompt')).toBe(true),
      { timeout: 15_000 },
    );
    const promptCall = dshRpcCalls.find((call) => call.endpoint === 'session/prompt');
    expect(dshPromptContent(promptCall)).toEqual([
      {
        type: 'text',
        text: `看图\n[附件] ${note}\n[附件] ${bmp}\n[附件] ${missing}`,
      },
      { type: 'image', mediaType: 'image/png', data: PNG_1X1_BASE64, name: basename(png) },
    ]);
    driver.pushWire({
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId: 'dsh-attach-attempt',
        revision: 1,
        index: 0,
        time: 1,
        chunk: { type: 'text-delta', text: 'DSH_ATTACH_OK' },
      },
    });
    driver.pushTurnEnd('completed');
    await first;
    await driver.settleChanges();
    expect(
      driver.remoteMessages.some((message) => message.kind === 'text' && message.text.includes('DSH_ATTACH_OK')),
    ).toBe(true);

    const second = driver.prompt('', [png]);
    await vi.waitFor(
      () => expect(dshRpcCalls.filter((call) => call.endpoint === 'session/prompt')).toHaveLength(2),
      { timeout: 15_000 },
    );
    const secondCall = dshRpcCalls.filter((call) => call.endpoint === 'session/prompt').at(-1);
    expect(dshPromptContent(secondCall)).toEqual([
      { type: 'image', mediaType: 'image/png', data: PNG_1X1_BASE64, name: basename(png) },
    ]);
    driver.pushTurnEnd('completed');
    await second;
    await driver.settleChanges();

    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });
});

// ---------------------------------------------------------------- 共享折叠面

describe('附件在共享折叠/远程投影中的保真（user.echo → foldMessages → toRemoteMessages）', () => {
  // user.echo 由 SessionManager 产生，共享驱动刻意不伪造它（见 driver.ts 文件头）；
  // 这里直接喂真实事件走同一 fold/投影实现，证明附件路径不会在折叠/远端投影中丢失。
  it.each(['dsh', 'kimi', 'omp', 'pi'] as const)('%s：用户消息附件原样保留', (engine) => {
    const png = writePng(`${engine}-attach.png`);
    const note = join(cwd, `${engine}-notes.md`);
    writeFileSync(note, '# 纪要\n', 'utf8');

    const folded = foldMessages(
      [],
      {
        type: 'user.echo',
        turnId: 7,
        text: '看图',
        attachments: [png, note],
        messageId: `u-${engine}`,
      },
      { now: () => 1_700_000_000_000, uuid: () => `${engine}-uuid` },
    );
    expect(folded).toHaveLength(1);
    expect(folded[0]).toMatchObject({
      kind: 'user',
      turnId: 7,
      text: '看图',
      attachments: [png, note],
    });

    const remote = toRemoteMessages(folded);
    expect(remote[0]).toMatchObject({
      kind: 'user',
      text: '看图',
      imageCount: 1,
      fileAttachments: [note],
    });
  });
});

describe('kimi 附件公开管线', () => {
  it('图片附件：POST /prompts 以 image(base64 source) 块内联真实 PNG 字节', async () => {
    const rig = await makeKimiRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const png = writePng();
    const prompt = rig.driver.prompt('描述这张图', [png]);
    await finishKimiTurn(rig, prompt, (content) => {
      expect(content).toEqual([
        { type: 'text', text: '描述这张图' },
        {
          type: 'image',
          source: { kind: 'base64', media_type: 'image/png', data: PNG_1X1_BASE64 },
        },
      ]);
    });

    expect(rig.driver.finalize().violations).toEqual([]);
  });

  it('非图片附件：白名单内走原生 file 通道（上传拿 file_id），不降级为文本', async () => {
    const rig = await makeKimiRig([
      {
        method: 'POST',
        path: '/api/v1/files',
        status: 200,
        body: {
          code: 0,
          msg: 'ok',
          data: { id: 'file-1', name: 'notes.md', media_type: 'text/markdown', size: 9 },
          request_id: 'fake-file',
        },
      },
    ]);
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const note = join(cwd, 'notes.md');
    writeFileSync(note, '# 纪要\n', 'utf8');
    const prompt = rig.driver.prompt('看附件', [note]);
    await finishKimiTurn(rig, prompt, (content) => {
      expect(content).toEqual([
        { type: 'text', text: '看附件' },
        { type: 'file', file_id: 'file-1', name: 'notes.md', media_type: 'text/markdown', size: 9 },
      ]);
    });

    expect(rig.driver.finalize().violations).toEqual([]);
  });

  it('白名单外图片：上传失败退化为 [附件] 路径注记，不静默丢弃', async () => {
    const rig = await makeKimiRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const unsupported = writePng('diagram.bmp');
    const prompt = rig.driver.prompt('看附件', [unsupported]);
    await finishKimiTurn(rig, prompt, (content) => {
      expect(content).toHaveLength(1);
      const block = content[0];
      if (!isRecord(block) || block.type !== 'text') throw new Error('kimi: 应为文本块');
      expect(block.text).toContain(unsupported);
      expect(block.text).toContain('[附件]');
    });

    expect(rig.driver.finalize().violations).toEqual([]);
  });

  it('空文本 + 只有图片：content 只有 image 块，不产生空 text 块', async () => {
    const rig = await makeKimiRig();
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const png = writePng();
    const prompt = rig.driver.prompt('', [png]);
    await finishKimiTurn(rig, prompt, (content) => {
      expect(content).toEqual([
        {
          type: 'image',
          source: { kind: 'base64', media_type: 'image/png', data: PNG_1X1_BASE64 },
        },
      ]);
    });

    expect(rig.driver.finalize().violations).toEqual([]);
  });
});
