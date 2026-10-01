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
  // ② 经共享构造器 `buildToolCard` 产卡（kimi 部分路径 / claude / codex / dsh）。
  // 子代理卡的**精确**判据（不是任意 tool.upsert —— 那是通用工具卡）：
  //   · `toolKind: 'task'`（kimi/codex/opencode/omp/agy/dsh 的字面量形态）；
  //   · `toolKind: subagent ? 'task' : kind`（claude 的三元形态，实测 2895 行）；
  //   · `type: 'subagents.update'`（角色配置回执族，codex/claude 另有）。
  // ⚠ 不能只认 `'task'`：dsh 的 `'task'` 还出现在 **backgroundKind（回合收尾原因）**
  //   与 `mapToolKind` 之外的地方 —— 但卡面判据只认 `toolKind: 'task'` 这个键值对。
  subagentCards: /toolKind:\s*(?:subagent\s*\?\s*)?'task'|type: 'subagents\.(update|conflict)'/,
  // 字段级细化面：证据 = 「该引擎走统一捕获器产出任务书」**或**「该引擎如实标注了
  // 字段缺席」。刻意**不含** `toolKind:'task'`（那会把 dsh 之外的一切都算命中，
  // 失去区分力）也不含 `buildToolContent`（各家都有它 —— 那是普通工具卡构造）。
  // 逐引擎实测：五家 native 经 captureTaskPrompt；agy 命中 bgTracking:'detached'；
  // dsh 两者都有（任务书走统一捕获器、mode='unknown' 的子代理标 detached）。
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
    // subagentCards：dsh 经 subagent 工具调用开子代理卡（toolKind='task'）。
    expect(ENGINE_CAPABILITIES.dsh.subagentCards.state).toBe('native');
    expect(readSrc('dsh')).toMatch(/toolKind:\s*'task'/);
    // subagentCardFields（字段级细化）：dsh 产卡且**如实标注缺席字段** —— 走统一捕获器
    // 拿任务书、对 mode='unknown' 的子代理标 detached、结算后读子会话补模型/过程/用量
    // （七格 native / 一格 unsupported，余下的 agentType 全链无此概念）。逐格理由在
    // `SUBAGENT_CARD_FIELDS.dsh`，此处只钉「证据正则的两端确实成立」。
    expect(ENGINE_CAPABILITIES.dsh.subagentCardFields.state).toBe('native');
    expect(ENGINE_CAPABILITIES.antigravity.subagentCardFields.state).toBe('native');
    for (const e of ['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh'] as const) {
      expect(ENGINE_CAPABILITIES[e].subagentCardFields.state, `${e}.subagentCardFields`).toBe('native');
      expect(readSrc(e), `${e} 应有 captureTaskPrompt`).toMatch(/captureTaskPrompt/);
    }
    // dsh 的 detached 标：mode='unknown' 的子代理（无终态通道）如实标注。
    expect(readSrc('dsh')).toMatch(/bgTracking:\s*'detached'/);
    // dsh **产**子代理过程流与用量：都来自结算后一次 `session/projections(childId)` 的
    // 子会话读回值（2026-09-30 起；映射形状的强锚点在 capability.subagentCard ——
    // `stats.totalTokens` 的实参必须是 `detail.totalTokens`，不得编造/估算）。
    expect(readSrc('dsh')).toMatch(/progress:/);
    expect(readSrc('dsh')).toMatch(/stats:\s*\{/);
    // steerAck：codex / dsh / **opencode** 声明 native（真发 steer.confirmed）。
    // opencode 2026-09-30 接入 v2 原生 steer：`session.inbox.delivered`（带 inboxID）
    // 即确认锚点 —— 该事件在 `KNOWN_IGNORED_SSE` 里已被移出并改为真处理。
    expect(ENGINE_CAPABILITIES.codex.steerAck.state).toBe('native');
    expect(ENGINE_CAPABILITIES.dsh.steerAck.state).toBe('native');
    expect(ENGINE_CAPABILITIES.opencode.steerAck.state).toBe('native');
    for (const e of ['kimi', 'omp', 'claude', 'antigravity'] as const) {
      expect(ENGINE_CAPABILITIES[e].steerAck.state, `${e}.steerAck`).toBe('emulated');
    }
  });
});
