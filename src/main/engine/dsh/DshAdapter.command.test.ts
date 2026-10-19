/**
 * DshAdapter 命令注册表回归（U1）—— 真实链路：`commands/list` / `commands/execute`
 * 的 wire 信封经 `dshRpc` 走通，适配器层断言「菜单可见 + 可执行 + 失效重拉」。
 *
 * 为什么必须有这个文件：dsh 的斜杠命令既没有「引擎自解析 prompt 文本」的兜底（0.1.2
 * 起宿主 prompt 通道不再拦截斜杠），本地也没有 prompts/commands 扫描根 —— 唯一的
 * 命令真源就是引擎注册表。下列任一处漏接都会让**插件命令整体不可达**且不报错：
 *   ① 会话就绪后不拉 `commands/list` → 菜单里没有任何引擎命令；
 *   ② `commands/change` 被当静默帧 → 插件运行期注册的命令永久不出现；
 *   ③ 发送侧不派发 `commands/execute` → 命令被当普通文本发给模型（假成功）。
 *
 * fetch 全程打桩（dshRpc 的 wire 面 = {type:'server-response'} 信封），不起进程。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// compatAudit / logger 顶层 import electron 的 `app`（审计与日志的落盘根）。本文件不验落盘，
// 给个指向临时目录的最小桩即可（对照 src/main/slash/slashService.route.test.ts:24）。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

beforeAll(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'dsh-cmd-audit-'));
});
afterAll(() => {
  if (state.dir) rmSync(state.dir, { recursive: true, force: true });
});

import type { EngineEvent, PermissionMode, SlashCommandInfo } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import type { DshServerHost } from './DshServerHost';
import type { DshNormalizedEvent } from './protocol';
import { compatAudit } from '../compatAudit';

/** 一次被观测到的 RPC（method + commands/execute 的命令行/附件）。 */
interface Call {
  method: string;
  line?: string;
  attachments?: unknown;
}

/** commands/list 的下一份应答（队列式：start 与每次重拉各取一份）。 */
interface ListResponse {
  payload: unknown;
  delayMs?: number;
  fail?: 'http' | 'throw';
}

function okResponse(req: { rpcId: string }, value: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }), { status: 200 });
}

function stubFetch(listResponses: ListResponse[]): { calls: Call[]; listCalls: () => number } {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body)) as {
      rpcId: string;
      method: string;
      payload: { args: Record<string, unknown> };
    };
    calls.push({
      method: req.method,
      line: typeof req.payload.args.line === 'string' ? req.payload.args.line : undefined,
      attachments: req.payload.args.submittedAttachments,
    });
    switch (req.method) {
      // 新会话启动：存在性探针明确返回「不存在」，随后才允许 create。
      case 'session/projections':
        return okResponse(req, null);
      case 'session/create': {
        const r = req.payload.args.request as { sessionId: string };
        return okResponse(req, { sessionId: r.sessionId, agentPreset: 'standard' });
      }
      case 'session/modelCatalog':
        return okResponse(req, { groups: [] });
      case 'agentPresets/list':
        return okResponse(req, { presets: [{ id: 'standard' }] });
      // U3 起 `start()` 还会读一次已配置组合包的加载状态（`pluginManager/listBundles`）。
      // 本文件只考命令面，这里给「无失败」的真实形状（空数组）—— 否则默认 `{}` 会让
      // 插件健康检查落一条 `pluginManager/listBundles:value` 的 parse-error，
      // 污染下面「畸形载荷只记 commands/list:value」这类精确断言。
      case 'pluginManager/listBundles':
        return okResponse(req, []);
      case 'commands/execute':
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      case 'commands/list': {
        const next = listResponses.shift();
        if (!next) return okResponse(req, []);
        if (next.delayMs) await new Promise((r) => setTimeout(r, next.delayMs));
        if (next.fail === 'http') return new Response('boom', { status: 500 });
        if (next.fail === 'throw') throw new Error('network down');
        return okResponse(req, next.payload);
      }
      default:
        return okResponse(req, {});
    }
  });
  return { calls, listCalls: () => calls.filter((c) => c.method === 'commands/list').length };
}

interface Harness {
  adapter: DshAdapter;
  events: EngineEvent[];
  /** 触发一次宿主级 commands/change 广播（= 宿主的真实投递路径）。 */
  emitCommandsChange: () => void;
  changesSubscribed: () => boolean;
  /** 让宿主 `conn()` 开始抛错（模拟宿主进程换代竞态；U1T-2 用）。 */
  breakConn: () => void;
}

function makeAdapter(): Harness {
  const commandsChanged = new Set<() => void>();
  const events: EngineEvent[] = [];
  let connThrows = false;
  const host = {
    ensure: async () => undefined,
    gen: 1,
    stop: () => undefined,
    conn: () => {
      if (connThrows) throw new Error('host swapping generations');
      return { origin: 'http://dsh.test', cookie: 'c' };
    },
    onExit: () => () => undefined,
    onCatalogSignal: () => () => undefined,
    onCommandsChanged: (fn: () => void) => {
      commandsChanged.add(fn);
      return () => commandsChanged.delete(fn);
    },
    // U3 起 `startInner` 会订阅插件配置变更信号（同样是「先订阅后复读」）；本文件只考命令面，
    // 桩按「无插件变更」给一个可退订的空订阅即可 —— 缺了它 `start()` 会 TypeError，
    // 本文件全部场景（含 nativeSlashCommand / commandCatalog 的锚点）都跑不起来。
    onPluginsChanged: () => () => undefined,
    subscribeSession: () => () => undefined,
    subscribeSubagent: () => () => undefined,
  } as unknown as DshServerHost;
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    host,
    (e) => events.push(e),
  );
  return {
    adapter,
    events,
    emitCommandsChange: () => {
      for (const fn of [...commandsChanged]) fn();
    },
    changesSubscribed: () => commandsChanged.size > 0,
    breakConn: () => {
      connThrows = true;
    },
  };
}

const commandsOf = (events: EngineEvent[]): SlashCommandInfo[][] =>
  events.filter((e) => e.type === 'commands.update').map((e) => (e as { commands: SlashCommandInfo[] }).commands);

/** `system.notice` 的文本序列（U1 收口：命令成功回执的投影面）。 */
const noticesOf = (events: EngineEvent[]): string[] =>
  events.filter((e) => e.type === 'system.notice').map((e) => (e as { text: string }).text);

afterEach(() => vi.unstubAllGlobals());

describe('DshAdapter · 命令注册表（commands/list → commands.update）', () => {
  it('★ 会话就绪即拉一次并推 commands.update（引擎命令在菜单里可见）', async () => {
    const { calls, listCalls } = stubFetch([
      {
        payload: [
          { name: 'feedback', description: 'Send feedback', input: { hint: 'what happened?' } },
          { name: 'compact', description: 'Compact the conversation' },
        ],
      },
    ]);
    const h = makeAdapter();
    await h.adapter.start();

    expect(listCalls()).toBe(1);
    const updates = commandsOf(h.events);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual([
      { name: 'feedback', description: 'Send feedback', hint: 'what happened?' },
      { name: 'compact', description: 'Compact the conversation' },
    ]);
    // 命令目录走独立端点，不污染其它调用。
    expect(calls.some((c) => c.method === 'commands/list')).toBe(true);
  });

  it('★ commands/change → 失效重拉一次并推新目录（插件运行期注册的命令可见）', async () => {
    stubFetch([
      { payload: [{ name: 'feedback', description: 'Send feedback' }] },
      { payload: [{ name: 'feedback', description: 'Send feedback' }, { name: 'newplugin', description: 'freshly registered' }] },
    ]);
    const h = makeAdapter();
    await h.adapter.start();
    expect(h.changesSubscribed(), '会话在线期必须订阅命令注册表变更信号').toBe(true);

    h.emitCommandsChange();
    // 等**事件**而不是等 RPC 调用数：fetch 桩是在 `dshRpc` 求值 await 操作数时**同步**
    // 被调到的，等调用数会抢在应答处理之前通过（断言读到尚未落地的目录）。
    await vi.waitFor(() => expect(commandsOf(h.events)).toHaveLength(2));

    const updates = commandsOf(h.events);
    expect(updates.at(-1)!.map((c) => c.name)).toEqual(['feedback', 'newplugin']);
  });

  it('★ 断线重连（eventsReset）也重拉：流不在线期间丢掉的 commands/change 由重连补上', async () => {
    stubFetch([
      { payload: [{ name: 'feedback', description: 'Send feedback' }] },
      { payload: [{ name: 'offlineRegistered', description: 'registered while the stream was down' }] },
    ]);
    const h = makeAdapter();
    await h.adapter.start();
    expect(commandsOf(h.events)).toHaveLength(1);

    // 宿主 WS close → eventsReset（真实投递路径：host.deliver → adapter.onEvent）。
    (h.adapter as unknown as { onEvent(evt: DshNormalizedEvent): void }).onEvent({ kind: 'eventsReset' });
    await vi.waitFor(() => expect(commandsOf(h.events)).toHaveLength(2));
    expect(commandsOf(h.events).at(-1)!.map((c) => c.name)).toEqual(['offlineRegistered']);
  });

  it('★ 首订快照补拉一次：建会话后紧跟的 commands/list 抢在 agent 就绪前失败也能自愈', async () => {
    stubFetch([
      // start 时的那次拉取失败（agent 尚未就绪 / 链路抖动）。
      { payload: [], fail: 'http' },
      // 首订快照到达（服务端已认该会话）后的补拉成功。
      { payload: [{ name: 'lateButLive', description: 'registered after open' }] },
    ]);
    const h = makeAdapter();
    await h.adapter.start();
    expect(commandsOf(h.events), 'start 那次失败不得推空').toHaveLength(0);

    // 首订快照（lastSeq 尚为 -1）：normalizeFollowItem 的真实形状只取必需字段。
    (h.adapter as unknown as { onEvent(evt: DshNormalizedEvent): void }).onEvent({
      kind: 'followSnapshot',
      sessionId: 'app-ses1',
      cursor: 7,
      events: [],
    });
    await vi.waitFor(() => expect(commandsOf(h.events)).toHaveLength(1));
    expect(commandsOf(h.events)[0]!.map((c) => c.name)).toEqual(['lateButLive']);
  });

  it('★ 命令目录拉取**不阻断**启动：慢 commands/list 不推迟 session.status idle（U1 收口）', async () => {
    stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }], delayMs: 600 }]);
    const h = makeAdapter();
    await h.adapter.start();
    // idle 已发、start 已 resolve，而目录**仍在途** —— 旧实现（await refreshCommands）
    // 会在这里阻塞到 600ms 之后并把目录推出来，本断言即红。
    expect(h.events.some((e) => e.type === 'session.status' && (e as { status: string }).status === 'idle')).toBe(true);
    expect(commandsOf(h.events), '慢目录不得阻塞启动').toHaveLength(0);
    // 发射后不管 ≠ 丢掉：目录随后自愈落地（三条补拉之外，start 这一次也会到）。
    await vi.waitFor(() => expect(commandsOf(h.events)).toHaveLength(1), { timeout: 3000 });
    expect(commandsOf(h.events)[0]!.map((c) => c.name)).toEqual(['feedback']);
  });

  it('★ start 那次目录拉取抛异常不得成为 unhandled rejection（发射后不管的自持纪律）', async () => {
    stubFetch([{ payload: [], fail: 'throw' }, { payload: [{ name: 'afterRetry', description: 'retried' }] }]);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();
    // 让在途 promise 的 rejection（若有）有机会逃逸到进程级 —— vitest 会记 unhandled。
    await new Promise((r) => setTimeout(r, 20));
    expect(commandsOf(h.events), '抛出路径同样不许推空').toHaveLength(0);
    expect(auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'rejected-method' && detail === 'commands/list')).toBe(true);
    auditSpy.mockRestore();
  });

  it('★ 外层 catch 可达：宿主 conn() 自身抛错时归一为审计，不得成为 unhandled rejection（契约 203）', async () => {
    // 与上一条的分工：`fail:'throw'` 打的是 fetch —— dshRpc 内部把它折成 transport 失败
    // （`call.ok === false`），走的是内层 `!call.ok` 分支，**进不了** refreshCommands 的
    // 外层 catch。`host.conn()` 抛错则连 `dshRpc` 都不进（它只负责把链路失败折成
    // ok:false），是外层 catch 唯一可达的出口 —— 审核实测：往该 catch 里注入 throw 后
    // 原有用例仍全绿，说明此前没有任何用例覆盖到它。
    stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }] }]);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();
    expect(commandsOf(h.events)).toHaveLength(1); // 首次拉取正常落地（起点目录）
    auditSpy.mockClear();

    // 宿主换代竞态：会话仍在线（信号订阅仍会投递），但 conn() 开始抛错。
    h.breakConn();
    h.emitCommandsChange();
    // 令在途 promise 的 rejection（若有）有机会逃逸到进程级 —— vitest 会记 unhandled。
    await new Promise((r) => setTimeout(r, 20));
    expect(commandsOf(h.events), '宿主未就绪不得推空目录').toHaveLength(1);
    expect(
      auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'rejected-method' && detail === 'commands/list'),
    ).toBe(true);
    auditSpy.mockRestore();
  });

  it('★ 重拉失败不许推空：保留旧目录并记 rejected-method 审计', async () => {
    stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }] }, { payload: [], fail: 'http' }]);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();
    expect(commandsOf(h.events)).toHaveLength(1);

    h.emitCommandsChange();
    await vi.waitFor(() => expect(auditSpy).toHaveBeenCalled());
    // 失败保留旧目录 = 不再产生第二条 commands.update（更不允许推空把菜单抹掉）。
    expect(commandsOf(h.events)).toHaveLength(1);
    expect(auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'rejected-method' && detail === 'commands/list')).toBe(true);
    auditSpy.mockRestore();
  });

  it('★ 畸形载荷（非数组）不许覆盖已知目录：只记账，不推空', async () => {
    stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }] }, { payload: { ok: true, value: [] } }]);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();

    h.emitCommandsChange();
    await vi.waitFor(() => expect(auditSpy).toHaveBeenCalled());
    expect(commandsOf(h.events)).toHaveLength(1);
    expect(auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'parse-error' && detail === 'commands/list:value')).toBe(true);
    auditSpy.mockRestore();
  });

  it('★ 条目级畸形丢弃并留痕，其余命令照常下发（部分可用优于全空）', async () => {
    stubFetch([{ payload: [{ name: 'ok', description: 'fine' }, { description: 'no name' }] }]);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();

    expect(commandsOf(h.events).at(-1)!.map((c) => c.name)).toEqual(['ok']);
    expect(auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'parse-error' && detail === 'commands/list:item')).toBe(true);
    auditSpy.mockRestore();
  });

  it('★ 全畸形载荷（数组非空但零可用条目）同样不许覆盖已知目录：与「引擎没有命令」二分', async () => {
    stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }] }, { payload: [{ description: 'renamed upstream' }, 'junk'] }]);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();
    expect(commandsOf(h.events)).toHaveLength(1);

    h.emitCommandsChange();
    await vi.waitFor(() => expect(auditSpy).toHaveBeenCalled());
    // 旧目录保留（不推空）+ 走 ok:false 的 parse-error 审计路径。
    expect(commandsOf(h.events)).toHaveLength(1);
    expect(auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'parse-error' && detail === 'commands/list:value')).toBe(true);
    auditSpy.mockRestore();
  });

  it('★ 迟到帧不写坏新目录：两次重拉并发时旧响应被 epoch 作废', async () => {
    const { listCalls } = stubFetch([
      { payload: [{ name: 'stale', description: 'first' }] },
      // 后发先至：第 2 次重拉立刻回，第 1 次重拉慢 30ms 才回 —— 旧响应必须被丢弃。
      { payload: [{ name: 'older', description: 'slower, superseded' }], delayMs: 30 },
      { payload: [{ name: 'newer', description: 'faster, wins' }] },
    ]);
    const h = makeAdapter();
    await h.adapter.start();

    h.emitCommandsChange();
    h.emitCommandsChange();
    await vi.waitFor(() => expect(listCalls()).toBe(3));
    await new Promise((r) => setTimeout(r, 60)); // 等慢响应落地（应被丢弃）

    const updates = commandsOf(h.events);
    expect(updates).toHaveLength(2); // start + 赢家；历史无「older」
    expect(updates.at(-1)!.map((c) => c.name)).toEqual(['newer']);
    expect(updates.every((u) => u.every((c) => c.name !== 'older'))).toBe(true);
  });

  it('★ 会话销毁后的迟到帧不再写状态（dispose 作废在途拉取）', async () => {
    const { listCalls } = stubFetch([
      { payload: [{ name: 'feedback', description: 'Send feedback' }] },
      { payload: [{ name: 'late', description: 'arrives after dispose' }], delayMs: 30 },
    ]);
    const h = makeAdapter();
    await h.adapter.start();
    const before = commandsOf(h.events).length;

    h.emitCommandsChange();
    await vi.waitFor(() => expect(listCalls()).toBe(2));
    await h.adapter.dispose();
    await new Promise((r) => setTimeout(r, 60));

    expect(commandsOf(h.events)).toHaveLength(before);
    expect(h.changesSubscribed(), 'dispose 必须退订命令信号').toBe(false);
  });
});

describe('DshAdapter · 命令执行通道（commands/execute）', () => {
  it('★ dsh.command：引擎注册表命令经 commands/execute 下发（不是当文本发）', async () => {
    const { calls } = stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }] }]);
    const h = makeAdapter();
    await h.adapter.start();
    const execCalls = () => calls.filter((c) => c.method === 'commands/execute');

    const before = execCalls().length; // start 里的 /permission 断言
    await h.adapter.command('feedback', 'the menu is empty');
    const after = execCalls();
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toMatchObject({ line: '/feedback the menu is empty', attachments: [] });
    // 关键反例：命令**不得**落进普通 prompt 通道（那会被当文本发给模型 = 假成功）。
    expect(calls.some((c) => c.method === 'session/prompt')).toBe(false);
  });

  it('★ 无参数命令下发裸命令行（不带尾随空格）', async () => {
    const { calls } = stubFetch([{ payload: [{ name: 'compact', description: 'Compact' }] }]);
    const h = makeAdapter();
    await h.adapter.start();
    await h.adapter.command('compact', '');
    const exec = calls.filter((c) => c.method === 'commands/execute');
    expect(exec.at(-1)!.line).toBe('/compact');
  });

  it('★ 成功回执经 system.notice 投影（/feedback 这类只靠回执表达结果的命令不得「点了没反应」）', async () => {
    stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback', input: { hint: 'what happened?', attachments: true } }] }]);
    const h = makeAdapter();
    await h.adapter.start();
    expect(noticesOf(h.events)).toEqual([]); // 启动面不发回执

    await h.adapter.command('feedback', 'menu is empty');
    expect(noticesOf(h.events)).toEqual(['ok']); // 桩回执文本原样投影，无二次措辞
  });

  it('★ 附件准入闸门：声明 input.attachments 的命令照常带图派发', async () => {
    const { calls } = stubFetch([
      { payload: [{ name: 'shot', description: 'Screenshot', input: { attachments: true } }] },
    ]);
    const h = makeAdapter();
    await h.adapter.start();
    const dir = mkdtempSync(join(tmpdir(), 'dsh-cmd-att-'));
    const img = join(dir, 'pic.png');
    writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'));
    try {
      await h.adapter.command('shot', 'look', [img]);
      const exec = calls.filter((c) => c.method === 'commands/execute');
      expect(exec.at(-1)!.attachments).toEqual([
        expect.objectContaining({ type: 'image', mediaType: 'image/png', name: 'pic.png' }),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 附件准入闸门：未声明 input.attachments 的命令在派发前被拒（不白读图、不发 RPC）', async () => {
    const { calls } = stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }] }]);
    const h = makeAdapter();
    await h.adapter.start();
    const dir = mkdtempSync(join(tmpdir(), 'dsh-cmd-nogate-'));
    const img = join(dir, 'pic.png');
    writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'));
    const execCalls = () => calls.filter((c) => c.method === 'commands/execute');
    const before = execCalls().length;
    try {
      await expect(h.adapter.command('feedback', 'x', [img])).rejects.toThrow(/不接受附件|does not accept attachments/);
      // 关键：连 RPC 都没发（旧实现会读图 → 发出去 → 被引擎结算成 error 结果才发现）。
      expect(execCalls()).toHaveLength(before);
      expect(noticesOf(h.events)).toEqual([]); // 拒绝不是回执，不发公告
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 闸门不误伤非图片附件：未声明 input.attachments 的命令仍接受 PDF 路径（走 [附件] 文本追加）', async () => {
    // U1T-3 收口：引擎的准入判据是 **wire 提交的附件**（`submittedAttachments`），
    // 非图片走 `[附件] <路径>` 文本追加、压根不提交 → 引擎不会因此拒。旧实现按
    // `attachments?.length` 一刀切，把「给 /feedback 附一份 PDF 路径」也拒了 ——
    // 比引擎口径更严，是本端自造的假拒绝。
    const { calls } = stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }] }]);
    const h = makeAdapter();
    await h.adapter.start();
    const dir = mkdtempSync(join(tmpdir(), 'dsh-cmd-pdf-'));
    const pdf = join(dir, 'spec.pdf');
    writeFileSync(pdf, Buffer.from('%PDF-1.4\n%%EOF\n'), 'utf8');
    const execCalls = () => calls.filter((c) => c.method === 'commands/execute');
    const before = execCalls().length;
    try {
      await h.adapter.command('feedback', 'look', [pdf]);
      const exec = execCalls();
      expect(exec.length).toBe(before + 1); // 放行派发（旧实现在此先抛「不接受附件」）
      expect(exec.at(-1)!.line).toBe(`/feedback look\n[附件] ${pdf}`);
      expect(exec.at(-1)!.attachments).toEqual([]); // PDF 不进 wire 提交面
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 混合附件：未声明 input.attachments 时图仍被闸门拦下（闸门只看可内联图片）', async () => {
    // 上面那条的对照：同一命令带「PDF + 图」时，wire 面上确实有图 → 照旧就地拒绝
    // （闸门收窄到 `submitted`，不是被整条关掉）。
    const { calls } = stubFetch([{ payload: [{ name: 'feedback', description: 'Send feedback' }] }]);
    const h = makeAdapter();
    await h.adapter.start();
    const dir = mkdtempSync(join(tmpdir(), 'dsh-cmd-mixed-'));
    const pdf = join(dir, 'spec.pdf');
    const img = join(dir, 'pic.png');
    writeFileSync(pdf, Buffer.from('%PDF-1.4\n%%EOF\n'), 'utf8');
    writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'));
    const execCalls = () => calls.filter((c) => c.method === 'commands/execute');
    const before = execCalls().length;
    try {
      await expect(h.adapter.command('feedback', 'x', [pdf, img])).rejects.toThrow(/不接受附件|does not accept attachments/);
      expect(execCalls()).toHaveLength(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 回执失败如实上抛（引擎拒绝 / 未注册），不假装成功', async () => {
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as { rpcId: string; method: string; payload: { args: { line?: string; request?: { sessionId: string } } } };
      if (req.method === 'session/projections') return okResponse(req, null);
      if (req.method === 'session/create') return okResponse(req, { sessionId: req.payload.args.request!.sessionId, agentPreset: 'standard' });
      if (req.method === 'commands/list') return okResponse(req, []);
      // U3 起 `start()` 还会读一次已配置组合包的加载状态；给真实形状（空数组），
      // 否则默认 `{}` 会被 checkPluginHealth 记成 pluginManager/listBundles:value 噪声。
      if (req.method === 'pluginManager/listBundles') return okResponse(req, []);
      if (req.method === 'commands/execute') {
        // /permission 断言放行；用户命令返回引擎拒绝文案。
        if ((req.payload.args.line ?? '').startsWith('/permission')) {
          return okResponse(req, { commandId: 'c0', result: { kind: 'success', text: 'ok' } });
        }
        return okResponse(req, { commandId: 'c1', result: { kind: 'error', text: 'command refused: busy' } });
      }
      return okResponse(req, {});
    });
    const h = makeAdapter();
    await h.adapter.start();
    await expect(h.adapter.command('feedback', 'x')).rejects.toThrow('command refused: busy');
  });

  it('★ 未注册回执（ok:true 无 result）→ 明确报「未注册」而不是静默', async () => {
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as { rpcId: string; method: string; payload: { args: { line?: string; request?: { sessionId: string } } } };
      if (req.method === 'session/projections') return okResponse(req, null);
      if (req.method === 'session/create') return okResponse(req, { sessionId: req.payload.args.request!.sessionId, agentPreset: 'standard' });
      if (req.method === 'commands/list') return okResponse(req, []);
      // 同上一处：补真实形状（空数组）防 checkPluginHealth 记 pluginManager/listBundles:value 噪声。
      if (req.method === 'pluginManager/listBundles') return okResponse(req, []);
      if (req.method === 'commands/execute') {
        if ((req.payload.args.line ?? '').startsWith('/permission')) {
          return okResponse(req, { commandId: 'c0', result: { kind: 'success', text: 'ok' } });
        }
        // 未知名/非命令行 → ok:true 且无 value（wire 事实）。
        return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true } }), { status: 200 });
      }
      return okResponse(req, {});
    });
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const h = makeAdapter();
    await h.adapter.start();
    await expect(h.adapter.command('ghost', '')).rejects.toThrow(/未注册/);
    expect(auditSpy.mock.calls.some(([engine, kind, detail]) => engine === 'dsh' && kind === 'rejected-method' && String(detail).includes('commands/execute(/ghost)'))).toBe(true);
    auditSpy.mockRestore();
  });
});

/**
 * `commandsReady` 的**真适配器**出口（对抗审核 blocker 收口）。
 *
 * 为什么必须落在本文件（真 `DshAdapter`）而不是 `SessionManager.slashRoute.test.ts`：那边用
 * 本地 `FakeAdapter` 并自行兑现自造的 promise，**从不实例化 `DshAdapter`** —— 用例名里
 * 「DshAdapter.dispose 的 markCommandsReady」的因果在那里不成立（对抗审核变异 c 实证：
 * 注释掉 `DshAdapter.dispose` 里的 `markCommandsReady?.()` 后那条用例仍绿）。本文件钉死
 * 生产接线本身：构造（未 start，目录拉取从未发起）→ `dispose()` → 在途信号必须 settle，
 * 否则 `awaitFirstCommandCatalog` 只能吃满 1500ms 上限。
 */
describe('DshAdapter · commandsReady 的兑现出口（真适配器）', () => {
  it('★ dispose() 兑现 commandsReady：会话销毁即放行「等首次目录」的闸门', async () => {
    stubFetch([]); // 本用例不考 wire，仅防真实 fetch 逃逸
    const { adapter } = makeAdapter();
    const settled = vi.fn();
    void adapter.commandsReady.then(settled, () => undefined);

    await Promise.resolve();
    expect(settled, '构造后（未 dispose、未拉目录）不得提前兑现').not.toHaveBeenCalled();

    await adapter.dispose();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
  });

  it('★ 被取代的那次拉取不得提前兑现 commandsReady（epoch 条件；否则闸门先开、首条 /命令 回落文本）', async () => {
    // 时序设计：fetch#1 短延迟（100ms）但**先被 commands/change 取代**（epoch 2 起跑），
    // fetch#2 长延迟（1000ms）。修复前 `refreshCommands` 的 finally 无条件放行 → #1 落地
    // （≈100ms）就把闸门开了，而目录其实还没到（新代仍在途）；修复后只有**当前代**（#2）
    // 才有资格。断言点取在两者之间（300ms）。
    const { listCalls } = stubFetch([
      { payload: [{ name: 'a', description: 'A' }], delayMs: 100 },
      { payload: [{ name: 'b', description: 'B' }], delayMs: 1_000 },
    ]);
    const { adapter, emitCommandsChange } = makeAdapter();
    const settled = vi.fn();
    void adapter.commandsReady.then(settled, () => undefined);

    void adapter.start().catch(() => undefined); // #1 在途
    await vi.waitFor(() => expect(listCalls()).toBe(1));
    emitCommandsChange(); // 取代：epoch 2 起跑
    await vi.waitFor(() => expect(listCalls()).toBe(2));

    await new Promise((r) => setTimeout(r, 300)); // #1 已落地；#2 仍在途
    expect(settled, '被取代的那次不得兑现闸门（否则复核读到的是空目录）').not.toHaveBeenCalled();

    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1)); // 当前代落地才放行
    await adapter.dispose();
  });
});
