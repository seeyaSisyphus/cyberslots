/**
 * 事件型面与参数型面的能力矩阵对账（运行时语义 + 负向防越界）。
 *
 * 设计原则（v2 解耦）：
 *   1. **解除 `native` 面的源码正字面量锁**：不再用正字面量正则锁 `*Adapter.ts` /
 *      `EVIDENCE_EXTRA_FILES` 的内部实现写法 —— 适配器可以把编码/发射下沉到
 *      `src/main/engine/ir/`、`lifecycle/` 或 shared 内核，而不会触发假红；
 *   2. **`unsupported` / `emulated` 负向 directory 守卫**：按 `src/main/engine/<engine>/`
 *      递归扫描全部非测试 `.ts` 文件（去注释、无手动额外清单与重复键），禁止声明
 *      `unsupported` 或 `emulated` 的引擎私自发射对应事件族；
 *   3. **`emulated` `via` + `anchor` 校验**：每个 `emulated` 格必须声明非空 `via`，若带
 *      `anchor` 必须真实存在于磁盘；
 *   4. **`native` 运行时校验**：所有 `native` 事件族均须绑定可执行的运行时行为锚点测试
 *      （`anchorExists`），并与 `test/snapshots/<engine>/<scenario>/expected.json` 实际产出的
 *      `EngineEvent` 事件族交叉对账（真发出来的事件绝不能在矩阵里写成 `unsupported`）；
 *   5. **参数型面（`askUserFreeText`）**：保留对 free-text `note` 消费的逐格与防伪回归守卫。
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_FACE_IDS,
  CAPABILITY_FACE_META,
  ENGINE_CAPABILITIES,
  type CapabilityFace,
} from '../src/shared/engineCapabilities';
import type { EngineId, PartialEngineMap } from '../src/shared/types';
import { listScenarios } from './snapshot/replay';

const PARITY_ENGINES: readonly EngineId[] = [
  'kimi',
  'codex',
  'opencode',
  'omp',
  'antigravity',
  'claude',
  'dsh',
  'pi',
  'qoder',
];

const REPO_ROOT = path.resolve(__dirname, '..');

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function readRepoSource(relPath: string): string | undefined {
  const full = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(full)) return undefined;
  return fs.readFileSync(full, 'utf8');
}

/** 递归收集 `src/main/engine/<engine>/` 下全部非测试 `.ts` 源码（消除手工清单漏记/重复键）。 */
function collectEngineNonTestFiles(engine: EngineId): string[] {
  const root = path.join(REPO_ROOT, 'src/main/engine', engine);
  const out: string[] = [];
  function walk(dir: string): void {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'fixtures' || entry.name === 'node_modules') continue;
        walk(full);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
        out.push(path.relative(REPO_ROOT, full).replace(/\\/g, '/'));
      }
    }
  }
  walk(root);
  return out.sort();
}

function readEngineNonTestCode(engine: EngineId): string {
  return collectEngineNonTestFiles(engine)
    .map((rel) => stripComments(readRepoSource(rel) ?? ''))
    .join('\n');
}

/** `unsupported` / `emulated` 负向禁排守卫：覆盖 EngineEvent `type:` 与 Canonical IR `kind:` 双通道。 */
const NEGATIVE_EVENT_GUARDS: Record<string, RegExp> = {
  planStream: /(?:type:\s*['"]plan\.(?:document|update)['"]|kind:\s*['"]plan\.(?:update|document)['"])/,
  backgroundLedger: /(?:type:\s*['"]background\.status['"]|kind:\s*['"]background\.(?:status|task\.upsert|task\.settled)['"])/,
  turnEnvelope:
    /stopReason:\s*['"]background['"]|openSpontaneousTurn\(|beginInjectedTurn\(|adoptSelfResumedTurn\(|ensureSpontaneousTurn\(/,
  usageMetering: /(?:type|kind):\s*['"]usage\.update['"]/,
  goalState: /(?:type|kind):\s*['"]goal\.update['"]/,
  swarmState: /(?:type|kind):\s*['"]swarm\.update['"]/,
  towerState: /(?:type|kind):\s*['"]tower\.update['"]/,
  subagentCards:
    /toolKind:\s*(?:subagent\s*\?\s*)?['"]task['"]|(?:type|kind):\s*['"]subagents\.(?:update|conflict)['"]/,
  subagentCardFields: /captureTaskPrompt|bgTracking:\s*['"]detached['"]/,
  thinkingTier: /(?:type|kind):\s*['"]thinking\.update['"]/,
  steerAck: /(?:type|kind):\s*['"]steer\.confirmed['"]/,
  contextLostSignal: /(?:type:\s*['"]session\.contextLost['"]|kind:\s*['"]context\.lost['"])/,
  askUserForm: /isQuestion:\s*true/,
};

/** 锚点测试体语义守卫：断言每个 `native` 锚点不只是“标题字符串存在”，而真正在断言对应运行时事件族。 */
const ANCHOR_FACE_ASSERTION_GUARDS: Record<CapabilityFace, RegExp> = {
  planStream: /plan\.(?:update|document)|todowrite|ExitPlanMode|plan_doc/i,
  backgroundLedger: /background\.(?:status|task)|turn\.ended|stopReason/,
  turnEnvelope: /turn\.(?:started|ended)|stopReason|background/,
  usageMetering: /usage\.update|turn\.ended|usage/i,
  goalState: /goal\.update|goal_objective/i,
  swarmState: /swarm\.update|swarm_mode/i,
  towerState: /tower\.update|tower_mode/i,
  subagentCards: /toolKind:\s*['"]task['"]|tool\.upsert|subagents\.|transcript/i,
  subagentCardFields: /subagent|taskPrompt|transcriptIds|bgTracking|agentType/i,
  thinkingTier: /thinking\.update|reasoning/i,
  steerAck: /steer\.confirmed|steer/i,
  contextLostSignal: /session\.contextLost|contextLost/i,
  askUserForm: /permission\.request|isQuestion|ask_user|elicitation|questions/i,
  askUserFreeText: /note|custom|rawNote|placeholder|prefill/i,
};

/**
 * 允许暂缺录制场景覆蓋的 `(engine, face)`（必须同时有 verified native anchor，
 * 且一旦录制快照中出现该事件族就会立刻报「豁免已过期」，防止陈旧豁免残留）。
 */
const SNAPSHOT_UNRECORDED_NATIVE_CELLS: PartialEngineMap<Readonly<Partial<Record<CapabilityFace, string>>>> = {
  kimi: {
    planStream: 'KAP wire corpus lacks plan tool write_plan frame; covered by executable anchor',
    turnEnvelope: 'KAP wire corpus has no spontaneous background turn; covered by executable anchor',
    goalState: 'KAP wire corpus lacks goal/profile objective flow; covered by executable anchor',
    swarmState: 'KAP wire corpus lacks swarm toggle; covered by executable anchor',
    towerState: 'KAP wire corpus lacks tower toggle; covered by executable anchor',
  },
  codex: {
    subagentCardFields: 'codex subagent wire snapshot emits task card without subagent metadata object; covered by subagentCard anchor',
    steerAck: 'codex steer wire snapshot did not record pending drain steer.confirmed; covered by executable anchor',
  },
  opencode: {
    steerAck: 'opencode steer wire snapshot lacks steer.confirmed ack; covered by executable anchor',
  },
  omp: {
    planStream: 'omp wire corpus lacks todo_write plan frames; covered by executable anchor',
    goalState: 'omp wire corpus lacks goal_update frames; covered by executable anchor',
    thinkingTier: 'omp wire corpus lacks get_thinking_levels frames; covered by executable anchor',
  },
  antigravity: {
    planStream: 'antigravity wire corpus lacks todo/plan frames; covered by executable anchor',
    turnEnvelope: 'antigravity wire corpus has no spontaneous continuation turn; covered by AntigravityAdapter continuation anchor',
  },
  claude: {
    planStream: 'claude plan snapshot only flips permission mode without ExitPlanMode doc; covered by executable anchor',
    steerAck: 'claude steer wire snapshot lacks steer.confirmed ack; covered by executable anchor',
  },
  dsh: {
    planStream: 'dsh plan snapshot flips plan/mode without plan document/todo items; covered by executable anchor',
    turnEnvelope: 'dsh wire corpus has no spontaneous background continuation turn; covered by executable anchor',
    subagentCards: 'dsh wire sanitizer masks subagent toolName token; covered by executable anchor & subagent/catalog protocol test',
    subagentCardFields: 'dsh wire sanitizer masks subagent toolName token; covered by subagentCard anchor',
    steerAck: 'dsh steer wire snapshot lacks steer.confirmed ack; covered by executable anchor',
  },
  pi: {
    askUserForm: 'pi 6-scenario wire corpus has no extension_ui question; covered by executable anchor',
    turnEnvelope: 'pi 6-scenario wire corpus has no async background follow-up turn; covered by executable anchor',
    thinkingTier: 'pi 6-scenario wire corpus has no set_thinking_level switch; covered by executable anchor',
  },
  qoder: {
    planStream: 'qoder 7-scenario wire corpus has no session/update.plan frame; covered by executable anchor',
  },
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 从锚点测试源码中按括号配对完整提取对应的 `it(...)`/`test(...)` 块（支持直接字面量或三元标题）。 */
function extractAnchorTestBlock(source: string, title: string): string | undefined {
  const titleRe = new RegExp(`['"\`]${escapeRegExp(title)}['"\`]`);
  const titleMatch = titleRe.exec(source);
  if (!titleMatch) return undefined;

  const prefix = source.slice(0, titleMatch.index);
  const callRe = /\b(?:it|test)(?:\.skip|\.only)?\s*\(/g;
  let callStart = -1;
  let callOpenParen = -1;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(prefix)) !== null) {
    callStart = m.index;
    callOpenParen = m.index + m[0].length - 1;
  }
  if (callStart < 0 || callOpenParen < 0) return undefined;

  let i = callOpenParen + 1;
  let depth = 1;
  let inStr: string | null = null;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (inStr) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === inStr) inStr = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch;
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    i += 1;
  }
  if (depth !== 0) return undefined;
  return source.slice(callStart, i);
}

const EVENT_FAMILY_FACES: readonly CapabilityFace[] = CAPABILITY_FACE_IDS.filter(
  (f) => CAPABILITY_FACE_META[f].seam === 'event-family',
);

interface RawEventLike {
  type?: string;
  stopReason?: string;
  toolKind?: string;
  isQuestion?: boolean;
  usage?: unknown;
  subagent?: Record<string, unknown>;
  content?: { subagent?: Record<string, unknown> };
}

/** 从全 9 引擎快照 `expected.json` 提取运行时发射的规范化 `EngineEvent`（含 array / events[] / eventTypes[] / omp counts+endings / messages）。 */
function loadSnapshotEngineEvents(engine: EngineId): RawEventLike[] {
  const out: RawEventLike[] = [];
  for (const scenario of listScenarios(engine)) {
    const expPath = path.join(REPO_ROOT, 'test/snapshots', engine, scenario, 'expected.json');
    if (!fs.existsSync(expPath)) continue;
    const parsed: unknown = JSON.parse(fs.readFileSync(expPath, 'utf8'));
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item !== 'object' || item === null) continue;
        const obj = item as RawEventLike & { kind?: string };
        // 仅识别标准化 `EngineEvent`（带 `type` 字段），不把 dsh normalize-only 协议项（带 `kind`）混算
        if (typeof obj.type === 'string' && !('kind' in obj)) {
          out.push(obj);
        }
      }
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const root = parsed as {
      eventTypes?: unknown;
      events?: unknown;
      messages?: unknown;
    };
    if (Array.isArray(root.eventTypes)) {
      for (const t of root.eventTypes) {
        if (typeof t === 'string') out.push({ type: t });
      }
    }
    if (Array.isArray(root.events)) {
      for (const item of root.events) {
        if (typeof item !== 'object' || item === null) continue;
        const obj = item as RawEventLike & { kind?: string };
        if (typeof obj.type === 'string' && !('kind' in obj)) out.push(obj);
      }
    } else if (typeof root.events === 'object' && root.events !== null) {
      const ompEvents = root.events as {
        counts?: Record<string, unknown>;
        endings?: Array<{ stopReason?: string; usage?: unknown }>;
      };
      if (ompEvents.counts && typeof ompEvents.counts === 'object') {
        for (const [type, count] of Object.entries(ompEvents.counts)) {
          if (Number(count) > 0) out.push({ type });
        }
      }
      if (Array.isArray(ompEvents.endings)) {
        for (const ending of ompEvents.endings) {
          out.push({
            type: 'turn.ended',
            stopReason: ending.stopReason,
            usage: ending.usage,
          });
        }
      }
    }
    if (Array.isArray(root.messages)) {
      for (const msg of root.messages) {
        if (typeof msg !== 'object' || msg === null) continue;
        const m = msg as {
          kind?: string;
          toolKind?: string;
          subagent?: Record<string, unknown>;
        };
        if (m.kind === 'ask_user') out.push({ type: 'permission.request', isQuestion: true });
        if (m.kind === 'plan') out.push({ type: 'plan.update' });
        if (m.kind === 'tool_call' && m.toolKind === 'task') {
          out.push({
            type: 'tool.upsert',
            toolKind: 'task',
            ...(m.subagent && typeof m.subagent === 'object' ? { subagent: m.subagent } : {}),
          });
        }
      }
    }
  }
  return out;
}

/** 把运行时 `EngineEvent` 归入对应的 `event-family` 能力面。 */
function inferObservedEventFaces(events: readonly RawEventLike[]): Set<CapabilityFace> {
  const seen = new Set<CapabilityFace>();
  for (const ev of events) {
    if (ev.type === 'plan.update' || ev.type === 'plan.document') seen.add('planStream');
    if (ev.type === 'background.status' || ev.type === 'background.task.upsert') seen.add('backgroundLedger');
    if (ev.type === 'turn.ended' && ev.stopReason === 'background') seen.add('turnEnvelope');
    if (ev.type === 'usage.update' || (ev.type === 'turn.ended' && ev.usage !== null && ev.usage !== undefined)) {
      seen.add('usageMetering');
    }
    if (ev.type === 'goal.update') seen.add('goalState');
    if (ev.type === 'swarm.update') seen.add('swarmState');
    if (ev.type === 'tower.update') seen.add('towerState');
    if (ev.type === 'subagents.update' || ev.type === 'subagents.conflict') seen.add('subagentCards');
    if (ev.type === 'tool.upsert' && ev.toolKind === 'task') {
      seen.add('subagentCards');
      const subagentObj = ev.subagent ?? ev.content?.subagent;
      if (subagentObj && typeof subagentObj === 'object') seen.add('subagentCardFields');
    }
    if (ev.type === 'thinking.update') seen.add('thinkingTier');
    if (ev.type === 'steer.confirmed') seen.add('steerAck');
    if (ev.type === 'session.contextLost') seen.add('contextLostSignal');
    if (ev.type === 'permission.request' && ev.isQuestion === true) seen.add('askUserForm');
  }
  return seen;
}

describe('事件型面 · 声明 ↔ 运行时行为 / 负向目录禁排对账', () => {
  it('★ 覆盖面：每个 event-family 面都有负向禁排规则（防新增面漏核）', () => {
    for (const face of EVENT_FAMILY_FACES) {
      expect(NEGATIVE_EVENT_GUARDS[face], `${face} 缺负向守卫正则`).toBeDefined();
    }
    expect(PARITY_ENGINES).toHaveLength(9);
  });

  it('★ 目录发现无漏网：qoder / antigravity / pi 子目录文件全部纳入扫描（无手工清单覆盖冲突）', () => {
    const qoderFiles = collectEngineNonTestFiles('qoder');
    expect(qoderFiles).toContain('src/main/engine/qoder/QoderAdapter.ts');
    expect(qoderFiles).toContain('src/main/engine/qoder/qoderToolPatch.ts');
    expect(qoderFiles).toContain('src/main/engine/qoder/qoderProtocol.ts');

    const agyFiles = collectEngineNonTestFiles('antigravity');
    expect(agyFiles).toContain('src/main/engine/antigravity/AntigravityAdapter.ts');
    expect(agyFiles).toContain('src/main/engine/antigravity/antigravityElicitation.ts');
  });

  it('★ 逐格（unsupported / emulated）：引擎目录非测试源码不得发射对应事件族', () => {
    for (const engine of PARITY_ENGINES) {
      const code = readEngineNonTestCode(engine);
      expect(code.length, `${engine} 非测试源码不应为空`).toBeGreaterThan(0);

      for (const face of EVENT_FAMILY_FACES) {
        const entry = ENGINE_CAPABILITIES[engine][face];
        if (entry.state === 'unsupported' || entry.state === 'emulated') {
          const guard = NEGATIVE_EVENT_GUARDS[face];
          expect(
            guard.test(code),
            `${engine}.${face}=${entry.state}，但 src/main/engine/${engine}/ 命中禁排模式 ${guard}`,
          ).toBe(false);
        }
      }
    }
  });

  it('★ 逐格（emulated）：必须声明非空 via；带 anchor 时锚点测试体真实存在且未被跳过', () => {
    for (const engine of PARITY_ENGINES) {
      for (const face of CAPABILITY_FACE_IDS) {
        const entry = ENGINE_CAPABILITIES[engine][face];
        if (entry.state !== 'emulated') continue;
        expect(entry.via?.trim(), `${engine}.${face} 声明 emulated 必须写清 via 依据`).toBeTruthy();
        if (entry.anchor) {
          const src = stripComments(readRepoSource(entry.anchor.file) ?? '');
          const block = extractAnchorTestBlock(src, entry.anchor.title);
          expect(
            block,
            `${engine}.${face} 的 anchor 测试块不存在: ${entry.anchor.file} :: ${entry.anchor.title}`,
          ).toBeDefined();
          if (block) {
            expect(block).not.toMatch(/^\s*(?:it|test)\.skip\b/);
            expect(block).toMatch(/\bexpect\s*\(/);
          }
        }
      }
    }
  });

  it('★ 逐格（native）：锚点测试体必须真实断言对应事件族，而非仅标题字符串存在', () => {
    for (const engine of PARITY_ENGINES) {
      for (const face of EVENT_FAMILY_FACES) {
        const entry = ENGINE_CAPABILITIES[engine][face];
        if (entry.state !== 'native') continue;
        expect(
          entry.anchor,
          `${engine}.${face}=native 缺少运行时行为 anchor（不允许裸无锚点放行）`,
        ).toBeDefined();
        if (!entry.anchor) continue;
        const src = stripComments(readRepoSource(entry.anchor.file) ?? '');
        const block = extractAnchorTestBlock(src, entry.anchor.title);
        expect(
          block,
          `${engine}.${face} 的运行时行为 anchor 测试块缺失: ${entry.anchor.file} :: ${entry.anchor.title}`,
        ).toBeDefined();
        if (!block) continue;
        expect(block, `${engine}.${face} 锚点不得被 skip`).not.toMatch(/^\s*(?:it|test)\.skip\b/);
        expect(block, `${engine}.${face} 锚点测试体必须含 expect() 断言`).toMatch(/\bexpect\s*\(/);
        expect(
          block,
          `${engine}.${face} 锚点测试体未验证 ${face} 对应事件族或协议特征`,
        ).toMatch(ANCHOR_FACE_ASSERTION_GUARDS[face]);
      }
    }
  });

  it('★ 运行时快照明细（expected.json）：全 9 引擎均非空且实际发出的事件族绝不能在矩阵中标为 unsupported/emulated；未豁免的 native 面必须真有事件产出', () => {
    for (const engine of PARITY_ENGINES) {
      const events = loadSnapshotEngineEvents(engine);
      expect(events.length, `${engine} 快照 expected.json 解析出的 EngineEvent 集合不得为空（禁止静默跳过）`).toBeGreaterThan(0);
      const observedFaces = inferObservedEventFaces(events);
      for (const face of observedFaces) {
        const state = ENGINE_CAPABILITIES[engine][face].state;
        expect(
          state,
          `${engine} 快照 expected.json 实际发出了 ${face} 事件，矩阵却标为 ${state}`,
        ).toBe('native');
      }

      const exemptions = SNAPSHOT_UNRECORDED_NATIVE_CELLS[engine] ?? {};
      for (const face of EVENT_FAMILY_FACES) {
        const state = ENGINE_CAPABILITIES[engine][face].state;
        const exemption = exemptions[face];
        if (exemption !== undefined) {
          expect(state, `${engine}.${face} 已不在 matrix 中为 native，请删除快照豁免`).toBe('native');
          expect(
            observedFaces.has(face),
            `${engine}.${face} 已能在录制快照中观测到事件产出，请移除 SNAPSHOT_UNRECORDED_NATIVE_CELLS 中的陈旧豁免`,
          ).toBe(false);
          continue;
        }
        if (state === 'native') {
          expect(
            observedFaces.has(face),
            `${engine}.${face}=native 且未声明录制缺口豁免，但所有已录制快照 expected.json 均未产出该事件族`,
          ).toBe(true);
        }
      }
    }
  });

  it('★ 剥注释与负向辨别有效（覆盖 type: 与 Canonical IR kind: 发射，防正则失效导致门禁瞎掉）', () => {
    expect(NEGATIVE_EVENT_GUARDS.steerAck.test(stripComments("// this.emit({ type: 'steer.confirmed' })"))).toBe(false);
    expect(NEGATIVE_EVENT_GUARDS.steerAck.test(stripComments("/* type: 'steer.confirmed' */"))).toBe(false);
    expect(NEGATIVE_EVENT_GUARDS.steerAck.test(stripComments("this.emit({ type: 'steer.confirmed' });"))).toBe(true);
    expect(NEGATIVE_EVENT_GUARDS.steerAck.test("frames.push({ kind: 'steer.confirmed', turnId: 1 })")).toBe(true);
    expect(NEGATIVE_EVENT_GUARDS.planStream.test("frames.push({ kind: 'plan.update', entries: [] })")).toBe(true);
    expect(NEGATIVE_EVENT_GUARDS.backgroundLedger.test("frames.push({ kind: 'background.status', alive: 1 })")).toBe(true);
    expect(NEGATIVE_EVENT_GUARDS.goalState.test("frames.push({ kind: 'goal.update', goal: null })")).toBe(true);
    expect(NEGATIVE_EVENT_GUARDS.contextLostSignal.test("frames.push({ kind: 'context.lost', reason: 'x' })")).toBe(true);
    expect(NEGATIVE_EVENT_GUARDS.subagentCards.test('toolKind: kind,\n  status,')).toBe(false);
    expect(NEGATIVE_EVENT_GUARDS.subagentCards.test("emitTool({ toolKind: 'task', status: 'running' })")).toBe(true);
    expect(NEGATIVE_EVENT_GUARDS.turnEnvelope.test("this.emit({ type: 'turn.ended', stopReason: 'background' });")).toBe(true);
    expect(NEGATIVE_EVENT_GUARDS.turnEnvelope.test("this.emit({ type: 'turn.ended', stopReason: 'completed' });")).toBe(false);
  });
});

// ---------------------------------------------------------------- 参数型面：askUserFreeText

const FREE_TEXT_EVIDENCE =
  /noteText\s*=\s*note\?\.trim\(\)|value:\s*noteText\s*\?\?\s*\(Array\.isArray|elicitationValue\(field, optionId, note\)/;

/**
 * Pi 自由文本消费形态：保留原始换行（不做 trim，仅判 trimmed 非空），且按原始字符回传给 extension_ui_response。
 */
const piFormFreeTextConsumed = (src: string): boolean => {
  const assignsRawNote =
    /(?:const|let)\s+rawNote\s*=\s*note\s*\?\?\s*''/.test(src) &&
    /(?:const|let)\s+noteHasText\s*=\s*rawNote\.trim\(\)\.length\s*>\s*0/.test(src);
  const routesOriginalValue =
    /answer\s*:\s*noteHasText\s*\?\s*rawNote\s*:\s*selectedValue/.test(src) ||
    /value\s*[:=]\s*noteHasText\s*\?\s*rawNote\s*:/.test(src);
  return assignsRawNote && routesOriginalValue;
};

/** Antigravity 自由文本经 QuestionRegistry 记账并由 elicitationAnswersOf/elicitationValue 原样回喂。 */
const agyRegistryFreeTextConsumed = (src: string): boolean =>
  /this\.questions\.recordAnswer\([\s\S]*?\bcustom:\s*note\b/.test(src) &&
  /elicitationAnswersOf\(/.test(src) &&
  /elicitationValue\(\s*field\s*,[\s\S]*?\banswer\.custom\b/.test(src);

const consumesFreeText = (src: string): boolean =>
  FREE_TEXT_EVIDENCE.test(src) ||
  /this\.answerQuestionFlow\([^)]*\bnote\b/.test(src) ||
  piFormFreeTextConsumed(src) ||
  agyRegistryFreeTextConsumed(src);

describe('参数型面 · 声明 ↔ 源码消费点对账（askUserFreeText）', () => {
  it('★ 逐格：native 必须真读 note；unsupported 必须不读', () => {
    for (const engine of PARITY_ENGINES) {
      const state = ENGINE_CAPABILITIES[engine].askUserFreeText.state;
      const src = readEngineNonTestCode(engine);
      const consumed = consumesFreeText(src);
      if (state === 'native' && !consumed) {
        throw new Error(`${engine}.askUserFreeText=native，但 src/main/engine/${engine}/ 未消费 note 参数`);
      }
      if (state === 'unsupported' && consumed) {
        throw new Error(`${engine}.askUserFreeText=unsupported，但 src/main/engine/${engine}/ 意外消费了 note`);
      }
    }
  });

  it('★ 覆盖面：每个 adapter-param 面都必须有专用对账（防将来新增面被静默漏核）', () => {
    const paramFaces = CAPABILITY_FACE_IDS.filter(
      (f) => CAPABILITY_FACE_META[f].seam === 'adapter-param',
    );
    expect(paramFaces).toEqual(['askUserFreeText']);
  });

  it('★ 假绿通道封堵：剥注释与消费点判别对合成反例敏感', () => {
    expect(FREE_TEXT_EVIDENCE.test(stripComments('// noteText = note?.trim()'))).toBe(false);
    expect(FREE_TEXT_EVIDENCE.test(stripComments('/* noteText = note?.trim() */'))).toBe(false);
    expect(FREE_TEXT_EVIDENCE.test(stripComments('const noteText = note?.trim();'))).toBe(true);

    const piForm = `
      const rawNote = note ?? '';
      const noteHasText = rawNote.trim().length > 0;
      return { value: noteHasText ? rawNote : choice };
    `;
    expect(consumesFreeText(piForm)).toBe(true);
    expect(consumesFreeText("const rawNote = note ?? '';")).toBe(false);

    const agyReal = `
      this.questions.recordAnswer(requestId, { selected: [], custom: note }, 'answered');
      elicitationAnswersOf(pending, () => undefined);
      elicitationValue(field, answer.selected, answer.custom);
    `;
    expect(consumesFreeText(agyReal)).toBe(true);
    expect(
      consumesFreeText(
        "this.questions.recordAnswer(requestId, { selected: [], custom: note }, 'answered');",
      ),
    ).toBe(false);
  });

  it('★ 关键格复核：dsh 为 native，qoder 为 unsupported', () => {
    expect(ENGINE_CAPABILITIES.dsh.askUserFreeText.state).toBe('native');
    expect(consumesFreeText(readEngineNonTestCode('dsh'))).toBe(true);
    expect(ENGINE_CAPABILITIES.qoder.askUserFreeText.state).toBe('unsupported');
    expect(consumesFreeText(readEngineNonTestCode('qoder'))).toBe(false);
  });
});
