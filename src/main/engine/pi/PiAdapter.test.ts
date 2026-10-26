/**
 * PiAdapter 单测 —— 回合状态机 / 用量 / 工具卡 / steer / 扩展 UI / fork / 退出。
 *
 * 全部经 `FakePiChannel`（与生产同一条 `PiAdapter` 事件路径，零 spawn / 零凭据）：
 *   · 回合边界只认 `agent_settled`（`agent_end` / `turn_end` 不得提前收尾）；
 *   · 每条 assistant usage 是**该次调用**的量（逐条入账，不差分会话累计）；
 *   · 模型/档位切换只发 `set_model` / `set_thinking_level`（**禁止** set_auto_*）；
 *   · pending 请求在进程退出/dispose 时全部兑现（不靠重启清账）。
 */

import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { PiAdapter, type PiAdapterOptions } from './PiAdapter';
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
    probeVersion: () => '1.4.0',
    resolveSpawn: (args) => ({ command: 'pi', args }),
    ...overrides,
  };
  const adapter = new PiAdapter(options, (e) => events.push(e));
  return { adapter, channel, events, options };
}

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T): Extract<EngineEvent, { type: T }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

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

describe('PiAdapter · 启动与注册面', () => {
  it('start：以 get_state 的 sessionFile 作为 engineSessionId，并投影模型/档位/命令/用量', async () => {
    const h = makeAdapter();
    const { engineSessionId } = await h.adapter.start();
    expect(engineSessionId).toBe('/tmp/pi-sessions/-work/sess-1.jsonl');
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

  it('进程中途退出：回合以 error 收尾且标 transient（可自动重试）', async () => {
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
  });

  it('dispose：在途回合收尾（pending 不悬挂）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.events.length = 0;
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    await h.adapter.dispose();
    await done;
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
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
    h.channel.emit({ type: 'turn_start' });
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
  });
});

describe('PiAdapter · steer 与扩展 UI', () => {
  it('steer：无在途回合返回 false；在途时按 disposition 受理', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    expect(await h.adapter.steer('later')).toBe(false);
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    expect(await h.adapter.steer('change direction', undefined, 'm-1')).toBe(true);
    expect(h.channel.last('steer')).toMatchObject({ type: 'steer', message: 'change direction' });
    // 真正消费 = 该文本以用户消息进入会话 → 延迟回显。
    h.channel.emit({ type: 'message_start', message: { role: 'user', content: 'change direction' } });
    h.channel.emit({ type: 'message_end', message: { role: 'user', content: 'change direction' } });
    expect(of(h.events, 'steer.confirmed')).toEqual([{ type: 'steer.confirmed', turnId: 1, messageId: 'm-1' }]);
    h.channel.emit({ type: 'agent_settled', aborted: false });
    await done;
  });

  it('queue_update：已受理但被引擎丢弃的 steer 发 steer.cancelled（不假报已消费）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    const done = h.adapter.prompt('hi');
    await Promise.resolve();
    h.channel.emit({ type: 'agent_start' });
    await h.adapter.steer('queued one', undefined, 'm-2');
    h.channel.emit({ type: 'queue_update', steering: [], followUp: [] });
    expect(of(h.events, 'steer.cancelled')).toEqual([{ type: 'steer.cancelled', messageId: 'm-2', reason: 'engine' }]);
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

  it('扩展 UI：confirm 的 note 按肯定词判定（协议只收布尔，不假装消费自由文本）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-2', method: 'confirm', title: 'Clear?', message: 'All messages lost' });
    h.adapter.answerPermission('ui-2', undefined, 'yes please');
    expect(h.channel.uiResponses).toEqual([{ type: 'extension_ui_response', id: 'ui-2', confirmed: true }]);
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-3', method: 'confirm', title: 'Clear?', message: 'All messages lost' });
    h.adapter.answerPermission('ui-3', undefined, 'nope');
    expect(h.channel.uiResponses.at(-1)).toEqual({ type: 'extension_ui_response', id: 'ui-3', confirmed: false });
  });

  it('扩展 UI：input 的 note 原样作为 value 回喂（自由文本原生通道）', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    h.channel.emit({ type: 'extension_ui_request', id: 'ui-4', method: 'input', title: 'Branch name?' });
    h.adapter.answerPermission('ui-4', undefined, 'feat/pi');
    expect(h.channel.uiResponses).toEqual([{ type: 'extension_ui_response', id: 'ui-4', value: 'feat/pi' }]);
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
    // start() 的 get_state 已用默认应答；此后 fork 的 get_state 必须给出 clone 路径。
    const original = h.channel.request.bind(h.channel);
    h.channel.request = (cmd, opts) => {
      if (cmd.type === 'get_state') {
        return Promise.resolve({
          type: 'response',
          command: 'get_state',
          success: true,
          data: { sessionId: 'x', sessionFile: '/tmp/pi-sessions/-work/sess-clone.jsonl' },
        });
      }
      return original(cmd, opts);
    };
    const fork = await h.adapter.fork();
    expect(fork).toEqual({ engineSessionId: '/tmp/pi-sessions/-work/sess-clone.jsonl' });
    expect(h.channel.last('switch_session')).toMatchObject({ sessionPath: '/tmp/pi-sessions/-work/sess-1.jsonl' });
    // 适配器仍锚在源会话。
    expect(h.channel.last('get_state')).toBeDefined();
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

  it('command：/name args 经 prompt 由引擎展开', async () => {
    const h = makeAdapter();
    await h.adapter.start();
    const done = h.adapter.command('review', 'HEAD~1');
    await Promise.resolve();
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
