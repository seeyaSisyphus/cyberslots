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
 * 本脚本核对**每条 fixture 的来源用例仍在**（文件 + 真实 `it('标题'` 声明），并把
 * 结果与上一次记录（`test/conformance/fixture-sources.json`）比对：
 *
 *   · 来源用例**消失**（被删/改名）→ 报红：说明该 fixture 已失去保鲜锚点，必须
 *     重录（照源单测的新帧形状更新 conformance，并更新本记录）；
 *   · 来源用例被 `it.skip` / `it.todo` → 报红：跳过/待办不是可执行证据；
 *   · 记录里的 fixture **条目减少**（声明被删）→ 报红：记录是只减不增的棘轮，
 *     删 fixture 必须是一次显式的人工决定，不能靠 `--record` 静默消失；
 *   · 记录里的 fixture label 必须在 conformance 源（`test/conformance/*.test.ts`）
 *     的**非注释代码或真实用例标题**里出现 → 只在注释里出现不算数；
 *   · 来源声明与记录不一致（新增/改写）→ 报红并提示 `--record`。
 *
 * `--record` 只增补：保留记录里已有条目，更新本次声明涉及的条目，绝不删除旧条目。
 * 要删除记录条目请人工编辑（这正是「条目减少必须红」的意义）。
 *
 * 用法：
 *   node scripts/conformance-provenance.mjs            # 核对（CI / 收尾自检）
 *   node scripts/conformance-provenance.mjs --record   # 增补/更新来源清单（fixture 更新后）
 *   node scripts/conformance-provenance.mjs --selftest # 证明「来源/条目/fixture label 消失会真报红」
 *
 * 退出码：0 = 一致；1 = 有来源/记录漂移；2 = 用法错误。
 */

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';

const ROOT = process.cwd();
const RECORD = 'test/conformance/fixture-sources.json';
const CONFORMANCE_DIR = 'test/conformance';
const CONFORMANCE_SOURCE_LABEL = 'test/conformance/*.test.ts';

/**
 * fixture → 其帧形状的**来源用例**（文件 + 用例标题）。
 * 这些是本 conformance 包每一条帧的出处；源用例消失即视为 fixture 需要重录。
 *
 * `conformanceTitle` 只用于「fixture label 不在 conformance 代码里、但确有一条
 * 真实用例覆盖该面」的条目：它必须是 conformance 源里**未被 skip/todo** 的
 * `it('标题'` 字面量。只在注释里写 label 不够 —— 注释不会随用例删除而消失。
 */
const FIXTURE_SOURCES = [
  { fixture: 'dsh.usage', file: 'src/main/engine/dsh/DshAdapter.snapshot.test.ts', title: '多条 usage chunk 累计：三桶折叠进 inputTokens，contextUsed 取最后一次调用全量', conformanceTitle: 'dsh：归一化 usage 事件 → usage.update（used 取当前占用，不是累计计费）' },
  { fixture: 'dsh.contextPressure', file: 'src/main/engine/dsh/DshAdapter.snapshot.test.ts', title: '带 contextPressure 的快照：立即 emit usage.update（used/size 原样透传）', conformanceTitle: 'dsh：followSnapshot 的 contextPressure → usage.update 原样透传 used/size' },
  { fixture: 'claude.compactBoundary', file: 'src/main/engine/claude/ClaudeAdapter.test.ts', title: 'manual /compact：compact_boundary 后立即发 usage.update(used=postTokens)', conformanceTitle: 'claude：compact_boundary 回灌水位（used = post_tokens，不是 pre_tokens）' },
  { fixture: 'claude.planStream', file: 'src/main/engine/claude/ClaudeAdapter.test.ts', title: 'ExitPlanMode 计划文本投 plan.document，不产 plan.update' },
  { fixture: 'codex.tokenUsage', file: 'src/main/engine/codex/CodexAdapter.test.ts', title: '重放帧即 emit usage.update（点亮上下文环），且无回合副作用、不计 API 调用', conformanceTitle: 'codex：thread/tokenUsage/updated 重放帧 → usage.update（used = last 全量，size = 窗口）' },
  { fixture: 'codex.planStream', file: 'src/main/engine/codex/CodexAdapter.test.ts', title: 'item/completed 的 plan item 投 plan.document（权威全文），item/started 空文本不投' },
  { fixture: 'codex.askUserForm', file: 'src/main/engine/codex/CodexAdapter.test.ts', title: '逐问出卡：第一问带 (1/2) 前缀，选项 = label + 跳过，header/说明进 body' },
  { fixture: 'kimi.backgroundLedger', file: 'src/main/engine/kimi/KimiKapAdapter.test.ts', title: 'started/terminated：计数快照随每次变化发射，terminated 带任务 title' },
  { fixture: 'kimi.planStream', file: 'src/main/engine/kimi/KimiKapAdapter.test.ts', title: '无人值守：投 plan.document（全文、无 questionRequestId）且自动批准照发' },
  { fixture: 'opencode.backgroundLedger', file: 'src/main/engine/opencode/OpencodeAdapter.test.ts', title: '★ 后台派发（input.background=true）→ 账本 started + 回执卡（receipt+background, in_progress）' },
  { fixture: 'opencode.askUserForm', file: 'src/main/engine/opencode/OpencodeAdapter.test.ts', title: '★ form.created → 题干取 description、title 是 header 进正文、选项 optionId 用 value' },
  // omp（RPC 壳，2026-10 接入）：帧形状的**原始**出处是 P0 真机探针（原始帧存
  // `.dev/omp-onboard/raw/`，仓外）；下列用例是同一批帧形在**仓内**的保鲜锚点 ——
  // 源用例被删/改名即红，标志该 fixture 已失去保鲜、须照探针重录 conformance。
  { fixture: 'omp.usageUpdate', file: 'src/main/engine/omp/pitfallAnchors.test.ts', title: '【元坑3】活动窗口（get_session_stats）只喂水位、不喂台账 —— 压缩重置不虚增/回退回合用量', conformanceTitle: 'omp：get_session_stats.contextUsage 拉取 → usage.update（活动窗口口径）' },
  { fixture: 'omp.backgroundLedger', file: 'src/main/engine/omp/OmpAdapter.subagent.test.ts', title: 'agent_end{awaitingAsyncWork} 登记、session_settled 清账（只向少计容错）' },
  { fixture: 'omp.compact', file: 'src/main/engine/omp/OmpAdapter.test.ts', title: 'compact 命令回执 → 压缩卡（in_progress → completed，绝不冒认成功）' },
  { fixture: 'omp.askUserForm', file: 'src/main/engine/omp/OmpAdapter.ui.test.ts', title: 'ask 富帧两问：逐问出卡（(n/N) + canBack），收齐后**一次整单** answers[]' },
  { fixture: 'omp.thinkingTier', file: 'src/main/engine/omp/OmpAdapter.test.ts', title: 'thinking_level_changed → thinking.update（带档位值域；生效只认事件）' },
  { fixture: 'omp.planStream', file: 'src/main/engine/omp/OmpAdapter.test.ts', title: 'todo_reminder → plan.update（回合已开时按回合级投递，不全被吞成 DEFERRED）' },
  // 子代理卡字段级包（capability.subagentCard.test.ts）：帧形状来源。
  { fixture: 'kimi.subagentCardFields', file: 'src/main/engine/kimi/KimiKapAdapter.test.ts', title: '前台 Agent：spawned 升级父卡标题，终态摘要与 tool.result 全文落同一张卡' },
  { fixture: 'codex.subagentCardFields', file: 'src/main/engine/codex/CodexAdapter.subagentMeta.test.ts', title: '子线程 thread/started 的 agentRole 补类别徽标，且随帧带上已有模型元数据' },
  { fixture: 'opencode.subagentCardFields', file: 'src/main/engine/opencode/OpencodeAdapter.test.ts', title: '★ 运行中即有模型：子会话 session.created 的 model 在 tool.success 之前落卡' },
  { fixture: 'claude.subagentCardFields', file: 'src/main/engine/claude/ClaudeAdapter.subagents.test.ts', title: '顶层 tool_use_result 结构化报告写入卡片 model/stats' },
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

/**
 * 收集全部注释区间（AST 的 leading/trailing comment ranges）。
 *
 * 不用裸 `ts.createScanner` 逐 token 扫：裸扫描器不解析模板 `${}`，遇到源码里的
 * 多行模板字面量后会把后续注释也吞进模板 token，导致「注释里的 label」漏剥。
 * AST 的 comment ranges 由解析器给出，模板 / 正则 / 字符串里的反引号不会被误判。
 */
function collectCommentRanges(text) {
  const sourceFile = ts.createSourceFile(
    'fixture-provenance.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const ranges = [];
  const add = (list) => {
    for (const range of list ?? []) ranges.push([range.pos, range.end]);
  };
  const visit = (node) => {
    add(ts.getLeadingCommentRanges(text, node.getFullStart()));
    add(ts.getTrailingCommentRanges(text, node.getEnd()));
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const last = sourceFile.getChildren(sourceFile).at(-1);
  if (last) add(ts.getTrailingCommentRanges(text, last.getEnd()));
  add(ts.getLeadingCommentRanges(text, text.length));
  return ranges;
}

/**
 * 去掉 JS/TS 注释（注释字符替换成空格，保留换行与**字符偏移**）。
 *
 * 保留偏移是为了后续能按 AST 标题区间原位挖空；换行保留是为了报错行号可读。
 */
function stripComments(text) {
  const chars = text.split('');
  for (const [start, end] of collectCommentRanges(text)) {
    for (let i = start; i < end; i += 1) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  }
  return chars.join('');
}

/**
 * 解析真实的测试声明：`it('标题'` / `test("标题"`，含 `.skip` / `.todo` / `.only`
 * 等修饰。用 AST 而不是正则：注释、字符串里的 `it(...)` 不会被误认成声明。
 *
 * `it.skip` / `it.todo` 仍会被解析出来（`skipped: true`），由调用方决定是否算证据。
 * `start` / `end` 是标题字面量在**原文本**中的偏移（供 `hasFixtureLabel` 挖空）。
 */
function parseTestDeclarations(text) {
  const sourceFile = ts.createSourceFile(
    'fixture-provenance.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const declarations = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let base = null;
      let modifier = null;
      if (ts.isIdentifier(callee)) {
        base = callee.text;
      } else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        base = callee.expression.text;
        modifier = callee.name.text;
      }
      const first = node.arguments[0];
      if ((base === 'it' || base === 'test') && first && ts.isStringLiteralLike(first)) {
        declarations.push({
          kind: base,
          modifier,
          title: first.text,
          skipped: modifier === 'skip' || modifier === 'todo',
          start: first.getStart(sourceFile),
          end: first.getEnd(),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return declarations;
}

/** 文本里是否有一条**可执行**（非 skip/todo）的测试声明标题与 `title` 完全相同。 */
function testTitleAliveInText(text, title) {
  const declarations = parseTestDeclarations(text);
  const matches = declarations.filter((declaration) => declaration.title === title);
  if (matches.length === 0) return { alive: false, why: '用例标题不存在（被删或改名）' };
  if (matches.every((declaration) => declaration.skipped)) {
    return { alive: false, why: '用例已被 skip/todo' };
  }
  return { alive: true, why: '' };
}

/** 来源是否仍在（文件存在 + 真实 `it('标题'` 声明存在且未被 skip/todo）。 */
function sourceAlive(src) {
  const text = read(src.file);
  if (text === undefined) return { alive: false, why: '文件不存在' };
  return testTitleAliveInText(text, src.title);
}

/**
 * 精确匹配 fixture label：`dsh.usage` 不得被 `dsh.usageMetering` 冒充。
 *
 * label 必须在**非注释代码**里出现，或出现在**真实可执行的用例标题**里；只在注释
 * 里写一遍不算数。`conformanceTitle` 是记录显式声明的额外标题锚点，由
 * `conformanceTitleAlive` 单独核对（用于 label 本身不在 conformance 源码、但确有
 * 一条真实用例覆盖该面的条目）。
 */
function hasFixtureLabel(text, fixture) {
  const escaped = fixture.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const labelRe = new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-])`, 'u');
  const declarations = parseTestDeclarations(text);
  const activeTitles = declarations
    .filter((declaration) => !declaration.skipped)
    .map((declaration) => declaration.title);
  if (activeTitles.some((title) => labelRe.test(title))) return true;
  // 把**所有**测试标题字面量挖空后再匹配：label 只出现在 skip/todo 标题里不够，
  // 必须出现在非注释代码（对象键、常量、其他字符串等）里才算真实 fixture 声明。
  const code = stripComments(text);
  let scrubbed = '';
  let cursor = 0;
  for (const declaration of declarations) {
    scrubbed += code.slice(cursor, declaration.start);
    scrubbed += ' '.repeat(declaration.end - declaration.start);
    cursor = declaration.end;
  }
  scrubbed += code.slice(cursor);
  return labelRe.test(scrubbed);
}

/** 记录显式声明的 conformance 用例标题必须是真实可执行的 `it('标题'`。 */
function conformanceTitleAlive(text, conformanceTitle) {
  if (conformanceTitle === undefined) return true;
  return testTitleAliveInText(text, conformanceTitle).alive;
}

/**
 * 某条记录在 conformance 源里的证据是否完整：
 *   · label 在非注释代码/真实标题里；或
 *   · 记录显式声明的 conformanceTitle 是真实可执行标题。
 * 记录声明了 conformanceTitle 时，该标题必须存活（不允许留下过期锚点）。
 */
function fixtureAnchorAlive(text, entry) {
  const labelFound = hasFixtureLabel(text, entry.fixture);
  const titleFound = conformanceTitleAlive(text, entry.conformanceTitle);
  return (labelFound || (entry.conformanceTitle !== undefined && titleFound)) && titleFound;
}

/** 读取全部 conformance 源（含 anchors / subagentCard）；记录里的 label 必须能在这里找到。 */
function conformanceSourceText() {
  const dir = join(ROOT, CONFORMANCE_DIR);
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.test.ts'))
      .map((name) => readFileSync(join(dir, name), 'utf8'))
      .join('\n');
  } catch {
    return '';
  }
}

/**
 * 读取记录文件。返回 `{entries}` / `{missing:true}` / `{invalid}`，不抛异常 ——
 * 调用方要把「记录缺失/损坏」变成可读的报红，而不是堆栈。
 */
function loadRecord() {
  const text = read(RECORD);
  if (text === undefined) return { missing: true };
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return { invalid: '顶层必须是数组' };
    const entries = [];
    for (const entry of parsed) {
      if (
        !entry ||
        typeof entry.fixture !== 'string' ||
        typeof entry.file !== 'string' ||
        typeof entry.title !== 'string'
      ) {
        return { invalid: `条目缺少 fixture/file/title：${JSON.stringify(entry)}` };
      }
      if (
        entry.conformanceTitle !== undefined &&
        (typeof entry.conformanceTitle !== 'string' || entry.conformanceTitle.length === 0)
      ) {
        return { invalid: `conformanceTitle 必须是非空字符串：${JSON.stringify(entry)}` };
      }
      entries.push({
        fixture: entry.fixture,
        file: entry.file,
        title: entry.title,
        ...(entry.conformanceTitle !== undefined
          ? { conformanceTitle: entry.conformanceTitle }
          : {}),
      });
    }
    return { entries };
  } catch (err) {
    return { invalid: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 纯函数：记录 vs 当前声明 vs conformance 源。返回问题清单（空 = 一致）。
 *
 * 三个方向都查：
 *   ① 声明里的 fixture 必须在记录里（新增/改写必须 --record）；
 *   ② 记录里的 fixture 不能再少（条目减少 = 棘轮倒退）；
 *   ③ 记录里的 fixture label 必须在 conformance 源的非注释代码/真实用例标题里出现，
 *      或记录显式声明的 conformanceTitle 是真实可执行标题（否则记录凭空存在）。
 */
export function validateProvenanceRecord(record, declarations, conformanceText) {
  const problems = [];
  const recByFixture = new Map();
  for (const entry of record) {
    if (recByFixture.has(entry.fixture)) {
      problems.push(`记录里 fixture 重复：${entry.fixture}`);
      continue;
    }
    recByFixture.set(entry.fixture, entry);
  }
  const declaredByFixture = new Map(declarations.map((entry) => [entry.fixture, entry]));
  for (const declaration of declarations) {
    const entry = recByFixture.get(declaration.fixture);
    if (!entry) {
      problems.push(
        `fixture ${declaration.fixture} 未登记到 ${RECORD}（新增/改写后运行 --record）`,
      );
      continue;
    }
    const declarationTitle = declaration.conformanceTitle ?? null;
    const recordTitle = entry.conformanceTitle ?? null;
    if (
      entry.file !== declaration.file ||
      entry.title !== declaration.title ||
      recordTitle !== declarationTitle
    ) {
      problems.push(
        `fixture ${declaration.fixture} 来源漂移：记录=${entry.file}「${entry.title}」` +
          `${recordTitle === null ? '' : ` conformanceTitle=「${recordTitle}」`}` +
          ` / 声明=${declaration.file}「${declaration.title}」` +
          `${declarationTitle === null ? '' : ` conformanceTitle=「${declarationTitle}」`}`,
      );
    }
  }
  for (const entry of record) {
    if (!declaredByFixture.has(entry.fixture)) {
      problems.push(
        `fixture ${entry.fixture} 在记录里但当前声明已删除（条目减少必须人工确认，--record 只增补）`,
      );
    }
    const labelFound = hasFixtureLabel(conformanceText, entry.fixture);
    const titleFound = conformanceTitleAlive(conformanceText, entry.conformanceTitle);
    if (!labelFound && !(entry.conformanceTitle !== undefined && titleFound)) {
      problems.push(
        `fixture ${entry.fixture} 在 ${CONFORMANCE_SOURCE_LABEL} 的非注释代码/真实用例标题中不存在` +
          '（记录与 conformance 源脱节；只在注释里写 label 不算数）',
      );
    }
    if (!titleFound) {
      problems.push(
        `fixture ${entry.fixture} 的 conformanceTitle「${entry.conformanceTitle}」` +
          `不是 ${CONFORMANCE_SOURCE_LABEL} 中可执行的用例标题（被删/skip/todo 或只在注释里）`,
      );
    }
  }
  return problems;
}

/** 纯函数：只增补 —— 保留记录里已有条目，更新本次声明涉及的条目，绝不删除。 */
export function mergeProvenanceRecord(existing, declarations) {
  const merged = new Map(existing.map((entry) => [entry.fixture, entry]));
  for (const declaration of declarations) {
    merged.set(declaration.fixture, {
      fixture: declaration.fixture,
      file: declaration.file,
      title: declaration.title,
      ...(declaration.conformanceTitle !== undefined
        ? { conformanceTitle: declaration.conformanceTitle }
        : {}),
    });
  }
  return [...merged.values()];
}

// ---------------------------------------------------------------- selftest

if (has('--selftest')) {
  const problems = [];
  const expect = (label, got, want) => {
    const ok = got === want;
    if (!ok) problems.push(`${label}：期望 ${want}，实得 ${got}`);
    console.log(`${ok ? '✓' : '✗'} ${label}：期望 ${want}，实得 ${got}`);
  };

  const declarations = [
    { fixture: 'alpha.face', file: 'src/a.test.ts', title: 'alpha 用例' },
    { fixture: 'beta.face', file: 'src/b.test.ts', title: 'beta 用例' },
  ];
  const record = declarations.map((entry) => ({ ...entry }));
  // 真实声明形态：label 在非注释代码（fixture 常量）里，标题也是真实 it(...)。
  const conformanceText = [
    "const fixtures = ['alpha.face', 'beta.face'];",
    "it('alpha.face：fixture 用例', () => {});",
  ].join('\n');
  expect(
    '记录与声明一致',
    validateProvenanceRecord(record, declarations, conformanceText).length,
    0,
  );
  expect(
    '删记录条目 → 必红',
    validateProvenanceRecord(record.slice(0, 1), declarations, conformanceText).length > 0,
    true,
  );
  expect(
    '删声明 fixture（记录仍在）→ 必红',
    validateProvenanceRecord(record, declarations.slice(0, 1), conformanceText).length > 0,
    true,
  );
  expect(
    '记录来源标题漂移 → 必红',
    validateProvenanceRecord(
      [{ ...record[0], title: '被改名' }, record[1]],
      declarations,
      conformanceText,
    ).length > 0,
    true,
  );
  expect(
    'fixture label 不在 conformance 源 → 必红',
    validateProvenanceRecord(record, declarations, "const fixtures = ['alpha.face'];").length > 0,
    true,
  );
  expect(
    'fixture label 被更长标识符冒充 → 必红',
    validateProvenanceRecord(
      record,
      declarations,
      "const fixtures = ['alpha.faceExtra', 'beta.face'];",
    ).length > 0,
    true,
  );
  expect(
    'fixture label 只在行注释 → 必红',
    validateProvenanceRecord(record, declarations, '// alpha.face beta.face').length > 0,
    true,
  );
  expect(
    'fixture label 只在块注释 → 必红',
    validateProvenanceRecord(record, declarations, '/* alpha.face beta.face */').length > 0,
    true,
  );
  expect(
    'fixture label 只在 it.skip 标题 → 必红',
    validateProvenanceRecord(
      record,
      declarations,
      "it.skip('alpha.face：跳过', () => {});\nit.skip('beta.face：跳过', () => {});",
    ).length > 0,
    true,
  );

  const titleAnchor = {
    fixture: 'alpha.face',
    file: 'src/a.test.ts',
    title: 'alpha 用例',
    conformanceTitle: 'alpha 真用例',
  };
  expect(
    'conformanceTitle 命中真实用例标题 → 绿',
    validateProvenanceRecord(
      [titleAnchor],
      [titleAnchor],
      "const fixture = 'alpha.face';\nit('alpha 真用例', () => {});",
    ).length,
    0,
  );
  expect(
    'conformanceTitle 只在注释 → 必红',
    validateProvenanceRecord(
      [titleAnchor],
      [titleAnchor],
      "const fixture = 'alpha.face';\n// it('alpha 真用例', () => {});",
    ).length > 0,
    true,
  );
  expect(
    'conformanceTitle 命中 it.skip 标题 → 必红',
    validateProvenanceRecord(
      [titleAnchor],
      [titleAnchor],
      "const fixture = 'alpha.face';\nit.skip('alpha 真用例', () => {});",
    ).length > 0,
    true,
  );

  // 来源存活反例：必须认真实 `it('标题'` 声明，而不是全文 indexOf。
  const real = { file: 'src/main/engine/dsh/DshAdapter.snapshot.test.ts', title: '带 contextPressure 的快照：立即 emit usage.update（used/size 原样透传）' };
  expect('真来源 → 活', sourceAlive(real).alive, true);
  expect(
    '不存在的标题 → 报红',
    sourceAlive({ ...real, title: '这条用例根本不存在-占位' }).alive,
    false,
  );
  expect(
    '不存在的文件 → 报红',
    sourceAlive({ file: 'src/main/engine/__nope__/X.test.ts', title: 'x' }).alive,
    false,
  );
  expect('变异：标题改一字 → 不活', sourceAlive({ ...real, title: `${real.title}X` }).alive, false);

  const syntheticSource = [
    "// it('行注释里的标题', () => {});",
    "/* it('块注释里的标题', () => {}); */",
    "it('真实标题', () => {});",
    "it.skip('跳过标题', () => {});",
    "it.todo('待办标题');",
  ].join('\n');
  expect(
    '标题只在行注释 → 不活',
    testTitleAliveInText(syntheticSource, '行注释里的标题').alive,
    false,
  );
  expect(
    '标题只在块注释 → 不活',
    testTitleAliveInText(syntheticSource, '块注释里的标题').alive,
    false,
  );
  expect('真实 it 标题 → 活', testTitleAliveInText(syntheticSource, '真实标题').alive, true);
  expect(
    'it.skip 标题 → 不活',
    testTitleAliveInText(syntheticSource, '跳过标题').alive,
    false,
  );
  expect(
    'it.todo 标题 → 不活',
    testTitleAliveInText(syntheticSource, '待办标题').alive,
    false,
  );

  // 真实记录（存在时）必须与真实声明一致；记录缺失本身由正常路径报红。
  const realRecord = loadRecord();
  if (realRecord.entries) {
    const realProblems = validateProvenanceRecord(
      realRecord.entries,
      FIXTURE_SOURCES,
      conformanceSourceText(),
    );
    for (const problem of realProblems) problems.push(`真实记录：${problem}`);
  }

  if (problems.length) {
    console.error('[provenance] selftest 失败：');
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    process.exit(1);
  }
  console.log('[provenance] selftest OK：来源消失/条目减少/fixture label 缺失/来源漂移 均按预期报红');
  process.exit(0);
}

// ---------------------------------------------------------------- 核对 / 重录

const results = FIXTURE_SOURCES.map((src) => ({ ...src, ...sourceAlive(src) }));
const dead = results.filter((r) => !r.alive);
const conformanceText = conformanceSourceText();

for (const r of results) {
  console.log(`${r.alive ? '✓' : '✗'} ${r.fixture.padEnd(24)} ${r.alive ? '' : r.why + '：'}${r.file}`);
}

if (has('--record')) {
  if (dead.length) {
    console.error(
      `\n拒绝重录：${dead.length} 条来源已失去保鲜锚点（先修复来源用例或更新声明）：` +
        dead.map((entry) => entry.fixture).join(', '),
    );
    process.exit(1);
  }
  const missingLabels = FIXTURE_SOURCES.filter(
    (entry) => !fixtureAnchorAlive(conformanceText, entry),
  );
  if (missingLabels.length) {
    console.error(
      `\n拒绝重录：以下 fixture label 不在 ${CONFORMANCE_SOURCE_LABEL} 的非注释代码/真实用例标题中：` +
        missingLabels.map((entry) => entry.fixture).join(', '),
    );
    process.exit(1);
  }
  const existing = loadRecord().entries ?? [];
  const merged = mergeProvenanceRecord(existing, FIXTURE_SOURCES);
  writeFileSync(join(ROOT, RECORD), `${JSON.stringify(merged, null, 2)}\n`);
  console.log(
    `已增补 fixture 来源：声明 ${FIXTURE_SOURCES.length} 条，记录 ${existing.length} → ${merged.length} 条 → ${RECORD}`,
  );
  process.exit(0);
}

const recordState = loadRecord();
const problems = [];
if (recordState.missing) {
  problems.push(`${RECORD} 不存在（运行 node scripts/conformance-provenance.mjs --record 生成）`);
} else if (recordState.invalid) {
  problems.push(`${RECORD} 非法：${recordState.invalid}`);
} else {
  problems.push(
    ...validateProvenanceRecord(recordState.entries, FIXTURE_SOURCES, conformanceText),
  );
}
for (const entry of dead) {
  problems.push(`${entry.fixture} 来源已失去保鲜锚点：${entry.why}：${entry.file}`);
}

console.log(
  `\nconformance fixture 来源：${results.length - dead.length}/${results.length} 存活` +
    (recordState.entries ? `；记录 ${recordState.entries.length} 条` : '；记录缺失/非法'),
);
if (problems.length) {
  console.error(`\n[provenance] ${problems.length} 处漂移（来源/记录/fixture 必须保持一致）：`);
  for (const problem of problems) console.error(`  ✗ ${problem}`);
  process.exit(1);
}
console.log('[provenance] 来源声明与记录一致，且每个 fixture 都有非注释代码/真实用例标题锚点');
process.exit(0);
