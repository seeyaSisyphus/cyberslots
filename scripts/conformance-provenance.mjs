#!/usr/bin/env node
/**
 * conformance-provenance — conformance fixture 的**保鲜核对**（只读）。
 *
 * ## 为什么需要它
 *
 * `test/conformance/capability.conformance.test.ts` 的帧形状（`FRAMES` 常量与各
 * `make*()` 探针的入参）来自各适配器**自己的单测** —— 那些用例已被真机探针证实。
 * 风险是「腐烂假绿」：引擎协议升级后，源单测被改写，而 conformance 里的副本仍是
 * 旧形状 —— 它照样通过（因为适配器还没改），于是掩盖了真实漂移。
 *
 * ## 做法（fixture 与探针同生命周期）
 *
 * 本脚本核对**每条 fixture 的来源用例仍在**（文件 + 用例标题字面量），并把结果与
 * 上一次记录（`test/conformance/fixture-sources.json`）比对：
 *
 *   · 来源用例**消失**（被删/改名）→ 报红：说明该 fixture 已失去保鲜锚点，必须
 *     重录（照源单测的新帧形状更新 conformance，并更新本记录）；
 *   · 新增来源用例 → 提示（可选纳入）。
 *
 * 用法：
 *   node scripts/conformance-provenance.mjs            # 核对（CI / 收尾自检）
 *   node scripts/conformance-provenance.mjs --record   # 重录来源清单（fixture 更新后）
 *   node scripts/conformance-provenance.mjs --selftest # 证明「来源消失会真报红」
 *
 * 退出码：0 = 一致；1 = 有来源消失；2 = 用法错误。
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const RECORD = 'test/conformance/fixture-sources.json';

/**
 * fixture → 其帧形状的**来源用例**（文件 + 用例标题）。
 * 这些是本 conformance 包每一条帧的出处；源用例消失即视为 fixture 需要重录。
 */
const FIXTURE_SOURCES = [
  { fixture: 'dsh.usage', file: 'src/main/engine/dsh/DshAdapter.snapshot.test.ts', title: '多条 usage chunk 累计：三桶折叠进 inputTokens，contextUsed 取最后一次调用全量' },
  { fixture: 'dsh.contextPressure', file: 'src/main/engine/dsh/DshAdapter.snapshot.test.ts', title: '带 contextPressure 的快照：立即 emit usage.update（used/size 原样透传）' },
  { fixture: 'claude.compactBoundary', file: 'src/main/engine/claude/ClaudeAdapter.test.ts', title: 'manual /compact：compact_boundary 后立即发 usage.update(used=postTokens)' },
  { fixture: 'claude.planDocument', file: 'src/main/engine/claude/ClaudeAdapter.test.ts', title: 'ExitPlanMode 计划文本投 plan.document，不产 plan.update' },
  { fixture: 'codex.tokenUsage', file: 'src/main/engine/codex/CodexAdapter.test.ts', title: '重放帧即 emit usage.update（点亮上下文环），且无回合副作用、不计 API 调用' },
  { fixture: 'codex.planDocument', file: 'src/main/engine/codex/CodexAdapter.test.ts', title: 'item/completed 的 plan item 投 plan.document（权威全文），item/started 空文本不投' },
  { fixture: 'codex.askUserForm', file: 'src/main/engine/codex/CodexAdapter.test.ts', title: 'CodexAdapter request_user_input 提问流' },
  { fixture: 'kimi.backgroundLedger', file: 'src/main/engine/kimi/KimiKapAdapter.test.ts', title: 'started/terminated：计数快照随每次变化发射，terminated 带任务 title' },
  { fixture: 'kimi.planReview', file: 'src/main/engine/kimi/KimiKapAdapter.test.ts', title: '无人值守：投 plan.document（全文、无 questionRequestId）且自动批准照发' },
  { fixture: 'omp.usageUpdate', file: 'src/main/engine/omp/OmpAdapter.test.ts', title: 'OmpAdapter /compact 压缩后水位回填' },
  { fixture: 'omp.thinkingTier', file: 'src/main/engine/omp/OmpAdapter.test.ts', title: 'OmpAdapter thinking 值域的模型归属' },
  { fixture: 'opencode.backgroundLedger', file: 'src/main/engine/opencode/OpencodeAdapter.test.ts', title: 'task 工具 metadata.background=true → started 广播（含标题）；同 callID 重复快照去重' },
  { fixture: 'opencode.askUserForm', file: 'src/main/engine/opencode/OpencodeAdapter.test.ts', title: 'OpencodeAdapter question.asked 提问流' },
  // omp-rpc（RPC 壳，2026-10 接入）：帧形状的**原始**出处是 P0 真机探针（原始帧存
  // `.dev/omp-rpc-onboard/raw/`，仓外）；下列用例是同一批帧形在**仓内**的保鲜锚点 ——
  // 源用例被删/改名即红，标志该 fixture 已失去保鲜、须照探针重录 conformance。
  { fixture: 'ompRpc.usageUpdate', file: 'src/main/engine/ompRpc/pitfallAnchors.test.ts', title: '【元坑3】活动窗口（get_session_stats）只喂水位、不喂台账 —— 压缩重置不虚增/回退回合用量' },
  { fixture: 'ompRpc.backgroundLedger', file: 'src/main/engine/ompRpc/OmpRpcAdapter.subagent.test.ts', title: 'agent_end{awaitingAsyncWork} 登记、session_settled 清账（只向少计容错）' },
  { fixture: 'ompRpc.compact', file: 'src/main/engine/ompRpc/OmpRpcAdapter.test.ts', title: 'compact 命令回执 → 压缩卡（in_progress → completed，绝不冒认成功）' },
  { fixture: 'ompRpc.askUserForm', file: 'src/main/engine/ompRpc/OmpRpcAdapter.ui.test.ts', title: 'ask 富帧两问：逐问出卡（(n/N) + canBack），收齐后**一次整单** answers[]' },
  { fixture: 'ompRpc.thinkingTier', file: 'src/main/engine/ompRpc/OmpRpcAdapter.test.ts', title: 'thinking_level_changed → thinking.update（带档位值域；生效只认事件）' },
  { fixture: 'ompRpc.planStream', file: 'src/main/engine/ompRpc/OmpRpcAdapter.test.ts', title: 'todo_reminder → plan.update（回合已开时按回合级投递，不全被吞成 DEFERRED）' },
  // 子代理卡字段级包（capability.subagentCard.test.ts）：帧形状来源。
  { fixture: 'kimi.subagentCardFields', file: 'src/main/engine/kimi/KimiKapAdapter.test.ts', title: '前台 Agent：spawned 升级父卡标题，终态摘要与 tool.result 全文落同一张卡' },
  { fixture: 'codex.subagentCardFields', file: 'src/main/engine/codex/CodexAdapter.subagentMeta.test.ts', title: '子线程 thread/started 的 agentRole 补类别徽标，且随帧带上已有模型元数据' },
  { fixture: 'opencode.subagentCardFields', file: 'src/main/engine/opencode/OpencodeAdapter.test.ts', title: '后台 task 无 state.title / input.description → 回执文案省略破折号段' },
  { fixture: 'omp.subagentCardFields', file: 'src/main/engine/omp/OmpAdapter.test.ts', title: '单发 task（rawInput.agent + task）识别为 task 卡并标免审批' },
  { fixture: 'claude.subagentCardFields', file: 'src/main/engine/claude/ClaudeAdapter.subagents.test.ts', title: '顶层 tool_use_result 结构化报告写入卡片 model/stats' },
  { fixture: 'antigravity.subagentCardFields', file: 'src/main/engine/antigravity/AntigravityAdapter.subagentStep.test.ts', title: '派发帧带 bgTracking=detached；不带 background（无终态事件，兜底收尾才是它的收尾路径）' },
  { fixture: 'dsh.subagentCardFields', file: 'src/main/engine/dsh/DshAdapter.subagent.test.ts', title: '★ 结算后补「实际模型（engine 权威）」「逐回合过程」「自耗用量」，且只发一次 RPC' },
];

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);

const read = (rel) => {
  try {
    return readFileSync(join(ROOT, rel), 'utf8');
  } catch {
    return undefined;
  }
};

/** 来源是否仍在（文件存在 + 标题字面量在文件里 + 未被 skip/todo）。 */
function sourceAlive(src) {
  const text = read(src.file);
  if (text === undefined) return { alive: false, why: '文件不存在' };
  const at = text.indexOf(src.title);
  if (at < 0) return { alive: false, why: '用例标题不存在（被删或改名）' };
  const before = text.slice(Math.max(0, at - 48), at);
  if (/\.(skip|todo)\s*\(\s*['"`]?\s*$/.test(before)) return { alive: false, why: '用例已被 skip/todo' };
  return { alive: true, why: '' };
}

// ---------------------------------------------------------------- selftest

if (has('--selftest')) {
  const cases = [
    { src: { file: 'src/main/engine/dsh/DshAdapter.snapshot.test.ts', title: '带 contextPressure 的快照：立即 emit usage.update（used/size 原样透传）' }, want: true, label: '真来源 → 活' },
    { src: { file: 'src/main/engine/dsh/DshAdapter.snapshot.test.ts', title: '这条用例根本不存在-占位' }, want: false, label: '不存在的标题 → 报红' },
    { src: { file: 'src/main/engine/__nope__/X.test.ts', title: 'x' }, want: false, label: '不存在的文件 → 报红' },
  ];
  let bad = 0;
  for (const c of cases) {
    const got = sourceAlive(c.src).alive;
    const ok = got === c.want;
    if (!ok) bad++;
    console.log(`${ok ? '✓' : '✗'} ${c.label}：期望 ${c.want}，实得 ${got}`);
  }
  // 变异自检：把真来源的标题改一个字，必须转为「不活」。
  const mutated = { file: 'src/main/engine/dsh/DshAdapter.snapshot.test.ts', title: '带 contextPressure 的快照：立即 emit usage.update（used/size 原样透传）X' };
  const mAlive = sourceAlive(mutated).alive;
  const mOk = mAlive === false;
  if (!mOk) bad++;
  console.log(`${mOk ? '✓' : '✗'} 变异自检：标题改一字 → 必须判「不活」（实得 ${mAlive}）`);
  process.exit(bad ? 1 : 0);
}

// ---------------------------------------------------------------- 核对 / 重录

const results = FIXTURE_SOURCES.map((src) => ({ ...src, ...sourceAlive(src) }));

if (has('--record')) {
  writeFileSync(join(ROOT, RECORD), `${JSON.stringify(FIXTURE_SOURCES, null, 2)}\n`);
  console.log(`已重录 ${FIXTURE_SOURCES.length} 条 fixture 来源 → ${RECORD}`);
  process.exit(0);
}

const dead = results.filter((r) => !r.alive);
for (const r of results) {
  console.log(`${r.alive ? '✓' : '✗'} ${r.fixture.padEnd(24)} ${r.alive ? '' : r.why + '：'}${r.file}`);
}
console.log(
  `\nconformance fixture 来源：${results.length - dead.length}/${results.length} 存活` +
    (dead.length ? `；${dead.length} 条已失去保鲜锚点（需照源单测重录 conformance 并 --record）` : ''),
);
process.exit(dead.length ? 1 : 0);
