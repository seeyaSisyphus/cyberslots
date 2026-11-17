/**
 * DshAdapter 实时文本台账单测 —— 0.1.3 起正文/思考走进程内 assistant-stream
 * 帧，step 级 assistant/message 只作丢档兜底：
 *  - 实时增量直通 text.delta/thinking.delta，settlement 不重复补发；
 *  - 断线基线按 attempt 与前缀比对只补缺口（换 attempt = 整段补发）；
 *  - 全程没收到实时帧的 step，settlement 补发全文一次；
 *  - usage 实时帧优先，settlement 只在没报过时兜底（不重复计费）。
 * 直灌归一化事件驱动（回合经 turnStart 合成包络打开），不起进程、不打桩。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { DshNormalizedEvent } from './protocol';
import type { EngineEvent, PermissionMode } from '@shared/types';
import { DshAdapter } from './DshAdapter';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
interface Harness {
  adapter: DshAdapter;
  events: EngineEvent[];
  feed: (evt: DshNormalizedEvent) => void;
}

const adapters: DshAdapter[] = [];

function makeAdapter(): Harness {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new FakeDshHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    adapter,
    events,
    feed: (evt) => seam.onEvent(evt),
  };
}

/** 打开一个在途回合（引擎自发包络）。 */
function openTurn(h: Harness): void {
  h.feed({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
}

/** 本端累计显示的正文/思考（按 emit 顺序拼接）。 */
function shown(h: Harness, kind: 'text.delta' | 'thinking.delta'): string {
  return h.events
    .filter((e) => e.type === kind)
    .map((e) => (e as { text?: string }).text ?? '')
    .join('');
}

const textDelta = (text: string, attemptId?: string): DshNormalizedEvent => ({ kind: 'textDelta', sessionId: 'ses1', text, attemptId });
const thinkingDelta = (text: string, attemptId?: string): DshNormalizedEvent => ({ kind: 'thinkingDelta', sessionId: 'ses1', text, attemptId });
const baseline = (text: string, thinking: string, attemptId?: string): DshNormalizedEvent => ({ kind: 'assistantBaseline', sessionId: 'ses1', text, thinking, attemptId });
const settled = (text: string, thinking = ''): DshNormalizedEvent => ({
  kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, text, thinking,
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
});

describe('DshAdapter 实时文本台账', () => {
  it('实时增量直通，settlement 不重复补发', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('Hel', 'a1'));
    h.feed(textDelta('lo', 'a1'));
    h.feed(thinkingDelta('think', 'a1'));
    h.feed(settled('Hello', 'think'));
    expect(shown(h, 'text.delta')).toBe('Hello');
    expect(shown(h, 'thinking.delta')).toBe('think');
  });

  it('断线基线只补缺口（同 attempt 前缀比对）', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('Hel', 'a1'));
    h.feed(baseline('Hello world', '', 'a1'));
    expect(shown(h, 'text.delta')).toBe('Hello world');
  });

  it('断线期新开的 attempt：基线整段补发', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('old ', 'a0'));
    h.feed(baseline('new answer', '', 'a1'));
    expect(shown(h, 'text.delta')).toBe('old new answer');
  });

  it('重连补档：settlement 先于清账基线处理，不重复补发已显示文本', () => {
    const h = makeAdapter();
    // 首次快照 = 建立 seq 台账（首订阅不回放历史）。
    h.feed({ kind: 'followSnapshot', sessionId: 'ses1', cursor: 3, events: [] });
    openTurn(h);
    h.feed(textDelta('Hello', 'a1'));
    // 断线重连快照：records 补档（settlement）在前，无活跃 attempt 的基线在后清账。
    h.feed({
      kind: 'followSnapshot',
      sessionId: 'ses1',
      cursor: 9,
      events: [
        { kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, text: 'Hello', thinking: '', seq: 9 },
        { kind: 'assistantBaseline', sessionId: 'ses1', text: '', thinking: '' },
      ],
    });
    expect(shown(h, 'text.delta')).toBe('Hello');
  });

  it('全程无实时帧的 step：settlement 补发全文一次', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(settled('answer'));
    h.feed({ kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 2, text: 'again', thinking: '' });
    expect(shown(h, 'text.delta')).toBe('answeragain');
    expect(h.events.filter((e) => e.type === 'text.delta')).toHaveLength(2);
  });

  it('新回合清账：服务端重启后 attemptId 重号也不沿用旧账', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed(textDelta('Hello', 'a1'));
    expect(shown(h, 'text.delta')).toBe('Hello');
    // 回合收尾后再开新回合（服务端 attempt 计数从 1 重来）：台账随之清空。
    h.feed({ kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'completed' });
    h.feed({ kind: 'turnStart', sessionId: 'ses1', turn: 2 });
    h.feed(baseline('Fresh answer', '', 'a1'));
    expect(shown(h, 'text.delta')).toBe('HelloFresh answer');
  });
  it('usage 实时优先：settlement 的 usage 只在没报过时兜底', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'usage', sessionId: 'ses1', usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 } });
    expect(h.adapter.snapshotInFlightUsage()).toMatchObject({ apiCalls: 1, inputTokens: 10, outputTokens: 2 });
    // 同一 step 的 settlement 复述计量：不重复入账。
    h.feed({
      kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 1, text: '', thinking: '',
      usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    });
    expect(h.adapter.snapshotInFlightUsage()).toMatchObject({ apiCalls: 1 });
    // 下一 step 实时帧丢档：settlement 兜底入账。
    h.feed({
      kind: 'assistantSettled', sessionId: 'ses1', turn: 1, step: 2, text: '', thinking: '',
      usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    });
    expect(h.adapter.snapshotInFlightUsage()).toMatchObject({ apiCalls: 2, inputTokens: 15, outputTokens: 3 });
  });
});
// ------------------------------------------------------- 命令卡标题展示清洗

describe('DshAdapter 命令卡标题（展示清洗）', () => {
  it('引擎把整条命令行当工具名时，卡标题剥掉 shell 包装', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({
      kind: 'toolCall',
      sessionId: 'ses1',
      callId: 'c1',
      name: 'powershell -NoProfile -Command "Get-Process -Id 7188 | Select-Object Id,ProcessName"',
      argumentsText: '{}',
    });
    const card = h.events.find((e) => e.type === 'tool.upsert');
    expect(card?.title).toBe('Get-Process -Id 7188 | Select-Object Id,ProcessName');
  });

  it('非命令形态的工具名原样保留（如程序名 pwsh / Read）', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c2', name: 'pwsh', argumentsText: '{}' });
    expect(h.events.find((e) => e.type === 'tool.upsert')?.title).toBe('pwsh');
  });
});

describe('DshAdapter 命令卡标题（引擎执行包装解包）', () => {
  it('工具名只是解释器名 → 从 Invoke-Expression 包装里取真正的命令当标签', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({
      kind: 'toolCall',
      sessionId: 'ses1',
      callId: 'c-pwsh',
      name: 'pwsh',
      // 逐字取自本机 store 的真实参数文本（引号带反斜杠转义）。
      argumentsText: `'; $LASTEXITCODE = $null; $__s = 1; try { Invoke-Expression \\"Get-ChildItem -Force | Select-Object Mode,Name\\"; $__ok = $? } finally {}`,
    });
    const card = h.events.find((e) => e.type === 'tool.upsert') as { title?: string; content?: { command?: string } } | undefined;
    expect(card?.title).toBe('Get-ChildItem -Force | Select-Object Mode,Name');
    expect(card?.content?.command).toContain('Invoke-Expression'); // 原始参数全文可查
  });

  it('非命令名带参数 → 走 content.text（command 契约只属 execute 卡），且从 JSON 参数提取展示目标 title', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-read', name: 'Read', argumentsText: '{"path":"a.ts"}' });
    const card = h.events.find((e) => e.type === 'tool.upsert') as { title?: string; content?: { text?: string; command?: string } } | undefined;
    expect(card?.title).toBe('a.ts');
    expect(card?.content?.text).toBe('{"path":"a.ts"}');
    expect(card?.content?.command).toBeUndefined(); // 非 execute 不产 command
  });

  it('glob / grep / bash 的 JSON 参数提取 pattern 或 command 作为卡标题，不再退化为裸工具名', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-glob', name: 'glob', argumentsText: '{"pattern":"src/**/*.ts"}' });
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-bash', name: 'bash', argumentsText: '{"command":"git status -s"}' });
    const cards = h.events.filter((e) => e.type === 'tool.upsert') as Array<{ toolCallId?: string; title?: string }>;
    expect(cards.find((c) => c.toolCallId === 'c-glob')?.title).toBe('src/**/*.ts');
    expect(cards.find((c) => c.toolCallId === 'c-bash')?.title).toBe('git status -s');
  });

  it('超长参数按 20KB 剪断（command 与 text 同口径）', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-long', name: 'pwsh', argumentsText: 'x'.repeat(25_000) });
    const card = h.events.find((e) => e.type === 'tool.upsert') as { content?: { command?: string } } | undefined;
    expect(card?.content?.command?.length).toBe(20_000);
  });

  it('工具名已是整条命令行 / 无包装 → 标签照旧（不臆测）', () => {
    const h = makeAdapter();
    openTurn(h);
    h.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-cmd', name: 'git status -s', argumentsText: '' });
    expect((h.events.find((e) => e.type === 'tool.upsert') as { title?: string }).title).toBe('git status -s');

    const h2 = makeAdapter();
    openTurn(h2);
    h2.feed({ kind: 'toolCall', sessionId: 'ses1', callId: 'c-bare', name: 'pwsh', argumentsText: 'echo hi' });
    expect((h2.events.find((e) => e.type === 'tool.upsert') as { title?: string }).title).toBe('pwsh');
  });
});
