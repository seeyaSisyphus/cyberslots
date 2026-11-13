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
/**
 * 引擎清单**从声明表派生**（防本清单与声明表漂移 —— 手写清单加漏一个引擎时，
 * 本文件的逐格循环会静默跳过它）。注意：派生**并不能**防「引擎存在于 EngineId
 * 但整个声明表漏填」那种情形（`Object.keys` 同样只是跟随），那一半由
 * `satisfies Record<EngineId, …>` 的编译期穷举 + 各测试里的显式 `toEqual([...])`
 * 清单（如本文件末尾的六家 native 清单）承担。
 *
 */
type ParityEngine = EngineId;
const ENGINES = Object.keys(ENGINE_CAPABILITIES) as ParityEngine[];

const ADAPTER_SRC: Record<ParityEngine, string> = {
  kimi: 'src/main/engine/kimi/KimiKapAdapter.ts',
  codex: 'src/main/engine/codex/CodexAdapter.ts',
  opencode: 'src/main/engine/opencode/OpencodeAdapter.ts',
  'omp': 'src/main/engine/omp/OmpAdapter.ts',
  antigravity: 'src/main/engine/antigravity/AntigravityAdapter.ts',
  claude: 'src/main/engine/claude/ClaudeAdapter.ts',
  dsh: 'src/main/engine/dsh/DshAdapter.ts',
  pi: 'src/main/engine/pi/PiAdapter.ts',
  qoder: 'src/main/engine/qoder/QoderAdapter.ts',
};

/**
 * 事件型面 → 「该引擎真会产出该面」的源码证据。
 * 子代理卡特殊：经共享构造器 `buildToolCard` 产卡（非字面量事件名）。
 */
const EMIT_EVIDENCE: Record<string, RegExp> = {
  planStream: /type: 'plan\.(document|update)'/,
  backgroundLedger: /type: 'background\.status'/,
  // 只认引擎自起回合的触发点，不认所有 prompt 回合都会发的 turn.started。
  turnEnvelope: /if \(!this\.turnDone\) this\.openSpontaneousTurn\(\)|this\.beginInjectedTurn\(\)|this\.adoptSelfResumedTurn\(|this\.ensureSpontaneousTurn\(\)|this\.backgroundTurnActive\s*=\s*true|this\.bgTurn\s*=\s*\{|case 'agent_start':\s*this\.ensureTurn\(false\)/,
  usageMetering: /type: 'usage\.update'/,
  goalState: /type: 'goal\.update'/,
  swarmState: /type: 'swarm\.update'/,
  // 塔模式开关回声（kimi 原生）：`tower.update` 由 setTower 与
  // agent.status.updated.towerMode 两处发射 —— 后者是「引擎自发退出 / 被别的
  // 会话接管让位」的唯一信号，故用宽松的 `tower\.update` 覆盖两条路径。
  towerState: /type: 'tower\.update'/,
  // 子代理卡两条产出路径：① 直接 emit `tool.upsert`（kimi 等）；
  // ② 经共享构造器 `buildToolCard` 产卡（kimi 部分路径 / claude / codex / dsh）。
  // 子代理卡的**精确**判据（不是任意 tool.upsert —— 那是通用工具卡）：
  //   · `toolKind: 'task'`（kimi/codex/opencode/omp/dsh 的字面量形态）；
  //   · `toolKind: subagent ? 'task' : kind`（claude 的三元形态，实测 2895 行）；
  //   · `type: 'subagents.update'`（角色配置回执族，codex/claude 另有）。
  // ⚠ 不能只认 `'task'`：dsh 的 `'task'` 还出现在 **backgroundKind（回合收尾原因）**
  //   与 `mapToolKind` 之外的地方 —— 但卡面判据只认 `toolKind: 'task'` 这个键值对。
  // `nextKind: subagent ? 'task'` 是 qoder 的判据点（P3 抽取后 qoder 不再直接写
  // `toolKind: subagent ? 'task'`，而是先归一成 nextKind 交给 qoderToolPatch）——
  // 变异点搬家了，证据面必须跟着搬，否则「删掉证据」用例会退化成恒绿。
  subagentCards: /toolKind:\s*(?:subagent\s*\?\s*)?'task'|nextKind:\s*subagent\s*\?\s*'task'|kind === 'task'|type: 'subagents\.(update|conflict)'/,
  // 字段级细化面：证据 = 「该引擎走统一捕获器产出任务书」**或**「该引擎如实标注了
  // 字段缺席」。刻意**不含** `toolKind:'task'`（那会把 dsh 之外的一切都算命中，
  // 失去区分力）也不含 `buildToolContent`（各家都有它 —— 那是普通工具卡构造）。
  // 逐引擎实测：五家 native 经 captureTaskPrompt；
  // dsh 两者都有（任务书走统一捕获器、mode='unknown' 的子代理标 detached）。
  subagentCardFields: /captureTaskPrompt|bgTracking:\s*'detached'/,
  thinkingTier: /type: 'thinking\.update'/,
  steerAck: /type: 'steer\.confirmed'/,
  contextLostSignal: /type: 'session\.contextLost'/,
  // 只认「提问卡」而不是任意审批卡：`isQuestion: true` 才是表单通道；
  // 审批卡（isQuestion:false）任何有权限面的引擎都会发，不能当提问面证据。
  askUserForm: /isQuestion:\s*true/,
};

/**
 * 部分引擎把能力实现拆在适配器旁路模块里（antigravity 的工具内容归一在
 * `antigravityAcp.ts`，任务书捕获就在那里）。发射证据必须读**真实实现模块**；
 * 只读适配器外壳会把已接线的能力误报成缺席（且不是靠放宽正则掩盖）。
 */
const EVIDENCE_EXTRA_FILES: Partial<Record<ParityEngine, readonly string[]>> = {
  // 发射点/消费点随重构抽到叶子模块时，证据面必须跟随真实实现，否则「已接线」
  // 会被误报成缺席：
  //   · antigravityAcp.ts —— 任务书捕获；
  //   · antigravityToolViews.ts —— 整单回包 elicitationAnswersOf（自由文本回收点）。
  pi: [
    // P3 抽取：`isQuestion: true` 的提问卡载荷下沉到 `piUiCard.ts`（2026-11-12）。
    'src/main/engine/pi/piUiCard.ts',
  ],
  qoder: [
    // P3 抽取：工具卡补丁（含 subagent → 'task' 与「update 帧不洗回开卡信息」）下沉到
    // `qoderToolPatch.ts`（2026-11-13）。
    'src/main/engine/qoder/qoderToolPatch.ts',
  ],
  antigravity: [
    'src/main/engine/antigravity/antigravityAcp.ts',
    'src/main/engine/antigravity/antigravityToolViews.ts',
    // P3 抽取后发射点/判据随纯函数下沉（2026-11-12）：
    //   · antigravityToolPatch.ts —— `kind === 'task'` 子代理卡判据；
    //   · antigravityElicitation.ts —— `isQuestion: true` 提问卡载荷。
    'src/main/engine/antigravity/antigravityToolPatch.ts',
    'src/main/engine/antigravity/antigravityElicitation.ts',
  ],
  qoder: [
    // P3 收口：`captureTaskPrompt` 已归口 `qoderProtocol.ts`（避免 `QoderAdapter.ts` 重复调用）。
    'src/main/engine/qoder/qoderProtocol.ts',
  ],
};

const readSrc = (engine: ParityEngine): string =>
  [ADAPTER_SRC[engine], ...(EVIDENCE_EXTRA_FILES[engine] ?? [])]
    .map((file) => readFileSync(join(ROOT, file), 'utf8'))
    .join('\n');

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
      // **必须剥注释再匹配**（对抗评审实证的假绿通道）：本文件顶部的事件型证据全是
      // 「源码里出现 `type: 'xxx'`」这类正则，而注释里抄一遍同样命中 —— 实测把
      // `this.emit({type:'steer.confirmed'…})` 整行注释掉、或把 command_lifecycle
      // 的分发整段删掉（注释仍在），本门禁都照绿。与 `FREE_TEXT_EVIDENCE` 同款
      // 处理（那里早已剥注释，事件型这一路当时漏了）。
      const src = stripComments(readSrc(engine));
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

  it('★ 剥注释有效（防「注释里抄一遍」冒充发射证据）', () => {
    // 回归锚点：这两条正是对抗评审用来骗过本门禁的形态。
    expect(EMIT_EVIDENCE.steerAck!.test(stripComments("// this.emit({ type: 'steer.confirmed' })"))).toBe(false);
    expect(EMIT_EVIDENCE.steerAck!.test(stripComments("/* type: 'steer.confirmed' */"))).toBe(false);
    expect(EMIT_EVIDENCE.steerAck!.test(stripComments("this.emit({ type: 'steer.confirmed' });"))).toBe(true);
  });

  it('★ 关键格复核（易错处，逐格钉死）', () => {
    // thinkingTier：omp（RPC thinking_level_changed / config_update）native ——
    // 把档位值域当一等事件发的引擎；其余引擎 unsupported。
    expect(ENGINE_CAPABILITIES['omp'].thinkingTier.state).toBe('native');
    // pi 也把档位值域当一等事件（get_available_thinking_levels + thinking_level_changed）。
    expect(ENGINE_CAPABILITIES.pi.thinkingTier.state).toBe('native');
    expect(readSrc('pi')).toMatch(/type: 'thinking\.update'/);
    for (const e of ['kimi', 'codex', 'opencode', 'claude', 'dsh'] as const) {
      expect(ENGINE_CAPABILITIES[e].thinkingTier.state, `${e}.thinkingTier`).toBe('unsupported');
    }
    // backgroundLedger：dsh 有发射点（workflow run-start 登记共享账本）。
    expect(readSrc('dsh')).toMatch(/type: 'background\.status'/);
    // subagentCards：dsh 经 subagent 工具调用开子代理卡（toolKind='task'）。
    expect(ENGINE_CAPABILITIES.dsh.subagentCards.state).toBe('native');
    expect(readSrc('dsh')).toMatch(/toolKind:\s*'task'/);
    expect(ENGINE_CAPABILITIES.antigravity.subagentCards.state).toBe('native');
    expect(stripComments(readSrc('antigravity'))).toMatch(/kind === 'task'/);
    expect(EMIT_EVIDENCE.subagentCards!.test('toolKind: kind,\n  status,')).toBe(false);
    // 判据已随 P3 抽到 `antigravityToolPatch.ts`：变异点必须跟着走，否则替换落空、
    // 「删掉证据」用例会退化成恒绿。
    const withoutCard = readSrc('antigravity').replace(
      "const subagent = kind === 'task' ? input.subagentOf?.(rawInput, update, status) : undefined;\n  const extraSubagent = kind === 'task' ? input.extraContent?.subagent : undefined;",
      'const subagent = undefined;\n  const extraSubagent = undefined;',
    );
    expect(EMIT_EVIDENCE.subagentCards!.test(stripComments(withoutCard))).toBe(false);
    // subagentCardFields（字段级细化）：dsh 产卡且**如实标注缺席字段** —— 走统一捕获器
    // 拿任务书、对 mode='unknown' 的子代理标 detached、结算后读子会话补模型/过程/用量
    // （七格 native / 一格 unsupported，余下的 agentType 全链无此概念）。逐格理由在
    // `SUBAGENT_CARD_FIELDS.dsh`，此处只钉「证据正则的两端确实成立」。
    expect(ENGINE_CAPABILITIES.dsh.subagentCardFields.state).toBe('native');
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
    // steerAck：codex / dsh / **opencode** / **claude** 声明 native（真发 steer.confirmed）。
    // opencode 2026-09-30 接入 v2 原生 steer：`session.inbox.delivered`（带 inboxID）
    // 即确认锚点 —— 该事件在 `KNOWN_IGNORED_SSE` 里已被移出并改为真处理。
    // claude 2026-10-03 接入原生 steer：`command_lifecycle{state:'started'}`（命中本端
    // 投出的 uuid）即确认锚点 —— 证据正则在下方逐条钉死（发射点 + 帧名都要在场）。
    expect(ENGINE_CAPABILITIES.codex.steerAck.state).toBe('native');
    expect(ENGINE_CAPABILITIES.dsh.steerAck.state).toBe('native');
    expect(ENGINE_CAPABILITIES.opencode.steerAck.state).toBe('native');
    expect(ENGINE_CAPABILITIES.claude.steerAck.state).toBe('native');
    expect(readSrc('claude')).toMatch(/type: 'steer\.confirmed'/);
    expect(readSrc('claude')).toMatch(/command_lifecycle/);
    for (const e of ['kimi', 'omp', 'pi'] as const) {
      expect(ENGINE_CAPABILITIES[e].steerAck.state, `${e}.steerAck`).toBe('emulated');
    }
    // pi 的 emulated 有可执行理由：1.4.0 的 steer 不回声 per-message id，且官方在
    // message_start 之前就移出队列 → 文本匹配必然晚一拍（契约 446 禁止伪造确认）。
    expect(stripComments(readSrc('pi'))).not.toMatch(/type: 'steer\.confirmed'/);
    expect(stripComments(readSrc('pi'))).not.toMatch(/steerConfirmable/);
  });

  it('★ turnEnvelope 只认自起触发点；删掉 opencode 开络调用即失去证据', () => {
    for (const e of ['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'pi', 'antigravity'] as const) {
      expect(ENGINE_CAPABILITIES[e].turnEnvelope.state, `${e}.turnEnvelope`).toBe('native');
      expect(EMIT_EVIDENCE.turnEnvelope!.test(stripComments(readSrc(e))), `${e} 应有自起触发点`).toBe(true);
    }
    for (const e of ['qoder'] as const) {
      expect(ENGINE_CAPABILITIES[e].turnEnvelope.state, `${e}.turnEnvelope`).toBe('unsupported');
      expect(EMIT_EVIDENCE.turnEnvelope!.test(stripComments(readSrc(e))), `${e} 不应有自起触发点`).toBe(false);
    }
    expect(EMIT_EVIDENCE.turnEnvelope!.test("this.emit({ type: 'turn.started', turnId });")).toBe(false);
    const withoutTrigger = stripComments(readSrc('opencode')).replace('if (!this.turnDone) this.openSpontaneousTurn();', '');
    expect(EMIT_EVIDENCE.turnEnvelope!.test(withoutTrigger)).toBe(false);
  });
});

/**
 * `adapter-param` 接缝的独立对账：**必填方法的可选参数**是否被真正消费。
 *
 * 为什么单列一段：`askUserFreeText` 问的是「`answerPermission(…, note)` 里的 note
 * 有没有被读」，而 `answerPermission` 是 `EngineAdapter` 的**必填**方法（headless 的
 * dsh 的 answerQuestionStep 也走同一方法）—— 存在性判据对这一面毫无区分力，`checkCapabilityConsistency`
 * 与上面的事件型对账都覆盖不到它。缺了这段，这一面就只是一句无人核对的注释，
 * 而这正是 2026-10-01 事故（渲染层漏 dsh）能发生的原因。
 *
 * 判据：声明 native 的引擎，源码里必须出现「读 note」的证据；unsupported 的必须没有。
 * 证据**只匹配真实消费点**，不匹配签名里的 `note?: string` 形参 —— 后者每个引擎都有。
 * 已登记三种消费形态：
 *   · `noteText = note?.trim()` —— 台账形态（kimi/codex/omp/opencode/claude/dsh）；
 *   · `value: noteText ??` + 数组分流 —— opencode 直取；
 *   · Pi 的**原值保真**形态：`rawNote = note ?? ''`（不 trim，多行/缩进原样回喂）
 *     且 `noteHasText ? rawNote : …`（真消费点，`rawNote` 后必须是三分支冒号或
 *     token 边界 —— 消费端 `rawNote.trim()` 仍算改写原文）。两段必须**同时**在场：
 *     只赋值不消费是 stub，任一端 trim 都改写用户输入、不算保真。两段各自用
 *     线性正则分别匹配再合取（不写成 `[\s\S]*` 前瞻 —— 在数百 KB 的适配器源码上
 *     是二次复杂度，实测把本用例拖过 60s 超时），逐条反例见「假绿通道封堵」。
 *   · antigravity 接入 `QuestionRegistry` 后的**两段式**：`custom: note`（note 原值
 *     落账，唯一写入口）+ `elicitationValue(…, answer.custom)`（整单回包从账推导）。
 *     只落账不回喂 = note 永远到不了引擎，故同样要求两段同时在场。
 *
 * ⚠ 必须先**剥注释**再匹配：`// noteText = note?.trim()` 这类注释会把判据骗成「消费了
 * note」（实测 `re.test('// noteText = note?.trim()')` 为真）—— 与 `engineCapability.rules.ts`
 * 已记录的 F2/F3「锚点按子串判」同源的假绿通道。故这里复用该模块自持的剥注释实现
 *（不复用 parity guard 的 stripComments：那条会剥掉字符串里的 ` // `）。
 */
const FREE_TEXT_EVIDENCE = /noteText\s*=\s*note\?\.trim\(\)|value:\s*noteText\s*\?\?\s*\(Array\.isArray|elicitationValue\(field, optionId, note\)/;

/** Pi 原值保真的两段证据：原值赋值 + 真消费点（顺序无关，各扫一遍）。
 *  消费点必须把 `rawNote` **原值**放上三分支（`noteHasText ? rawNote : …`）：
 *  `rawNote` 之后只允许三元冒号或 token 边界（`,` `)` `;` `]` `}` / 行尾）；
 *  成员访问（`rawNote.trim()`）不算 —— 消费端再 trim 同样是改写用户输入。
 *  两条都是线性正则（不做 `[\s\S]*` 前瞻，避免大源码上的二次复杂度）。 */
const PI_RAW_NOTE_ASSIGN = /rawNote\s*=\s*note\s*\?\?\s*(?:''|"")/;
const PI_RAW_NOTE_CONSUME = /noteHasText\s*\?\s*rawNote\s*(?::|[,);\]}]|$)/m;

/** antigravity 接入 registry 后的两段证据（顺序无关，各扫一遍）：
 *  `custom: note`（note **原值**落账） + `elicitationValue(…, answer.custom)`
 *  （整单回包从账推导）。`\b` 防止 `custom: noteText` 冒充（那是别的引擎形态）。 */
const AG_CUSTOM_NOTE_ASSIGN = /custom:\s*note\b/;
const AG_CUSTOM_NOTE_CONSUME =
  /elicitationValue\([\s\S]{0,200}?answer\.selected[\s\S]{0,120}?answer\.custom\s*,?\s*\)/;

/** 「真的读了 note」的合并判据（引擎级逐格对账与反例自检共用）。 */
const consumesFreeText = (src: string): boolean =>
  FREE_TEXT_EVIDENCE.test(src) ||
  (PI_RAW_NOTE_ASSIGN.test(src) && PI_RAW_NOTE_CONSUME.test(src)) ||
  (AG_CUSTOM_NOTE_ASSIGN.test(src) && AG_CUSTOM_NOTE_CONSUME.test(src));

/** 去注释后的源码（`//` 行注释 + `/* … *​/` 块注释）；字符串字面量内的 `//` 不误剥。
 *
 *  **已知局限（诚实声明）**：不识别**正则字面量** —— `/noteText = note?.trim()/`
 *  这类正则会因其中的 `//` 被当作行注释起点而截断其后内容。当前 8 个适配器里
 *  没有「含 `//` 的正则字面量」（已逐文件扫过），故无现行假绿；若将来出现，
 *  该行的证据匹配可能失真。改法：加正则字面量状态（前一个非空白字符是
 *  `(`/`,`/`=`/`:`/`!`/`&`/`|`/`?`/`{`/`;`/`return` 时进入正则态）。
 *  不复用 `engineCapability.rules.ts` 的 `stripCommentsForStub`：那条**保留**字符串
 *  内容（它判 stub 时要看体内有没有真实语句），与本处「剥掉注释再匹配证据」目的相反。
 */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

describe('参数型面 · 声明 ↔ 源码消费点对账（askUserFreeText）', () => {
  it('★ 逐格：native 必须真读 note；unsupported 必须不读', () => {
    const problems: string[] = [];
    for (const engine of ENGINES) {
      const src = stripComments(readSrc(engine));
      const consumed = consumesFreeText(src);
      const state = ENGINE_CAPABILITIES[engine].askUserFreeText.state;
      if (state === 'native' && !consumed) {
        problems.push(`${engine}.askUserFreeText: 声明 native 但源码无 note 消费证据`);
      }
      if (state === 'unsupported' && consumed) {
        problems.push(`${engine}.askUserFreeText: 声明 unsupported 但源码有 note 消费证据 —— 应改 native`);
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('★ 覆盖面：每个 adapter-param 面都必须有专用对账（防将来新增面被静默漏核）', () => {
    // 本 describe 是**为 askUserFreeText 手写的**（bespoke）——`collectCapabilityRules`
    // 的通用规则只覆盖 adapter-method（源码漂移/静默 stub）与 event-family（发射点），
    // 对 adapter-param 一概不查。若将来新增第二个 adapter-param 面而没人写对账，
    // 它就会变成「只有一句无人核对的注释」—— 正是本面要根治的病。
    // 故此处硬断言：adapter-param 面的全集必须 == 已在本文件登记对账的那一个。
    const paramFaces = (Object.keys(CAPABILITY_FACE_META) as CapabilityFaceId[]).filter(
      (f) => CAPABILITY_FACE_META[f].seam === 'adapter-param',
    );
    expect(
      paramFaces,
      `新增了 adapter-param 面 ${paramFaces.join(',')} 但本文件没有对应的人工对账 —— 请仿 askUserFreeText 补一段 describe 并更新本清单`,
    ).toEqual(['askUserFreeText']);
  });

  it('★ 证据正则在真实源码上确有命中（负向鉴别由合成反例守卫）', () => {
    const hits = ENGINES.filter((e) => consumesFreeText(stripComments(readSrc(e))));
    expect(hits.length).toBeGreaterThan(0);
  });

  it('★ 假绿通道封堵：只把证据形态抄进注释**不得**被判为消费（实测过的绕过路径）', () => {
    // 剥注释前的裸正则会被骗（对抗评审实测 `re.test('// noteText = note?.trim()')` 为真）。
    expect(FREE_TEXT_EVIDENCE.test('// noteText = note?.trim()')).toBe(true);
    // 剥注释后必须判否 —— 这正是各引擎逐格判据所依赖的前提。
    expect(FREE_TEXT_EVIDENCE.test(stripComments('// noteText = note?.trim()'))).toBe(false);
    expect(FREE_TEXT_EVIDENCE.test(stripComments('/* noteText = note?.trim() */'))).toBe(false);
    // 反例不能过火：真消费点剥注释后仍须命中（否则封堵会误杀真实现）。
    expect(FREE_TEXT_EVIDENCE.test(stripComments('const noteText = note?.trim();'))).toBe(true);
    // 字符串字面量里的 `//` 不误剥（URL 等常见形态）。
    expect(stripComments("const u = 'http://x';")).toContain('http://x');
  });

  it('★ Pi 原值保真形态：赋值 + 真消费点同时在场才算证据（改坏仍红）', () => {
    // 真实现（PiAdapter.answerPermission）：原值回喂，trim 只用于「有没有正文」。
    const piForm = stripComments(
      ["const rawNote = note ?? '';", 'const noteHasText = rawNote.trim().length > 0;', 'const value = noteHasText ? rawNote : option;'].join('\n'),
    );
    expect(consumesFreeText(piForm)).toBe(true);
    // 只赋值不消费 = stub 形态，不得算证据。
    expect(consumesFreeText(stripComments("const rawNote = note ?? '';"))).toBe(false);
    // 赋值端保持原值、但**消费端**再 trim = 回喂值仍被改写 → 不算保真。
    // （旧消费正则 `noteHasText\s*\?\s*rawNote` 会前缀命中这里，故消费点必须要求
    //   rawNote 后是三分支冒号/边界。）
    const trimAtConsume = stripComments(
      ["const rawNote = note ?? '';", 'const noteHasText = rawNote.trim().length > 0;', 'const value = noteHasText ? rawNote.trim() : option;'].join('\n'),
    );
    expect(consumesFreeText(trimAtConsume)).toBe(false);
    // 赋值端就把用户输入 trim 后再回喂 = 改写原文，同样不算「自由文本保真」。
    const trimmed = stripComments(
      ['const rawNote = note?.trim();', 'const noteHasText = rawNote.length > 0;', 'const value = noteHasText ? rawNote : option;'].join('\n'),
    );
    expect(consumesFreeText(trimmed)).toBe(false);
    // 注释里抄一遍同样不算（剥注释后两段都不在场）。
    expect(consumesFreeText(stripComments("// const rawNote = note ?? '';\n// const value = noteHasText ? rawNote : option;"))).toBe(false);
  });

  it('★ antigravity registry 形态：落账 + 由账回喂同时在场才算证据（改坏仍红）', () => {
    // 真实现（AntigravityAdapter.answerPermission / elicitationAnswers）。
    const real = stripComments(
      [
        'this.questions.answer(requestId, { selected: [], ...(note !== undefined ? { custom: note } : {}) });',
        'const value = elicitationValue(field, answer.selected.length > 0 ? [...answer.selected] : undefined, answer.custom);',
      ].join('\n'),
    );
    expect(consumesFreeText(real)).toBe(true);
    // 只落账、不回喂（note 永远到不了引擎）= stub 形态，不得算证据。
    expect(
      consumesFreeText(stripComments('this.questions.answer(requestId, { selected: [], custom: note });')),
    ).toBe(false);
    // `custom: noteText` 是别的引擎形态（已 trim），不能给 antigravity 的判据兜底。
    expect(
      consumesFreeText(
        stripComments(
          [
            'this.questions.answer(requestId, { custom: noteText });',
            'const value = elicitationValue(field, undefined, answer.custom);',
          ].join('\n'),
        ),
      ),
    ).toBe(false);
  });

  it('★ 关键格复核：dsh 是 native（本次事故的正主）', () => {
    // dsh：DshAdapter.answerQuestionStep 把 note 作为 `custom` 回喂引擎。
    expect(ENGINE_CAPABILITIES.dsh.askUserFreeText.state).toBe('native');
    expect(readSrc('dsh')).toMatch(/custom:\s*noteText/);
  });

  it('★ native 引擎清单与声明逐格一致（漏一家即红）', () => {
    const native = ENGINES.filter((e) => ENGINE_CAPABILITIES[e].askUserFreeText.state === 'native');
    expect(native).toEqual(['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'pi', 'antigravity']);
  });
});
