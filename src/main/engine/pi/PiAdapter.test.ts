/**
 * PiAdapter 单测 —— 回合状态机 / 用量 / 工具卡 / steer / 扩展 UI / fork / 退出。
 *
 * 全部经 `FakePiChannel`（与生产同一条 `PiAdapter` 事件路径，零 spawn / 零凭据）：
 *   · 回合边界只认 `agent_settled`（`agent_end` / `turn_end` 不得提前收尾）；
 *   · 每条 assistant usage 是**该次调用**的量（逐条入账，不差分会话累计）；
 *   · 模型/档位切换只发 `set_model` / `set_thinking_level`（**禁止** set_auto_*）；
 *   · pending 请求在进程退出/dispose 时全部兑现（不靠重启清账）。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { COMPACT_TOO_SMALL_ZH, PI_COMPACT_TOO_SMALL_OFFICIAL } from '@shared/compaction';

// 图片内联依赖 Electron `nativeImage`（单测环境没有）：按路径桩掉，用于
// 「混合附件逐项注记」的回归（gif 内联、pdf 走路径注记）。
vi.mock('../imageCap', () => ({
  readInlineImageCapped: (p: string) =>
    p.endsWith('.gif') ? { mediaType: 'image/gif', data: 'R0lGOD' } : undefined,
}));

import { PiAdapter, type PiAdapterOptions } from './PiAdapter';
import { compatAudit } from '../compatAudit';
import { clearPiCatalog, getPiCatalog, piEffortsForModel, rememberPiCatalog, setPiCatalogAuthority } from './piCatalog';
import { resolveModelContextWindow } from '../modelContextWindow';
import { FakePiChannel, PI_TEST_MODELS } from './fixtures/fakeChannel';

interface Harness {
  adapter: PiAdapter;
  channel: FakePiChannel;
  events: EngineEvent[];
  options: PiAdapterOptions;
}

function makeAdapter(overrides: Partial<PiAdapterOptions> = {}, channel = new FakePiChannel()): Harness {
  const events: EngineEvent[] = [];
  const options: PiAdapterOptions = {
    cwd: '/work',
    sessionDir: '/tmp/pi-sessions',
    permissionMode: 'default',
    turnTimeoutMin: 0,
    createChannel: (opts) => channel.attach(opts),
    probeVersion: () => '1.6.0',
    resolveSpawn: (args) => ({ command: 'pi', args }),
    ...overrides,
  };
  const adapter = new PiAdapter(options, (e) => events.push(e));
  return { adapter, channel, events, options };
}

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T): Extract<EngineEvent, { type: T }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

/** 读适配器内注入的 K6 账（测试只断言账本，不绕过公开入口）。 */
function k6(h: Harness) {
  return h.adapter.pipeline.question;
}

/** 等一个断言条件成立（最多 ~1s）—— 适配器在 prompt 前可能有异步目录拉取。 */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

/** 一条 assistant 消息帧（字段取自 `json.md` 的真实形状）。 */
function assistantMessage(opts: {
  text?: string;
  thinking?: string;
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  stopReason?: string;
  model?: string;
  provider?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (opts.thinking) content.push({ type: 'thinking', thinking: opts.thinking });
  if (opts.text) content.push({ type: 'text', text: opts.text });
  for (const call of opts.toolCalls ?? []) content.push({ type: 'toolCall', ...call });
  const usage = opts.usage
    ? {
        input: opts.usage.input,
        output: opts.usage.output,
        cacheRead: opts.usage.cacheRead ?? 0,
        cacheWrite: opts.usage.cacheWrite ?? 0,
        totalTokens: opts.usage.input + (opts.usage.cacheRead ?? 0) + (opts.usage.cacheWrite ?? 0) + opts.usage.output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      }
    : undefined;
  return {
    role: 'assistant',
    content,
    provider: opts.provider ?? 'anthropic',
    model: opts.model ?? 'claude-sonnet-4',
    usage,
    stopReason: opts.stopReason ?? 'stop',
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempSessionFile(name = 'sess-1.jsonl'): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-adapter-test-'));
  tempDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, '');
  return file;
}

describe('PiAdapter · 启动与注册面', () => {
  it('start：以 get_state 的已落盘 sessionFile 作为 engineSessionId，并投影模型/档位/命令/用量', async () => {
    const sessionFile = makeTempSessionFile();
    const h = makeAdapter();
    h.channel.stateOverride = { sessionFile };
    const { engineSessionId } = await h.adapter.start();
    expect(engineSessionId).toBe(sessionFile);
    // 启动序列（无握手帧；先取状态再拉目录）。
    expect(h.channel.types()).toEqual(
      expect.arrayContaining(['get_state', 'get_available_models', 'get_available_thinking_levels', 'get_commands', 'get_session_stats']),
    );
    expect(of(h.events, 'models.update').at(-1)?.current).toBe('anthropic/claude-sonnet-4');
    expect(of(h.events, 'thinking.update').at(-1)?.available).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(of(h.events, 'commands.update').at(-1)?.commands.map((c) => c.name)).toEqual(['review', 'skill:deploy']);
    expect(of(h.events, 'usage.update').at(-1)).toMatchObject({ used: 1_200, size: 200_000 });
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('idle');
    // 用户口径「默认 max」：未给档位时 spawn 参数即 --thinking max（Pi 按模型 clamp）。
    expect(h.channel.transportOptions?.args).toEqual(expect.arrayContaining(['--mode', 'rpc', '--thinking', 'max']));
  });

  it('★ start：get_state.sessionFile 未落盘时不返回 engineSessionId；首轮写盘后补发 session.meta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-unflushed-'));
    tempDirs.push(dir);
    const sessionFile = join(dir, 'lazy-sess.jsonl');
    const h = makeAdapter({ sessionDir: dir });
    h.channel.stateOverride = { sessionFile };

    const { engineSessionId } = await h.adapter.start();
    expect(engineSessionId).toBe('');
    expect(await h.adapter.forkSource()).toBeNull();
    expect(of(h.events, 'session.meta')).toEqual([]);

    const done = h.adapter.prompt('first turn');
    await waitFor(() => h.channel.sent.some((c) => c.type === 'prompt'));
    // 模拟 Pi 在收到首条消息时首次把会话头写入 .jsonl。
    writeFileSync(sessionFile, '{"type":"session","id":"lazy-sess"}\n');
    h.channel.emit({ type: 'message_start', message: { role: 'user' } });
    h.channel.emit({ type: 'message_end', message: assistantMessage({ text: 'ok' }) });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;

    expect(of(h.events, 'session.meta').map((e) => e.patch.engineSessionId)).toEqual([sessionFile]);
    expect(await h.adapter.start()).toEqual({ engineSessionId: sessionFile });
    expect(await h.adapter.forkSource()).toEqual({ threadId: sessionFile });
  });

  it('默认 max：模型不支持 max 时向下收敛到最高可用档（不是硬发 max 让引擎静默 clamp）', async () => {
    const h = makeAdapter({ modelId: 'anthropic/claude-haiku-4' });
    await h.adapter.start();
    const setModel = h.channel.last('set_model');
    expect(setModel).toMatchObject({ provider: 'anthropic', modelId: 'claude-haiku-4' });
    // haiku 的 thinkingLevelMap 为空 → xhigh/max 不可用 → 收敛到 high。
    const thinking = of(h.events, 'thinking.update').at(-1);
    expect(thinking?.current).toBe('high');
    expect(thinking?.available).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(h.channel.last('set_thinking_level')).toMatchObject({ level: 'high' });
  });

  it('★ 不调用会写用户全局设置的 RPC（set_auto_compaction / set_auto_retry）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    await h.adapter.setModel('anthropic/claude-haiku-4');
    const types = h.channel.types();
    expect(types).not.toContain('set_auto_compaction');
    expect(types).not.toContain('set_auto_retry');
    expect(types).not.toContain('set_steering_mode');
    expect(types).not.toContain('set_follow_up_mode');
  });

  it('setModel：拆 provider/modelId 下发会话级 set_model，并刷新窗口/档位', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    await h.adapter.setModel('anthropic/claude-haiku-4');
    expect(h.channel.last('set_model')).toMatchObject({ provider: 'anthropic', modelId: 'claude-haiku-4' });
    expect(of(h.events, 'models.update').at(-1)?.current).toBe('anthropic/claude-haiku-4');
    expect(of(h.events, 'usage.update').at(-1)?.origin).toBe('model-switch');
  });
});

describe('PiAdapter · 回合状态机', () => {
  it('prompt：turn.started 先于 delta，agent_settled 才收尾（agent_end 不收尾）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hello');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'turn_start' });
    h.channel.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    h.channel.emit({
      type: 'message_update',
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi' },
    });
    h.channel.emit({ type: 'message_end', message: assistantMessage({ text: 'Hi', usage: { input: 10, output: 2 } }) });
    h.channel.emit({ type: 'turn_end', message: assistantMessage({ text: 'Hi' }), toolResults: [] });
    // 低层 run 结束但可能还有重试/压缩 → 不得收尾。
    h.channel.emit({ type: 'agent_end', messages: [], willRetry: false });
    await Promise.resolve();
    expect(of(h.events, 'turn.ended')).toHaveLength(0);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;

    const types = h.events.map((e) => e.type);
    expect(types[0]).toBe('turn.started');
    // turn.ended 之后只允许「收尾后的水位同步」类事件（usage.update / session.status），
    // 不得再有本回合的 delta 或 tool.upsert。
    const endedAt = types.lastIndexOf('turn.ended');
    expect(types.slice(endedAt + 1).every((t) => t === 'session.status' || t === 'usage.update')).toBe(true);
    expect(of(h.events, 'text.delta').map((e) => e.text).join('')).toBe('Hi');
    const ended = of(h.events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.stopReason).toBe('end_turn');
    expect(ended[0]?.usage).toMatchObject({ inputTokens: 10, outputTokens: 2, apiCalls: 1 });
  });

  it('自动重试：agent_end{willRetry} 不收尾，重试后由 settled 收尾一次', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'agent_end', messages: [], willRetry: true });
    h.channel.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '529 overloaded' });
    await Promise.resolve();
    expect(of(h.events, 'turn.ended')).toHaveLength(0);
    expect(of(h.events, 'turn.retry.scheduled')).toHaveLength(1);
    h.channel.emit({ type: 'auto_retry_end', success: true, attempt: 2 });
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'message_end', message: assistantMessage({ text: 'ok', usage: { input: 5, output: 1 } }) });
    h.channel.emit({ type: 'agent_end', messages: [], willRetry: false });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(of(h.events, 'turn.retry.recovered')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')[0]?.stopReason).toBe('end_turn');
  });

  it('prompt disposition=handled：没有 run 启动 → 立即正常收尾（不造幽灵回合）', async () => {
    const h = makeAdapter({}, new FakePiChannel((cmd) => (cmd.type === 'prompt' ? { success: true, data: { disposition: 'handled' } } : undefined)));
    await h.adapter.start();
    h.events.length = 0;
    await h.adapter.prompt('/review');
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')[0]?.stopReason).toBe('end_turn');
  });

  it('prompt 被拒（success:false）：如实报错并抛出让上层按「未送达」处理', async () => {
    const h = makeAdapter(
      {},
      new FakePiChannel((cmd) => (cmd.type === 'prompt' ? { success: false, error: 'No API key for anthropic/claude-sonnet-4' } : undefined)),
    );
    await h.adapter.start();
    h.events.length = 0;
    await expect(h.adapter.prompt('hi')).rejects.toThrow('No API key');
    expect(of(h.events, 'error')[0]?.code).toBe('pi-prompt-rejected');
    expect(of(h.events, 'turn.ended')[0]?.stopReason).toBe('error');
  });

  it('cancel：abort → agent_settled{aborted} → stopReason cancelled', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    await h.adapter.cancel();
    h.channel.emit({ type: 'agent_settled', aborted: true });
    await done;
    expect(of(h.events, 'turn.ended')[0]?.stopReason).toBe('cancelled');
  });

  it('★ prompt 传输失败：向上抛（保留 contextSeed）且回合 error', async () => {
    const channel = new FakePiChannel();
    const original = channel.request.bind(channel);
    channel.request = (cmd, opts) => {
      if (cmd.type === 'prompt') return Promise.reject(new Error('pi process exited (code=1 signal=null)'));
      return original(cmd, opts);
    };
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.events.length = 0;
    // 先挂期望再触发（reject 立即发生）。
    const rejected = expect(h.adapter.prompt('hi')).rejects.toThrow(/exited/);
    await rejected;
    const ended = of(h.events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.stopReason).toBe('error');
    const err = of(h.events, 'error').at(-1);
    expect(err?.code).toBe('pi-prompt-transport-failed');
    expect(err?.transient).toBe(true);
  });

  it('进程在受理后退出：回合以 error 收尾且标 transient（可自动重试）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.exit(new Error('pi process exited (code=1 signal=null)'));
    await done;
    const ended = of(h.events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.stopReason).toBe('error');
    const err = of(h.events, 'error').at(-1);
    expect(err?.code).toBe('pi-process-exited');
    expect(err?.transient).toBe(true);
    const statuses = of(h.events, 'session.status');
    const closedIdx = statuses.findIndex((event) => event.status === 'closed' && event.detail === 'engine-exited');
    expect(closedIdx).toBeGreaterThanOrEqual(0);
    expect(statuses.slice(closedIdx).some((event) => event.status === 'idle')).toBe(false);
  });

  it('dispose：在途回合收尾（pending 不悬挂，不发 error 且 closed 后不覆写 idle）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    await h.adapter.dispose();
    await done;
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')[0]?.stopReason).toBe('cancelled');
    expect(of(h.events, 'error')).toHaveLength(0);
    expect(of(h.events, 'session.status').at(-1)).toMatchObject({ status: 'closed', detail: 'disposed' });
    expect(h.channel.exited).toBe(true);
  });
});

describe('PiAdapter · 用量口径', () => {
  it('逐条 assistant usage 三桶增量入账；缓存是 input 的子集', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'message_end', message: assistantMessage({ usage: { input: 100, cacheRead: 40, cacheWrite: 10, output: 20 } }) });
    h.channel.emit({ type: 'message_end', message: assistantMessage({ usage: { input: 50, output: 5 } }) });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    const usage = of(h.events, 'turn.ended')[0]?.usage;
    // inputTokens 含缓存：100 + 40 + 10 = 150，cached 40；第二段 50。
    expect(usage?.inputTokens).toBe(200);
    expect(usage?.cachedInputTokens).toBe(40);
    expect(usage?.outputTokens).toBe(25);
    expect(usage?.apiCalls).toBe(2);
    expect(usage?.byModel).toEqual([
      expect.objectContaining({ model: 'anthropic/claude-sonnet-4', inputTokens: 200, outputTokens: 25 }),
    ]);
    // contextUsed = **最后一次**调用的总量（≈ 当前上下文占用），不是回合累计。
    expect(usage?.contextUsed).toBe(55);
  });

  it('在途快照：message_update 的累计 usage 差分进在途槽，message_end 后清槽（不双计）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    h.channel.emit({ type: 'message_update', usage: { input: 100, output: 10 }, assistantMessageEvent: { type: 'text_delta', delta: 'a' } });
    h.channel.emit({ type: 'message_update', usage: { input: 100, output: 30 }, assistantMessageEvent: { type: 'text_delta', delta: 'b' } });
    expect(h.adapter.snapshotInFlightUsage()).toMatchObject({ inputTokens: 100, outputTokens: 30 });
    h.channel.emit({ type: 'message_end', message: assistantMessage({ text: 'ab', usage: { input: 100, output: 30 } }) });
    // 权威帧入账后清空在途槽：快照 = 结算账（不双计）。
    expect(h.adapter.snapshotInFlightUsage()).toMatchObject({ inputTokens: 100, outputTokens: 30 });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(of(h.events, 'turn.ended')[0]?.usage?.outputTokens).toBe(30);
  });

  it('setContextWindow：适配器在引擎自报窗口缺席时用它兜底', async () => {
    const h = makeAdapter(
      {},
      new FakePiChannel((cmd) => (cmd.type === 'get_session_stats' ? { success: true, data: {} } : undefined)),
    );
    await h.adapter.start();
    h.events.length = 0;
    h.adapter.setContextWindow(123_456);
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'message_end', message: assistantMessage({ usage: { input: 10, output: 1 } }) });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(of(h.events, 'usage.update').at(-1)?.size).toBe(123_456);
  });
});

describe('PiAdapter · 工具卡', () => {
  it('tool_execution_start/end → tool.upsert（标题清洗 / 位置 / 终态）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash', args: { command: 'cd /work && ls -la' } });
    h.channel.emit({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'total 0' }] },
      isError: false,
      durationMs: 12,
    });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    const cards = of(h.events, 'tool.upsert');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ toolCallId: 'call-1', toolKind: 'execute', status: 'in_progress' });
    expect(cards[0]?.title).toBe('ls -la');
    expect(cards[1]).toMatchObject({ status: 'completed' });
    expect(cards[1]?.content?.text).toBe('total 0');
  });

  it('编辑卡：edit 的 edits[] 归一为 diff（path 来自 args）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({
      type: 'tool_execution_start',
      toolCallId: 'call-2',
      toolName: 'edit',
      args: { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] },
    });
    const card = of(h.events, 'tool.upsert').at(-1);
    expect(card?.toolKind).toBe('edit');
    expect(card?.locations).toEqual(['src/a.ts']);
    expect(card?.content?.diff).toMatchObject({ path: 'src/a.ts', oldText: 'a', newText: 'b' });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });
});

describe('PiAdapter · steer 与扩展 UI', () => {
  it('steer：无在途回合返回 false；在途时按 disposition 受理（不伪造确认）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    // 诚实降级：steer 不回声 per-message id（1.4.0 起，1.6.0 同）→ 不打 steerConfirmable。
    expect((h.adapter as unknown as { steerConfirmable?: boolean }).steerConfirmable).toBeUndefined();
    expect(await h.adapter.steer('later')).toBe(false);
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    expect(await h.adapter.steer('change direction', undefined, 'm-1')).toBe(true);
    expect(h.channel.last('steer')).toMatchObject({ type: 'steer', message: 'change direction' });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('★ 官方队列顺序（queue_update → message_start）不产生任何 steer 确认/取消事件', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    await h.adapter.steer('queued one', undefined, 'm-2');
    // 官方 core/agent-session.ts：message_start 之前就移出 steering 队列并发 queue_update。
    h.channel.emit({ type: 'queue_update', steering: [], followUp: [] });
    h.channel.emit({ type: 'message_start', message: { role: 'user', content: 'queued one' } });
    h.channel.emit({ type: 'message_end', message: { role: 'user', content: 'queued one' } });
    // 文本匹配会在这里误判「已消费」或「被丢弃」—— 本端两者都不发（契约 446）。
    expect(of(h.events, 'steer.confirmed')).toEqual([]);
    expect(of(h.events, 'steer.cancelled')).toEqual([]);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('扩展 UI：select → permission.request；作答回 extension_ui_response.value', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    h.channel.emit({
      type: 'extension_ui_request',
      id: 'ui-1',
      method: 'select',
      title: 'Allow dangerous command?',
      options: ['Allow', 'Block'],
    });
    const req = of(h.events, 'permission.request')[0];
    expect(req).toMatchObject({ requestId: 'ui-1', isQuestion: true, title: 'Allow dangerous command?' });
    expect(req?.options.map((o) => o.optionId)).toEqual(['Allow', 'Block']);
    h.adapter.answerPermission('ui-1', 'Allow');
    expect(h.channel.uiResponses).toEqual([{ type: 'extension_ui_response', id: 'ui-1', value: 'Allow' }]);
    expect(of(h.events, 'permission.resolved')).toEqual([{ type: 'permission.resolved', requestId: 'ui-1', optionId: 'Allow', note: undefined }]);
  });

  it('扩展 UI：confirm 标记 allowFreeText:false，收到自由文本 note 时本地拒收（零出站、随后点 confirm 正常通过）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-2', method: 'confirm', title: 'Clear?', message: 'All messages lost' });
    expect(of(h.events, 'permission.request').at(-1)).toMatchObject({
      requestId: 'ui-2',
      isQuestion: true,
      allowFreeText: false,
    });
    expect(() => h.adapter.answerPermission('ui-2', undefined, 'yes please')).toThrow(
      /不支持自由文本|free-text/i,
    );
    expect(h.channel.uiResponses).toHaveLength(0);
    expect(of(h.events, 'permission.resolved')).toHaveLength(0);
    h.adapter.answerPermission('ui-2', 'confirm');
    expect(h.channel.uiResponses).toEqual([{ type: 'extension_ui_response', id: 'ui-2', confirmed: true }]);
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-3', method: 'confirm', title: 'Clear?', message: 'All messages lost' });
    h.adapter.answerPermission('ui-3', 'cancel');
    expect(h.channel.uiResponses.at(-1)).toEqual({ type: 'extension_ui_response', id: 'ui-3', confirmed: false });
  });

  it('扩展 UI：input 的 note 原样作为 value 回喂（自由文本原生通道）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-4', method: 'input', title: 'Branch name?' });
    h.adapter.answerPermission('ui-4', undefined, 'feat/pi');
    expect(h.channel.uiResponses).toEqual([{ type: 'extension_ui_response', id: 'ui-4', value: 'feat/pi' }]);
  });

  it('★ 扩展 UI：input/editor 的 value **不 trim**（首尾空白、多行原样回喂）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    // 首尾空白：用户/预填给的是什么，引擎收到的就是什么（原值提交）。
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-pad', method: 'input', title: 'Name?', placeholder: 'type here' });
    h.adapter.answerPermission('ui-pad', undefined, '  Draft answer  ');
    expect(h.channel.uiResponses.at(-1)).toEqual({ type: 'extension_ui_response', id: 'ui-pad', value: '  Draft answer  ' });

    // editor 多行 + 行内缩进 + 结尾换行：一个字节都不能裁。
    const multiline = 'Line 1\n  indented line 2\n\nLine 4\n';
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-multi', method: 'editor', title: 'Edit', prefill: multiline });
    h.adapter.answerPermission('ui-multi', undefined, multiline);
    expect(h.channel.uiResponses.at(-1)).toEqual({ type: 'extension_ui_response', id: 'ui-multi', value: multiline });
    // 事件回显同样是原文（审计/卡片回放看到的即用户提交的）。
    expect(of(h.events, 'permission.resolved').at(-1)).toMatchObject({ requestId: 'ui-multi', note: multiline });
  });

  it('★ 扩展 UI：纯空白 note 不算作答（空白判定走 trim 副本，不裁回喂值）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-blank', method: 'input', title: 'Name?' });
    h.adapter.answerPermission('ui-blank', undefined, '   ');
    // 无正文 = 取消（Pi 语义），不会把空白串当回答送进引擎。
    expect(h.channel.uiResponses.at(-1)).toEqual({ type: 'extension_ui_response', id: 'ui-blank', cancelled: true });
  });

  it('★ 扩展 UI：通用 select 仍保持 Pi 扩展协议语义，支持自由文本 note 原样回喂', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.emit({
      type: 'extension_ui_request',
      id: 'ui-sel-note',
      method: 'select',
      title: 'Pick or type',
      options: ['a', 'b'],
    });
    expect(of(h.events, 'permission.request').at(-1)?.allowFreeText).toBe(true);
    h.adapter.answerPermission('ui-sel-note', undefined, 'custom-from-pi');
    expect(h.channel.uiResponses.at(-1)).toEqual({
      type: 'extension_ui_response',
      id: 'ui-sel-note',
      value: 'custom-from-pi',
    });
  });

  it('扩展 UI：notify → system.notice；未知 requestId 只留痕不发错 id 应答', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-5', method: 'notify', message: 'Blocked by user', notifyType: 'warning' });
    expect(of(h.events, 'system.notice').at(-1)?.text).toBe('Blocked by user');
    h.adapter.answerPermission('nope');
    expect(h.channel.uiResponses).toHaveLength(0);
  });
});

describe('PiAdapter · fork / 压缩 / 命令', () => {
  it('fork：clone → 取新路径 → switch_session 切回源（源进程不被切走）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    // 有状态假引擎：clone 把当前会话切到 clone，switch_session 切回目标；
    // get_state.sessionFile 是唯一权威读数（fork 每个出口都核实）。
    const sourcePath = '/tmp/pi-sessions/-work/sess-1.jsonl';
    const clonePath = '/tmp/pi-sessions/-work/sess-clone.jsonl';
    let current = sourcePath;
    const original = h.channel.request.bind(h.channel);
    h.channel.request = (cmd, opts) => {
      if (cmd.type === 'get_state') {
        return Promise.resolve({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'x', sessionFile: current } });
      }
      if (cmd.type === 'clone') current = clonePath;
      if (cmd.type === 'switch_session') current = String(cmd.sessionPath);
      return original(cmd, opts);
    };
    const fork = await h.adapter.fork();
    expect(fork).toEqual({ engineSessionId: clonePath });
    expect(h.channel.last('switch_session')).toMatchObject({ sessionPath: sourcePath });
    // 权威核实：返回后进程确实在源会话（适配器锚点未漂移）。
    expect(current).toBe(sourcePath);
  });

  it('★ 活会话写目录缓存必须带 CLI 身份键（A 的目录不得被 B 读到）', async () => {
    clearPiCatalog();
    const h = makeAdapter({
      cliPath: '/opt/pi-x',
      resolveSpawn: (args) => ({ command: 'pi', args, entry: '/opt/pi-x' }),
    });
    await h.adapter.start();
    expect(getPiCatalog('/opt/pi-x')?.models.length).toBe(PI_TEST_MODELS.length);
    expect(getPiCatalog('/opt/pi-y')).toBeUndefined();
    clearPiCatalog();
  });

  it('compact：以 background/compact 回合收尾并计入压缩调用用量', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    await h.adapter.compact();
    const ended = of(h.events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.stopReason).toBe('background');
    expect(ended[0]?.backgroundKind).toBe('compact');
    expect(ended[0]?.usage?.inputTokens).toBe(30_000);
  });

  it('★ compact：RPC 在途期间收到 agent_settled 不得抢先关闭压缩回合', async () => {
    const baseChannel = new FakePiChannel();
    let releaseCompact!: (value: {
      type: 'response';
      command: string;
      success: boolean;
      data: Record<string, unknown>;
    }) => void;
    let compactStarted!: () => void;
    const compactInFlightPromise = new Promise<void>((resolve) => {
      compactStarted = resolve;
    });
    const h = makeAdapter({
      createChannel: (opts) => {
        const ch = baseChannel.attach(opts);
        const origRequest = ch.request.bind(ch);
        ch.request = (cmd, reqOpts) => {
          if (cmd.type === 'compact') {
            compactStarted();
            return new Promise((resolve) => {
              releaseCompact = resolve;
            });
          }
          return origRequest(cmd, reqOpts);
        };
        return ch;
      },
    }, baseChannel);

    await h.adapter.start();
    h.events.length = 0;
    const compactPromise = h.adapter.compact();
    await compactInFlightPromise;

    baseChannel.emit({ type: 'agent_settled', aborted: false });
    await Promise.resolve();
    expect(of(h.events, 'turn.ended')).toHaveLength(0);

    releaseCompact({
      type: 'response',
      command: 'compact',
      success: true,
      data: { tokensBefore: 40_000, estimatedTokensAfter: 4_000 },
    });
    await compactPromise;

    const ended = of(h.events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ stopReason: 'background', backgroundKind: 'compact' });
  });

  it('★ compact：contextUsed 取 estimatedTokensAfter，不把 summarization 的 usage.totalTokens 当上下文占用', async () => {
    // 真实 Pi 1.4 探针：estimatedTokensAfter 与 usage.totalTokens 是两个量。
    // 旧实现拿后者当 contextUsed（912/1824 这类错水位），压缩后 get_session_stats
    // 的 contextUsage.tokens 又是 null，refresh 不能自愈 —— 这里钉死回执字段。
    const channel = new FakePiChannel((cmd) => {
      if (cmd.type === 'compact') {
        return {
          success: true,
          data: {
            tokensBefore: 150_000,
            estimatedTokensAfter: 1_492,
            usage: { input: 900, output: 12, totalTokens: 912, cost: { total: 0.01 } },
          },
        };
      }
      if (cmd.type === 'get_session_stats') {
        return { success: true, data: { contextUsage: { tokens: null, contextWindow: 200_000 }, cost: 0.02 } };
      }
      return undefined;
    });
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.events.length = 0;
    await h.adapter.compact();
    const usage = of(h.events, 'usage.update');
    expect(usage.at(-1)?.used).toBe(1_492);
    expect(usage.at(-1)?.used).not.toBe(912);
    // 压缩调用自身用量仍入账（只进 turn usage，不混入上下文水位）。
    const ended = of(h.events, 'turn.ended');
    expect(ended[0]?.usage?.inputTokens).toBe(900);
  });

  it('★ compact：回执缺 estimatedTokensAfter 的旧版不得伪造水位（保留可靠读数）', async () => {
    let statsReads = 0;
    const channel = new FakePiChannel((cmd) => {
      if (cmd.type === 'compact') {
        return { success: true, data: { usage: { input: 900, output: 12, totalTokens: 912 } } };
      }
      if (cmd.type === 'get_session_stats') {
        statsReads += 1;
        return {
          success: true,
          data: { contextUsage: { tokens: statsReads === 1 ? 5_000 : null, contextWindow: 200_000 } },
        };
      }
      return undefined;
    });
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.events.length = 0;
    await h.adapter.compact();
    const usage = of(h.events, 'usage.update');
    expect(usage.at(-1)?.used).toBe(5_000);
    expect(usage.at(-1)?.used).not.toBe(912);
  });

  it('★ compact：小会话官方精确错误 → 中性 noop（不落红错卡、不冒认成功）', async () => {
    const channel = new FakePiChannel((cmd) =>
      cmd.type === 'compact' ? { success: false, error: PI_COMPACT_TOO_SMALL_OFFICIAL } : undefined,
    );
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.events.length = 0;
    await expect(h.adapter.compact()).rejects.toThrow(COMPACT_TOO_SMALL_ZH);
    expect(of(h.events, 'error')).toHaveLength(0);
    const ended = of(h.events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.stopReason).toBe('background');
    expect(ended[0]?.backgroundKind).toBe('compact');
  });

  it('★ compact：只认官方精确错误，带后缀的其它失败仍是显性错误', async () => {
    const channel = new FakePiChannel((cmd) =>
      cmd.type === 'compact'
        ? { success: false, error: `${PI_COMPACT_TOO_SMALL_OFFICIAL} (extra context)` }
        : undefined,
    );
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.events.length = 0;
    await expect(h.adapter.compact()).rejects.toThrow('extra context');
    const errors = of(h.events, 'error');
    expect(errors.some((e) => e.code === 'pi-compact-failed')).toBe(true);
  });

  it('command：引擎目录里的 /name args 经 prompt 由引擎展开', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    const done = h.adapter.command('review', 'HEAD~1');
    await waitFor(() => h.channel.last('prompt') !== undefined);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(h.channel.last('prompt')).toMatchObject({ type: 'prompt', message: '/review HEAD~1' });
  });

  it('promptSkill：目录里有该技能 → /skill:<name>；没有 → 读技能文件兜底', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    let done = h.adapter.promptSkill('deploy', '/work/.pi/skills/deploy/SKILL.md', 'prod');
    await waitFor(() => h.channel.last('prompt') !== undefined);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(h.channel.last('prompt')?.message).toBe('/skill:deploy prod');

    h.channel.sent.length = 0;
    done = h.adapter.promptSkill('missing', '/work/skills/missing/SKILL.md', '');
    await waitFor(() => h.channel.last('prompt') !== undefined);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(String(h.channel.last('prompt')?.message)).toContain('请读取技能文件 /work/skills/missing/SKILL.md');
  });

  it('非图片附件不丢：以路径清单并入 prompt 文本', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    const done = h.adapter.prompt('see file', ['/work/docs/report.pdf']);
    await Promise.resolve();
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    const message = String(h.channel.last('prompt')?.message);
    expect(message).toContain('see file');
    expect(message).toContain('/work/docs/report.pdf');
  });
});

describe('PiAdapter · 自检（断言能红）', () => {
  it('★ 把 agent_end 当回合终点会与真实序列不符（证明「不提前收尾」断言有区分力）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'agent_end', messages: [], willRetry: false });
    await Promise.resolve();
    // 错误实现（把 agent_end 当终点）会在这里产出 turn.ended；真实实现必须为空。
    expect(of(h.events, 'turn.ended')).not.toEqual([{ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }]);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
  });
});

describe('PiAdapter · 协议漂移留痕', () => {
  it('未知事件 / 无主响应都进 compatAudit 而不崩', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.emit({ type: 'brand_new_event', foo: 1 });
    h.channel.emit({ type: 'response', command: 'mystery', success: false, error: 'nope' });
    // 不抛即通过；具体审计内容由 compatAudit 单测覆盖。
    expect(of(h.events, 'session.status').at(-1)?.status).toBe('idle');
  });

  it('PI_TEST_MODELS 覆盖 max 映射与非 reasoning 模型（夹具自检）', () => {
    expect(PI_TEST_MODELS[0]?.thinkingLevelMap?.max).toBe('max');
    expect(PI_TEST_MODELS[2]?.reasoning).toBe(false);
  });
});

// ---------------------------------------------------------------- R1 回归

describe('PiAdapter · R1 回归（官方帧序）', () => {
  it('★ 自动重试成功：清掉历史错误，最终按 end_turn 收尾且不发 529 error', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    // 第一次尝试失败（529）：message_end stopReason=error + agent_end{willRetry}
    h.channel.emit({
      type: 'message_end',
      message: { ...assistantMessage({ text: '' }), stopReason: 'error', errorMessage: '529 overloaded', rawStopReason: 'error' },
    });
    h.channel.emit({ type: 'agent_end', messages: [], willRetry: true });
    h.channel.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: '529 overloaded' });
    // 重试成功：新的 assistant 响应覆盖历史错误。
    h.channel.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    h.channel.emit({ type: 'message_end', message: assistantMessage({ text: 'ok', usage: { input: 5, output: 1 } }) });
    h.channel.emit({ type: 'auto_retry_end', success: true, attempt: 2 });
    h.channel.emit({ type: 'agent_end', messages: [], willRetry: false });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')[0]?.stopReason).toBe('end_turn');
    expect(of(h.events, 'error')).toEqual([]);
    expect(of(h.events, 'turn.retry.recovered')).toHaveLength(1);
  });

  it('★ fork：switch_session 失败时如实跟随 clone（返回 null + 改锚点），绝不假装源已恢复', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const sourcePath = '/tmp/pi-sessions/-work/sess-1.jsonl';
    const clonePath = makeTempSessionFile('sess-clone.jsonl');
    let current = sourcePath;
    const original = h.channel.request.bind(h.channel);
    h.channel.request = (cmd, opts) => {
      if (cmd.type === 'get_state') {
        return Promise.resolve({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'x', sessionFile: current } });
      }
      if (cmd.type === 'clone') {
        current = clonePath;
        return Promise.resolve({ type: 'response', command: 'clone', success: true, data: { cancelled: false } });
      }
      if (cmd.type === 'switch_session') {
        return Promise.resolve({ type: 'response', command: 'switch_session', success: false, error: 'refused' });
      }
      return original(cmd, opts);
    };
    expect(await h.adapter.fork()).toBeNull();
    // 进程真的停在 clone 上：适配器锚点跟随现实（session.meta 同步）。
    expect(of(h.events, 'session.meta').at(-1)?.patch).toMatchObject({ engineSessionId: clonePath });
  });

  it('★ fork：clone 后拿不到新路径 → 切回源并核实（返回 null，锚点不变）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    const sourcePath = '/tmp/pi-sessions/-work/sess-1.jsonl';
    let current = sourcePath;
    let getStateCalls = 0;
    const original = h.channel.request.bind(h.channel);
    h.channel.request = (cmd, opts) => {
      if (cmd.type === 'get_state') {
        getStateCalls += 1;
        if (getStateCalls === 1) {
          // start() 的首次读数（此时 override 还没装，不会走到这里）
          return original(cmd, opts);
        }
        // clone 后第一次读失败（拿不到新路径），切回源后再读成功。
        if (getStateCalls === 2) return Promise.reject(new Error('state unavailable'));
        return Promise.resolve({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'x', sessionFile: current } });
      }
      if (cmd.type === 'clone') {
        current = '/tmp/pi-sessions/-work/sess-clone.jsonl';
        return Promise.resolve({ type: 'response', command: 'clone', success: true, data: { cancelled: false } });
      }
      if (cmd.type === 'switch_session') {
        current = String(cmd.sessionPath);
        return Promise.resolve({ type: 'response', command: 'switch_session', success: true, data: { cancelled: false } });
      }
      return original(cmd, opts);
    };
    expect(await h.adapter.fork()).toBeNull();
    expect(current).toBe(sourcePath);
  });

  it('★ 混合附件逐项注记：[pdf, gif] → gif 内联、pdf 出现在路径注记（不按数量切片）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    const done = h.adapter.prompt('see files', ['/work/report.pdf', '/work/sample.gif']);
    await Promise.resolve();
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    const sent = h.channel.last('prompt') as unknown as { message: string; images?: unknown[] };
    expect(sent.images).toHaveLength(1);
    expect(sent.message).toContain('/work/report.pdf');
    expect(sent.message).not.toContain('/work/sample.gif');
  });

  it('★ 看门狗：扩展 UI 出卡 pause，作答最后一张卡后 resume', async () => {
    const h = makeAdapter({ turnTimeoutMin: 30 });
    await h.adapter.start();
    const wd = (h.adapter as unknown as { turnWatchdog: { paused: boolean } }).turnWatchdog;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-a', method: 'select', title: 'Pick', options: ['A', 'B'] });
    expect(wd.paused).toBe(true);
    h.adapter.answerPermission('ui-a', 'A');
    expect(wd.paused).toBe(false);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('★ 看门狗：auto_retry_start 只暂停延迟窗，到点恢复（重试 attempt 仍有超时保护）', async () => {
    vi.useFakeTimers();
    try {
      const h = makeAdapter({ turnTimeoutMin: 30 });
      await h.adapter.start();
      const wd = (h.adapter as unknown as { turnWatchdog: { paused: boolean } }).turnWatchdog;
      const done = h.adapter.prompt('hi');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      h.channel.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: '529' });
      expect(wd.paused).toBe(true);
      vi.advanceTimersByTime(1300);
      expect(wd.paused).toBe(false);
      h.channel.emit({ type: 'agent_settled', aborted: false });
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 看门狗强杀：真正终止进程（closed/engine-exited）且旧代迟到帧被丢弃', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    (h.adapter as unknown as { onWatchdogKill: () => void }).onWatchdogKill();
    await done;
    await new Promise((r) => setTimeout(r, 0));
    expect(of(h.events, 'turn.ended')[0]?.stopReason).toBe('error');
    expect(of(h.events, 'session.status').at(-1)).toMatchObject({ status: 'closed', detail: 'engine-exited' });
    expect(h.channel.exited).toBe(true);
    // 旧进程的迟到正文不得写进任何回合。
    h.channel.emit({ type: 'message_update', usage: { input: 1, output: 1 }, assistantMessageEvent: { type: 'text_delta', delta: 'late' } });
    expect(of(h.events, 'text.delta')).toEqual([]);
  });

  it('★ setMode / setPlanMode：不支持的档显式失败，modes.update 只报真实值域', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    await expect(h.adapter.setMode('auto')).rejects.toThrow(/没有权限模式/);
    await expect(h.adapter.setMode('yolo')).rejects.toThrow(/没有权限模式/);
    await h.adapter.setMode('default');
    await expect(h.adapter.setPlanMode(true)).rejects.toThrow(/没有计划模式/);
    await h.adapter.setPlanMode(false);
    const modes = of(h.events, 'modes.update');
    expect(modes.length).toBeGreaterThan(0);
    expect(modes.at(-1)).toMatchObject({ current: 'default', available: ['default'], planMode: false });
  });

  it('★ set_thinking_level 被拒：保留 get_state 的权威档（不是硬编码 off）', async () => {
    const channel = new FakePiChannel((cmd) => (cmd.type === 'set_thinking_level' ? { success: false, error: 'unsupported level' } : undefined));
    // 引擎真实档 = high；请求显式 max → 下发被拒 → 本地必须仍是 high。
    channel.stateOverride = { thinkingLevel: 'high' };
    const h = makeAdapter({ effort: 'max' }, channel);
    await h.adapter.start();
    const notices = of(h.events, 'system.notice').filter((n) => n.text.includes('思考档未生效'));
    expect(notices).toHaveLength(1);
    // R2 审查：此前本地从 off 起跑，拒绝后谎报 off，测试还钉住了这个假值。
    expect(of(h.events, 'thinking.update').at(-1)?.current).toBe('high');
  });

  it('★ 摘要/压缩重试可见（契约 425）：第 n/m 次 + 原因，同一 attempt 去重', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    // 官方 `summarization_retry_scheduled` 只有 attempt/maxAttempts/delayMs/errorMessage。
    const scheduled = { type: 'summarization_retry_scheduled', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'terminated' };
    h.channel.emit(scheduled);
    h.channel.emit(scheduled); // 重复帧不刷屏
    h.channel.emit({ type: 'summarization_retry_attempt_start', source: 'compaction', reason: 'threshold' });
    const notices = of(h.events, 'system.notice').filter((n) => n.text.includes('摘要重试 1/3'));
    expect(notices).toHaveLength(1);
    // source 不在 scheduled 帧里 → 文案不得写「上下文压缩」（否则 branchSummary 被误标）。
    expect(notices[0]?.text).not.toContain('上下文压缩');
    expect(notices[0]?.text).toContain('terminated');
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('★ repairStream：权威全文不以已见为前缀时不拼接（abc + xyz123 ≠ abc123）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    h.channel.emit({ type: 'message_update', usage: { input: 1, output: 1 }, assistantMessageEvent: { type: 'text_delta', delta: 'abc' } });
    h.channel.emit({ type: 'message_update', usage: { input: 1, output: 2 }, assistantMessageEvent: { type: 'text_end', content: 'xyz123' } });
    expect(of(h.events, 'text.delta').map((e) => e.text)).toEqual(['abc']);
    // 可见降级：不承诺修正，但让用户知道正文对不上（一次/回合）。
    expect(of(h.events, 'system.notice').filter((n) => n.text.includes('正文与已显示内容不一致'))).toHaveLength(1);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('★ 工具进度正文不在数据层截断（契约 225）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    const big = 'x'.repeat(9_000);
    h.channel.emit({ type: 'tool_execution_start', toolCallId: 'c-big', toolName: 'bash', args: { command: 'cat big' } });
    h.channel.emit({ type: 'tool_execution_update', toolCallId: 'c-big', toolName: 'bash', args: {}, partialResult: { content: [{ type: 'text', text: big }] } });
    const progress = of(h.events, 'tool.upsert').filter((c) => c.toolCallId === 'c-big').at(-1);
    expect(progress?.content?.text).toHaveLength(9_000);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('★ 扩展 UI 原生形态：input.placeholder / editor.prefill 随提问卡下行', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-in', method: 'input', title: 'Name?', placeholder: 'type here' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-ed', method: 'editor', title: 'Edit', prefill: 'Line 1' });
    const reqs = of(h.events, 'permission.request');
    expect(reqs[0]).toMatchObject({ requestId: 'ui-in', placeholder: 'type here' });
    expect(reqs[1]).toMatchObject({ requestId: 'ui-ed', prefill: 'Line 1' });
    await h.adapter.dispose();
  });

  it('★ cancel 被引擎拒绝：如实报错并终止进程（不假装已停止）', async () => {
    const h = makeAdapter(
      {},
      new FakePiChannel((cmd) => (cmd.type === 'abort' ? { success: false, error: 'cannot abort' } : undefined)),
    );
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    await h.adapter.cancel();
    await done;
    expect(of(h.events, 'error').at(-1)?.code).toBe('pi-abort-rejected');
    expect(of(h.events, 'turn.ended')[0]?.stopReason).toBe('cancelled');
    expect(h.channel.exited).toBe(true);
  });
});

describe('PiAdapter · R2 fork 权威核实（回执不可信）', () => {
  it('★ clone 已应用但 get_state 持续失败且 switch 被拒 → terminate，后续 prompt 拒绝', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const original = h.channel.request.bind(h.channel);
    h.channel.request = (cmd, opts) => {
      if (cmd.type === 'get_state') return Promise.reject(new Error('state unavailable'));
      if (cmd.type === 'clone') return Promise.resolve({ type: 'response', command: 'clone', success: true, data: { cancelled: false } });
      if (cmd.type === 'switch_session') return Promise.resolve({ type: 'response', command: 'switch_session', success: false, error: 'refused' });
      return original(cmd, opts);
    };
    expect(await h.adapter.fork()).toBeNull();
    // 无法核实 → 终止旧适配器（不保留可能错误的锚点）。
    expect(h.channel.exited).toBe(true);
    expect(of(h.events, 'session.status').at(-1)).toMatchObject({ status: 'closed', detail: 'engine-exited' });
    await expect(h.adapter.prompt('after fork')).rejects.toThrow(/未启动|not running/);
  });

  it('★ 实际已切回 source、但 switch 回执 success:false → 锚点保持 source（不猜 clone）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const sourcePath = '/tmp/pi-sessions/-work/sess-1.jsonl';
    const clonePath = '/tmp/pi-sessions/-work/sess-clone.jsonl';
    let current = sourcePath;
    const original = h.channel.request.bind(h.channel);
    h.channel.request = (cmd, opts) => {
      if (cmd.type === 'get_state') {
        return Promise.resolve({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'x', sessionFile: current } });
      }
      if (cmd.type === 'clone') {
        current = clonePath;
        return Promise.resolve({ type: 'response', command: 'clone', success: true, data: { cancelled: false } });
      }
      if (cmd.type === 'switch_session') {
        // 官方 rpc-mode 在后续步骤失败时仍回 success:false —— 但会话其实已经切回。
        current = String(cmd.sessionPath);
        return Promise.resolve({ type: 'response', command: 'switch_session', success: false, error: 'late failure' });
      }
      return original(cmd, opts);
    };
    // 分支已建立（clonePath 有效）且源已恢复 → 返回分支路径；锚点仍是 source。
    expect(await h.adapter.fork()).toEqual({ engineSessionId: clonePath });
    // 权威读数 = source → 锚点不得被猜成 clone（不得发 engineSessionId=clone 的 meta）。
    expect(current).toBe(sourcePath);
    expect((h.adapter as unknown as { sessionFile?: string }).sessionFile).toBe(sourcePath);
    expect(of(h.events, 'session.meta').filter((m) => m.patch.engineSessionId === clonePath)).toEqual([]);
  });
});

describe('PiAdapter · R2 UI timeout 与看门狗原因归属', () => {
  it('★ 引擎 timeout：本地结算卡片并恢复看门狗；迟到作答不回喂、不重复 resolved', async () => {
    vi.useFakeTimers();
    try {
      const h = makeAdapter({ turnTimeoutMin: 30 });
      await h.adapter.start();
      h.events.length = 0;
      const wd = (h.adapter as unknown as { turnWatchdog: { paused: boolean } }).turnWatchdog;
      const done = h.adapter.prompt('hi');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      h.channel.emit({ type: 'extension_ui_request', id: 'ui-t', method: 'input', title: 'Name?', timeout: 50 });
      expect(of(h.events, 'permission.request')).toHaveLength(1);
      expect(wd.paused).toBe(true);
      vi.advanceTimersByTime(60);
      // 引擎按默认值继续：本地卡片结算 + 最后一个 UI 原因解除。
      expect(of(h.events, 'permission.resolved')).toHaveLength(1);
      expect(wd.paused).toBe(false);
      // 迟到的用户作答：不产生 resolved、不回喂引擎（请求已不存在）。
      h.adapter.answerPermission('ui-t', undefined, 'late');
      expect(h.channel.uiResponses).toHaveLength(0);
      expect(of(h.events, 'permission.resolved')).toHaveLength(1);
      h.channel.emit({ type: 'agent_settled', aborted: false });
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 同一 id 重发（扩展 upsert）：旧 timeout 不得把新卡结算掉', async () => {
    vi.useFakeTimers();
    try {
      const h = makeAdapter({ turnTimeoutMin: 30 });
      await h.adapter.start();
      h.events.length = 0;
      const done = h.adapter.prompt('hi');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      h.channel.emit({ type: 'extension_ui_request', id: 'ui-dup', method: 'input', title: 'Name?', timeout: 50 });
      // 扩展重发同一 id（新卡自带更长的 timeout）：旧计时器必须被撤销。
      h.channel.emit({ type: 'extension_ui_request', id: 'ui-dup', method: 'input', title: 'Name?', timeout: 10_000 });
      vi.advanceTimersByTime(60);
      expect(of(h.events, 'permission.resolved')).toHaveLength(0);
      h.adapter.answerPermission('ui-dup', undefined, 'kept');
      expect(h.channel.uiResponses.at(-1)).toEqual({ type: 'extension_ui_response', id: 'ui-dup', value: 'kept' });
      expect(of(h.events, 'permission.resolved')).toHaveLength(1);
      h.channel.emit({ type: 'agent_settled', aborted: false });
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 三原因重叠：UI + retry + compaction 任一存在都不提前 resume，最后结束才恢复', async () => {
    vi.useFakeTimers();
    try {
      const h = makeAdapter({ turnTimeoutMin: 30 });
      await h.adapter.start();
      const wd = (h.adapter as unknown as { turnWatchdog: { paused: boolean } }).turnWatchdog;
      const done = h.adapter.prompt('hi');
      await Promise.resolve();
      h.channel.emit({ type: 'agent_start' });
      h.channel.emit({ type: 'extension_ui_request', id: 'ui-m', method: 'confirm', title: 'OK?', message: 'x' });
      h.channel.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: '529' });
      h.channel.emit({ type: 'compaction_start', reason: 'threshold' });
      expect(wd.paused).toBe(true);
      // 作答 UI：retry + compaction 仍在 → 保持暂停。
      h.adapter.answerPermission('ui-m', 'confirm');
      expect(wd.paused).toBe(true);
      // 重试延迟窗结束：compaction 仍在 → 保持暂停。
      vi.advanceTimersByTime(1300);
      expect(wd.paused).toBe(true);
      // 压缩结束：最后一个原因结束 → 恢复。
      h.channel.emit({ type: 'compaction_end', reason: 'threshold', aborted: false });
      expect(wd.paused).toBe(false);
      h.channel.emit({ type: 'agent_settled', aborted: false });
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ auto_retry_end 在仍有 UI 卡时不得提前恢复看门狗', async () => {
    const h = makeAdapter({ turnTimeoutMin: 30 });
    await h.adapter.start();
    const wd = (h.adapter as unknown as { turnWatchdog: { paused: boolean } }).turnWatchdog;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-r', method: 'input', title: 'Name?' });
    h.channel.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 10_000, errorMessage: '529' });
    h.channel.emit({ type: 'auto_retry_end', success: true, attempt: 2 });
    expect(wd.paused).toBe(true);
    h.adapter.answerPermission('ui-r', undefined, 'done');
    expect(wd.paused).toBe(false);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });
});

describe('PiAdapter · R3 挂起 UI 的回合收尾结算', () => {
  it('★ cancel 时有挂起 UI：本地结算卡片并清暂停；下一回合作答后看门狗恢复', async () => {
    const h = makeAdapter({ turnTimeoutMin: 30 });
    await h.adapter.start();
    const wd = (h.adapter as unknown as { turnWatchdog: { paused: boolean } }).turnWatchdog;
    const pending = h.adapter as unknown as { pendingUi: Map<string, unknown> };
    let done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-c', method: 'confirm', title: 'OK?', message: 'x' });
    expect(wd.paused).toBe(true);
    await h.adapter.cancel();
    h.channel.emit({ type: 'agent_settled', aborted: true });
    await done;

    // 官方 abort 不发取消帧：本地必须结算卡片（否则幽灵 pending 永久停表）。
    expect(of(h.events, 'permission.resolved').filter((r) => r.requestId === 'ui-c')).toHaveLength(1);
    expect(pending.pendingUi.size).toBe(0);
    expect(wd.paused).toBe(false);

    // 下一回合：新卡作答后看门狗恢复（无幽灵 pending 阻挡）。
    h.events.length = 0;
    done = h.adapter.prompt('again');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-d', method: 'input', title: 'Name?' });
    expect(wd.paused).toBe(true);
    h.adapter.answerPermission('ui-d', undefined, 'x');
    expect(wd.paused).toBe(false);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('★ 回合自然结束但用户没答卡：卡片结算且看门狗不残留暂停', async () => {
    const h = makeAdapter({ turnTimeoutMin: 30 });
    await h.adapter.start();
    const wd = (h.adapter as unknown as { turnWatchdog: { paused: boolean } }).turnWatchdog;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-e', method: 'select', title: 'Pick', options: ['A'] });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(of(h.events, 'permission.resolved').filter((r) => r.requestId === 'ui-e')).toHaveLength(1);
    expect(wd.paused).toBe(false);
  });

  it('★ K6 单账：扩展 UI 提问登记进 pipeline.question，回合末由 K6 结清且只发一条 resolved', async () => {
    const h = makeAdapter({ turnTimeoutMin: 30 });
    await h.adapter.start();
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-k6', method: 'select', title: 'Pick', options: ['A', 'B'] });
    // 单账：卡片 pending 落在注入的 K6，而不是适配器私有的第二本账。
    expect(k6(h).getQuestion('ui-k6')?.status).toBe('pending');
    expect(k6(h).pendingCount()).toBe(1);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(k6(h).pendingCount()).toBe(0);
    expect(k6(h).getQuestion('ui-k6')?.status).toBe('settled');
    expect(of(h.events, 'permission.resolved').filter((r) => r.requestId === 'ui-k6')).toHaveLength(1);
  });

  it('★ K6 单账：已 settled 的 id 再重放不出卡、不切 awaiting', async () => {
    const h = makeAdapter({ turnTimeoutMin: 30 });
    await h.adapter.start();
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-replay', method: 'input', title: 'Name?' });
    h.adapter.answerPermission('ui-replay', undefined, 'answered');
    expect(k6(h).getQuestion('ui-replay')?.status).toBe('settled');
    const awaited = of(h.events, 'session.status').filter((s) => s.status === 'awaiting').length;

    // 服务端重放同一 id（扩展 bug / 恢复重放）：K6 保留原结论，绝不再出卡/复活。
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-replay', method: 'input', title: 'Name?' });
    expect(of(h.events, 'permission.request').filter((r) => r.requestId === 'ui-replay')).toHaveLength(1);
    expect(of(h.events, 'session.status').filter((s) => s.status === 'awaiting')).toHaveLength(awaited);
    expect(k6(h).getQuestion('ui-replay')?.status).toBe('settled');

    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('★ dispose 空闲挂卡：pipeline.dispose 全清 K6，本地作答通道不残留', async () => {
    const h = makeAdapter({ turnTimeoutMin: 30 });
    await h.adapter.start();
    h.events.length = 0;
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-idle', method: 'input', title: 'Name?', timeout: 10_000 });
    expect(k6(h).pendingCount()).toBe(1);

    await h.adapter.dispose();
    expect(k6(h).pendingCount()).toBe(0);
    expect(of(h.events, 'permission.resolved').filter((r) => r.requestId === 'ui-idle')).toHaveLength(1);
    const responseCount = h.channel.uiResponses.length;
    h.adapter.answerPermission('ui-idle', undefined, 'late');
    expect(h.channel.uiResponses).toHaveLength(responseCount);
    expect(h.channel.exited).toBe(true);
  });

  it('★ cancel：K6 与本地 pending 全清，只发一条 resolved', async () => {
    const h = makeAdapter({ turnTimeoutMin: 30 });
    await h.adapter.start();
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-cancel', method: 'confirm', title: 'OK?', message: 'x' });
    expect(k6(h).pendingCount()).toBe(1);
    await h.adapter.cancel();
    h.channel.emit({ type: 'agent_settled', aborted: true });
    await done;
    expect(k6(h).pendingCount()).toBe(0);
    expect(of(h.events, 'permission.resolved').filter((r) => r.requestId === 'ui-cancel')).toHaveLength(1);
  });
});

describe('PiAdapter · R3 P2 回归', () => {
  it('★ command 应用扫描项：按 path 读模板代入 $ARGUMENTS，附件不丢', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'pi-cmd-'));
    try {
      const path = join(dir, 'app-cmd.md');
      writeFileSync(path, '---\ndescription: app\n---\n请执行：$ARGUMENTS', 'utf8');
      const h = makeAdapter();
      await h.adapter.start();
      const done = h.adapter.command('app-cmd', 'hello world', ['/work/report.pdf'], path);
      await waitFor(() => h.channel.last('prompt') !== undefined);
      h.channel.emit({ type: 'agent_settled', aborted: false });
      await done;
      const sent = h.channel.last('prompt') as unknown as { message: string };
      expect(sent.message).toContain('请执行：hello world');
      expect(sent.message).toContain('/work/report.pdf');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 自动压缩（threshold）的 result.usage 入本回合账；manual 不双计', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({
      type: 'compaction_end',
      reason: 'threshold',
      result: { summary: 's', usage: { input: 20, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 22, cost: { total: 0.01 } } },
      aborted: false,
      willRetry: false,
    });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(of(h.events, 'turn.ended')[0]?.usage).toMatchObject({ inputTokens: 20, outputTokens: 2, apiCalls: 1 });
  });

  it('★ 自动压缩 contextUsed 取 estimatedTokensAfter，不是摘要调用 totalTokens', async () => {
    // 与上方 compact() 用例同一契约的事件流版本：自动压缩（compaction_end）同样
    // 不得把 summarization 调用的 usage.totalTokens（153）当上下文占用。
    // 用 FakePiChannel 的公开 responder 接口伪造 get_session_stats（tokens 为 null），
    // 不触碰适配器私有成员。
    const channel = new FakePiChannel((cmd) => {
      if (cmd.type === 'get_session_stats') {
        return {
          success: true,
          data: { contextUsage: { tokens: null, contextWindow: 120000 } },
        };
      }
      return undefined;
    });
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('list files');
    await Promise.resolve();

    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'turn_start' });
    h.channel.emit({
      type: 'compaction_end',
      reason: 'threshold',
      result: {
        summary: 'context compressed',
        usage: { input: 100, output: 3, cacheRead: 50, cacheWrite: 0, totalTokens: 153, cost: { total: 0.0153 } },
        estimatedTokensAfter: 1492,
      },
      aborted: false,
      willRetry: false,
    });

    h.channel.emit({ type: 'message_start', message: assistantMessage({}) });
    h.channel.emit({ type: 'message_end', message: assistantMessage({}) });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done.catch(() => undefined);

    // 压缩后水位取 estimatedTokensAfter=1492；不得回退成 totalTokens=153。
    const usage = of(h.events, 'usage.update');
    expect(usage.some((u) => u.used === 1492)).toBe(true);
    expect(usage.some((u) => u.used === 153)).toBe(false);
    // 压缩调用自身的用量仍入账（不混入上下文水位）。
    const turnEnded = of(h.events, 'turn.ended')[0];
    expect(turnEnded?.usage?.apiCalls).toBe(1);
    expect(turnEnded?.usage?.outputTokens).toBeGreaterThanOrEqual(3);
  });

  it('★ 自动压缩缺少 estimatedTokensAfter 时保留原水位不伪造', async () => {
    // 旧版本事件可能缺 estimatedTokensAfter：不得伪造水位，refresh 后保留
    // get_session_stats 的可靠读数（5000）。
    const channel = new FakePiChannel((cmd) => {
      if (cmd.type === 'get_session_stats') {
        return {
          success: true,
          data: { contextUsage: { tokens: 5000, contextWindow: 120000 } },
        };
      }
      return undefined;
    });
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.events.length = 0;

    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'turn_start' });
    const done = h.adapter.prompt('test');
    await Promise.resolve();
    h.channel.emit({
      type: 'compaction_end',
      reason: 'overflow',
      result: {
        summary: 'compressed',
        usage: { input: 50, output: 1, cacheRead: 10, cacheWrite: 0, totalTokens: 61, cost: { total: 0.0061 } },
        // 没有 estimatedTokensAfter 字段
      },
      aborted: false,
      willRetry: false,
    });

    h.channel.emit({ type: 'message_start', message: assistantMessage({}) });
    h.channel.emit({ type: 'message_end', message: assistantMessage({}) });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done.catch(() => undefined);

    // 字段缺失时不伪造：最终水位基于 refreshSessionStats 的 5000。
    const usageUpdates = of(h.events, 'usage.update');
    const lastContextUsed = usageUpdates.at(-1)?.used;
    expect(lastContextUsed).toBe(5000);
  });

  it('★ 压缩失败但 willRetry=true：可见提示而不是红错卡；最终失败才 error', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true, errorMessage: 'terminated' });
    expect(of(h.events, 'error')).toEqual([]);
    expect(of(h.events, 'system.notice').some((n) => n.text.includes('将自动重试'))).toBe(true);
    h.channel.emit({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, errorMessage: 'terminated' });
    expect(of(h.events, 'error')).toHaveLength(1);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('★ input/editor 不出合成「提交」选项（避免回喂字面量 submit）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-i', method: 'input', title: 'Name?' });
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-e', method: 'editor', title: 'Edit', prefill: 'x' });
    const reqs = of(h.events, 'permission.request');
    expect(reqs[0]?.options).toEqual([]);
    expect(reqs[1]?.options).toEqual([]);
    await h.adapter.dispose();
  });

  it('★ get_state.model 缺失：不把目录首项冒充为当前模型', async () => {
    const channel = new FakePiChannel();
    const original = channel.request.bind(channel);
    channel.request = (cmd, opts) => {
      if (cmd.type === 'get_state') {
        return Promise.resolve({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'x', sessionFile: '/tmp/x.jsonl' } });
      }
      return original(cmd, opts);
    };
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    expect(of(h.events, 'models.update').at(-1)?.current).toBe('');
  });
});

describe('PiAdapter · R3 P2 补充', () => {
  it('★ forkFrom 源缺失：不静默新建（resumeDowngraded + 可读错误）', async () => {
    const h = makeAdapter({ forkFromSessionPath: '/tmp/definitely-missing-src.jsonl' });
    await h.adapter.start();
    expect(of(h.events, 'session.meta').some((m) => m.patch.resumeDowngraded === true)).toBe(true);
    expect(of(h.events, 'error').some((e) => e.code === 'pi-fork-source-missing')).toBe(true);
    // 没有 --fork（源不存在）。
    expect(h.channel.transportOptions?.args ?? []).not.toContain('--fork');
  });

  it('★ 迟到 turn_end 的 toolResults 不再 emit 工具卡（回合已收尾）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    h.events.length = 0;
    h.channel.emit({ type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [{ toolCallId: 'late-1', toolName: 'bash', isError: false, content: [] }] });
    expect(of(h.events, 'tool.upsert')).toEqual([]);
  });
});

describe('PiAdapter · 目录权威交接', () => {
  const modelA = {
    id: 'shared',
    provider: 'anthropic',
    name: 'Faux A',
    reasoning: true,
    contextWindow: 100_000,
    thinkingLevelMap: { high: 'high' },
  };
  const modelB = {
    id: 'shared',
    provider: 'anthropic',
    name: 'Faux B',
    reasoning: true,
    contextWindow: 300_000,
    thinkingLevelMap: { high: 'high', max: 'max' },
  };
  const withModels =
    (model: typeof modelA) =>
    (cmd: { type: string }): { success: boolean; data?: unknown } | undefined =>
      cmd.type === 'get_available_models' ? { success: true, data: { models: [model] } } : undefined;

  it('★ 未跑探针：后启动的当前 CLI 接管无 identity 投影（窗口/档位读 B）', async () => {
    clearPiCatalog();
    const a = makeAdapter(
      { cliPath: '/opt/pi-a', resolveSpawn: (args) => ({ command: 'pi', args, entry: '/opt/pi-a' }) },
      new FakePiChannel(withModels(modelA)),
    );
    await a.adapter.start();
    expect(getPiCatalog()?.cliIdentity).toBe('/opt/pi-a');

    const b = makeAdapter(
      { cliPath: '/opt/pi-b', resolveSpawn: (args) => ({ command: 'pi', args, entry: '/opt/pi-b' }) },
      new FakePiChannel(withModels(modelB)),
    );
    await b.adapter.start();
    // 同步交接（不是等迟到 refreshModels）：无 identity 的权威路径 = 后启动的 B。
    expect(getPiCatalog()?.cliIdentity).toBe('/opt/pi-b');
    expect(piEffortsForModel('anthropic/shared')?.defaultEffort).toBe('max');
    expect(await resolveModelContextWindow('pi', 'anthropic/shared', {})).toBe(300_000);
    // 身份缓存共存：A 仍按 A 读取。
    expect(getPiCatalog('/opt/pi-a')?.models[0]?.contextWindow).toBe(100_000);
    clearPiCatalog();
  });

  it('★ 过滤 google-antigravity 旁路模型：不进入 Pi 目录缓存与可用列表', async () => {
    clearPiCatalog();
    const blockedModel = {
      id: 'gemini-4-argon',
      name: 'Gemini 4 Argon',
      provider: 'google-antigravity',
      contextWindow: 200_000,
      reasoning: true,
    };
    const { adapter } = makeAdapter(
      { cliPath: '/opt/pi-clean', resolveSpawn: (args) => ({ command: 'pi', args, entry: '/opt/pi-clean' }) },
      new FakePiChannel((cmd: { type: string }) =>
        cmd.type === 'get_available_models' ? { success: true, data: { models: [modelA, blockedModel] } } : undefined,
      ),
    );
    await adapter.start();
    const cachedSlugs = (getPiCatalog('/opt/pi-clean')?.models ?? []).map((m) => m.slug);
    expect(cachedSlugs).toEqual(['anthropic/shared']);
    await adapter.dispose();
    clearPiCatalog();
  });

  it('★ 探针已设权威后，旧 CLI 适配器启动不得把无 identity 投影拉回', async () => {
    clearPiCatalog();
    setPiCatalogAuthority('/opt/pi-b', 'probe');
    rememberPiCatalog([modelB], '/opt/pi-b');
    const a = makeAdapter(
      { cliPath: '/opt/pi-a', resolveSpawn: (args) => ({ command: 'pi', args, entry: '/opt/pi-a' }) },
      new FakePiChannel(withModels(modelA)),
    );
    await a.adapter.start();
    expect(getPiCatalog()?.cliIdentity).toBe('/opt/pi-b');
    expect(getPiCatalog()?.models[0]?.contextWindow).toBe(300_000);
    clearPiCatalog();
  });
});

describe('PiAdapter Phase 1B 协议健壮性与核收尾对齐', () => {
  it('★ shell non-zero exitCode even with isError=false 落 failed 终态卡', async () => {
    const { adapter, channel, events } = makeAdapter();
    await adapter.start();
    const promptPromise = adapter.prompt('run failing command');
    await waitFor(() => channel.sent.some((c) => c.type === 'prompt'));

    channel.emit({ type: 'agent_start' });
    channel.emit({
      type: 'tool_execution_start',
      toolCallId: 'sh-1',
      toolName: 'bash',
      args: { command: 'false' },
    });
    channel.emit({
      type: 'tool_execution_end',
      toolCallId: 'sh-1',
      toolName: 'bash',
      isError: false,
      result: { details: { exitCode: 1 }, content: [{ type: 'text', text: 'failed exit 1' }] },
    });
    channel.emit({ type: 'agent_settled' });
    await promptPromise;

    const terminal = of(events, 'tool.upsert').filter((e) => e.toolCallId === 'sh-1' && e.status === 'failed');
    expect(terminal).toHaveLength(1);
    await adapter.dispose();
  });

  it('★ 未知协议帧经 reportProtocolIssue 入 compatAudit 且不崩溃；dispose 后拦截迟到帧', async () => {
    const { adapter, channel, events } = makeAdapter();
    await adapter.start();
    const promptPromise = adapter.prompt('test');
    await waitFor(() => channel.sent.some((c) => c.type === 'prompt'));

    channel.emit({ type: 'pi_experimental_v99_event', extra: 42 });
    const auditSnap = compatAudit.snapshot();
    expect(auditSnap.engines.pi?.some((e) => e.detail === 'event:pi_experimental_v99_event')).toBe(true);

    channel.emit({ type: 'agent_settled' });
    await promptPromise;

    await adapter.dispose();
    const countAtDispose = events.length;
    // dispose 之后异步到达的任何迟到消息必须被内核阻断，不能发射幽灵事件
    channel.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'late zombie delta' },
    });
    expect(events).toHaveLength(countAtDispose);
  });

  it('★ auto_retry_start -> auto_retry_end(success=true) 恢复后按正常 end_turn 结算', async () => {
    const { adapter, channel, events } = makeAdapter();
    await adapter.start();
    const promptPromise = adapter.prompt('retry flow');
    await waitFor(() => channel.sent.some((c) => c.type === 'prompt'));

    channel.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 25, errorMessage: '429' });
    channel.emit({ type: 'auto_retry_end', attempt: 1, success: true });
    channel.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'recovered answer' } });
    channel.emit({ type: 'agent_settled' });
    await promptPromise;

    expect(of(events, 'turn.retry.scheduled')).toHaveLength(1);
    expect(of(events, 'turn.retry.recovered')).toHaveLength(1);
    expect(of(events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');
    await adapter.dispose();
  });

  it('★ setSteerBoundaryListener：只在回合内 turn_end / message_start(user) 通知，assistant message_end 不早触发', async () => {
    const { adapter, channel } = makeAdapter();
    let boundaries = 0;
    adapter.setSteerBoundaryListener(() => {
      boundaries += 1;
    });
    await adapter.start();
    const promptPromise = adapter.prompt('test');
    await waitFor(() => channel.sent.some((c) => c.type === 'prompt'));

    channel.emit({ type: 'message_start', message: { role: 'assistant' } });
    channel.emit({ type: 'message_end', message: { role: 'assistant' } });
    expect(boundaries).toBe(0);

    channel.emit({ type: 'turn_end', toolResults: [] });
    expect(boundaries).toBe(1);

    channel.emit({ type: 'message_start', message: { role: 'user' } });
    expect(boundaries).toBe(2);

    channel.emit({ type: 'agent_settled' });
    await promptPromise;
    await adapter.dispose();
  });
});

describe('PiAdapter 引导中遇主动停止（clear_queue 前置撤回）', () => {
  it('本回合 steer 过：cancel() 先发 clear_queue 再发 abort，并以 cancelled 收口', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.sent.length = 0;
    h.events.length = 0;

    const done = h.adapter.prompt('work');
    await waitFor(() => h.channel.sent.some((c) => c.type === 'prompt'));
    h.channel.emit({ type: 'agent_start' });

    await expect(h.adapter.steer('redirect', undefined, 'q-pi-1')).resolves.toBe(true);
    await h.adapter.cancel();
    h.channel.emit({ type: 'agent_settled', aborted: true });
    await done;

    const types = h.channel.types();
    const clearIdx = types.indexOf('clear_queue');
    const abortIdx = types.indexOf('abort');
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    expect(abortIdx).toBeGreaterThan(clearIdx);
    expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('cancelled');
    await h.adapter.dispose();
  });

  it('clear_queue 失败/拒绝时降级继续发 abort，不阻断停止', async () => {
    const channel = new FakePiChannel((cmd) =>
      cmd.type === 'clear_queue' ? { success: false, error: 'unsupported' } : undefined,
    );
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.channel.sent.length = 0;
    h.events.length = 0;

    const done = h.adapter.prompt('work');
    await waitFor(() => h.channel.sent.some((c) => c.type === 'prompt'));
    h.channel.emit({ type: 'agent_start' });
    await expect(h.adapter.steer('redirect', undefined, 'q-pi-2')).resolves.toBe(true);

    await h.adapter.cancel();
    h.channel.emit({ type: 'agent_settled', aborted: true });
    await done;

    expect(h.channel.types()).toContain('clear_queue');
    expect(h.channel.types()).toContain('abort');
    expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('cancelled');
    await h.adapter.dispose();
  });

  it('未 steer 过的回合：cancel() 零额外请求（不发 clear_queue），仅发 abort', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.sent.length = 0;

    const done = h.adapter.prompt('plain work');
    await waitFor(() => h.channel.sent.some((c) => c.type === 'prompt'));
    h.channel.emit({ type: 'agent_start' });

    await h.adapter.cancel();
    h.channel.emit({ type: 'agent_settled', aborted: true });
    await done;

    expect(h.channel.types()).not.toContain('clear_queue');
    expect(h.channel.types()).toContain('abort');
    await h.adapter.dispose();
  });

  it('cancel() 后 steer() 前置返回 false；steer RPC 在途遇 cancel() 回返后补清 clear_queue 并返回 false', async () => {
    let releaseSteer!: () => void;
    const channel = new FakePiChannel();
    const original = channel.request.bind(channel);
    channel.request = (cmd, opts) => {
      if (cmd.type === 'steer') {
        channel.sent.push(cmd);
        return new Promise((resolve) => {
          releaseSteer = () => resolve({ id: 's', type: 'response', command: 'steer', success: true });
        });
      }
      return original(cmd, opts);
    };
    const h = makeAdapter({}, channel);
    await h.adapter.start();
    h.channel.sent.length = 0;

    const done = h.adapter.prompt('work');
    await waitFor(() => h.channel.sent.some((c) => c.type === 'prompt'));
    h.channel.emit({ type: 'agent_start' });

    const inFlight = h.adapter.steer('mid', undefined, 'q-pi-mid');
    await waitFor(() => h.channel.sent.some((c) => c.type === 'steer'));
    const cancelDone = h.adapter.cancel();
    await waitFor(() => h.channel.sent.some((c) => c.type === 'abort'));
    const clearsBefore = h.channel.sent.filter((c) => c.type === 'clear_queue').length;

    releaseSteer();
    await expect(inFlight).resolves.toBe(false);
    await cancelDone;
    await waitFor(() => h.channel.sent.filter((c) => c.type === 'clear_queue').length > clearsBefore);
    await expect(h.adapter.steer('after stop', undefined, 'q-pi-after')).resolves.toBe(false);

    h.channel.emit({ type: 'agent_settled', aborted: true });
    await done;
    await h.adapter.dispose();
  });

  it('auto_retry_start 携带硬配额 429 时严格只发一次 abort_retry、不发 turn.retry.scheduled 且按 error 收口', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('quota-pi');
    await waitFor(() => h.channel.sent.some((c) => c.type === 'prompt'));
    h.channel.emit({ type: 'agent_start' });
    h.channel.emit({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056)',
    });
    await waitFor(() => h.channel.sent.some((c) => c.type === 'abort_retry'));
    // 同回合即便随后外部再调 cancelEngineRetry，也不得重复发第二条 abort_retry
    await h.adapter.cancelEngineRetry();

    expect(h.channel.sent.filter((c) => c.type === 'abort_retry')).toHaveLength(1);
    expect(of(h.events, 'turn.retry.scheduled')).toHaveLength(0);
    h.channel.emit({ type: 'agent_settled', aborted: true });
    await done;
    expect(of(h.events, 'turn.ended').at(-1)?.stopReason).toBe('error');
    expect(of(h.events, 'error').at(-1)?.transient).toBe(false);
    // P2-1: 回合 settled 之后迟到的同回合硬配额 auto_retry_start 不得再发第二次 abort_retry 或覆写错误
    h.channel.emit({
      type: 'auto_retry_start',
      attempt: 2,
      maxAttempts: 3,
      delayMs: 4000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056)',
    });
    await Promise.resolve();
    expect(h.channel.sent.filter((c) => c.type === 'abort_retry')).toHaveLength(1);
    expect(of(h.events, 'error')).toHaveLength(1);
    await h.adapter.dispose();
  });

  it('abort_retry 返回 success:false 或异常时不锁死去重：升级 abort；abort 也拒绝或仍继续重试时强停进程且仅发一次终态 error', async () => {
    // 1. abort_retry 被拒绝（success:false）且 abort 也失败 → 立刻以唯一 error 收口并终止进程
    const ch1 = new FakePiChannel((cmd) => {
      if (cmd.type === 'abort_retry') return { success: false, error: 'not retrying' };
      if (cmd.type === 'abort') return { success: false, error: 'abort denied' };
      return undefined;
    });
    const h1 = makeAdapter({}, ch1);
    await h1.adapter.start();
    h1.events.length = 0;
    const done1 = h1.adapter.prompt('quota-reject-both');
    await waitFor(() => ch1.sent.some((c) => c.type === 'prompt'));
    ch1.emit({ type: 'agent_start' });
    ch1.emit({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await done1;
    await waitFor(() => ch1.exited);
    expect(ch1.sent.filter((c) => c.type === 'abort_retry')).toHaveLength(1);
    expect(ch1.sent.filter((c) => c.type === 'abort')).toHaveLength(1);
    expect(of(h1.events, 'error')).toHaveLength(1);
    expect(of(h1.events, 'error')[0]).toMatchObject({ transient: false });
    expect(of(h1.events, 'turn.ended')).toHaveLength(1);
    expect(of(h1.events, 'turn.ended')[0]?.stopReason).toBe('error');

    // 2. abort_retry 被拒绝、abort 成功，但引擎随后又发第二帧硬配额 auto_retry_start → 强停进程且仅一次终态 error
    const ch2 = new FakePiChannel((cmd) => {
      if (cmd.type === 'abort_retry') return { success: false, error: 'busy' };
      if (cmd.type === 'abort') return { success: true };
      return undefined;
    });
    const h2 = makeAdapter({}, ch2);
    await h2.adapter.start();
    h2.events.length = 0;
    const done2 = h2.adapter.prompt('quota-second-frame');
    await waitFor(() => ch2.sent.some((c) => c.type === 'prompt'));
    ch2.emit({ type: 'agent_start' });
    ch2.emit({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await waitFor(() => ch2.sent.filter((c) => c.type === 'abort').length === 1);
    await Promise.resolve();
    expect(ch2.exited).toBe(false);
    // 引擎未停并再次发第二帧硬配额重试 → 不得被去重吞掉，直接强停进程
    ch2.emit({
      type: 'auto_retry_start',
      attempt: 2,
      maxAttempts: 3,
      delayMs: 4000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await done2;
    await waitFor(() => ch2.exited);
    expect(of(h2.events, 'error')).toHaveLength(1);
    expect(of(h2.events, 'turn.ended')).toHaveLength(1);
    expect(of(h2.events, 'turn.ended')[0]?.stopReason).toBe('error');

    // 3. cancelEngineRetry 遇到 abort_retry{success:false} 必须拒绝上抛，且允许后续再次调用
    let attemptCount = 0;
    const ch3 = new FakePiChannel((cmd) => {
      if (cmd.type === 'abort_retry') {
        attemptCount += 1;
        return attemptCount === 1 ? { success: false, error: 'try later' } : { success: true };
      }
      return undefined;
    });
    const h3 = makeAdapter({}, ch3);
    await h3.adapter.start();
    const done3 = h3.adapter.prompt('cancel-retry-fail');
    await waitFor(() => ch3.sent.some((c) => c.type === 'prompt'));
    ch3.emit({ type: 'agent_start' });
    await expect(h3.adapter.cancelEngineRetry()).rejects.toThrow(/abort_retry rejected/);
    await expect(h3.adapter.cancelEngineRetry()).resolves.toBeUndefined();
    expect(ch3.sent.filter((c) => c.type === 'abort_retry')).toHaveLength(2);
    ch3.emit({ type: 'agent_settled', aborted: true });
    await done3;
    await h3.adapter.dispose();

    // 4. P0-2: 首次 abort_retry 返回 success:true，但引擎随后发 attempt=2 硬配额 → 作废确认并升级 abort；若仍发 attempt=3 → 强停进程且单错
    const ch4 = new FakePiChannel();
    const h4 = makeAdapter({}, ch4);
    await h4.adapter.start();
    h4.events.length = 0;
    const done4 = h4.adapter.prompt('quota-progressed-after-ok');
    await waitFor(() => ch4.sent.some((c) => c.type === 'prompt'));
    ch4.emit({ type: 'agent_start' });
    ch4.emit({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 2000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await waitFor(() => ch4.sent.filter((c) => c.type === 'abort_retry').length === 1);
    await Promise.resolve();
    // 引擎无视 abort_retry{success:true} 继续推进到 attempt=2 → 必须升级到 abort
    ch4.emit({
      type: 'auto_retry_start',
      attempt: 2,
      maxAttempts: 5,
      delayMs: 4000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await waitFor(() => ch4.sent.filter((c) => c.type === 'abort').length === 1);
    await Promise.resolve();
    // 若仍继续推进到 attempt=3 → 强停进程且仅一次终态 error
    ch4.emit({
      type: 'auto_retry_start',
      attempt: 3,
      maxAttempts: 5,
      delayMs: 8000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await done4;
    await waitFor(() => ch4.exited);
    expect(of(h4.events, 'error')).toHaveLength(1);
    expect(of(h4.events, 'turn.ended')).toHaveLength(1);
    expect(of(h4.events, 'turn.ended')[0]?.stopReason).toBe('error');

    // 5. P1-1: 旧回合 1 的升级 abort 延迟失败时若已进入新回合 2，绝不误杀新回合进程
    const ch5 = new FakePiChannel((cmd) => {
      if (cmd.type === 'abort_retry') return { success: false, error: 'not retrying' };
      return undefined;
    });
    let resolveStaleAbort!: (frame: { type: 'response'; command: string; success: boolean; error?: string }) => void;
    const origReq5 = ch5.request.bind(ch5);
    ch5.request = (cmd, opts) => {
      if (cmd.type === 'abort') {
        ch5.sent.push(cmd);
        return new Promise((r) => {
          resolveStaleAbort = r;
        });
      }
      return origReq5(cmd, opts);
    };
    const h5 = makeAdapter({}, ch5);
    await h5.adapter.start();
    const t1 = h5.adapter.prompt('stale-t1');
    await waitFor(() => ch5.sent.some((c) => c.type === 'prompt'));
    ch5.emit({ type: 'agent_start' });
    ch5.emit({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await waitFor(() => ch5.sent.filter((c) => c.type === 'abort').length === 1);
    // 旧回合 1 正常收尾，随后开始新回合 2
    ch5.emit({ type: 'agent_settled', aborted: true });
    await t1;
    const t2 = h5.adapter.prompt('fresh-t2');
    await waitFor(() => ch5.sent.filter((c) => c.type === 'prompt').length === 2);
    ch5.emit({ type: 'agent_start' });
    // 旧回合 1 的 abort 迟到返回失败 → 不得 terminate() 杀掉新回合 2
    resolveStaleAbort({ type: 'response', command: 'abort', success: false, error: 'stale abort failed' });
    await new Promise((r) => setTimeout(r, 15));
    expect(ch5.exited).toBe(false);
    ch5.emit({ type: 'agent_settled', aborted: false });
    await t2;
    expect(of(h5.events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');
    await h5.adapter.dispose();
  });
});
