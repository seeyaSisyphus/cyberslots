/**
 * `commandCatalog`（引擎命令目录读取）—— 新能力面的**审计接缝**与**探针锚点宿主**。
 *
 * ## 为什么单独一条面
 *
 * `nativeSlashCommand` 问的是「能不能把命令**派发**进引擎」（`adapter.command` 方法存在性），
 * 本面问的是「能不能**读到引擎的命令目录**」（注册表/目录可读性）—— 两者正交：dsh/opencode
 * 两个都 native；omp/claude/kimi 有目录但没有 `command()` 派发面；codex/agy 两者都无。
 * 本面存在的理由正是契约 282：「引擎无此能力」的结论必须靠**探针**区分「协议没有」与
 * 「本端没读」——`refreshCommands` 缺失可能是引擎不提供目录，也可能是本端漏接线，
 * 二者都必须落到可执行锚点上，而不是靠注释或引擎名分支（契约 311）。
 *
 * ## 本文件承担的三件事
 *
 *   ① **审计接缝**：`FACE_ADAPTER_MEMBER.commandCatalog = 'refreshCommands'` —— 声明 native
 *      的引擎实例必须真有目录读取方法（缺失即 `DECLARED_NATIVE_WITHOUT_IMPL`）；
 *   ② **探针锚点**：native/emulated 各格的 anchor 逐条落在本文件（omp/claude/kimi 的推送/
 *      合成路径用真适配器 + 帧喂入证明「目录确实产出同一归一化结果」；负锚点证明它们**没有**
 *      原生拉取方法）；
 *   ③ **能红**：面未登记（`undefined`）/ 声明被改回 unsupported（实现仍在）/ 实现被摘掉，
 *      三种退化都有用例当场变红。
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { CAPABILITY_FACE_IDS, CAPABILITY_FACE_META, ENGINE_CAPABILITIES, FACE_ADAPTER_MEMBER, capabilityOf } from '@shared/engineCapabilities';
import type { CapabilityDeclaration } from '@shared/engineCapabilities';
import type { EngineEvent, EngineId, SlashCommandInfo } from '@shared/types';

import { ClaudeAdapter } from './claude/ClaudeAdapter';
import { DshAdapter } from './dsh/DshAdapter';
import { auditAdapterCapabilities } from './engineCapabilityAudit';
import type { EngineAdapter } from './EngineAdapter';
import { KimiKapAdapter } from './kimi/KimiKapAdapter';
import { OmpAdapter } from './omp/OmpAdapter';
import { OpencodeAdapter } from './opencode/OpencodeAdapter';

// compatAudit / logger 顶层 import electron 的 `app`（审计与日志的落盘根）。本文件不验落盘，
// 给个指向临时目录的最小桩即可（对照 src/main/slash/slashService.route.test.ts:24）。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

beforeAll(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'engine-cap-audit-'));
});
afterAll(() => {
  if (state.dir) rmSync(state.dir, { recursive: true, force: true });
});

const FACE = 'commandCatalog' as const;
const ENGINES: readonly EngineId[] = ['kimi', 'codex', 'opencode', 'omp', 'antigravity', 'claude', 'dsh'];

/** `commands.update` 的载荷（本面对外归一形状 = `SlashCommandInfo[]`）。 */
const catalogsOf = (events: EngineEvent[]): SlashCommandInfo[][] =>
  events.filter((e) => e.type === 'commands.update').map((e) => (e as { commands: SlashCommandInfo[] }).commands);

/** 目录**读取方法**存在性 —— emulated 引擎的负锚点判据（不得有原生拉取方法）。 */
const hasPullMethod = (adapter: unknown): boolean =>
  typeof (adapter as Record<string, unknown>).refreshCommands === 'function';

const readSource = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');

/** 跑一遍能力审计（关去重，确保「本该报的」不会被掩盖）。 */
function audit(engine: EngineId, adapter: EngineAdapter) {
  return auditAdapterCapabilities(engine, adapter, {
    record: () => undefined,
    notify: () => undefined,
    seen: () => false,
    markSeen: () => undefined,
  });
}

/** dsh 适配器（构造完成、未 start）——与 `test/stubAdapters.ts` 同一手法。 */
function makeDsh(): DshAdapter {
  return new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    () => undefined,
  );
}

function makeOpencode(events: EngineEvent[]): OpencodeAdapter {
  return new OpencodeAdapter({ cwd: '.', modelId: 'zen/gpt-5' }, {} as never, {} as never, (e) => events.push(e));
}

function makeOmp(events: EngineEvent[]): OmpAdapter {
  return new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
}

function makeClaude(events: EngineEvent[]): ClaudeAdapter {
  return new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
}

function makeKimi(events: EngineEvent[]): KimiKapAdapter {
  return new KimiKapAdapter({ host: {} as never, cwd: '.' }, (e) => events.push(e));
}

/** 打桩 `commands/list`（dsh 的 wire 面 = `{type:'server-response'}` 信封），记录被调用的 method。 */
function stubDshFetch(calls: string[]): void {
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body)) as { rpcId: string; method: string };
    calls.push(req.method);
    const value = req.method === 'commands/list' ? [{ name: 'demo', description: 'd' }] : {};
    return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }), {
      status: 200,
    });
  });
}

afterEach(() => vi.unstubAllGlobals());

// ---------------------------------------------------------------- ① 登记与审计接缝

describe('commandCatalog · 面登记与审计接缝', () => {
  it('★ 覆盖面：每个 adapter-method 面都必须有 FACE_ADAPTER_MEMBER 条目（漏了即静默漏核）', () => {
    // 契约 311「新增接缝/面时必须同步扩覆盖面断言」的对称侧：既有断言只查
    // 「event-family 面不得有成员映射」（test/engineCapabilities.test.ts），
    // 缺了本侧则新增一个 adapter-method 面而忘记填映射时，auditAdapterCapabilities
    // 的 `if (!member) continue` 与 collectCapabilitySourceDrift / collectSilentStub
    // 的 `if (!member) continue` 会**一起静默跳过**——声明永远无人对账。
    const missing = CAPABILITY_FACE_IDS.filter((f) => CAPABILITY_FACE_META[f].seam === 'adapter-method' && !FACE_ADAPTER_MEMBER[f]);
    expect(missing, `adapter-method 面缺 FACE_ADAPTER_MEMBER 条目：${missing.join(',')}`).toEqual([]);
  });

  it('★ 矩阵覆盖：7 引擎 × commandCatalog 全有格子（面未登记 / 漏格即红）', () => {
    expect(CAPABILITY_FACE_IDS).toContain(FACE);
    for (const engine of ENGINES) {
      expect(ENGINE_CAPABILITIES[engine][FACE], `${engine}.commandCatalog 无声明`).toBeTruthy();
    }
  });

  it('★ dsh：声明 native，且审计「声明 ↔ 实况」零漂移（置回 unsupported / 摘掉实现都会红）', () => {
    // 声明侧：dsh 有可读目录（`commands/list`），必须 native —— 改回 unsupported 时本行即红，
    // 同时 `test/capabilityAuditFingerprint.test.ts` 的零指纹断言会因 UNSUPPORTED_WITH_IMPL 变红。
    expect(capabilityOf('dsh', FACE)?.state).toBe('native');
    // 实况侧：读取方法真在实例上（探针判据 = 「本端真的去读了目录」）。
    expect(FACE_ADAPTER_MEMBER[FACE]).toBe('refreshCommands');
    const adapter = makeDsh();
    expect(hasPullMethod(adapter)).toBe(true);
    expect(audit('dsh', adapter)).toEqual([]);
  });

  it('★ 负样本：摘掉目录读取方法 → 审计报 DECLARED_NATIVE_WITHOUT_IMPL（证明审计真管本面）', () => {
    const adapter = makeDsh();
    (adapter as unknown as Record<string, unknown>).refreshCommands = undefined;
    const codes = audit('dsh', adapter).map((f) => f.code);
    expect(codes).toContain('DECLARED_NATIVE_WITHOUT_IMPL');
  });

  it('★ 负样本：把 dsh 该面置回 unsupported（实现仍在）→ 审计报 UNSUPPORTED_WITH_IMPL', () => {
    // 「修复前」形态的可失败性自检：实现（refreshCommands）在，声明却退回 unsupported
    // —— 这正是契约 282 说的「本端没读」被伪装成「协议没有」。真跑审计函数（不是复刻判据），
    // 若哪天审计不再覆盖本面（`FACE_ADAPTER_MEMBER` 条目被删），本用例即红。
    const row = ENGINE_CAPABILITIES.dsh as unknown as Record<string, CapabilityDeclaration>;
    const keep = row[FACE]!;
    row[FACE] = {
      state: 'unsupported',
      reason: '临时红测（可失败性自检）：把该面置回 unsupported 时审计必须报 UNSUPPORTED_WITH_IMPL',
      ui: '临时：不渲染引擎注册表入口',
    };
    try {
      const codes = audit('dsh', makeDsh()).map((f) => f.code);
      expect(codes).toContain('UNSUPPORTED_WITH_IMPL');
    } finally {
      row[FACE] = keep;
    }
    expect(capabilityOf('dsh', FACE)?.state).toBe('native');
  });

  it('★ 消费点：发送侧路由的注册表闸口按能力面（不是引擎名硬编码）', () => {
    // 契约 311：判据走 `capabilityOf(engine, 'commandCatalog')`；删掉该闸口 / 退回
    // `engine === 'dsh'` 这类硬编码分支，本行即红。
    expect(readSource('src/main/slash/slashService.ts')).toMatch(
      /capabilityOf\(engine, 'commandCatalog'\)\?\.state !== 'unsupported'/,
    );
  });

  it('★ 负探针：codex / antigravity 声明 unsupported 且本端确无目录读取路径（契约 282 的「本端没读」侧）', () => {
    for (const engine of ['codex', 'antigravity'] as const) {
      expect(capabilityOf(engine, FACE)?.state, `${engine}.commandCatalog`).toBe('unsupported');
    }
    for (const rel of ['src/main/engine/codex/CodexAdapter.ts', 'src/main/engine/antigravity/AntigravityAdapter.ts']) {
      const src = readSource(rel);
      // 本探针的**证力边界**（契约 282，勿过度解读）：它只证明「本端没接目录读取」
      // ——源码里既没有读取方法，也没有把目录归一为 commands.update 的发射点。
      // 「协议没有」需要机制级证据（外部协议面的方法/帧清单），本单元未枚举，故两家的
      // 理由按如实口径写「本端未接线，协议面未核实」，**不写**「协议无此端点」。
      // 将来真接上（改这两处任一）→ 本用例红，逼声明升级为 native/emulated。
      expect(src, `${rel} 不得有目录读取方法`).not.toMatch(/refreshCommands/);
      expect(src, `${rel} 不得有 commands\.update 发射点`).not.toMatch(/type:\s*'commands\.update'/);
    }
  });
});

// ---------------------------------------------------------------- ② native 探针

describe('commandCatalog · native 探针（引擎协议有目录读取端点）', () => {
  it('★ dsh 命令目录探针：commands/list 拉取归一为 commands.update（改坏即红）', async () => {
    const events: EngineEvent[] = [];
    const calls: string[] = [];
    stubDshFetch(calls);
    const adapter = new DshAdapter(
      { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' },
      {
        conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
        onCatalogSignal: () => () => undefined,
        subscribeSubagent: () => () => undefined,
      } as never,
      (e) => events.push(e),
    );
    const probe = adapter as unknown as { sessionID: string; refreshCommands: () => Promise<void> };
    probe.sessionID = 'ses-1';
    await probe.refreshCommands();
    expect(calls, '目录读取必须真的打 commands/list').toEqual(['commands/list']);
    const catalogs = catalogsOf(events);
    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]!.map((c) => c.name)).toEqual(['demo']);
  });

  it('★ opencode 命令目录探针：GET /api/command 拉取归一为 commands.update（改坏即红）', async () => {
    const events: EngineEvent[] = [];
    const adapter = makeOpencode(events);
    const routes: unknown[] = [];
    const probe = adapter as unknown as {
      api: (route: unknown) => Promise<{ ok: boolean; json: unknown }>;
      refreshCommands: () => Promise<void>;
    };
    probe.api = async (route) => {
      routes.push(route);
      return { ok: true, json: [{ name: 'demo', description: 'd' }] };
    };
    await probe.refreshCommands();
    expect(routes.length, '目录读取必须真的打服务端端点').toBe(1);
    // 端点**路径**也要断言（只数调用次数时，把端点改错照样全绿 = 标题与证据脱节）：
    // 写死权威字符串而不是 import `OC_V2_ROUTES.commands`，否则常量被改错时
    // 适配器与断言一起漂移（同源假绿）。协议面出处见 opencodeProtocol.ts
    // （`OC_V2_API = '/api'`，commands = `${OC_V2_API}/command`，2026-09-30 v2 探针实测）。
    expect(routes[0], '目录读取必须打命令清单端点 GET /api/command').toBe('/api/command');
    const catalogs = catalogsOf(events);
    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]!.map((c) => c.name)).toEqual(['demo']);
  });
});

// ---------------------------------------------------------------- ③ emulated 路径 + 负锚点

describe('commandCatalog · emulated 路径锚点（推送 / 合成，产物同一归一形状）', () => {
  it('★ omp 命令目录路径：available_commands_update → commands.update', () => {
    const events: EngineEvent[] = [];
    const omp = makeOmp(events);
    (omp as unknown as { onSessionUpdate: (n: unknown) => void }).onSessionUpdate({
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'demo', description: 'd', input: { hint: 'h' } }],
      },
    });
    const catalogs = catalogsOf(events);
    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]!.map((c) => c.name)).toEqual(['demo']);
  });

  it('★ claude 命令目录路径：init.slash_commands → commands.update', () => {
    const events: EngineEvent[] = [];
    const claude = makeClaude(events);
    (claude as unknown as { handleLine: (line: string) => void }).handleLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
        tools: [],
        slash_commands: ['demo'],
        skills: ['skillx'],
      }),
    );
    const catalogs = catalogsOf(events);
    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]!.map((c) => c.name).sort()).toEqual(['demo', 'skillx']);
  });

  it('★ kimi 命令目录路径：会话技能端点 → commands.update（含 compact 内置项）', async () => {
    const events: EngineEvent[] = [];
    const kimi = makeKimi(events);
    const probe = kimi as unknown as {
      sessionId: string;
      api: (method: string, path: string) => Promise<{ skills: Array<{ name: string; description?: string }> }>;
      refreshSkills: () => Promise<void>;
    };
    probe.sessionId = 'sess-1';
    const calls: string[] = [];
    probe.api = async (method, path) => {
      calls.push(`${method} ${path}`);
      return { skills: [{ name: 'demo', description: 'd' }] };
    };
    await probe.refreshSkills();
    expect(calls, '目录读取必须真的打会话技能端点').toEqual(['GET /sessions/sess-1/skills']);
    const catalogs = catalogsOf(events);
    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]!.map((c) => c.name)).toEqual(['compact', 'demo']);
  });
});

describe('commandCatalog · 负锚点（emulated 引擎不得有原生拉取方法）', () => {
  it('★ kimi 负锚点：不实现 refreshCommands（目录由会话技能端点 + 本端合成）', () => {
    expect(capabilityOf('kimi', FACE)?.state).toBe('emulated');
    expect(hasPullMethod(makeKimi([]))).toBe(false);
  });

  it('★ omp 负锚点：不实现 refreshCommands（目录由服务端 available_commands_update 推送）', () => {
    expect(capabilityOf('omp', FACE)?.state).toBe('emulated');
    expect(hasPullMethod(makeOmp([]))).toBe(false);
  });

  it('★ claude 负锚点：不实现 refreshCommands（目录随 init 的 slash_commands 携带）', () => {
    expect(capabilityOf('claude', FACE)?.state).toBe('emulated');
    expect(hasPullMethod(makeClaude([]))).toBe(false);
  });
});
