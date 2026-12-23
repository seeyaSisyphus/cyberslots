/**
 * Codex 公开管线出站载荷 — 真实 `CodexAdapter` + 构造期注入的**真实 fake 子进程**。
 *
 * 覆盖 prompt 附件装配、setModel / setMode / setPlanMode 的 `thread/settings/update`
 * 载荷、steer / cancel 的 `turn/steer`、`turn/interrupt` 下发与无回合早退。
 * 断言对象是 fake agent 落盘的 `requests.jsonl`（适配器真实写进 stdin 的帧），
 * 不是适配器内部状态；下游统一走共享 `EngineTestDriver` 的真实折叠/归因管线。
 *
 * electron 指向临时 userData（ChangeTracker 构造时读 app.getPath）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.userData } }));

import type { EngineEvent } from '@shared/types';

import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import {
  writeCodexFakeAgent,
  type CodexFakeAgent,
  type CodexFakeAgentOptions,
  type CodexFakeRequestFrame,
} from '../helpers/engineCompatibility/codexFakeAgent';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';

interface Harness {
  adapter: CodexAdapter;
  driver: EngineTestDriver;
  fake: CodexFakeAgent;
}

const roots: string[] = [];
const harnesses: Harness[] = [];

/** 真实附件路径：契约 465 起 codex 只在**可读**时才下发 localImage（缺失/无权限
 *  降级为 `[附件] path` 注记），故用例不能再用 `/tmp/x.png` 这类假路径。 */
const assets = { png: '', jpg: '', txt: '', missing: '' };

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-codex-outbound-userdata-'));
  roots.push(root);
  state.userData = join(root, 'userData');
  // logger 的 dirReady 是模块级单例；跨测试换 userData 后它不会再 mkdir。
  mkdirSync(join(state.userData, 'logs'), { recursive: true });
  assets.png = join(root, 'x.png');
  assets.jpg = join(root, 'y.jpg');
  assets.txt = join(root, 'notes.txt');
  assets.missing = join(root, 'missing.png');
  writeFileSync(assets.png, 'png');
  writeFileSync(assets.jpg, 'jpg');
  writeFileSync(assets.txt, 'txt');
});

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    try {
      await harness.driver.dispose();
    } catch {
      // 清理失败不改变断言结论
    }
    try {
      await harness.driver.settleChanges();
    } catch {
      // 同上
    }
    harness.fake.kill();
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeHarness(
  options: CodexFakeAgentOptions & { modelId?: string; extraWritableRoots?: string[] } = {},
): Harness {
  const root = mkdtempSync(join(tmpdir(), 'cs-codex-outbound-'));
  roots.push(root);
  const cwd = join(root, 'work');
  mkdirSync(cwd, { recursive: true });
  const fake = writeCodexFakeAgent(join(root, 'fake'), {
    autoCompleteTurns: options.autoCompleteTurns,
    failSettings: options.failSettings,
  });
  const source = createEngineEventSource();
  const adapter = new CodexAdapter(
    {
      cwd,
      cliEntry: fake.cliEntry,
      createProcess: fake.createProcess,
      modelId: options.modelId,
      extraWritableRoots: options.extraWritableRoots,
    },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'codex',
    sessionId: `codex-outbound-${harnesses.length + 1}`,
    cwd,
    eventSource: source,
    modelId: options.modelId,
  });
  const harness = { adapter, driver, fake };
  harnesses.push(harness);
  return harness;
}

function frames(fake: CodexFakeAgent, method: string): CodexFakeRequestFrame[] {
  return fake.requests().filter((frame) => frame.method === method);
}

/** 断言确有该方法的出站帧，并返回其 params（缺失时给出已收到的 method 清单）。 */
function lastParams(fake: CodexFakeAgent, method: string): Record<string, unknown> {
  const matching = frames(fake, method);
  const frame = matching.at(-1);
  if (!frame) {
    const seen = fake
      .requests()
      .map((request) => request.method ?? '<notification>')
      .join(', ');
    throw new Error(`no ${method} frame was written to stdin; seen: ${seen}`);
  }
  return frame.params ?? {};
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}: expected an object, got ${typeof value}`);
  }
  return value as Record<string, unknown>;
}

function modelsUpdates(driver: EngineTestDriver): Extract<EngineEvent, { type: 'models.update' }>[] {
  return driver.events.filter(
    (event): event is Extract<EngineEvent, { type: 'models.update' }> => event.type === 'models.update',
  );
}

function turnEnds(driver: EngineTestDriver): Extract<EngineEvent, { type: 'turn.ended' }>[] {
  return driver.events.filter(
    (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
  );
}

describe('codex 公开管线出站载荷', () => {
  it('prompt 附件：localImage 白名单、空正文不发 text 块、非白名单退化为路径附注', async () => {
    const { driver, fake } = makeHarness();
    const started = await driver.start();
    expect(started.engineSessionId).toBe('thread-1');

    // 空正文 + 可读图片：只发 localImage，绝不产生空 text content（上游 API 会 400）。
    await driver.prompt('', [assets.png]);
    const first = lastParams(fake, 'turn/start');
    expect(first.threadId).toBe('thread-1');
    expect(first.input).toEqual([{ type: 'localImage', path: assets.png }]);

    // 正文 + 混合附件：可读图片走 localImage，其余后缀与**不可读图片**退化为 `[附件] path`。
    await driver.prompt('hi', [assets.jpg, assets.txt, assets.missing]);
    const second = lastParams(fake, 'turn/start');
    expect(second.input).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'localImage', path: assets.jpg },
      { type: 'text', text: `[附件] ${assets.txt}` },
      // 契约 465：读不出内联数据的图片（缺失/无权限）必须降级为路径注记 —— 上游会因
      // 路径不存在拒绝整份输入，故不再只按扩展名白名单判。
      { type: 'text', text: `[附件] ${assets.missing}` },
    ]);
    expect(frames(fake, 'turn/start')).toHaveLength(2);

    expect(driver.finalize().violations).toEqual([]);
  });

  it('setModel：thread/settings/update 携带新模型，本地 models.update 同步翻新', async () => {
    const { driver, fake } = makeHarness({ modelId: 'gpt-5.1-codex' });
    await driver.start();

    await driver.setModel('gpt-5.2-codex');

    const params = lastParams(fake, 'thread/settings/update');
    expect(params.threadId).toBe('thread-1');
    expect(params.model).toBe('gpt-5.2-codex');
    const collaborationMode = asRecord(params.collaborationMode, 'collaborationMode');
    expect(collaborationMode.mode).toBe('default');
    const settings = asRecord(collaborationMode.settings, 'collaborationMode.settings');
    expect(settings.model).toBe('gpt-5.2-codex');
    expect(modelsUpdates(driver).at(-1)?.current).toBe('gpt-5.2-codex');

    expect(driver.finalize().violations).toEqual([]);
  });

  it('setModel 引擎拒绝：错误被吞掉、报告 next-turn 且本地模型不回滚（真实适配器语义）', async () => {
    // 真实 CodexAdapter.setModel 在 thread/settings/update 失败时只 log.debug，
    // 不抛错也不回滚本地 modelId（下一回合 turn/start 仍会带 model 兜底）。
    const { driver, fake } = makeHarness({ modelId: 'gpt-5.1-codex', failSettings: true });
    await driver.start();

    await expect(driver.setModel('gpt-5.2-codex')).resolves.toBe('next-turn');

    const settingsFrames = frames(fake, 'thread/settings/update');
    expect(settingsFrames).toHaveLength(1);
    expect(settingsFrames[0]?.params?.model).toBe('gpt-5.2-codex');
    expect(modelsUpdates(driver).at(-1)?.current).toBe('gpt-5.2-codex');

    expect(driver.finalize().violations).toEqual([]);
  });

  it('setMode / setPlanMode：reasoning_effort snake_case、sandboxPolicy.type camelCase、writableRoots 不丢', async () => {
    const extraRoot = '/tmp/cs-codex-extra-root';
    const { driver, fake } = makeHarness({
      modelId: 'gpt-5.2-codex',
      extraWritableRoots: [extraRoot],
    });
    await driver.start();

    await driver.setMode('auto');
    let params = lastParams(fake, 'thread/settings/update');
    expect(params.threadId).toBe('thread-1');
    // auto 档 = approvalPolicy never；sandbox 仍是 workspace-write（非 read-only / yolo）。
    expect(params.approvalPolicy).toBe('never');
    expect(params.sandboxPolicy).toEqual({ type: 'workspaceWrite', writableRoots: [extraRoot] });
    let collaborationMode = asRecord(params.collaborationMode, 'collaborationMode');
    expect(collaborationMode.mode).toBe('default');
    let settings = asRecord(collaborationMode.settings, 'collaborationMode.settings');
    expect(settings.model).toBe('gpt-5.2-codex');
    // codex Settings 结构体是 snake_case（serde 无 rename/alias），写 camelCase 会被静默忽略。
    expect(Object.prototype.hasOwnProperty.call(settings, 'reasoning_effort')).toBe(true);
    expect(settings.reasoning_effort).toBeNull();
    expect(settings).not.toHaveProperty('reasoningEffort');

    await driver.setPlanMode(true);
    params = lastParams(fake, 'thread/settings/update');
    // plan 锁 read-only：writableRoots 不随 read-only 策略下发（对象整体替换线程策略）。
    expect(params.approvalPolicy).toBe('never');
    expect(params.sandboxPolicy).toEqual({ type: 'readOnly' });
    collaborationMode = asRecord(params.collaborationMode, 'collaborationMode');
    expect(collaborationMode.mode).toBe('plan');
    settings = asRecord(collaborationMode.settings, 'collaborationMode.settings');
    expect(settings.model).toBe('gpt-5.2-codex');
    expect(settings.reasoning_effort).toBeNull();
    expect(settings).not.toHaveProperty('reasoningEffort');

    expect(driver.finalize().violations).toEqual([]);
  });

  it('steer：无活跃回合返回 false 且不下发；活跃回合内下发 turn/steer 且 clientUserMessageId 到位', async () => {
    const { driver, fake } = makeHarness({ autoCompleteTurns: false });
    await driver.start();

    expect(await driver.steer('idle')).toBe(false);
    expect(frames(fake, 'turn/steer')).toHaveLength(0);

    // fake 挂起回合：prompt() 在 turn/completed 前不返回，steer 窗口保持打开。
    const pending = driver.prompt('hold');
    await vi.waitFor(() => expect(frames(fake, 'turn/start')).toHaveLength(1), { timeout: 10_000 });

    // turn/start 响应 / turn/started 与 prompt 返回存在竞态：用公开 steer 重试等活跃 id 就绪
    //（false 分支不写任何帧，因此重试不会产生重复出站帧）。
    let accepted = false;
    await vi.waitFor(
      async () => {
        accepted = await driver.steer('x', [assets.png], 'client-msg-1');
        expect(accepted).toBe(true);
      },
      { timeout: 10_000, interval: 20 },
    );
    expect(accepted).toBe(true);

    const steerFrames = frames(fake, 'turn/steer');
    expect(steerFrames).toHaveLength(1);
    expect(steerFrames[0]?.params).toEqual({
      threadId: 'thread-1',
      expectedTurnId: 'turn-1',
      clientUserMessageId: 'client-msg-1',
      input: [
        { type: 'text', text: 'x' },
        { type: 'localImage', path: assets.png },
      ],
    });

    fake.finishTurn();
    await pending;
    // 回合收尾后同一调用必须早退为 false，且不再多写一帧 turn/steer。
    expect(await driver.steer('after turn')).toBe(false);
    expect(frames(fake, 'turn/steer')).toHaveLength(1);
    const confirmed = driver.events.filter((event) => event.type === 'steer.confirmed');
    expect(confirmed).toHaveLength(1);

    expect(driver.finalize().violations).toEqual([]);
  });

  it('cancel：活跃回合下发 turn/interrupt，回合以 interrupted 终态收尾', async () => {
    const { driver, fake } = makeHarness({ autoCompleteTurns: false });
    await driver.start();

    const pending = driver.prompt('hold');
    await vi.waitFor(() => expect(frames(fake, 'turn/start')).toHaveLength(1), { timeout: 10_000 });

    // turn/start 响应未回时 cancel 会记账、id 到达后补发 interrupt —— 两条路径都只会写一帧。
    await driver.cancel();
    await vi.waitFor(() => expect(frames(fake, 'turn/interrupt')).toHaveLength(1), { timeout: 10_000 });
    await pending;

    const ends = turnEnds(driver);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('interrupted');

    expect(driver.finalize().violations).toEqual([]);
  });
});
