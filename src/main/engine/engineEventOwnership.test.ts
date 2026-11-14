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

import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import {
  ENGINE_EVENT_OWNERSHIP,
  engineEventOwnershipOf,
  isAdapterEngineEvent,
  isEngineStreamEvent,
  isHostSessionEvent,
  isProductFeatureEvent,
} from '../../shared/engineEventOwnership';

const ROOT = process.cwd();
const TYPES_SRC = readFileSync(join(ROOT, 'src', 'shared', 'types.ts'), 'utf8');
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
    expect(host.length).toBe(15);
    expect(product.length).toBe(6);

    // 三个子联合互不相交，且每一层成员与 OWNERSHIP 登记一致
    for (const k of engine) expect(OWNERSHIP[k], `${k} 应登记为 engine`).toBe('engine');
    for (const k of host) expect(OWNERSHIP[k], `${k} 应登记为 host`).toBe('host');
    for (const k of product) expect(OWNERSHIP[k], `${k} 应登记为 product`).toBe('product');

    // types.ts 保留 EngineEvent = EngineStreamEvent | HostSessionEvent | ProductFeatureEvent 作为唯一传输联合
    expect(TYPES_SRC).toMatch(/export type EngineEvent\s*=\s*EngineStreamEvent\s*\|\s*HostSessionEvent\s*\|\s*ProductFeatureEvent\s*;/);

    // 运行时真源表与类型守卫与 OWNERSHIP 逐项一致
    expect(ENGINE_EVENT_OWNERSHIP).toEqual(OWNERSHIP);
    expect(engineEventOwnershipOf({ type: 'turn.started', turnId: 1 })).toBe('engine');
    expect(isEngineStreamEvent({ type: 'turn.started', turnId: 1 })).toBe(true);
    expect(isHostSessionEvent({ type: 'cron.enqueue', text: 'hi' })).toBe(true);
    expect(isProductFeatureEvent({ type: 'swarm.update', active: true })).toBe(true);
    expect(isAdapterEngineEvent({ type: 'turn.started', turnId: 1 })).toBe(true);
    expect(isAdapterEngineEvent({ type: 'swarm.update', active: true })).toBe(true);
    expect(isAdapterEngineEvent({ type: 'cron.enqueue', text: 'hi' })).toBe(false);
  });
});
