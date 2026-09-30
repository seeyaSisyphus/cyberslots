/**
 * 声明 ↔ 源码**发射点**的独立对账（事件型面）。
 *
 * 为什么单独一条：`checkCapabilityConsistency` 只核「命令型面的方法存在性」与
 * 「锚点存在性」，**不核事件型面**（事件型面没有方法可查）。本测试补上那半边：
 * 逐格核对事件型面的声明与 adapter 源码里的**真实发射点**是否一致。
 *
 * 判据（三分）：
 *   · `native`      → 源码里**必须**有该事件族的发射证据；
 *   · `emulated`    → 源码里**必须没有**原生发射点（有降级路径即可，那由 via 锚点核）；
 *   · `unsupported` → 源码里**必须没有**该事件族的发射证据。
 *
 * 「发射证据」的口径按面而异：多数是 `type: '<事件名>'` 字面量；子代理卡一类
 * 经共享构造器 `buildToolCard` 产出（不是字面量），故按构造器名判。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CAPABILITY_FACE_META, ENGINE_CAPABILITIES, type CapabilityFaceId } from '@shared/engineCapabilities';
import type { EngineId } from '@shared/types';

const ROOT = process.cwd();
const ENGINES: readonly EngineId[] = ['kimi', 'codex', 'opencode', 'omp', 'antigravity', 'claude', 'dsh'];

const ADAPTER_SRC: Record<EngineId, string> = {
  kimi: 'src/main/engine/kimi/KimiKapAdapter.ts',
  codex: 'src/main/engine/codex/CodexAdapter.ts',
  opencode: 'src/main/engine/opencode/OpencodeAdapter.ts',
  omp: 'src/main/engine/omp/OmpAdapter.ts',
  antigravity: 'src/main/engine/antigravity/AntigravityAdapter.ts',
  claude: 'src/main/engine/claude/ClaudeAdapter.ts',
  dsh: 'src/main/engine/dsh/DshAdapter.ts',
};

/**
 * 事件型面 → 「该引擎真会产出该面」的源码证据。
 * 子代理卡特殊：经共享构造器 `buildToolCard` 产卡（非字面量事件名）。
 */
const EMIT_EVIDENCE: Record<string, RegExp> = {
  planStream: /type: 'plan\.(document|update)'/,
  backgroundLedger: /type: 'background\.status'/,
  usageMetering: /type: 'usage\.update'/,
  goalState: /type: 'goal\.update'/,
  swarmState: /type: 'swarm\.update'/,
  // 子代理卡两条产出路径：① 直接 emit `tool.upsert`（agy/kimi 等）；
  // ② 经共享构造器 `buildToolCard` 产卡（kimi 部分路径 / claude / codex）。
  // 子代理卡的**精确**判据（不是任意 tool.upsert —— 那是通用工具卡）：
  //   · `toolKind: 'task'`（kimi/codex/opencode/omp/agy 的字面量形态）；
  //   · `toolKind: subagent ? 'task' : kind`（claude 的三元形态，实测 2895 行）；
  //   · `type: 'subagents.update'`（角色配置回执族，codex/claude 另有）。
  // ⚠ 不能只认 `'task'`：dsh 的 `'task'` 是 **backgroundKind（回合收尾原因）**，
  //   与子代理卡无关 —— 这正是「按字面量宽搜会假阳性」的实例。
  subagentCards: /toolKind:\s*(?:subagent\s*\?\s*)?'task'|type: 'subagents\.(update|conflict)'/,
  // 字段级细化面：证据 = 「该引擎走统一捕获器产出任务书」**或**「该引擎是唯一需要
  // 显式标注无终态通道的 agy」。刻意**不含** `toolKind:'task'`（那会把 dsh 之外的一切
  // 都算命中，失去区分力）也不含 `buildToolContent`（dsh 有它 —— 那是普通工具卡构造）。
  // 逐引擎实测：五家 native 经 captureTaskPrompt；agy 命中 bgTracking:'detached'；dsh 两者皆无。
  subagentCardFields: /captureTaskPrompt|bgTracking:\s*'detached'/,
  thinkingTier: /type: 'thinking\.update'/,
  steerAck: /type: 'steer\.confirmed'/,
  contextLostSignal: /type: 'session\.contextLost'/,
  askUserForm: /type: 'permission\.request'/,
};

const readSrc = (engine: EngineId): string => readFileSync(join(ROOT, ADAPTER_SRC[engine]), 'utf8');

describe('事件型面 · 声明 ↔ 源码发射点对账', () => {
  const eventFaces = (Object.keys(CAPABILITY_FACE_META) as CapabilityFaceId[]).filter(
    (f) => CAPABILITY_FACE_META[f].seam === 'event-family',
  );

  it('★ 断言覆盖面：事件型面都有证据模式（防漏配导致空转）', () => {
    expect(eventFaces.length).toBeGreaterThan(0);
    for (const f of eventFaces) {
      expect(EMIT_EVIDENCE[f], `${f} 缺证据模式`).toBeDefined();
    }
  });

  it('★ 逐格：native 必须有发射证据；unsupported / emulated 必须没有', () => {
    const problems: string[] = [];
    for (const engine of ENGINES) {
      const src = readSrc(engine);
      for (const face of eventFaces) {
        const re = EMIT_EVIDENCE[face]!;
        const emitted = re.test(src);
        const state = ENGINE_CAPABILITIES[engine][face].state;
        if (state === 'native' && !emitted) {
          problems.push(`${engine}.${face}: 声明 native 但源码无发射证据`);
        }
        if (state === 'unsupported' && emitted) {
          problems.push(`${engine}.${face}: 声明 unsupported 但源码有发射证据`);
        }
        if (state === 'emulated' && emitted) {
          problems.push(`${engine}.${face}: 声明 emulated 但源码有原生发射证据 —— 应改 native`);
        }
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('★ 关键格复核（易错处，逐格钉死）', () => {
    // thinkingTier：只有 omp 是 native（唯一把档位值域当一等事件的引擎）。
    expect(ENGINE_CAPABILITIES.omp.thinkingTier.state).toBe('native');
    for (const e of ['kimi', 'codex', 'opencode', 'claude', 'dsh', 'antigravity'] as const) {
      expect(ENGINE_CAPABILITIES[e].thinkingTier.state, `${e}.thinkingTier`).toBe('unsupported');
    }
    // askUserForm：agy 有 answerPermission 方法但**不发射** permission.request → unsupported。
    expect(ENGINE_CAPABILITIES.antigravity.askUserForm.state).toBe('unsupported');
    expect(readSrc('antigravity')).not.toMatch(/type: 'permission\.request'/);
    // usageMetering / backgroundLedger：agy 无发射点。
    expect(readSrc('antigravity')).not.toMatch(/type: 'usage\.update'/);
    expect(readSrc('antigravity')).not.toMatch(/type: 'background\.status'/);
    // backgroundLedger：dsh 无发射点。
    expect(readSrc('dsh')).not.toMatch(/type: 'background\.status'/);
    // subagentCards：dsh 的 mapToolKind 无 'task' 类 → 不产子代理卡。
    expect(ENGINE_CAPABILITIES.dsh.subagentCards.state).toBe('unsupported');
    expect(readSrc('dsh')).not.toMatch(/return 'task'/);
    // subagentCardFields（字段级细化）：dsh 不产（与 subagentCards 同源）；agy 产卡
    // 故 native（**不是 emulated** —— 它没有「客户端补出缺失字段」的降级路径，字段缺席
    // 是协议事实）。证据正则的两端都钉死：五家经 captureTaskPrompt、agy 走 detached、
    // dsh 两者皆无。防日后有人把正则改宽（例如加回 `toolKind:'task'`）时这里先炸。
    expect(ENGINE_CAPABILITIES.dsh.subagentCardFields.state).toBe('unsupported');
    expect(ENGINE_CAPABILITIES.antigravity.subagentCardFields.state).toBe('native');
    for (const e of ['kimi', 'codex', 'opencode', 'omp', 'claude'] as const) {
      expect(ENGINE_CAPABILITIES[e].subagentCardFields.state, `${e}.subagentCardFields`).toBe('native');
      expect(readSrc(e), `${e} 应有 captureTaskPrompt`).toMatch(/captureTaskPrompt/);
    }
    expect(readSrc('dsh')).not.toMatch(/captureTaskPrompt/);
    expect(readSrc('dsh')).not.toMatch(/bgTracking:\s*'detached'/);
    // steerAck：只有 codex / dsh 声明 native（真发 steer.confirmed）。
    expect(ENGINE_CAPABILITIES.codex.steerAck.state).toBe('native');
    expect(ENGINE_CAPABILITIES.dsh.steerAck.state).toBe('native');
    for (const e of ['kimi', 'opencode', 'omp', 'claude', 'antigravity'] as const) {
      expect(ENGINE_CAPABILITIES[e].steerAck.state, `${e}.steerAck`).toBe('emulated');
    }
  });
});
