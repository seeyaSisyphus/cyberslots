/**
 * 契约 487 · `EngineEvent` 三类语义的**归属登记棘轮**。
 *
 * 契约要求「先文档化归属、再逐类拆类型」：`EngineEvent` 仍是单一 IPC 传输联合（不换总线、
 * 不改折叠/落库顺序），但每个变体都必须**明确归属**到三类之一 ——
 * 引擎流事件（适配器产出的协议帧投影）/ 主进程指令与主机状态（宿主侧）/ 产品特性事件
 * （产品功能而非原始协议）。设计草案是 `docs/engine-event-ownership.md`。
 *
 * 本文件把这份归属落成**可执行登记表**：新增一个事件变体而没进表 → 红，强制先做归属决策
 * （= 契约里的「先文档化」那一步），再谈拆类型。反过来，表里的成员从联合里消失 → 也红，
 * 防止登记表腐烂成永远不可能匹配的死表。
 *
 * 归属判据（与设计草案一致，按产出方而非名字好看）：
 *   · engine  —— 适配器把引擎协议帧翻译出来的事件；
 *   · host    —— 主进程/远程客户端发起的指令与宿主状态；
 *   · product —— 本产品的功能事件（无对应原始协议帧）。
 *
 * 反例自检：往 `EngineEvent` 加 `| { type: 'foo.bar'; x: number }` 本文件立刻红。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import {
  ENGINE_EVENT_OWNERSHIP,
  engineEventOwnershipOf,
  isAdapterEngineEvent,
  isEngineStreamEvent,
  isHostSessionEvent,
  isProductFeatureEvent,
} from '../../shared/engineEventOwnership';
import type { EngineEvent, TowerSnapshot } from '@shared/types';
import type { LiveSession } from './session/sessionTypes';
import { SessionEventRouter, type EventRouterHost } from './session/sessionEventRouter';

const ROOT = process.cwd();
const SESSION_DOMAIN_SRC = readFileSync(join(ROOT, 'src', 'shared', 'domain', 'session.ts'), 'utf8');
const OWNERSHIP_SRC = readFileSync(join(ROOT, 'src', 'shared', 'engineEventOwnership.ts'), 'utf8');

function extractAliasKinds(sf: ts.SourceFile, name: string): string[] {
  let alias: ts.TypeAliasDeclaration | undefined;
  sf.forEachChild((node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === name) alias = node;
  });
  expect(alias, `必须有 \`export type ${name} = …\``).toBeTruthy();

  const kinds: string[] = [];
  const walk = (node: ts.TypeNode): void => {
    if (ts.isUnionTypeNode(node)) {
      node.types.forEach(walk);
      return;
    }
    if (!ts.isTypeLiteralNode(node)) return;
    for (const member of node.members) {
      if (
        ts.isPropertySignature(member) &&
        member.name?.getText() === 'type' &&
        member.type &&
        ts.isLiteralTypeNode(member.type) &&
        ts.isStringLiteral(member.type.literal)
      ) {
        kinds.push(member.type.literal.text);
      }
    }
  };
  walk(alias!.type);
  return [...new Set(kinds)].sort();
}

/** 联合里每个变体的 `type` 字面量（TypeScript AST 解析，不用正则硬啃多行成员）。 */
function unionKindsByLayer(): { engine: string[]; host: string[]; product: string[]; all: string[] } {
  const sf = ts.createSourceFile('engineEventOwnership.ts', OWNERSHIP_SRC, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const engine = extractAliasKinds(sf, 'EngineStreamEvent');
  const host = extractAliasKinds(sf, 'HostSessionEvent');
  const product = extractAliasKinds(sf, 'ProductFeatureEvent');
  return {
    engine,
    host,
    product,
    all: [...new Set([...engine, ...host, ...product])].sort(),
  };
}

function unionKinds(): string[] {
  return unionKindsByLayer().all;
}

type Ownership = 'engine' | 'host' | 'product';

/**
 * 归属登记表（**新增变体必须先在这里登记归属**）。
 * 只在联合里出现、这里没有 → 红；这里登记、联合里没有 → 红（改名/删除请同步本表）。
 */
const OWNERSHIP: Readonly<Record<string, Ownership>> = {
  // ---- 引擎流：适配器产出的协议帧投影 ----
  'background.status': 'engine',
  'background.task.lost': 'engine',
  'background.task.reset': 'engine',
  'background.task.settled': 'engine',
  'background.task.upsert': 'engine',
  'background.tasks': 'engine',
  'commands.update': 'engine',
  error: 'engine',
  'goal.update': 'engine',
  'models.update': 'engine',
  'modes.update': 'engine',
  'permission.request': 'engine',
  'permission.resolved': 'engine',
  'plan.document': 'engine',
  'plan.update': 'engine',
  'session.contextLost': 'engine',
  'session.status': 'engine',
  'steer.cancelled': 'engine',
  'steer.confirmed': 'engine',
  'subagents.update': 'engine',
  'system.notice': 'engine',
  'text.delta': 'engine',
  'thinking.delta': 'engine',
  'thinking.update': 'engine',
  'tool.upsert': 'engine',
  'turn.ended': 'engine',
  'turn.started': 'engine',
  'usage.update': 'engine',
  'user.echo': 'engine',
  'session.meta': 'engine',
  // ---- 主进程指令与主机状态：宿主侧产出 ----
  'cron.enqueue': 'host',
  'remote.enqueue': 'host',
  'remote.move': 'host',
  'remote.remove': 'host',
  'remote.steer': 'host',
  'session.dispatchAborted': 'host',
  'session.dispatching': 'host',
  'session.noteAppended': 'host',
  'session.shadowRefusal': 'host',
  'swarm.snapshot': 'host',
  'tower.snapshot': 'host',
  // 宿主侧的自动重试编排（SessionManager 决定退避与重投，不是引擎协议帧）。
  'turn.retry.cancelled': 'host',
  'turn.retry.exhausted': 'host',
  'turn.retry.recovered': 'host',
  'turn.retry.scheduled': 'host',
  'turn.retry.started': 'host',
  // ---- 产品特性：本产品功能，无对应原始协议帧 ----
  'subagents.conflict': 'product',
  'swarm.update': 'product',
  'text.continued': 'product',
  'thinking.promote': 'product',
  'tower.members': 'product',
  'tower.update': 'product',
  'usage.subagent-duration': 'product',
};

/** 设计草案点名的代表成员 → 必须落在对应类（防止登记表与文档分叉）。 */
const DOC_EXAMPLES: Readonly<Record<Ownership, readonly string[]>> = {
  engine: ['turn.started', 'turn.ended', 'text.delta', 'tool.upsert', 'permission.request', 'usage.update', 'models.update', 'modes.update'],
  host: ['cron.enqueue', 'remote.enqueue', 'remote.steer', 'remote.remove', 'remote.move', 'session.dispatching', 'session.noteAppended', 'tower.snapshot'],
  product: ['tower.update', 'swarm.update', 'thinking.promote', 'usage.subagent-duration', 'subagents.conflict'],
};

describe('契约 487 · EngineEvent 三层归属登记', () => {
  it('★ 联合里每个变体都已登记归属（新增事件必须先做归属决策）', () => {
    const kinds = unionKinds();
    expect(kinds.length, '联合变体数必须有意义（防 AST 解析退化成空集）').toBeGreaterThan(40);
    const unregistered = kinds.filter((k) => OWNERSHIP[k] === undefined);
    expect(
      unregistered,
      `EngineEvent 新增变体必须先登记归属（引擎流 / 主进程指令 / 产品特性，见 docs/engine-event-ownership.md）：${unregistered.join(', ')}`,
    ).toEqual([]);
    const stale = Object.keys(OWNERSHIP).filter((k) => !kinds.includes(k));
    expect(stale, `登记表已过期（变体被删/改名请同步）：${stale.join(', ')}`).toEqual([]);
  });

  it('★ 三类的代表成员与设计草案逐字一致（登记表不得与文档分叉）', () => {
    for (const [ownership, examples] of Object.entries(DOC_EXAMPLES) as Array<[Ownership, readonly string[]]>) {
      for (const kind of examples) {
        expect(OWNERSHIP[kind], `${kind} 在草案里属「${ownership}」`).toBe(ownership);
      }
    }
    // 三类都必须非空：只剩一类说明归属面被抹平（拆类型前的兜底信号）。
    const counts = new Set(Object.values(OWNERSHIP));
    expect([...counts].sort()).toEqual(['engine', 'host', 'product']);
  });

  it('★ EngineEvent 已按三层拆为互斥子联合并在 types.ts 复合（不换总线）', () => {
    const { engine, host, product } = unionKindsByLayer();
    expect(engine.length).toBe(30);
    expect(host.length).toBe(16);
    expect(product.length).toBe(7);

    // 三个子联合互不相交，且每一层成员与 OWNERSHIP 登记一致
    for (const k of engine) expect(OWNERSHIP[k], `${k} 应登记为 engine`).toBe('engine');
    for (const k of host) expect(OWNERSHIP[k], `${k} 应登记为 host`).toBe('host');
    for (const k of product) expect(OWNERSHIP[k], `${k} 应登记为 product`).toBe('product');

    // domain/session.ts 定义 EngineEvent = EngineStreamEvent | HostSessionEvent | ProductFeatureEvent 作为唯一传输联合
    expect(SESSION_DOMAIN_SRC).toMatch(/export type EngineEvent\s*=\s*EngineStreamEvent\s*\|\s*HostSessionEvent\s*\|\s*ProductFeatureEvent\s*;/);

    // 运行时真源表与类型守卫与 OWNERSHIP 逐项一致
    expect(ENGINE_EVENT_OWNERSHIP).toEqual(OWNERSHIP);
    expect(engineEventOwnershipOf({ type: 'turn.started', turnId: 1 })).toBe('engine');
    expect(isEngineStreamEvent({ type: 'turn.started', turnId: 1 })).toBe(true);
    expect(isHostSessionEvent({ type: 'cron.enqueue', text: 'hi' })).toBe(true);
    expect(isProductFeatureEvent({ type: 'swarm.update', active: true })).toBe(true);
    expect(
      engineEventOwnershipOf({ type: 'text.continued', turnId: 1, messageId: 'm1', reason: 'todo_reminder' }),
    ).toBe('product');
    expect(
      isProductFeatureEvent({ type: 'text.continued', turnId: 1, messageId: 'm1', reason: 'todo_reminder' }),
    ).toBe(true);
    expect(isAdapterEngineEvent({ type: 'turn.started', turnId: 1 })).toBe(true);
    expect(isAdapterEngineEvent({ type: 'swarm.update', active: true })).toBe(true);
    expect(
      isAdapterEngineEvent({ type: 'text.continued', turnId: 1, messageId: 'm1', reason: 'todo_reminder' }),
    ).toBe(true);
    expect(isAdapterEngineEvent({ type: 'cron.enqueue', text: 'hi' })).toBe(false);
  });

  it('★ SessionEventRouter 三层分发保持窄返回类型且 ProductFeatureEvent 在路由器边界触发宿主副作用', () => {
    const routerSrc = readFileSync(join(ROOT, 'src', 'main', 'engine', 'session', 'sessionEventRouter.ts'), 'utf8');
    expect(routerSrc).toMatch(/handleEngineStreamEvent\([\s\S]*?\):\s*\{\s*stop:\s*true\s*\}\s*\|\s*\{\s*stop:\s*false;\s*event:\s*EngineStreamEvent\s*\}/);
    expect(routerSrc).toMatch(/handleProductFeatureEvent\([\s\S]*?\):\s*\{\s*stop:\s*true\s*\}\s*\|\s*\{\s*stop:\s*false;\s*event:\s*ProductFeatureEvent\s*\}/);
    expect(routerSrc).toMatch(/handleHostSessionEvent\([\s\S]*?\):\s*\{\s*stop:\s*true\s*\}\s*\|\s*\{\s*stop:\s*false;\s*event:\s*HostSessionEvent\s*\}/);

    const forwarded: EngineEvent[] = [];
    const emitted: EngineEvent[] = [];
    const emptyTowerSnapshot: TowerSnapshot = {
      status: 'not-initialized',
      missions: [],
      roster: [],
      reviewGate: [],
      inboxCount: 0,
      findingsCount: 0,
      readAt: 0,
    };
    const refreshTowerSnapshot = vi.fn(async () => emptyTowerSnapshot);
    const dropTowerSnapshot = vi.fn();
    const lastUsageSnapshot = new Map([['s1', { used: 100, size: 200_000 }]]);
    const session: LiveSession = {
      meta: {
        id: 's1',
        engine: 'kimi',
        title: 'T',
        cwd: '.',
        chatMode: 'work',
        modelId: 'm1',
        permissionMode: 'default',
        planMode: false,
        status: 'running',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      },
      adapter: undefined,
      adapterEpoch: 0,
      adapterLastUsedAt: 0,
      bgAlive: 0,
      bgPending: 0,
    };
    const sessions = new Map<string, LiveSession>([['s1', session]]);
    const host: EventRouterHost = {
      sessions,
      settings: {
        get: () => ({
          errorRetry: { enabled: false, maxAttempts: 0, initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
          notifications: { taskComplete: false, question: false, error: false },
          language: 'zh',
        }),
      },
      messageStore: {
        fold: () => [],
        append: () => undefined,
        flush: () => undefined,
        snapshot: async () => undefined,
        digestOf: () => '',
      },
      changes: {
        noteTurnEnded: () => undefined,
        scanTurnEnd: async () => undefined,
        onTurnStart: async () => undefined,
        rebindRoot: async () => undefined,
        noteFileCapable: () => undefined,
        noteShellPaths: () => undefined,
        noteOpaqueWrite: () => undefined,
        noteEdit: () => undefined,
        noteToolTerminal: () => undefined,
      },
      turnInvariants: { observe: () => undefined },
      turnOrdering: {
        dropRetiredEvent: () => undefined,
        beforeEngineEvent: () => undefined,
        retireTurn: () => undefined,
        dispatchOwnerFor: () => undefined,
        completeTurnStart: () => ({ source: 'self-resumed' }),
      },
      lastUsageSnapshot,
      runtimeSnaps: new Map(),
      usageSeedCache: new Map(),
      foldPrevPlanMode: new Map(),
      seedPreserve: new Set(),
      seedErroredTurns: new Set(),
      seedInflight: new Map(),
      deferredCompletion: new Set(),
      userStopPending: new Set(),
      turnError: new Map(),
      goalStatus: new Map(),
      goalClocks: new Map(),
      goalDispatchInFlight: new Set(),
      steerCancelInFlight: new Map(),
      pendingGoalDoneMsg: new Map(),
      scanSettle: new Map(),
      retryChains: new Map(),
      retryPromptMarkers: new Map(),
      turnText: new Map(),
      turnOpen: new Set(),
      turnFresh: new Set(),
      turnFallback: new Map(),
      turnPlanDoc: new Map(),
      liveSnippets: new Map(),
      batchWindowMs: 16,
      isShuttingDown: () => false,
      getTarget: () => undefined,
      notify: () => undefined,
      uniqueWorktreeEntries: () => [],
      getBatchQueue: () => [],
      setBatchQueue: () => undefined,
      getBatchTimer: () => null,
      setBatchTimer: () => undefined,
      bgTasksFor: () => undefined,
      withSessionTurnId: (_id: string, ev: EngineEvent) => ev,
      observeAgyRecovery: () => undefined,
      unattendedAutoForAccountRecovery: () => false,
      trackTurnOutputDuration: (_id: string, ev: EngineEvent) => ev,
      trackUsageCheckpoint: () => undefined,
      noteAdapterUse: () => undefined,
      recordSubagentApplyEvidence: () => undefined,
      stampTurnClock: () => undefined,
      clearTurnClock: () => undefined,
      flushBackgroundUsage: () => undefined,
      markRetiredEpoch: () => undefined,
      bumpAdapterEpoch: () => 0,
      persistMetas: () => undefined,
      sweepIdleAdapters: () => undefined,
      flushEngineSubagentApply: () => undefined,
      deliverSessionSystemNote: () => undefined,
      getMessages: () => [],
      seedHistoryFor: async () => undefined,
      noteRuntimeSnap: () => undefined,
      syncContextWindowForModel: () => undefined,
      scheduleDeferredRealize: () => undefined,
      queueBgNotice: () => undefined,
      announceGoalDone: () => undefined,
      flushPendingSteerEcho: () => undefined,
      cancelPendingSteerEcho: () => undefined,
      notifyBuiltinMcpTurnEnded: () => undefined,
      replaySeedBudgetForSync: () => 0,
      queueSeedDocumentUpgrade: () => undefined,
      refreshTowerSnapshot,
      dropTowerSnapshot,
      emitLiveSnippet: () => undefined,
      emitLocal: (_id: string, ev: EngineEvent) => emitted.push(ev),
      forward: (_id: string, ev: EngineEvent) => {
        forwarded.push(ev);
      },
      onEngineEvent: () => undefined,
      prompt: async () => ({ delivered: true }),
    };

    const router = new SessionEventRouter(host);
    // 1) EngineStreamEvent: usage.update(size=0) 自动回填窗口
    router.onEngineEvent('s1', { type: 'usage.update', used: 256, size: 0 });
    expect(forwarded.at(-1)).toEqual({ type: 'usage.update', used: 256, size: 200_000 });
    // 2) ProductFeatureEvent: tower.update 经产品特性处理分支触发补拉/清理快照
    router.onEngineEvent('s1', { type: 'tower.update', active: true });
    router.onEngineEvent('s1', { type: 'tower.update', active: false });
    expect(refreshTowerSnapshot).toHaveBeenCalledWith('s1');
    expect(dropTowerSnapshot).toHaveBeenCalledWith('s1');
    // 3) HostSessionEvent: 三层分流直达 emitLocal / forward
    router.onEngineEvent('s1', { type: 'session.dispatching', active: true });
    expect(emitted.at(-1)).toEqual({ type: 'session.dispatching', active: true });
  });
});
