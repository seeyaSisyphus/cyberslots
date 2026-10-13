/**
 * engineCapabilityAudit — 能力声明**与实例实况**的运行时一致性审计。
 *
 * ## 为什么需要它
 *
 * `src/shared/engineCapabilities.ts` 的声明是**静态**的（引擎级能力上限），而实例
 * 实况受 adapter **构造期版本门**影响（claude 旧 CLI 摘 `setGoal`、agy 旧版摘
 * `setGoal`/`controlGoal`）。两者不一致有两种方向：
 *
 *   · **声明 ⊇ 实况**（版本门向下修正）：**正常**，不是错误 —— 快照投影会如实
 *     反映「本实例没有该能力」；
 *   · **声明 ⊂ 实况**（实例有实现但声明 unsupported）：**声明错误**，会让快照位与
 *     旧推导分叉（`projectSessionCapabilities` 会给 false，而 `!!adapter.x` 给 true）。
 *
 * ## 纪律（方案约束 8）
 *
 * **生产环境发现不一致只落 compat-audit + 通知中心告警，绝不阻断会话启动与运行。**
 * 硬断言只跑在 typecheck / test / 开发期自检三处（见 `test/engineCapabilities.test.ts`）。
 * 故本模块**永不抛错**（与 `compatAudit.record` 同款尽力而为）。
 *
 * 去重：同一 (engine, face, code) 每个进程只告警一次 —— 会话频繁重建不该刷屏。
 */

import { compatAudit } from './compatAudit';
import { CAPABILITY_FACE_IDS, capabilityOf, FACE_ADAPTER_MEMBER, type CapabilityFaceId } from '@shared/engineCapabilities';
import type { EngineAdapter } from './EngineAdapter';
import type { EngineId } from '@shared/types';

/** 已告警指纹（进程级去重）。 */
const reported = new Set<string>();

/** 单次审计的结果（供测试与开发期自检断言）。 */
export interface CapabilityAuditFinding {
  engine: EngineId;
  face: CapabilityFaceId;
  code: 'UNSUPPORTED_WITH_IMPL' | 'DECLARED_NATIVE_WITHOUT_IMPL';
  detail: string;
}

/**
 * 审计一个 adapter 实例：把「声明 ↔ 实例实况」的矛盾找出来。
 *
 * @param engine 引擎 id
 * @param adapter 刚构造好的适配器（**未 start** 即可审计 —— 版本门在构造期完成）
 * @param deps 注入点（测试用；缺省走真实 compatAudit）
 */
export function auditAdapterCapabilities(
  engine: EngineId,
  adapter: EngineAdapter,
  deps?: {
    record?: (engine: EngineId, kind: 'unknown-event' | 'rejected-method' | 'parse-error', detail: string) => void;
    notify?: (title: string, body: string) => void;
    /** 是否已告警过（去重）；缺省用进程级 Set。 */
    seen?: (key: string) => boolean;
    markSeen?: (key: string) => void;
  },
): CapabilityAuditFinding[] {
  const findings: CapabilityAuditFinding[] = [];
  const record = deps?.record ?? ((e, kind, detail) => compatAudit.record(e, kind, detail));
  const seen = deps?.seen ?? ((k: string) => reported.has(k));
  const markSeen = deps?.markSeen ?? ((k: string) => reported.add(k));

  // 实例实况判据 = **成员存在性**（`FACE_ADAPTER_MEMBER` 给的实现标识）。多数面标的是
  // `EngineAdapter` 接口上的可选方法；`commandCatalog`（引擎命令目录读取）标的是适配器
  // **内部**的读取方法（接口上没有「读目录」这一可选方法）—— 核对方式完全相同：有该方法
  // 才说明本端真的去读引擎目录（声明 native 而方法缺失即 `DECLARED_NATIVE_WITHOUT_IMPL`，
  // 正是契约 282 要区分的「本端没读」）。emulated 的引擎（目录经服务端推送/本端合成）
  // 运行时走推送/合成路径（本面 meta.seam 仍为 adapter-method，用于成员存在性核对），
  // **不得**有该方法，其真实路径由各自的行为锚点举证。
  const has = (member: string): boolean => !!(adapter as unknown as Record<string, unknown>)[member];

  for (const face of CAPABILITY_FACE_IDS) {
    const decl = capabilityOf(engine, face);
    if (!decl) continue;
    const member = FACE_ADAPTER_MEMBER[face];
    if (!member) continue; // 非 adapter 接缝（client-path / event-family）：无从核对
    const impl = has(member);

    // 方向 ①：声明 unsupported 但实例有实现 —— 声明错误（且会让快照位分叉）。
    if (decl.state === 'unsupported' && impl) {
      findings.push({
        engine,
        face,
        code: 'UNSUPPORTED_WITH_IMPL',
        detail: `声明 unsupported 但实例有 ${member} —— 声明与实况矛盾（快照位会与旧推导分叉）`,
      });
    }
    // 方向 ②：声明 native 但实例无实现 —— 只在**非版本门**情形下才是错误；
    // 版本门（claude/agy 旧 CLI）造成的缺失是预期降级，故仅当该引擎**无已知版本门**
    // 时才记账。已知版本门引擎的清单是显式的（见 VERSION_GATED）。
    if (decl.state === 'native' && !impl && !VERSION_GATED.has(engine)) {
      findings.push({
        engine,
        face,
        code: 'DECLARED_NATIVE_WITHOUT_IMPL',
        detail: `声明 native 但实例无 ${member}，且该引擎不在版本门名单 —— 声明或实现漏了一处`,
      });
    }
  }

  for (const f of findings) {
    const key = `${f.engine}|${f.face}|${f.code}`;
    if (seen(key)) continue;
    markSeen(key);
    // 只落审计 + 告警：**绝不抛错**（约束 8）。
    record(f.engine, 'rejected-method', `capability-decl-drift: ${f.code} ${f.face}`);
    try {
      deps?.notify?.('引擎能力声明与实况不一致', `${f.engine} · ${f.face}：${f.detail}`);
    } catch {
      /* 告警失败不影响会话 */
    }
  }
  return findings;
}

/**
 * 有**已知构造期版本门**的引擎：这些引擎的 adapter 会在旧 CLI 版本下主动摘掉
 * 方法（实例属性遮蔽原型方法），故「声明 native 但实例无实现」是**预期降级**，
 * 不记为声明漂移。
 *
 * 名单来源（实施时逐一核实）：
 *   · claude —— `claudeSupportsGoalCommand(opts.cliEntry)` 为假时摘 setGoal/controlGoal；
 *   · antigravity —— `agySupportsGoalCommand(opts.cliPath)` 为假时同样摘除。
 */
export const VERSION_GATED: ReadonlySet<EngineId> = new Set<EngineId>(['claude', 'antigravity']);

/** 仅供测试：清空去重表。 */
export function __resetCapabilityAuditDedupe(): void {
  reported.clear();
}
