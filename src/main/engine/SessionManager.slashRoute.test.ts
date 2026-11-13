/**
 * 首条手输斜杠命令的**路由窗口**（U1 收口，契约 203）。
 *
 * 缺陷：`promptInner` 的发送侧路由在 `await runtime` **之前**求值，而引擎命令目录
 * （`runtimeSnaps.commands`）由 `commands.update` 事件喂值 —— 新建会话的第一条
 * `/命令` 发出时引擎刚建会话、目录还没到，`routeSlashPrompt` 拿到的是空清单 →
 * 返回 null → 命令原文被当普通文本发给模型（用户以为命令执行了，实际是假成功）。
 * 修复：首轮未命中且文本以 `/` 开头时，等 runtime 就绪后用**导入后**的快照复核一次。
 *
 * 用例钉死的是「复核用的是导入后的快照」这件因果，而不是「最终调了 command」——
 * 后者在修复前也会因为别的原因偶发（目录早到）而不稳定。本用例保证目录**不可能**
 * 在第一轮求值时可见（同步发起 prompt 后才喂事件），因此修复前必红。
 *
 * 不启动 Electron，直接实例化 SessionManager（tmp userData），同 promptAbort 测试基建。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineEvent, EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';
import { routeSlashPrompt } from '../slash/slashService';

const dirs: string[] = [];
const managers: SessionManager[] = [];

afterEach(async () => {
  for (const sm of managers.splice(0)) {
    await sm.flushMessageWrites().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-slashroute-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const sm = new SessionManager(
    {
      get: () => ({
        cnyRate: 7.2,
        workspaces: [],
        errorRetry: { enabled: false },
        notifications: {},
      }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

interface FakeAdapter {
  command: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  /** 首次命令目录落地信号（U1T-1）；缺席 = 该引擎没有这种异步目录面。 */
  commandsReady?: Promise<void>;
}

/** 注入「引擎正在冷启」的会话：`starting` 挂住 ensureRuntime，adapter 尚未建出。
 *
 *  只放行启动（`release()`）；命令目录信号由各用例自行挂在 `adapter.commandsReady`
 *  上 —— 需要「目录迟到于 runtime」的场景就挂一条在途 promise。 */
function injectSession(sm: SessionManager, id: string): { release: () => void; session: Record<string, unknown> } {
  let release = (): void => undefined;
  const starting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const session: Record<string, unknown> = {
    meta: metaOf(id, 'dsh'),
    adapter: undefined,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
    starting,
  };
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, session);
  return { release: () => release(), session };
}

describe('SessionManager.prompt · 首条 /命令 的路由窗口', () => {
  it('★ 目录在 runtime 就绪前到达：首轮未命中后用导入的快照复核，派发 command() 而不是当文本', async () => {
    const sm = makeSM();
    const adapter: FakeAdapter = { command: vi.fn(async () => undefined), prompt: vi.fn(async () => undefined) };
    const { release, session } = injectSession(sm, 's1');
    adapter.commandsReady = Promise.resolve(); // 目录已落地（本用例考的是另一条轴）

    // 同步发起：首轮 routeSlashPrompt 读到的 runtimeSnaps.commands 必然为空
    // （快照读取发生在事件喂入之前 —— 这是本用例的因果保证）。
    const pending = sm.prompt('s1', '/u1feedback hi');
    // 目录在 runtime 就绪**之前**到达（= followSnapshot / commands/change / eventsReset
    // 三条补拉中任意一条的真实时序）。
    (sm as unknown as { onEngineEvent(id: string, e: EngineEvent): void }).onEngineEvent('s1', {
      type: 'commands.update',
      commands: [{ name: 'u1feedback', description: 'Send feedback' }],
    });
    session.adapter = adapter;
    release();

    await expect(pending).resolves.toEqual({ delivered: true });
    expect(adapter.command).toHaveBeenCalledTimes(1);
    expect(adapter.command).toHaveBeenCalledWith('u1feedback', 'hi', undefined, undefined, undefined, undefined);
    // 关键反例：命令**不得**落进普通 prompt 通道（那会被当文本发给模型 = 假成功）。
    expect(adapter.prompt).not.toHaveBeenCalled();
  });

  it('★ 目录迟到于 runtime：等「首次目录落地」信号，而不是只等 runtime（U1T-1 收口）', async () => {
    // 本用例钉死的是**窗口闭合**：目录既不在首轮求值时可见（快照在喂事件前读取），
    // 也不在 runtime 就绪时可见（引擎侧那次 commands/list 仍在途 → 适配器信号未兑现）。
    // 修复前（复核只 await runtime）必红：复核读到的还是空清单 → 命令落回普通 prompt。
    const sm = makeSM();
    const adapter: FakeAdapter = { command: vi.fn(async () => undefined), prompt: vi.fn(async () => undefined) };
    // 目录信号**在途**：适配器已建出（runtime 会 resolve），但 commands/list 尚未返回。
    let landCatalog = (): void => undefined;
    adapter.commandsReady = new Promise<void>((resolve) => {
      landCatalog = resolve;
    });
    const { release, session } = injectSession(sm, 's1');

    const pending = sm.prompt('s1', '/u1feedback hi');
    session.adapter = adapter;
    release(); // runtime 就绪；目录仍在途（这正是缺陷窗口）
    // 三轮微任务/宏任务让复核分支跑到「等目录」那一步：修复前它已经在复核后回落
    // 到普通投递（下方 prompt 断言即红），修复后它应当仍挂在这里。
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.prompt, '目录未落地前不得把 /命令 当文本投递').not.toHaveBeenCalled();
    expect(adapter.command).not.toHaveBeenCalled();

    // 目录此刻才落地（= 引擎侧 commands/list 的应答 / commands/change 补拉）。
    (sm as unknown as { onEngineEvent(id: string, e: EngineEvent): void }).onEngineEvent('s1', {
      type: 'commands.update',
      commands: [{ name: 'u1feedback', description: 'Send feedback' }],
    });
    landCatalog();

    await expect(pending).resolves.toEqual({ delivered: true });
    expect(adapter.command).toHaveBeenCalledTimes(1);
    expect(adapter.command).toHaveBeenCalledWith('u1feedback', 'hi', undefined, undefined, undefined, undefined);
    expect(adapter.prompt).not.toHaveBeenCalled();
  });

  it('★ 冷启动 + 同名通用技能：首轮命中 skill 文本也必须复核 → 注册表赢、派发 command()（对抗审核 major 收口）', async () => {
    // 缺陷：复核条件原先只看「首轮完全没路由」，而首轮（空快照）会把同名**通用技能**
    // 路由成非 null 的「请读取技能文件…」**文本** → 复核被跳过 → 该命令永远进不了
    // commands/execute（热态靠注册表抢占能赢、冷态不能，正是这条漏接）。
    const sm = makeSM();
    const adapter: FakeAdapter = { command: vi.fn(async () => undefined), prompt: vi.fn(async () => undefined) };
    adapter.commandsReady = Promise.resolve();
    // 项目级通用技能（`visible()` 对 dsh 放行 `engine==='generic'`；无 `.git` 时
    // `projectDirs()` 回落 `[cwd]`，故 `.agents/skills` 仍会被扫到）。
    const cwd = mkdtempSync(join(tmpdir(), 'sm-skill-'));
    dirs.push(cwd);
    mkdirSync(join(cwd, '.agents', 'skills', 'u1feedback'), { recursive: true });
    writeFileSync(
      join(cwd, '.agents', 'skills', 'u1feedback', 'SKILL.md'),
      '---\nname: u1feedback\ndescription: local skill\n---\nbody\n',
    );
    // **前置自证**：空注册表下首轮确实会命中同名技能、返回非 null 的文本路由 ——
    // 否则本用例会退化成上面 `route===null` 那条，失去对本次缺陷的判别力。
    const firstPass = await routeSlashPrompt(cwd, 'dsh', '/u1feedback hi', undefined);
    expect(firstPass, '前置：同名通用技能必须能被首轮路由命中').toMatchObject({ type: 'text' });

    const { release, session } = injectSession(sm, 's1');
    (session.meta as SessionMeta).cwd = cwd;
    const pending = sm.prompt('s1', '/u1feedback hi');
    (sm as unknown as { onEngineEvent(id: string, e: EngineEvent): void }).onEngineEvent('s1', {
      type: 'commands.update',
      commands: [{ name: 'u1feedback', description: 'Send feedback' }],
    });
    session.adapter = adapter;
    release();

    await expect(pending).resolves.toEqual({ delivered: true });
    expect(adapter.command).toHaveBeenCalledTimes(1);
    expect(adapter.command).toHaveBeenCalledWith('u1feedback', 'hi', undefined, undefined, undefined, undefined);
    expect(adapter.prompt).not.toHaveBeenCalled();
  });

  it('★ 复核后仍未命中的斜杠文本照旧落回普通投递（不误吞用户文本、不悬挂）', async () => {
    // 目录为空 + 名字不在任何路由里：复核一次后仍 null → 走普通 prompt 通道
    // （与修复前同一结果）。这条是「复核没有把非命令文本吞掉」的反向守卫。
    const sm = makeSM();
    const adapter: FakeAdapter = { command: vi.fn(async () => undefined), prompt: vi.fn(async () => undefined) };
    const { release, session } = injectSession(sm, 's1');
    (session.meta as SessionMeta).engine = 'codex';
    session.adapter = adapter;

    const pending = sm.prompt('s1', '/definitely-not-a-command hi');
    release();
    await expect(pending).resolves.toEqual({ delivered: true });
    expect(adapter.command).not.toHaveBeenCalled();
    expect(adapter.prompt).toHaveBeenCalledTimes(1);
  });
});

describe('SessionManager.prompt · Pi 应用技能走 promptSkill（R3 P1-2）', () => {
  function injectPi(sm: SessionManager, cwd: string): { adapter: { promptSkill: ReturnType<typeof vi.fn>; prompt: ReturnType<typeof vi.fn> } } {
    const adapter = { promptSkill: vi.fn(async () => undefined), prompt: vi.fn(async () => undefined) };
    (sm as unknown as { sessions: Map<string, unknown> }).sessions.set('sp', {
      meta: { ...metaOf('sp', 'pi'), cwd },
      adapter: { ...adapter, commandsReady: Promise.resolve(), dispose: async () => undefined },
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });
    return { adapter };
  }

  it('★ 应用扫描技能 → 派发 promptSkill(name, path, args)，不是裸 /skill: 文本', async () => {
    const sm = makeSM();
    const cwd = mkdtempSync(join(tmpdir(), 'sm-pi-skill-'));
    dirs.push(cwd);
    mkdirSync(join(cwd, '.agents', 'skills', 'piskill'), { recursive: true });
    writeFileSync(join(cwd, '.agents', 'skills', 'piskill', 'SKILL.md'), '---\nname: piskill\ndescription: x\n---\nbody\n');
    const { adapter } = injectPi(sm, cwd);

    await expect(sm.prompt('sp', '/piskill hi')).resolves.toEqual({ delivered: true });
    expect(adapter.promptSkill).toHaveBeenCalledTimes(1);
    expect(adapter.promptSkill).toHaveBeenCalledWith('piskill', expect.stringContaining('SKILL.md'), 'hi');
    expect(adapter.prompt).not.toHaveBeenCalled();
  });

  it('★ 引擎自有命令（应用扫描无此名）→ 原生透传：prompt 收到裸 /命令 原文', async () => {
    const sm = makeSM();
    const cwd = mkdtempSync(join(tmpdir(), 'sm-pi-native-'));
    dirs.push(cwd);
    const { adapter } = injectPi(sm, cwd);

    await expect(sm.prompt('sp', '/engine-only hi')).resolves.toEqual({ delivered: true });
    expect(adapter.promptSkill).not.toHaveBeenCalled();
    expect(adapter.prompt).toHaveBeenCalledTimes(1);
    expect(adapter.prompt.mock.calls[0]?.[0]).toBe('/engine-only hi');
  });
});

/** 仅冲微任务：`await p` 让已排队的 then 回调落地（假时钟下不推进时间）。 */
const tick = async (n = 25): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/**
 * 「等首次命令目录」闸门的**两条出口**（U1T-1 收口 · 契约 203 逐出口覆盖）。
 *
 * 闸门（`awaitFirstCommandCatalog`）只该由两件事兑现：① 适配器信号 settle；
 * ② `COMMAND_CATALOG_READY_CAP_MS` 上限。两条出口都必须**回落文本投递**且不悬挂 ——
 * 命令目录是 best-effort 面，缺席绝不能把首条消息永久挂住（上面那条「迟到」用例只
 * 覆盖了 ① 的正向兑现，本组补 ① 的销毁兑现与 ② 的上限兑现）。
 */
describe('SessionManager.prompt · 「等首次目录」闸门的两条出口', () => {
  beforeEach(() =>
    // 只假造定时器与日期，**不假造 queueMicrotask/nextTick**：`awaitFirstCommandCatalog`
    // 是模块加载期就建好的 promise（其内嵌的 `queueMicrotask(resolve)` 落在真实微任务
    // 队列上），假造微任务会让它永远不跑 → 上限计时器根本不会被排上（用例假红）。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }),
  );
  afterEach(() => vi.useRealTimers());

  it('★ 上限出口：commandsReady 永不 settle，推进过 1500ms 后首条 /命令 仍回落文本投递（不悬挂）', async () => {
    // 修复前必红形态：删掉 Promise.race 里的 commandCatalogReadyCap()（只 await ready），
    // 本用例的 pending 永不 resolve（vitest 超时红）；若把上限改成 settle 不兑现，
    // 下面的 prompt 断言即红。
    const sm = makeSM();
    const adapter: FakeAdapter = { command: vi.fn(async () => undefined), prompt: vi.fn(async () => undefined) };
    // 挂住且**永不兑现**（引擎侧 commands/list 挂死的最坏形态）。
    const stuck = new Promise<void>(() => undefined);
    // **确定性前置钩子**：闸门读 `s.adapter.commandsReady` 的那一刻 = 上限计时器即将
    // 创建的那一刻（`awaitFirstCommandCatalog` 里两行相邻）。注意：这里**不能**用
    // `vi.getTimerCount()` 判定 —— 计时器是在 `await runtime` 之后创建的，而 runtime
    // 续段要等路由那次真实 fs 扫描回来才跑到，推进 0ms 只排空已排队的微任务、不驱动
    // 真实 I/O；旧写法「先推 0ms 再推 1600ms」因此曾在闸门未就位时就推进 → pending
    // 60s 超时，与「删上限」的红不可区分（对抗审核 blocker）。改为等这个钩子：钩子落地
    // 即上限计时器已建成，此后推进 1600ms 必然兑现它。
    let gateReadSignal = false;
    Object.defineProperty(adapter, 'commandsReady', {
      configurable: true,
      get: () => {
        gateReadSignal = true;
        return stuck;
      },
    });
    const { release, session } = injectSession(sm, 's1');

    // 适配器先就位（闸门读的就是它），再放行 runtime —— 否则 `release()` 后回调可能
    // 先于本次赋值跑到 `s.adapter`，钩子反而漏记。
    session.adapter = adapter;
    const pending = sm.prompt('s1', '/u1feedback hi');
    release(); // runtime 就绪 → 闸门进入等目录分支
    await tick();
    expect(adapter.prompt, '上限未到前不得抢跑投递').not.toHaveBeenCalled();

    // 排空到「闸门已读到适配器信号」：fake timer 的每次 async 推进都会让出事件循环，
    // 因而顺带驱动路由那次真实 fs 扫描的回调（真实宏任务在此完成）。
    // 每 25 轮让出一次**真实**宏任务：fake timer 的 0ms 推进只排空已入队的微任务，
    // 真实 fs 扫描的回调在满载（覆盖率 lane）下可能迟迟不落地 —— 纯 fake 排空
    // 500 轮会把「机器忙」假红成「闸门没读到信号」（2026-11-12 实测）。
    let rounds = 0;
    while (!gateReadSignal && rounds++ < 2_000) {
      await vi.advanceTimersByTimeAsync(0);
      if (rounds % 25 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(gateReadSignal, `闸门未走到读适配器信号（排空 ${rounds} 轮）—— 前置不足，非上限出口问题`).toBe(true);
    await vi.advanceTimersByTimeAsync(1_600); // 越过 COMMAND_CATALOG_READY_CAP_MS(1500)
    await expect(pending).resolves.toEqual({ delivered: true });
    // 出口语义 = 与「复核仍未命中」同一支：命令原文照旧走普通 prompt 通道，不悬挂。
    expect(adapter.command).not.toHaveBeenCalled();
    expect(adapter.prompt).toHaveBeenCalledTimes(1);
  });

  it('★ 销毁兑现出口：适配器 dispose 兑现 commandsReady（DshAdapter.dispose 的 markCommandsReady）→ 复核立即回落文本，不空等上限', async () => {
    // 修复前必红形态：`awaitFirstCommandCatalog` 不 race 信号（只等上限）→ 下面的
    // `not.toHaveBeenCalled()` 在 resolve 后仍是空（prompt 停在闸门里），断言即红。
    const sm = makeSM();
    const adapter: FakeAdapter = { command: vi.fn(async () => undefined), prompt: vi.fn(async () => undefined) };
    let disposeCatalog = (): void => undefined;
    adapter.commandsReady = new Promise<void>((resolve) => {
      disposeCatalog = resolve;
    });
    const { release, session } = injectSession(sm, 's1');

    const pending = sm.prompt('s1', '/u1feedback hi');
    session.adapter = adapter;
    release();
    await tick();
    expect(adapter.prompt).not.toHaveBeenCalled(); // 目录在途：闸门挂住

    // 会话销毁：DshAdapter.dispose() 里 `this.markCommandsReady?.()` 兑现信号
    //（本代不会再有目录可等）。假时钟未推进（远未到上限）→ 投递只能由该信号驱动。
    disposeCatalog();
    await expect(pending).resolves.toEqual({ delivered: true });
    expect(adapter.command).not.toHaveBeenCalled();
    expect(adapter.prompt).toHaveBeenCalledTimes(1);
  });
});
