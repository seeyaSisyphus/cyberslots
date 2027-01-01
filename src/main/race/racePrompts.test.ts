/**
 * racePrompts 纯函数单测：审计问题解析（必须修复小节提取，防表格/标题
 * 挤掉真实条目）、最终方案完整性门槛（防「状态声明/占位符」交付），以及
 * 摘录分发（taskWithSeed 双模式导语 + 裁判的【约束与不做的事】承载）。
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  auditIssueHasConcreteEvidence,
  buildAuditBodyForRepair,
  buildAuditBodyForRepairDetailed,
  hasExternalTargetVerification,
  sliceAuditMustFixForRepair,
} from '@shared/raceAuditParser';
import { serializeContextSeed, type RaceSeedItem } from '@shared/raceSeed';
import { setMainLang } from '../i18n';

import {
  auditPrompt,
  builderPrompt,
  continueRepairAfterReconcilePrompt,
  finalPlanProblems,
  followUpTurnPrompt,
  judgeFusePrompt,
  judgePlanFixPrompt,
  judgeRevisePrompt,
  MAX_AUDIT_ISSUES,
  parseAuditVerdict,
  parsePreJudgeRecommendation,
  planPrompt,
  preJudgePrompt,
  READONLY_GUARD_EN,
  rebuttalPrompt,
  reconcileAuditResult,
  reconcileRaceGroupAudits,
  repairPrompt,
  taskWithRaceContext,
  taskWithSeed,
  withGuard,
} from './racePrompts';

const seedItem = (text: string, extra: Partial<RaceSeedItem> = {}): RaceSeedItem => ({
  id: `i-${text}`,
  text,
  kind: 'normal',
  checked: true,
  ...extra,
});

describe('parseAuditVerdict', () => {
  it('只提取「必须修复的问题」小节内的条目，忽略表格与标题', () => {
    const transcript = [
      '## 审计报告',
      '### 审查项',
      '| 维度 | 结果 | 说明 |',
      '|------|------|------|',
      '| 方案可审计性 | ❌ | 仅为状态声明 |',
      '| 完整性 | ❌ 无法判定 | 无方案内容 |',
      '### 必须修复的问题',
      '1. **最终方案不是方案。** 提供的内容不包含任何可审计的规格。',
      '2. **零改动与「已完成」矛盾。** 需提供改动摘要或说明为何无需改动。',
      '3. **缺少原始计划文件。** 需提供 local://<slug>-plan.md 的全文。',
      'VERDICT: FAIL',
    ].join('\n');
    const verdict = parseAuditVerdict(transcript);
    expect(verdict.passed).toBe(false);
    expect(verdict.issues).toHaveLength(3);
    expect(verdict.issues[0]?.startsWith('**最终方案不是方案。**')).toBe(true);
    expect(verdict.issues[0]).toContain('最终方案不是方案');
    expect(verdict.issues[1]).toContain('零改动');
    expect(verdict.issues[2]).toContain('原始计划文件');
    expect(verdict.issues.some((i) => i.startsWith('|') || i.startsWith('#') || i.includes('审查项'))).toBe(false);
  });

  it('支持英文小节标题与列表', () => {
    const transcript = [
      '## Audit report',
      '### Must-fix issues',
      '- The final plan is not a plan: no goals, steps, or acceptance criteria.',
      '- Zero changes contradict the completion claim.',
      'VERDICT: FAIL',
    ].join('\n');
    const verdict = parseAuditVerdict(transcript);
    expect(verdict.passed).toBe(false);
    expect(verdict.issues).toHaveLength(2);
    expect(verdict.issues[0]).toContain('not a plan');
    expect(verdict.issues[1]).toContain('Zero changes');
  });

  it('无小节标题时兜底提取全文列表行，仍跳过表格行', () => {
    const transcript = [
      '整体评估如下：',
      '| 维度 | 结果 |',
      '|------|------|',
      '| 完整性 | ❌ |',
      '- issue one',
      '- issue two',
      'VERDICT: FAIL',
    ].join('\n');
    const verdict = parseAuditVerdict(transcript);
    expect(verdict.issues).toEqual(['issue one', 'issue two']);
  });

  it('支持 `+ ` 列表项，并防止兜底模式把 `0.1ms` / `1.5倍` 小数点误拆成待修复问题', () => {
    const plusHeader = parseAuditVerdict([
      '### Must-fix issues',
      '+ **First item**: fix the unhandled timeout.',
      '+ **Second item**: repair missing retry guard.',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(plusHeader.issues).toEqual([
      '**First item**: fix the unhandled timeout.',
      '**Second item**: repair missing retry guard.',
    ]);

    const fallbackDecimals = parseAuditVerdict([
      '0.1ms overhead regression in hot path needs attention.',
      '1.5倍内存增长出现在轮询期间。',
      '1. **Fix hot cache miss**: check stamp generation.',
      '2、修复日志脱敏边界。',
      '+ Handle trailing cleanup properly.',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(fallbackDecimals.issues).toEqual([
      '**Fix hot cache miss**: check stamp generation.',
      '修复日志脱敏边界。',
      'Handle trailing cleanup properly.',
    ]);
  });

  it('重复条目去重；PASS 时无问题列表', () => {
    const failed = parseAuditVerdict('### 必须修复的问题\n- 同一问题需要补充完整方案内容\n- 同一问题需要补充完整方案内容\nVERDICT: FAIL');
    expect(failed.issues).toEqual(['同一问题需要补充完整方案内容']);
    const passed = parseAuditVerdict('一切符合要求。\nVERDICT: PASS');
    expect(passed.passed).toBe(true);
    expect(passed.issues).toEqual([]);
  });

  it('未交卷（无裁决行）→ hasVerdict=false，与「FAIL 零条目」可区分', () => {
    // 2026-08-19 事故原文：审计员查到一半就 end_turn，正文只剩这一句。
    const stalled = parseAuditVerdict('Found a suspected defect in newly added code. Let me confirm it precisely.');
    expect(stalled.hasVerdict).toBe(false);
    expect(stalled.passed).toBe(false);
    expect(stalled.issues).toEqual([]);

    // 有裁决行但零条目：交卷了，只是没写出可修项 —— 两者必须可分，
    // 调用方据此走不同的 stall 文案（换审计员 vs 查格式/配置）。
    const emptyFail = parseAuditVerdict('## 审计结论\n整体不达标。\nVERDICT: FAIL');
    expect(emptyFail.hasVerdict).toBe(true);
    expect(emptyFail.passed).toBe(false);
    expect(emptyFail.issues).toEqual([]);

    // 关键词兜底 PASS 已移除：无显式 VERDICT 行一律按未交卷处理，防止「尚未审计通过」误判 PASS。
    const keyword = parseAuditVerdict('本次审计通过，无问题。');
    expect(keyword.passed).toBe(false);
    expect(keyword.hasVerdict).toBe(false);
    const negated = parseAuditVerdict('尚未审计通过，仍需修改。');
    expect(negated.passed).toBe(false);
    expect(negated.hasVerdict).toBe(false);
    // 结构化 race-verdict JSON 块优先解析并提取 verifiedExternalPaths。
    const structured = parseAuditVerdict([
      '检查完毕。',
      '```race-verdict',
      JSON.stringify({
        verdict: 'FAIL',
        issues: [{ location: 'src/a.ts:10', summary: '空指针', trigger: '输入 null 抛出异常' }],
        verifiedExternalPaths: ['/tmp/out.txt'],
      }),
      '```',
    ].join('\n'));
    expect(structured.structured).toBe(true);
    expect(structured.hasVerdict).toBe(true);
    expect(structured.passed).toBe(false);
    expect(structured.issues).toEqual(['src/a.ts:10；空指针；触发：输入 null 抛出异常']);
    expect(structured.verifiedExternalPaths).toEqual(['/tmp/out.txt']);
    // 裸 ```json 代码引用绝不能劫持 VERDICT: FAIL
    const hijacked = parseAuditVerdict([
      '引用夹具：',
      '```json',
      '{"verdict":"PASS"}',
      '```',
      '### 必须修复的问题',
      '1. src/b.ts:1；真缺陷；触发：空输入崩溃',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(hijacked.passed).toBe(false);
    expect(hijacked.hasVerdict).toBe(true);
    expect(hijacked.issues).toHaveLength(1);
    // race-verdict 与 VERDICT 行矛盾 → hasVerdict: false 走重审
    const conflict = parseAuditVerdict([
      '```race-verdict',
      '{"verdict":"PASS"}',
      '```',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(conflict.hasVerdict).toBe(false);
    expect(conflict.passed).toBe(false);
    expect(conflict.body).not.toContain('race-verdict');
    // 结构化 FAIL 空 issues 回落 markdown 必改小节
    const fallbackIssues = parseAuditVerdict([
      '### 必须修复的问题',
      '1. src/c.ts:5；漏校验；触发：非法参数报错',
      '```race-verdict',
      '{"verdict":"FAIL","issues":[]}',
      '```',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(fallbackIssues.passed).toBe(false);
    expect(fallbackIssues.issues).toHaveLength(1);
  });

  it('审计 prompt 含「未交卷会被整体重审」的合同告知', () => {
    const prompt = auditPrompt('方案正文', 'M a.ts (+1/-1)');
    expect(prompt).toContain('未交卷');
    expect(prompt).toContain('VERDICT: PASS');
  });

  it('auditPrompt 仅首轮注入 hostChangeClue，修复复审排除线索正文与标题', () => {
    const hostChangeClue = '- [M] src/host-only.ts';
    const opts = { auditEvidence: 'workspace_review' as const, hostChangeClue };
    const initial = auditPrompt('审修任务', '', { ...opts, repairRound: 0 });
    const repair = auditPrompt('审修任务', 'M src/a.ts (+1/-0)', { ...opts, repairRound: 1 });

    expect(initial).toContain('【宿主未提交改动线索（仅供参考定位，不限审计范围）】');
    expect(initial).toContain(hostChangeClue);
    expect(repair).not.toContain('【宿主未提交改动线索（仅供参考定位，不限审计范围）】');
    expect(repair).not.toContain(hostChangeClue);
  });

  it('build_audit 无方案时主框需求仍完整送达审计员', () => {
    const prompt = auditPrompt('', 'M src/a.ts (+1/-0)', {
      auditEvidence: 'builder_diff',
      taskPrompt: '主框中的真实用户需求',
    });
    expect(prompt).toContain('【审修任务与关注点】');
    expect(prompt).toContain('主框中的真实用户需求');
    expect(prompt).not.toContain('【最终方案】');
  });

  it('Must-Fix 机械证据门槛同时要求路径行号与触发反例', () => {
    expect(auditIssueHasConcreteEvidence('缺少空值校验')).toBe(false);
    expect(auditIssueHasConcreteEvidence('位置: src/a.ts:42 缺少空值校验')).toBe(false);
    expect(auditIssueHasConcreteEvidence('位置: src/a.ts:42；触发：输入 null 时抛 TypeError')).toBe(true);
    expect(auditIssueHasConcreteEvidence('Location: C:\\repo\\a.ts:42; Trigger: null input throws')).toBe(true);
    expect(auditIssueHasConcreteEvidence('src/a.ts:12：空框点击发令会绕过禁用态直接发题')).toBe(true);
  });

  it('标准多行 Must-Fix 保留父子证据，标题 + 缩进位置/触发行均可进入实锤判断', () => {
    const parsed = parseAuditVerdict([
      '### 必须修复的问题',
      '1. **空值导致崩溃**',
      '   - 位置: src/a.ts:42',
      '   - 触发: 输入 null 时抛 TypeError',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]).toContain('空值导致崩溃');
    expect(parsed.issues[0]).toContain('src/a.ts:42');
    expect(parsed.issues[0]).toContain('输入 null 时抛 TypeError');
    expect(auditIssueHasConcreteEvidence(parsed.issues[0]!)).toBe(true);
  });

  it('裁决行接受全角冒号（中文标点习惯的审计员不被误判未交卷）', () => {
    const full = parseAuditVerdict('一切符合要求。\nVERDICT：PASS');
    expect(full.hasVerdict).toBe(true);
    expect(full.passed).toBe(true);
    const fail = parseAuditVerdict('### 必须修复的问题\n1. 缺少方案主体实现，需补齐定位事务。\nVERDICT：FAIL');
    expect(fail.hasVerdict).toBe(true);
    expect(fail.passed).toBe(false);
    expect(fail.issues).toHaveLength(1);
  });

  it('保留条目开头的多重星号（**加粗** / *斜体*），绝不被当作列表符号吞掉首字符', () => {
    const transcript = [
      '### 必须修复的问题',
      '1. **【现存破坏性缺陷】foo** — 详述问题',
      '- **加粗问题**：说明正文',
      '* **星号列表加粗**：说明正文',
      '1. - **复合列表加粗**：说明正文',
      '*斜体开头* 的问题条目应当原样保留',
      'VERDICT: FAIL',
    ].join('\n');
    const verdict = parseAuditVerdict(transcript);
    expect(verdict.passed).toBe(false);
    expect(verdict.issues).toEqual([
      '**【现存破坏性缺陷】foo** — 详述问题',
      '**加粗问题**：说明正文',
      '**星号列表加粗**：说明正文',
      '**复合列表加粗**：说明正文',
      '*斜体开头* 的问题条目应当原样保留',
    ]);

    // 兜底模式（无小节标题）：纯加粗段落不误收为列表项，列表项开头的加粗原样保留
    const fallback = parseAuditVerdict([
      '**普通加粗段落说明，不应被当成列表项**',
      '1. **【阻塞项】缺少校验** — 必须补齐',
      '- **第二条阻塞项**：详述',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(fallback.issues).toEqual([
      '**【阻塞项】缺少校验** — 必须补齐',
      '**第二条阻塞项**：详述',
    ]);
  });

  it('过滤「已通过项 / 非阻塞建议」并兼容列表加粗 / 编号 / 计数后缀必改标题', () => {
    // 复现用户实拍：审计员用 `- **已通过项**：` 与 `- **必须修复的问题**：` 分节
    const bulletBoldReport = [
      '- **已通过项**：',
      '  - `npm run typecheck` 全部通过 (退出码 `0`)。',
      '  - 门禁自检全部通过：`check-reuse.mjs --selftest`。',
      '- **必须修复的问题**：',
      '  - `src/main/race/RaceOrchestrator.ts` 修复换执行者时未附带最终方案。',
      '  - 缺少多任 builder 的改动摘要聚合。',
      '- **非阻塞建议**：',
      '  - 后续可补充注释说明。',
      'VERDICT: FAIL',
    ].join('\n');
    const r1 = parseAuditVerdict(bulletBoldReport);
    expect(r1.passed).toBe(false);
    expect(r1.issues).toEqual([
      '`src/main/race/RaceOrchestrator.ts` 修复换执行者时未附带最终方案。',
      '缺少多任 builder 的改动摘要聚合。',
    ]);

    // 编号 + 计数后缀标题 + 节内子标题 + 代码块围栏
    const numberedWithSub = [
      '## 1. 已通过项',
      '- typecheck 通过',
      '## 2. 必须修复的问题（共 2 项）',
      '### 2.1 空值边界',
      '- `foo.ts` 未处理空指针输入。',
      '```ts',
      '- notAnIssueInsideCodeFence();',
      '```',
      '### 2.2 回归测试',
      '- 缺少异常路径单测覆盖。',
      '## 3. 优化建议',
      '- 可提取一个小 helper。',
      'VERDICT: FAIL',
    ].join('\n');
    const r2 = parseAuditVerdict(numberedWithSub);
    expect(r2.issues).toEqual([
      '`foo.ts` 未处理空指针输入。',
      '缺少异常路径单测覆盖。',
    ]);

    // 纯加粗整条问题（不带冒号）不得被误判为小节标题而吞掉
    const boldItem = parseAuditVerdict([
      '### 必须修复的问题',
      '1. **缺少空值校验导致运行时崩溃**',
      '2. **未更新对应回归测试**',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(boldItem.issues).toEqual([
      '**缺少空值校验导致运行时崩溃**',
      '**未更新对应回归测试**',
    ]);

    // 兜底模式（无标准必改标题）：必须跳过「已通过项」与「非阻塞建议」小节，不把通过项当待修项
    const fallbackWithPassed = parseAuditVerdict([
      '- **已通过项**：',
      '  - `npm run typecheck` 全部通过。',
      '  - 门禁自检全部通过。',
      '## 审查明细',
      '- 缺少 builder 换人后的方案上下文交接。',
      '## 非阻塞建议',
      '- 注释可以更简洁。',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(fallbackWithPassed.issues).toEqual([
      '缺少 builder 换人后的方案上下文交接。',
    ]);

    // 整篇 FAIL 报告只有已通过项、无真正问题 → 提取为空（交由编排器 audit-stalled 拦截而非空转修复）
    const onlyPassed = parseAuditVerdict([
      '- **已通过项**：',
      '  - `npm run typecheck` 全部通过。',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(onlyPassed.passed).toBe(false);
    expect(onlyPassed.issues).toEqual([]);
  });

  it('2026-12-15 回归：嵌套子条目不拆成独立问题，10 个大点不再炸成 44 行并截断丢失 5–10 点', () => {
    // 复现真实赛马审计报告结构：10 个编号问题，前 4 个大点含 16 条缩进子项（共 20 行），
    // 旧解析器 raw.trim() 拆行 + slice(0, 20) 导致 UI 显示「20 处问题」且修复清单漏掉 5–10。
    const tenIssuesNested = [
      '### 已确认通过',
      '- `sessionPolicyFor` 已派生全部只读控制位。',
      '',
      '### 必须修复的问题',
      '',
      '1. **多个 `active:true` 只是“已请求只读”，并非“引擎已确认只读”，违反 Fail-Closed。**',
      '   - Claude 的 `start()` 只 spawn 即返回，并未等待 `init`。',
      '   - Codex 在 `thread/start` 后直接设置本地布尔值。',
      '   - Pi 只检查 argv 参数，没有读取进程实际工具面。',
      '   - Kimi 的 profile POST 未验证回执中的 `manual`。',
      '   - 必须分别补充真实回执/工具面验证。',
      '',
      '2. **纯读工具也会被秒拒，破坏“读取文件后问答”的核心功能。**',
      '   - OMP 所有审批请求一律 Deny。',
      '   - Kimi 对全部 approval 无条件拒绝。',
      '   - Antigravity 同样拒绝全部权限请求。',
      '   - 必须用统一 `ToolAction` 裁决器放行纯读操作。',
      '',
      '3. **自动拒绝没有完整结算闭环，传输失败可让回合永久悬挂。**',
      '   - Kimi POST 失败不会清账。',
      '   - OpenCode 吞掉失败导致请求未结算。',
      '   - DSH 仅 fire-and-forget 发送拒绝。',
      '   - 必须增加拒绝失败注入测试。',
      '',
      '4. **Kimi 的漂移门控与重连重断言不符合方案。**',
      '   - `readOnlyProfileApplied` 在首次断言前就置真。',
      '   - `onGenerationChanged` 只清理状态，没有重新锁定。',
      '   - 需要以首次断言成功为漂移门控边界。',
      '',
      '5. **DSH 未处理从 `planMode=true` 父会话 fork 的场景。**',
      '   - 初始化没有主动退出继承的 Plan。',
      '   - 应在进入 idle 前明确退出 Plan。',
      '',
      '6. **多项手机 RPC 仍返回 4004，而不是 `4030 / sidechat-guard`。**',
      '   - `goalControl` 等先调用 `requireRemoteSession`。',
      '   - Worktree RPC 先行排除 SideChat。',
      '',
      '7. **移动端 Pi“工具已关闭”状态不会随运行时更新。**',
      '   - 徽标只读 `branch.readOnlyPolicy`。',
      '   - 说明仅放在原生 `title` 中。',
      '',
      '8. **验收测试覆盖和真实探针证据均未达到方案标准。**',
      '   - 未找到真实 CLI 只读探针结果。',
      '   - 缺少六节点完整矩阵。',
      '',
      '9. **契约与架构登记未同步。**',
      '   - 契约 705 未更新。',
      '   - 未满足 `mainLang()/L()` 语言跟随要求。',
      '',
      '10. **当前交付集无法证明“无越权写入”，必须先按会话归属拆分。**',
      '    - scope 声明未覆盖无关文件。',
      '    - 必须由对应所有者拆分归属并补 `scope:check`。',
      '',
      'VERDICT: FAIL',
    ].join('\n');

    const verdict = parseAuditVerdict(tenIssuesNested);
    expect(verdict.passed).toBe(false);
    expect(verdict.issues).toHaveLength(10);
    expect(verdict.issues[0]).toContain('多个 `active:true`');
    expect(verdict.issues[4]).toContain('DSH 未处理');
    expect(verdict.issues[9]).toContain('当前交付集无法证明“无越权写入”');
    expect(verdict.issues.some((i) => i.includes('Claude 的 `start()`'))).toBe(false);

    // 历史存量 20 条扁平截断数据可无损纠偏，而手工测试 fixture 不会被误改
    const legacyFlat = verdict.body
      .slice(verdict.body.indexOf('### 必须修复的问题'))
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('###'))
      .map((l) => l.replace(/^(?:\d+\.\s+|-\s+)/, ''))
      .slice(0, 20);
    expect(legacyFlat).toHaveLength(20);
    const healed = reconcileAuditResult({ passed: false, issues: legacyFlat, body: verdict.body });
    expect(healed.issues).toHaveLength(10);
    expect(healed.issues[9]).toContain('无越权写入');

    const customFixture = { passed: false, issues: ['缺少定位事务'], body: verdict.body };
    expect(reconcileAuditResult(customFixture)).toBe(customFixture);
  });

  it('兼容多层嵌套缩进（bullet-bold、编号短标题冒号、续行、前导引语、分隔线、兜底模式与 >20 顶层条目）', () => {
    // 1) bullet-bold 包装节 + 缩进子列表 + 宽松空行 + 续行 + 编号短加粗冒号条目
    const nestedMixed = [
      '- **必须修复的问题**：',
      '  以下问题必须在下一轮完成：',
      '  1. **权限回执缺失**：',
      '     - `ClaudeAdapter.ts` 未等待 `init`。',
      '     - `CodexAdapter.ts` 未校验回显。',
      '  2. **多行长问题描述**：第一行先说明背景，',
      '     第二行补充具体文件与修复要求。',
      '  ---',
      '  3. **纯读工具误拒**：',
      '',
      '     - `OMP` 一律 Deny。',
      '       - 更深层说明不拆条。',
      '- **非阻塞建议**：',
      '  - 可选清理注释。',
      'VERDICT: FAIL',
    ].join('\n');
    const r1 = parseAuditVerdict(nestedMixed);
    expect(r1.issues).toEqual([
      '**权限回执缺失**：',
      '**多行长问题描述**：第一行先说明背景， 第二行补充具体文件与修复要求。',
      '**纯读工具误拒**：',
    ]);

    // 2) 兜底模式（无标准小节头）同样折叠缩进子条目
    const fallbackNested = [
      '## 审计结论',
      '1. **缺少超时兜底**：请求阻塞时不会恢复。',
      '   - 影响 `SessionManager.ts:120`。',
      '   - 影响 `RaceOrchestrator.ts:400`。',
      '2. **日志字段未脱敏**：可能泄露凭证。',
      '   - 详见 `logger.ts:50`。',
      'VERDICT: FAIL',
    ].join('\n');
    const r2 = parseAuditVerdict(fallbackNested);
    expect(r2.issues).toEqual([
      '**缺少超时兜底**：请求阻塞时不会恢复。\n影响 `SessionManager.ts:120`。\n影响 `RaceOrchestrator.ts:400`。',
      '**日志字段未脱敏**：可能泄露凭证。',
    ]);

    // 3) 真实顶层问题超过 20 条（例如 25 条）不再在 20 条处截断丢弃
    const twentyFive = [
      '### 必须修复的问题',
      ...Array.from({ length: 25 }, (_, i) => `${i + 1}. **独立问题 #${i + 1}**：缺少边界校验与测试覆盖。`),
      'VERDICT: FAIL',
    ].join('\n');
    const r3 = parseAuditVerdict(twentyFive);
    expect(r3.issues).toHaveLength(25);
    expect(r3.issuesTruncated).toBe(false);
    expect(r3.issues[24]).toContain('#25');
  });

  it('双路审核回归：条目内缩进子标签（受影响文件/证据/建议）、非 ATX 标题、重复父标题、无编号混排、短标题、引用块与 Tab 缩进', () => {
    // 1) P0-1A：条目内部缩进的加粗+冒号子标签不清空 openIssue、不炸散子项
    const nestedSubLabels = [
      '### 必须修复的问题',
      '',
      '1. **权限校验缺失**',
      '   - **受影响文件**：',
      '     - `src/a.ts:10` 未校验。',
      '     - `src/b.ts:20` 直接放行。',
      '   **证据**：',
      '   - 运行日志显示写请求未拦截。',
      '   - **修复要求**：',
      '     - 补齐统一守卫。',
      '',
      '2. **缺少单测覆盖**',
      '   - 需补充回归测试。',
      '',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(nestedSubLabels).issues).toEqual(['**权限校验缺失**', '**缺少单测覆盖**']);

    // 2) P0-1B：条目内部缩进的 `- **建议**：` / `- **总结**：` 绝不误触发 NON_ISSUE 提前终止采集
    const nestedAdviceLabel = [
      '### 必须修复的问题',
      '',
      '1. **权限校验缺失**：主干链路缺少守卫。',
      '   - **建议**：',
      '     - 在入口统一加 `assertReadOnly()`。',
      '2. **缓存未失效**：并发下读脏数据。',
      '3. **日志泄露密钥**：打印了完整请求头。',
      '',
      'VERDICT: FAIL',
    ].join('\n');
    const rAdvice = parseAuditVerdict(nestedAdviceLabel);
    expect(rAdvice.issues).toHaveLength(3);
    expect(rAdvice.issues[2]).toContain('日志泄露密钥');

    // 3) P0-2：非 ATX 必改小节头（`**必须修复的问题**：` / `必须修复的问题：`）下零缩进短加粗冒号条目不提前 break
    const boldHeaderReport = [
      '**必须修复的问题**：',
      '',
      '1. **权限回执缺失**：`ClaudeAdapter.ts` 未等待 `init`。',
      '2. **纯读工具误拒**：',
      '   - `OMP` 一律 Deny。',
      '   - `Kimi` 无条件拒绝 approval。',
      '3. **自动拒绝未清账**：Kimi POST 失败悬挂。',
      '',
      '**非阻塞建议**：',
      '- 后续可优化文案。',
      'VERDICT: FAIL',
    ].join('\n');
    const rBold = parseAuditVerdict(boldHeaderReport);
    expect(rBold.issues).toHaveLength(3);
    expect(rBold.issues[1]).toBe('**纯读工具误拒**：');
    expect(rBold.issues[2]).toContain('自动拒绝未清账');

    const plainFirstStub = [
      '### 改动概述',
      '- 调整了策略模块（非问题）。',
      '',
      '必须修复的问题：',
      '1. **权限回执缺失**：',
      '   - `ClaudeAdapter.ts` 未等待 `init`。',
      '2. **缺少单测**：',
      '   - 补齐失败分支。',
      'VERDICT: FAIL',
    ].join('\n');
    const rPlain = parseAuditVerdict(plainFirstStub);
    expect(rPlain.issues).toEqual(['**权限回执缺失**：', '**缺少单测**：']);

    // 4) Kimi P0-1：相同父标题但不同子项的两个独立问题不得被误去重合并，并附首条子项消歧；完全相同块才去重
    const duplicateParentTitles = [
      '### 必须修复的问题',
      '1. **缺少测试**：',
      '   - `a.ts` 缺少空值用例。',
      '2. **缺少测试**：',
      '   - `b.ts` 缺少重试用例。',
      '3. **缺少测试**：',
      '   - `a.ts` 缺少空值用例。',
      'VERDICT: FAIL',
    ].join('\n');
    const rDup = parseAuditVerdict(duplicateParentTitles);
    expect(rDup.issues).toEqual([
      '**缺少测试**：`a.ts` 缺少空值用例。',
      '**缺少测试**：`b.ts` 缺少重试用例。',
    ]);

    // 5) P1-1 / Kimi P1-2：无编号 `- **短标题**：` 与有序/无序同层混用保留顶层问题；真正包裹编号列表的分组标签仍跳过
    const unnumberedAndMixed = [
      '### 必须修复的问题',
      '1. **权限校验缺失**：',
      '   - `a.ts` 未校验权限。',
      '- **超时重试缺失**：',
      '  - `b.ts` 没有重试。',
      '- **安全类**：',
      '  1. `c.ts` 未过滤路径穿越。',
      '  2. `d.ts` 日志未脱敏。',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(unnumberedAndMixed).issues).toEqual([
      '**权限校验缺失**：',
      '**超时重试缺失**：',
      '`c.ts` 未过滤路径穿越。',
      '`d.ts` 日志未脱敏。',
    ]);

    // 6) P1-2：兜底模式紧跟 `- **已通过项**：` 后的编号短标题冒号问题不被吞掉
    const fallbackAfterPassed = [
      '## 审计报告',
      '- **已通过项**：',
      '  - `npm run typecheck` 通过。',
      '1. **权限回执缺失**：',
      '   - `ClaudeAdapter.ts` 未等待 `init`。',
      '   - `CodexAdapter.ts` 未校验回显。',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(fallbackAfterPassed).issues).toEqual(['**权限回执缺失**：']);

    // 7) P1-3 / Kimi P1-1：短父标题（≤4 字）带子项时拼入首条实质子项，不凭空消失；无子项噪声仍过滤
    const shortParentWithSubs = [
      '### 必须修复的问题',
      '1. 越权写入',
      '   - `src/a.ts` 修改了允许范围之外的文件。',
      '   - 必须回退该改动。',
      '2. P0：',
      '   - `src/b.ts` 缺少权限校验，必须补齐。',
      '- 无',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(shortParentWithSubs).issues).toEqual([
      '越权写入：`src/a.ts` 修改了允许范围之外的文件。',
      'P0：`src/b.ts` 缺少权限校验，必须补齐。',
    ]);

    // 8) Kimi P1-3 + Native P2-2：引用块内嵌套列表/围栏正常折叠，条目内缩进引用块不泄露裸 `> `，HR 冲刷 openIssue
    const quotedAndHr = [
      '### 必须修复的问题',
      '> 1. **权限校验缺失**：',
      '>    - `a.ts` 未校验权限。',
      '>    ```ts',
      '>    - notAnIssueInQuotedFence();',
      '>    ```',
      '> 2. **超时重试缺失**：',
      '>    - `b.ts` 没有重试。',
      '3. **违反约束**：未保留旧接口。',
      '   > 方案要求保留 legacyApi。',
      '   - 恢复导出。',
      '---',
      '   不属于第 3 条的独立尾部说明。',
      'VERDICT: FAIL',
    ].join('\n');
    const rQuoted = parseAuditVerdict(quotedAndHr);
    expect(rQuoted.issues).toEqual([
      '**权限校验缺失**：',
      '**超时重试缺失**：',
      '**违反约束**：未保留旧接口。',
      '不属于第 3 条的独立尾部说明。',
    ]);
    expect(rQuoted.issues.some((i) => i.includes('>'))).toBe(false);

    // 9) P2-1 / Kimi P2-3：CommonMark 4 列 Tab 缩进（2 空格父项 + 1 Tab 子项折叠为 1 条）
    const tabNested = [
      '- **必须修复的问题**：',
      '  1. **问题一**：说明正文。',
      '\t- Tab 缩进子项应归并到问题一。',
      '  2. **问题二**：说明正文。',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(tabNested).issues).toEqual([
      '**问题一**：说明正文。',
      '**问题二**：说明正文。',
    ]);

    // 10) 第二轮原生 P1-1：列表条目内零缩进代码围栏不冲刷 openIssue，后续缩进子项不炸裂、同名父标题凭不同代码段保活
    const zeroIndentFenceWithSubs = [
      '### 必须修复的问题',
      '',
      '1. **类型断言绕过约束**：',
      '```ts',
      'const x = foo as any;',
      '```',
      '   - 必须改用类型守卫。',
      '   - 补充回归测试。',
      '',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(zeroIndentFenceWithSubs).issues).toEqual(['**类型断言绕过约束**：']);

    const dupTitlesDistinctFences = [
      '### 必须修复的问题',
      '1. **类型断言绕过**：',
      '```ts',
      'a as any;',
      '```',
      '2. **类型断言绕过**：',
      '```ts',
      'b as any;',
      '```',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(dupTitlesDistinctFences).issues).toHaveLength(2);

    // 11) 第二轮 Kimi P1-1：非 ATX bullet-bold 必改小节下平铺有序后接无序短加粗问题不提前结束采集
    const nonAtxMixedOrder = [
      '- **必须修复的问题**：',
      '1. **权限校验缺失**：',
      '   - `a.ts` 未校验权限。',
      '- **超时重试缺失**：',
      '  - `b.ts` 没有重试。',
      '- **非阻塞建议**：',
      '  - 可选优化注释。',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(nonAtxMixedOrder).issues).toEqual([
      '**权限校验缺失**：',
      '**超时重试缺失**：',
    ]);

    // 12) 第二轮 Kimi P1-2：冒号前导引语隔空行跟列表仍丢弃导语（对照无空行与无列表段落）
    const leadInWithBlank = [
      '### 必须修复的问题',
      '以下问题必须修复：',
      '',
      '1. **权限校验缺失**：',
      '   - `a.ts` 未校验权限。',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(leadInWithBlank).issues).toEqual(['**权限校验缺失**：']);

    const leadInWithoutBlank = [
      '### 必须修复的问题',
      '以下问题必须修复：',
      '1. **权限校验缺失**：',
      '   - `a.ts` 未校验权限。',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(leadInWithoutBlank).issues).toEqual(['**权限校验缺失**：']);

    // 13) 第二轮 Kimi P1-3：列表条目内更深缩进的 ATX `#### 建议` 子标签不终止外层必改小节
    const nestedAtxAdvice = [
      '### 必须修复的问题',
      '1. **权限校验缺失**：',
      '   #### 建议',
      '   - `a.ts` 增加权限校验。',
      '2. **超时重试缺失**：',
      '   - `b.ts` 增加重试。',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(nestedAtxAdvice).issues).toEqual([
      '**权限校验缺失**：',
      '**超时重试缺失**：',
    ]);

    // 14) 第二轮原生 P2-1：引用块列表项内部再嵌套引用块不拆条、不泄露 `>`
    const nestedQuotedInQuoted = [
      '### 必须修复的问题',
      '> 1. **违反约束**：未保留旧接口。',
      '>    > 方案要求保留 legacyApi。',
      '>    - 恢复导出。',
      'VERDICT: FAIL',
    ].join('\n');
    const rNestedQ = parseAuditVerdict(nestedQuotedInQuoted);
    expect(rNestedQ.issues).toEqual(['**违反约束**：未保留旧接口。']);
    expect(rNestedQ.issues[0]).not.toContain('>');

    // 15) 第二轮原生 P2-3：重复短父标题抢救后不二次叠拼，且识别加粗内冒号子标签 `**受影响文件：**`
    const dupShortRescued = [
      '### 必须修复的问题',
      '1. P0：',
      '   - **受影响文件：**',
      '   - 严重阻塞',
      '   - `a.ts` 未做只读拦截',
      '2. P0：',
      '   - **受影响文件：**',
      '   - 严重阻塞',
      '   - `b.ts` 未做只读拦截',
      'VERDICT: FAIL',
    ].join('\n');
    expect(parseAuditVerdict(dupShortRescued).issues).toEqual([
      'P0：严重阻塞：`a.ts` 未做只读拦截',
      'P0：严重阻塞：`b.ts` 未做只读拦截',
    ]);
  });

  it('开头摘要行内提及 `VERDICT: FAIL` 不得提前截断问题提取或吞掉摘要段（2027-01-01 事故）', () => {
    const transcript = [
      '### 独立审计结论概述',
      '',
      '本轮新增代码引入了 **1 处实锤缺陷**，因此裁决 `VERDICT: FAIL`。**未修改任何仓库文件。**',
      '',
      '### 必须修复的问题',
      '',
      '1. **`XAgentService.handleRetask` 并发单飞未校验参数，静默丢弃不同指令**',
      '   - 位置: `src/main/xagent/XAgentService.ts:1213-1223`',
      '   - 触发: 并发传入不同 `prompt` 时直接返回首个 Promise 且报 `ok: true`。',
      '2. **P0-4 现场冷载源头仍未闭环**',
      '   - 位置: `src/main/engine/messageStore.ts:1641`',
      '   - 触发: 缺少 `sync: true` 调用栈证明，导致主线程阻塞仍可复现。',
      '',
      'VERDICT: FAIL',
    ].join('\n');
    const verdict = parseAuditVerdict(transcript);
    expect(verdict.passed).toBe(false);
    expect(verdict.hasVerdict).toBe(true);
    expect(verdict.issues).toHaveLength(2);
    expect(verdict.issues.every(auditIssueHasConcreteEvidence)).toBe(true);
    expect(verdict.body).toContain('因此裁决 `VERDICT: FAIL`');
    expect(verdict.body).not.toMatch(/^\s*VERDICT:\s*FAIL\s*$/im);

    // 仅在散文行内提及、无独立裁决行 → 视为未交卷，避免把引用句误当正式裁决
    const inlineOnly = parseAuditVerdict('请不要误写 `VERDICT: FAIL`，本次尚未收尾。');
    expect(inlineOnly.hasVerdict).toBe(false);
    expect(inlineOnly.passed).toBe(false);

    // 代码围栏内的独立 VERDICT 行不得劫持文末真实裁决或误触发与 race-verdict 矛盾
    const fencedExample = parseAuditVerdict([
      '示例输出：',
      '```',
      'VERDICT: PASS',
      '```',
      '### 必须修复的问题',
      '1. src/a.ts:10；缺校验；触发：传入 null 时报错',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(fencedExample.hasVerdict).toBe(true);
    expect(fencedExample.passed).toBe(false);
    expect(fencedExample.issues).toHaveLength(1);
    expect(fencedExample.body).toContain('VERDICT: PASS');

    // 行级 Markdown 修饰的独立裁决行仍可识别并剥离
    for (const line of ['**VERDICT: PASS**', '**VERDICT**: PASS', '`VERDICT: PASS`', 'VERDICT：PASS。']) {
      const decorated = parseAuditVerdict(`核验通过。\n${line}`);
      expect(decorated.hasVerdict).toBe(true);
      expect(decorated.passed).toBe(true);
      expect(decorated.body).toBe('核验通过。');
    }

    // 兜底裁剪不得在开头摘要行内提及处提前 break
    const sliced = sliceAuditMustFixForRepair([
      '摘要：故继续维持 `VERDICT: FAIL`。',
      '',
      '待补结论：仍需修完 `src/a.ts:10` 的空值分支。',
      'VERDICT: FAIL',
    ].join('\n'));
    expect(sliced).toContain('待补结论');
    expect(sliced).not.toMatch(/^\s*VERDICT:\s*FAIL\s*$/im);

    // 存量纠偏仍按历史无锚点口径精确重放（含行内 VERDICT 提前截断的旧记录）
    const legacyBody = [
      '### 必须修复的问题',
      '1. 开头摘要提及 `VERDICT: FAIL` 的旧记录',
      '2. 后续第二条真实问题',
    ].join('\n');
    const healed = reconcileAuditResult({ passed: false, issues: [], body: legacyBody });
    expect(healed.issues).toHaveLength(2);
  });

  it('截断阈值与存量纠偏边界：100 条不误报、101 条标 issuesTruncated、VERDICT 后尾注与畸形数据安全', () => {
    // 100 条精确不截断，101 条截断并置 issuesTruncated=true
    const makeFlat = (n: number) =>
      [
        '### 必须修复的问题',
        ...Array.from({ length: n }, (_, i) => `${i + 1}. **问题 #${i + 1}**：缺少边界校验。`),
        'VERDICT: FAIL',
      ].join('\n');
    const exact100 = parseAuditVerdict(makeFlat(MAX_AUDIT_ISSUES));
    expect(exact100.issues).toHaveLength(MAX_AUDIT_ISSUES);
    expect(exact100.issuesTruncated).toBe(false);

    const over101 = parseAuditVerdict(makeFlat(MAX_AUDIT_ISSUES + 1));
    expect(over101.issues).toHaveLength(MAX_AUDIT_ISSUES);
    expect(over101.issuesTruncated).toBe(true);

    // >20 条纯扁平旧存量（无嵌套）从 20 条纠偏为 25 条，且二次调用幂等
    const flat25Body = makeFlat(25).replace('\nVERDICT: FAIL', '');
    const legacy20 = flat25Body
      .split('\n')
      .slice(1)
      .map((l) => l.replace(/^\d+\.\s+/, ''))
      .slice(0, 20);
    const healed25 = reconcileAuditResult({ passed: false, issues: legacy20, body: flat25Body });
    expect(healed25.issues).toHaveLength(25);
    expect(healed25.issuesTruncated).toBeUndefined();
    expect(reconcileAuditResult(healed25)).toBe(healed25);

    // VERDICT 后存在尾注时，旧扁平记录可精确恢复并排除尾注，且二次纠偏幂等
    const withTrailingNote = [
      '### 必须修复的问题',
      '1. **权限校验缺失**：主干缺少守卫。',
      '   - `a.ts` 未校验。',
      '2. **缺少单测**：未覆盖失败路径。',
      '   - `b.ts` 缺用例。',
      'VERDICT: FAIL',
      '附注：本次未运行 e2e 测试。',
    ].join('\n');
    const parsedTrailing = parseAuditVerdict(withTrailingNote);
    expect(parsedTrailing.issues).toEqual([
      '**权限校验缺失**：主干缺少守卫。',
      '**缺少单测**：未覆盖失败路径。',
    ]);
    // 刚由新解析器产出的记录不会被误纠偏混入尾注
    const freshAudit = { passed: false, issues: parsedTrailing.issues, body: parsedTrailing.body };
    expect(reconcileAuditResult(freshAudit)).toBe(freshAudit);
    // 旧扁平解析器停在 VERDICT 前得到的 4 条可精确纠偏为 2 条（不含尾注）
    const legacyTrailing = [
      '**权限校验缺失**：主干缺少守卫。',
      '`a.ts` 未校验。',
      '**缺少单测**：未覆盖失败路径。',
      '`b.ts` 缺用例。',
    ];
    const healedTrailing = reconcileAuditResult({ passed: false, issues: legacyTrailing, body: parsedTrailing.body });
    expect(healedTrailing.issues).toEqual(parsedTrailing.issues);
    expect(reconcileAuditResult(healedTrailing)).toBe(healedTrailing);

    // passed=true、空 body、畸形非数组 issues 均原引用返回且不抛错
    const passedAudit = { passed: true, issues: [], body: flat25Body };
    expect(reconcileAuditResult(passedAudit)).toBe(passedAudit);
    const emptyBody = { passed: false, issues: ['x'], body: '   ' };
    expect(reconcileAuditResult(emptyBody)).toBe(emptyBody);
    const malformed = { passed: false, issues: null as unknown as string[], body: flat25Body };
    expect(reconcileAuditResult(malformed)).toBe(malformed);

    // 第二轮 Kimi P1-4：非字符串 body（数字/对象/数组）受控清理且二次幂等，不抛 TypeError
    for (const badBody of [123, { text: 'bad' }, ['bad']]) {
      const badAudit = { passed: false, issues: ['旧条目'], body: badBody as unknown as string };
      const cleaned = reconcileAuditResult(badAudit);
      expect(cleaned.body).toBeUndefined();
      expect(cleaned.issues).toEqual(['旧条目']);
      expect(reconcileAuditResult(cleaned)).toBe(cleaned);
    }

    // 第二轮 Kimi P2-1：数组已匹配但陈旧 issuesTruncated=true 时自动清除（少量条目与恰好 100 条）
    const staleShortTrunc = reconcileAuditResult({
      passed: false,
      issues: ['缺少权限校验'],
      body: '### 必须修复的问题\n1. 缺少权限校验',
      issuesTruncated: true,
    });
    expect(staleShortTrunc.issues).toEqual(['缺少权限校验']);
    expect(staleShortTrunc.issuesTruncated).toBeUndefined();

    const stale100Trunc = reconcileAuditResult({
      passed: false,
      issues: exact100.issues,
      body: exact100.body,
      issuesTruncated: true,
    });
    expect(stale100Trunc.issues).toHaveLength(MAX_AUDIT_ISSUES);
    expect(stale100Trunc.issuesTruncated).toBeUndefined();

    // 第二轮原生 P2-2：已有 accept_all / accept_partial 表态但缺 endedAt 的旧台账不挂 triggerReconciledPending
    const decidedBody = [
      '### 必须修复的问题',
      '1. **权限校验缺失**：主干缺少守卫。',
      '   - `a.ts` 未校验。',
    ].join('\n');
    const decidedLegacy = ['**权限校验缺失**：主干缺少守卫。', '`a.ts` 未校验。'];
    const decidedRes = reconcileRaceGroupAudits({
      id: 'r-decided',
      stage: 'repairing',
      roles: {},
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: decidedLegacy, body: decidedBody },
          startedAt: 1,
          builderStartedFor: 'b1',
          decision: 'accept_all',
        },
      ],
    } as never);
    expect(decidedRes.changed).toBe(true);
    expect(decidedRes.group.repairHistory?.[0]?.trigger.issues).toHaveLength(1);
    expect(decidedRes.group.repairHistory?.[0]?.triggerReconciledPending).toBeUndefined();
  });
});

describe('repairPrompt（沿用原执行者 vs 换新执行者交接）', () => {
  it('沿用原执行者（无 finalPlan）保持精简，不重复灌入最终方案，可选附带完整审计报告与子项指引', () => {
    const basic = repairPrompt(['缺少边界校验']);
    expect(basic).toContain('审计未通过');
    expect(basic).toContain('1. 缺少边界校验');
    expect(basic).not.toContain('【最终方案】');
    expect(basic).not.toContain('新切换的执行者');

    const withBody = repairPrompt(['缺少边界校验'], { auditBody: '## 审计详情\nLine 42 缺 null 判空。' });
    expect(withBody).toContain('【完整审计报告');
    expect(withBody).toContain('子项细节');
    expect(withBody).toContain('Line 42 缺 null 判空');
    expect(withBody).not.toContain('【最终方案】');
    expect(withBody).not.toContain('上限');

    const exact100Prompt = repairPrompt(
      Array.from({ length: MAX_AUDIT_ISSUES }, (_, i) => `问题 ${i + 1}`),
      { auditBody: '## 报告正文' },
    );
    expect(exact100Prompt).not.toContain(`仅列出前 ${MAX_AUDIT_ISSUES} 项`);

    const truncated = repairPrompt(['问题 1'], { auditBody: '## 报告正文', issuesTruncated: true });
    expect(truncated).toContain(`仅列出前 ${MAX_AUDIT_ISSUES} 项`);

    // 英文文案验证（精确 100 条不误报，issuesTruncated=true 才提示）
    setMainLang('en');
    try {
      const en100 = repairPrompt(
        Array.from({ length: MAX_AUDIT_ISSUES }, (_, i) => `Issue ${i + 1}`),
        { auditBody: '## Full Report' },
      );
      expect(en100).not.toContain(`lists only the first ${MAX_AUDIT_ISSUES}`);
      const enTruncated = repairPrompt(['Issue 1'], { auditBody: '## Full Report', issuesTruncated: true });
      expect(enTruncated).toContain(`lists only the first ${MAX_AUDIT_ISSUES} items`);
      const enAddendum = continueRepairAfterReconcilePrompt(['Issue 1', 'Issue 2'], {
        auditBody: '## Full Report',
        issuesTruncated: true,
      });
      expect(enAddendum).toContain('preserve all correct changes');
      expect(enAddendum).toContain('2. Issue 2');
      expect(enAddendum).toContain(`lists only the first ${MAX_AUDIT_ISSUES} items`);
    } finally {
      setMainLang('zh');
    }

    const zhAddendum = continueRepairAfterReconcilePrompt(['问题 A', '问题 B'], {
      auditBody: '### 必须修复的问题\n1. 问题 A\n2. 问题 B',
    });
    expect(zhAddendum).toContain('保留你已完成的正确改动');
    expect(zhAddendum).toContain('2. 问题 B');
    expect(zhAddendum).toContain('REPAIR_DECISION: ACCEPT_ALL');
    expect(zhAddendum).not.toContain(`仅列出前 ${MAX_AUDIT_ISSUES} 项`);
  });

  it('新切换执行者（带 finalPlan）附带接手纪律、已有改动摘要、审计报告与完整最终方案', () => {
    const handoff = repairPrompt(['补齐 b.ts 逻辑'], {
      finalPlan: '## 目标\n完成 X\n## 步骤\n1. 改 a.ts\n2. 改 b.ts',
      changesDigest: 'M a.ts (+20/-3)',
      auditBody: '### 必须修复的问题\n1. 补齐 b.ts 逻辑',
    });
    expect(handoff).toContain('新切换的执行者');
    expect(handoff).toContain('不要无故推倒重做');
    expect(handoff).toContain('不是规划评审');
    expect(handoff).toContain('REPAIR_DECISION: ACCEPT_ALL');
    expect(handoff).toContain('【待修复的审计问题】');
    expect(handoff).toContain('1. 补齐 b.ts 逻辑');
    expect(handoff).toContain('【完整审计报告');
    expect(handoff).toContain('【当前工作区已有改动摘要（前任执行者产出）】');
    expect(handoff).toContain('M a.ts (+20/-3)');
    expect(handoff).toContain('【最终方案】');
    expect(handoff).toContain('完成 X');
  });
});

describe('finalPlanProblems', () => {
  it('拦截空方案与状态声明占位符', () => {
    expect(finalPlanProblems('')).not.toEqual([]);
    expect(finalPlanProblems(undefined)).not.toEqual([]);
    expect(finalPlanProblems('已完成。计划已通过 `xd://propose` 提交并获批，所有待办项清零。')).not.toEqual([]);
    expect(finalPlanProblems('Done. The plan was approved via xd://propose and all todos are cleared.')).not.toEqual([]);
  });

  it('拦截过短且无结构的文本', () => {
    expect(finalPlanProblems('随便一句话，没有任何实施内容。')).not.toEqual([]);
  });

  it('放行含目标/步骤/验收标准的结构化方案', () => {
    const zh = [
      '## 目标',
      '解决多会话卡顿问题，事件流按帧合批。',
      '## 实施步骤',
      '1. 主进程 forward() 增加 16ms 合批队列；',
      '2. 渲染端 foldMessage 改为尾部追加；',
      '3. 异步原子写盘（tmp + rename）；',
      '4. noteActivity 200ms 节流；',
      '5. MessageItem 加 React.memo。',
      '## 验收标准',
      '3 个并发会话长文本流式输出时 Long Tasks < 3/秒，消息文件不损坏；',
      '8 个会话并发时侧栏 lastActivity 更新频率不超过 5 次/秒。',
      '## 风险与回滚',
      '节流可回退；原子写用 tmp+rename；并发池限制可通过设置调整。',
    ].join('\n');
    expect(finalPlanProblems(zh)).toEqual([]);

    const en = [
      '## Goal',
      'Fix multi-session stalls by batching the event stream per frame.',
      '## Approach',
      '- Add a 16ms batching queue in SessionManager.forward().',
      '- Make foldMessage append in O(1).',
      '- Write files asynchronously with atomic rename.',
      '## Verification',
      'With 3 concurrent sessions, long tasks stay below 3/s.',
    ].join('\n');
    expect(finalPlanProblems(en)).toEqual([]);
  });

  it('拦截指向引擎私有虚拟路径的方案（内容没有真正交付给下游）', () => {
    // 2026-08-08 fork 赛马事故：omp 裁判把完整方案写进 local:// 工件，
    // 正文只剩摘要 + 虚拟路径引用，codex 执行者只能靠残篇实施。
    const deflected = [
      '## 实施摘要',
      '完整方案已写入 local://fork-branch-plan.md，要点如下：',
      '1. i18n.ts 增加 forkChat 键（中文/英文两处）；',
      '2. ChatView.tsx 标题栏菜单追加「创建分支」项，调用 forkSession；',
      '3. 菜单项禁用态复用 creating。',
    ].join('\n');
    const problems = finalPlanProblems(deflected);
    expect(problems.some((p) => p.includes('虚拟路径'))).toBe(true);
  });

  it('不拦截对虚拟 scheme 的合法讨论（裸提及 / <占位符> 示例）', () => {
    const legit = [
      '## 目标',
      '修复 OmpAdapter 对 local:// 等虚拟 URL 的过滤逻辑，避免 ChangeTracker 把虚拟位置误挂账为文件变更。',
      '## 实施步骤',
      '1. VIRTUAL_URI_RE 覆盖 local:// 与 xd:// 两种 scheme 的匹配；',
      '2. mapLocations 对命中项返回 null，不进变更台账；',
      '3. 补 local://<slug>-plan.md 形态的回归用例，防占位符被当成真实工件。',
      '## 验收标准',
      '构造包含虚拟路径的 tool location 事件流，变更清单不出现对应文件，且真实文件变更照常记录。',
    ].join('\n');
    expect(finalPlanProblems(legit)).toEqual([]);
  });

  it('judgePlanFixPrompt 会回传不可审计原因与输出要求', () => {
    const prompt = judgePlanFixPrompt('已完成。', ['最终方案过短（4 字）']);
    expect(prompt).toContain('最终方案过短（4 字）');
    expect(prompt).toContain('禁止只写状态声明');
  });
});

describe('实施阶段只读串话防线', () => {
  const executablePlan = [
    '一、最终方案',
    '## 目标',
    '将配置读取收口到统一模块，避免多个调用方分别解释兼容字段，并保持现有持久化格式与失败回退不变。',
    '## 实施步骤',
    '1. 在 src/config.ts 增加统一读取入口，迁移两个调用点并删除旧分支。',
    '2. 补充正常、缺键和旧格式三组回归用例，验证错误路径仍返回可读原因。',
    '## 验收标准',
    '运行定向单测与类型检查；手工核对新入口没有引入额外写盘或配置迁移。',
  ].join('\n');

  it('裁判只汇总实施约束，不得把规划角色的内部只读指令写进最终方案', () => {
    const prompt = judgeFusePrompt('把 X 改成 Y', [
      { label: 'A', plan: 'A 方案\n本轮只读，不要写文件。', rebuttal: 'A 反驳' },
    ], 'adoptA');
    expect(prompt).toContain('内部流程指令');
    expect(prompt).toContain('严禁写入最终方案');
    expect(prompt).toContain('本轮只读');
  });

  it('整轮只读的方案不可进入实施，具体文件禁改约束仍有效', () => {
    const readOnly = `${executablePlan}\n\n## 【约束与不做的事】\n1. 本轮只读，不修改、创建或删除文件，不执行有副作用的命令；上述内容仅是后续实施方案。`;
    expect(finalPlanProblems(readOnly).some((p) => p.includes('只读'))).toBe(true);

    const scoped = `${executablePlan}\n\n## 【约束与不做的事】\n1. 不要修改 src/main/legacy.ts，其余改动按上述步骤实施。`;
    expect(finalPlanProblems(scoped)).toEqual([]);
  });

  it('审计验收实施结果，规划只读串话与空改动都不能成为 PASS 依据', () => {
    const prompt = auditPrompt(executablePlan, '');
    expect(prompt).toContain('实施结果');
    expect(prompt).toContain('本轮只读');
    expect(prompt).toContain('无文件改动');
    expect(prompt).toContain('不得判 PASS');
    expect(prompt).toContain('EXTERNAL_TARGET_VERIFIED:');

    // 工作区空 diff 只标明作用域，不注入执行者/修复者自辩。
    const ext = auditPrompt(executablePlan, '', {
      workspaceCwd: '/repo/app',
    });
    expect(ext).toContain('/repo/app');
    expect(ext).toContain('无文件改动');
    expect(ext).not.toContain('/home/user/桌面/helko.txt');
    expect(ext).not.toContain('执行者声称的交付摘要');

    const normal = auditPrompt(executablePlan, 'M src/a.ts (+1/-0)', {
      workspaceCwd: '/repo/app',
    });
    expect(normal).not.toContain('不应出现');
    expect(normal).not.toContain('执行者声称的交付摘要');
  });
});

describe('taskWithSeed', () => {
  it('无摘录时原样返回任务书', () => {
    expect(taskWithSeed('把 X 改成 Y')).toBe('把 X 改成 Y');
    expect(taskWithSeed('把 X 改成 Y', '')).toBe('把 X 改成 Y');
  });

  it('派生展示标题不得回灌为规划任务正文', () => {
    const group = { prompt: '审辩方案：既有方案', promptDerived: true, contextSeed: '真实历史参考', contextSnapshotId: undefined };
    const out = taskWithRaceContext(group);
    expect(out).not.toContain('审辩方案：既有方案');
    expect(out).toContain('真实历史参考');
  });

  it('历史已注入独立会话时只补防锚定导语，不重复附历史正文', () => {
    const out = taskWithSeed('把 X 改成 Y', undefined, true);
    expect(out).toContain('前序对话已通过独立历史会话注入');
    expect(out).toContain('严禁承接其立场');
    expect(out).not.toContain('【前序对话脉络');
    const group = { prompt: '任务', contextSeed: '旧摘录', contextSnapshotId: 'r' };
    expect(taskWithRaceContext(group)).toContain('独立历史会话注入');
    expect(taskWithRaceContext(group)).not.toContain('旧摘录');
  });

  it('有摘录时任务书在前、摘录带「非任务本身」框注在后', () => {
    const out = taskWithSeed('把 X 改成 Y', '【我此前的历次要求（按时间顺序）】\n1. 不要动 Z');
    expect(out.startsWith('把 X 改成 Y')).toBe(true);
    expect(out).toContain('【发起对话背景摘录 · 仅供理解需求背景，非任务本身】');
    expect(out).toContain('1. 不要动 Z');
  });
});

describe('judgeFusePrompt —— 约束承载', () => {
  const plan = (label: string) => ({ label, plan: `${label} 的方案正文`, rebuttal: `${label} 的反驳` });

  it('要求裁判在最终方案内产出【约束与不做的事】小节（执行者唯一约束来源）', () => {
    const prompt = judgeFusePrompt('把 X 改成 Y', [plan('A'), plan('B')], 'adoptA');
    expect(prompt).toContain('【约束与不做的事】');
    expect(prompt).toContain('执行者只看到本方案');
    expect(prompt).toContain('无约束时写「无」');
  });

  it('摘录随任务书进入裁判输入（裁判已吃到用户要求）', () => {
    const task = taskWithSeed('把 X 改成 Y', '【我此前的历次要求（按时间顺序）】\n1. 不要动 Z');
    const prompt = judgeFusePrompt(task, [plan('A'), plan('B')], 'preferA');
    expect(prompt).toContain('1. 不要动 Z');
  });
});

describe('taskWithSeed —— conversation 双模式导语', () => {
  it('conversation 摘录 → 「复用已核实的调研事实」+「严禁盲从前序助手的方案倾向」，不含「非任务本身」', () => {
    const seed = serializeContextSeed(
      [seedItem('把 A 改成 B', { assistantText: '调研：A 模块在 src/a.ts', includeAssistant: true })],
      'zh',
      'conversation',
    );
    const out = taskWithSeed('把 X 改成 Y', seed);
    expect(out.startsWith('把 X 改成 Y')).toBe(true);
    expect(out).toContain(
      '【发起对话背景摘录 · 复用已核实的调研事实，独立设计竞争方案（严禁盲从前序助手的方案倾向）】',
    );
    expect(out).toContain('【前序对话脉络');
    expect(out).not.toContain('非任务本身');
    expect(out.indexOf('把 X 改成 Y')).toBeLessThan(out.indexOf('【前序对话脉络'));
  });

  it('user-only 摘录仍走原导语（与改动前逐字一致）', () => {
    const seed = serializeContextSeed([seedItem('不要动 Z')], 'zh');
    const out = taskWithSeed('把 X 改成 Y', seed);
    expect(out).toBe(`把 X 改成 Y\n\n【发起对话背景摘录 · 仅供理解需求背景，非任务本身】\n${seed}`);
    expect(out).not.toContain('复用已核实的调研事实');
  });

  it('conversation 摘录进入裁判输入时同样带防锚定导语', () => {
    const seed = serializeContextSeed([seedItem('要求', { assistantText: '分析' })], 'zh', 'conversation');
    const task = taskWithSeed('把 X 改成 Y', seed);
    const prompt = judgeFusePrompt(task, [{ label: 'A', plan: 'A 方案', rebuttal: 'A 反驳' }], 'adoptA');
    expect(prompt).toContain('严禁盲从前序助手的方案倾向');
    expect(prompt).toContain('【助手分析与定位】');
  });
});

describe('builderPrompt / auditPrompt / followUpTurnPrompt · 换人结构化交接与统一追加提示词', () => {
  it('builderPrompt 传入结构化交接包时包含退场原因、改动摘要、前任自述、用户补充指令与最终方案', () => {
    const fresh = builderPrompt('## 方案正文');
    expect(fresh).not.toContain('接手纪律');

    const handoff = builderPrompt('## 方案正文', {
      reason: 'failed',
      errorSummary: 'rate limit exceeded',
      lastProgress: '已完成 src/a.ts，尚未改 b.ts',
      userNotes: ['注意保留旧接口兼容'],
      changesDigest: 'M src/a.ts (+12/-3)',
    });
    expect(handoff).toContain('前任执行者异常失败退出');
    expect(handoff).toContain('接手纪律');
    expect(handoff).toContain('【前任退出/报错摘要】');
    expect(handoff).toContain('rate limit exceeded');
    expect(handoff).toContain('已完成 src/a.ts，尚未改 b.ts');
    expect(handoff).toContain('【用户中途补充指令（必须一并遵守）】');
    expect(handoff).toContain('1. 注意保留旧接口兼容');
    expect(handoff).toContain('M src/a.ts (+12/-3)');
    expect(handoff).toContain('## 方案正文');
  });

  it('P1-2 builderPrompt: cleanRedo=true 使用干净基线重做导语且不带「保留前任改动」；仅 userNotes 无脏交接时不注入交接纪律', () => {
    const cleanPrompt = builderPrompt('## 方案正文', {
      cleanRedo: true,
      userNotes: ['保持导出签名'],
    });
    expect(cleanPrompt).toContain('干净回退至基线');
    expect(cleanPrompt).toContain('【用户中途补充指令（必须一并遵守）】');
    expect(cleanPrompt).toContain('1. 保持导出签名');
    expect(cleanPrompt).not.toContain('保留前任已正确落实的改动');
    expect(cleanPrompt).not.toContain('工作区可能留有部分改动');
    expect(cleanPrompt).not.toContain('接手纪律');

    const notesOnly = builderPrompt('## 方案正文', {
      userNotes: ['增加空值保护'],
    });
    expect(notesOnly).toContain('请严格按照下面这份**最终方案**');
    expect(notesOnly).toContain('1. 增加空值保护');
    expect(notesOnly).not.toContain('接手纪律');
    expect(notesOnly).not.toContain('保留前任已正确落实的改动');
    expect(notesOnly).not.toContain('中途接手');
  });

  it('P1-2 repairPrompt: cleanRedo=true 说明基线已回退且不带「保留前任改动」及脏改动摘要', () => {
    const cleanRepair = repairPrompt(['修复空指针'], {
      cleanRedo: true,
      finalPlan: '## 方案正文',
      changesDigest: 'M dirty.ts (+1/-0)',
      auditBody: '### Audit\n1. 修复空指针',
      handoff: {
        reason: 'failed',
        errorSummary: 'old crash',
        lastProgress: 'half done',
        userNotes: ['顺便补单测'],
      },
    });
    expect(cleanRepair).toContain('干净回退至基线');
    expect(cleanRepair).toContain('【最终方案】');
    expect(cleanRepair).toContain('1. 顺便补单测');
    expect(cleanRepair).not.toContain('保留前任已正确落实的改动');
    expect(cleanRepair).not.toContain('接手纪律');
    expect(cleanRepair).not.toContain('M dirty.ts');
    expect(cleanRepair).not.toContain('old crash');
    expect(cleanRepair).not.toContain('half done');
  });

  it('auditPrompt 传入用户补充审计关注点时自动附带核查列表', () => {
    const out = auditPrompt('## 方案', 'M a.ts (+1/-0)', { userNotes: ['重点核查并发锁顺序'] });
    expect(out).toContain('【用户补充审计关注点（请一并重点核查）】');
    expect(out).toContain('1. 重点核查并发锁顺序');
  });

  it('followUpTurnPrompt 按角色、阶段与是否打断生成明确收尾裁决要求', () => {
    const repairFollow = followUpTurnPrompt('builder', 'repairing', [{ text: '补边界单测' }], { interrupted: true });
    expect(repairFollow).toContain('刚才已按用户要求暂停当前执行步骤');
    expect(repairFollow).toContain('补边界单测');
    expect(repairFollow).toContain('REPAIR_DECISION: ACCEPT_ALL');

    const auditFollow = followUpTurnPrompt('auditor', 'auditing', [{ text: '检查回滚路径' }, { text: '核对类型' }]);
    expect(auditFollow).toContain('上一轮审计已收笔');
    expect(auditFollow).toContain('1. 检查回滚路径');
    expect(auditFollow).toContain('2. 核对类型');
    expect(auditFollow).toContain('VERDICT: PASS');
  });
});

describe('parsePreJudgeRecommendation', () => {
  it('解析合法 adoptX / preferX 并提取一句话结论', () => {
    const text = '## 推荐策略\npreferB\n\n## 一句话结论\nB 方案边界更干净\n\n## 推荐理由\n1. 更简洁';
    expect(parsePreJudgeRecommendation(text)).toEqual({
      strategy: 'preferB',
      summary: 'B 方案边界更干净',
      detail: text,
    });
  });

  it('传入 activeRacers 时仅允许活跃选手（兼容 A/B 与 racerA/racerB），幻觉/已剔除字母返回 null', () => {
    const recommendC = '## 推荐策略\nadoptC\n\n## 一句话结论\n推荐 C';
    expect(parsePreJudgeRecommendation(recommendC)).not.toBeNull();
    expect(parsePreJudgeRecommendation(recommendC, ['A', 'B'])).toBeNull();
    expect(parsePreJudgeRecommendation(recommendC, ['racerA', 'racerB'])).toBeNull();

    const preferB = '## 推荐策略\npreferB\n\n## 一句话结论\n选 B';
    expect(parsePreJudgeRecommendation(preferB, ['racerA', 'racerB'])?.strategy).toBe('preferB');
    expect(parsePreJudgeRecommendation(preferB, ['A'])).toBeNull();
  });

  it('未出现任何策略关键词或空文本时返回 null', () => {
    expect(parsePreJudgeRecommendation('')).toBeNull();
    expect(parsePreJudgeRecommendation('## 推荐策略\nadoptD\n')).toBeNull();
  });
});

describe('racePrompts 英文模式（mainLang=en）全链路纯英文输出与解析', () => {
  afterEach(() => {
    setMainLang('zh');
  });

  it('规划、反驳、裁判融合/修订/纠错、执行与审计修复提示词在 en 模式下无中文字符', () => {
    setMainLang('en');
    const cjk = /[\u4e00-\u9fff]/;

    const guardedPlan = withGuard(planPrompt('Implement retry logic'), true);
    expect(guardedPlan).toContain(READONLY_GUARD_EN);
    expect(guardedPlan).toContain('[Task]');
    expect(guardedPlan).not.toMatch(cjk);

    const seed = serializeContextSeed(
      [seedItem('Keep API backwards compatible')],
      'en',
      'user-only',
    );
    const withUserSeed = taskWithSeed('Implement feature', seed);
    expect(withUserSeed).toContain('[Originating Conversation Excerpt');
    expect(withUserSeed).not.toMatch(cjk);

    const convSeed = serializeContextSeed(
      [seedItem('Investigate auth', { assistantText: 'Checked auth.ts' })],
      'en',
      'conversation',
    );
    expect(taskWithSeed('Implement feature', convSeed)).toContain('Reuse verified research facts');
    expect(taskWithSeed('Implement feature', convSeed)).not.toMatch(cjk);
    expect(taskWithSeed('Implement feature', undefined, true)).toContain('isolated history session');
    expect(taskWithSeed('Implement feature', undefined, true)).not.toMatch(cjk);

    const rebut = rebuttalPrompt('My plan', [{ label: 'B', plan: 'B plan' }]);
    expect(rebut).toContain('## ⚔ Rebuttal');
    expect(rebut).toContain('[Racer B\'s Plan]');
    expect(rebut).not.toMatch(cjk);

    const judge = judgeFusePrompt(
      'Implement retry logic',
      [
        { label: 'A', plan: 'Plan A', rebuttal: 'Rebut A' },
        { label: 'B', plan: 'Plan B', rebuttal: 'Rebut B' },
      ],
      'preferA',
      'Minimize diff',
      ['C'],
    );
    expect(judge).toContain('[Constraints & Non-Goals]');
    expect(judge).toContain('[User Comment');
    expect(judge).not.toMatch(cjk);

    const revise = judgeRevisePrompt('Old Plan', 'Tighten error handling');
    expect(revise).toContain('User Annotation');
    expect(revise).not.toMatch(cjk);

    const probs = finalPlanProblems('');
    expect(probs[0]).toBe('Final Plan is empty');
    expect(finalPlanProblems(READONLY_GUARD_EN).some((p) => p.includes('read-only planning directives'))).toBe(true);
    expect(probs.join('\n')).not.toMatch(cjk);

    const fix = judgePlanFixPrompt('Done', probs);
    expect(fix).toContain('not auditable');
    expect(fix).not.toMatch(cjk);

    const build = builderPrompt('1. Do X', { reason: 'failed', changesDigest: 'M a.ts', userNotes: ['Add test'] });
    expect(build).toContain('[Final Plan]');
    expect(build).toContain('[Additional User Instructions');
    expect(build).not.toMatch(cjk);

    const audit = auditPrompt('1. Do X', '', { userNotes: ['Verify logs'] });
    expect(audit).toContain('### Must-Fix Issues');
    expect(audit).toContain('(no file changes)');
    expect(audit).toContain('EXTERNAL_TARGET_VERIFIED:');
    expect(audit).not.toMatch(cjk);

    const auditExt = auditPrompt('1. Do X', '', {
      workspaceCwd: '/repo/app',
    });
    expect(auditExt).toContain('(no file changes)');
    expect(auditExt).toContain('/repo/app');
    expect(auditExt).not.toContain('Builder Delivery Claim');
    expect(auditExt).not.toMatch(cjk);

    expect(hasExternalTargetVerification('EXTERNAL_TARGET_VERIFIED: /home/u/桌面/helko.txt (6 bytes)')).toBe(true);
    expect(hasExternalTargetVerification('EXTERNAL_TARGET_VERIFIED: ')).toBe(false);
    expect(hasExternalTargetVerification('EXTERNAL_TARGET_VERIFIED: ok')).toBe(false);
    expect(hasExternalTargetVerification('EXTERNAL_TARGET_VERIFIED: 本轮只读，不修改文件')).toBe(false);
    expect(hasExternalTargetVerification('```\nEXTERNAL_TARGET_VERIFIED: /home/u/helko.txt\n```')).toBe(false);

    const repair = repairPrompt(['Missing unit test'], { finalPlan: '1. Do X', auditBody: 'Audit FAIL', cleanRedo: true });
    expect(repair).toContain('REPAIR_DECISION: ACCEPT_ALL');
    expect(repair).not.toMatch(cjk);

    const follow = followUpTurnPrompt('auditor', 'auditing', [{ text: '', attachmentCount: 2 }], { interrupted: true });
    expect(follow).toContain('(see 2 attached file(s))');
    expect(follow).toContain('### Must-Fix Issues');
    expect(follow).not.toMatch(cjk);

    const pre = preJudgePrompt('Implement retry logic', [{ label: 'A', plan: 'Plan A', rebuttal: 'R A' }]);
    expect(pre).toContain('## One-Line Summary');
    expect(pre).not.toMatch(cjk);
  });

  it('parsePreJudgeRecommendation 支持英文 ## One-Line Summary 标题', () => {
    const enRec = '## Recommended Strategy\nadoptA\n\n## One-Line Summary\nPlan A cleanly isolates retries\n\n## Rationale\n1. Safer';
    expect(parsePreJudgeRecommendation(enRec, ['racerA', 'racerB'])).toEqual({
      strategy: 'adoptA',
      summary: 'Plan A cleanly isolates retries',
      detail: enRec,
    });
  });

  it('sliceAuditMustFixForRepair 与 buildAuditBodyForRepair 按槽位保留必改原文与子项、跳过通过路', () => {
    const singleReport = [
      '### 已通过项',
      '- 边界已覆盖',
      '### 必须修复的问题',
      '1. **空值崩溃**',
      '   - 位置: src/a.ts:10',
      '   - 触发: 输入 null 抛 TypeError',
      '   - **建议**：判空后返回默认值',
      '```ts',
      '### 已通过项',
      'const fake = 1;',
      '```',
      '### 非阻塞建议',
      '- 变量名可更清晰',
    ].join('\n');

    const sliced = sliceAuditMustFixForRepair(singleReport);
    expect(sliced).toContain('### 必须修复的问题');
    expect(sliced).toContain('   - **建议**：判空后返回默认值');
    expect(sliced).toContain('const fake = 1;');
    expect(sliced).not.toContain('边界已覆盖');
    expect(sliced).not.toContain('变量名可更清晰');

    const mergedBody = buildAuditBodyForRepair(
      {
        body: 'ignored',
        subAudits: [
          { role: 'auditor', label: '审计 1', passed: true, issues: [], body: '### 已通过项\n全部通过' },
          {
            role: 'auditor2',
            label: '审计 2',
            passed: false,
            issues: ['src/b.ts:5 缺少锁；触发：并发写丢失'],
            body: '### 已通过项\n无误\n### 必须修复的问题\n1. src/b.ts:5 缺少锁；触发：并发写丢失\n### 非阻塞建议\n- 优化注释',
          },
          {
            role: 'auditor3',
            label: '审计 3',
            passed: false,
            issues: ['src/c.ts:9 超时未处理'],
            issuesTruncated: true,
            body: '### 必须修复的问题\n1. src/c.ts:9 超时未处理\n### 额外上下文\n保留第 101 条原文',
          },
        ],
      },
      'zh',
    )!;
    expect(mergedBody).not.toContain('## 审计 1');
    expect(mergedBody).toContain('## 审计 2（未通过）');
    expect(mergedBody).not.toContain('优化注释');
    expect(mergedBody).toContain('## 审计 3（未通过）');
    expect(mergedBody).toContain('保留第 101 条原文');

    const repairDirect = repairPrompt(['src/a.ts:10 空值崩溃；触发：null'], { auditBody: singleReport });
    expect(repairDirect).toContain('【完整审计报告');
    expect(repairDirect).toContain('   - **建议**：判空后返回默认值');
    expect(repairDirect).not.toContain('边界已覆盖');
    expect(repairDirect).not.toContain('变量名可更清晰');

    const repairReconcile = continueRepairAfterReconcilePrompt(['src/a.ts:10 空值崩溃；触发：null'], {
      auditBody: singleReport,
    });
    expect(repairReconcile).not.toContain('变量名可更清晰');
    expect(repairReconcile).toContain('   - **建议**：判空后返回默认值');
  });

  it('Item 1/3/4：裁判二三精简约束、来源门槛剥离、复审省略需求块与双语精简输出纪律', () => {
    const judgeZh = judgeFusePrompt(
      '任务',
      [
        { label: 'A', plan: '方案 A', rebuttal: '反驳 A' },
        { label: 'B', plan: '方案 B', rebuttal: '反驳 B' },
      ],
      'preferA',
    );
    expect(judgeZh).toContain('最多 12 行');
    expect(judgeZh).toContain('最多 3 条');
    expect(judgeRevisePrompt('旧方案', '批注')).toContain('最多 12 行');
    expect(judgePlanFixPrompt('空', ['不可审计'])).toContain('最多 3 条');

    const threePartPlan = [
      '## 一、最终方案',
      '【约束与不做的事】',
      '- 不修改公开 API',
      '1. 修改 src/a.ts',
      '## 二、设计溯源（表格）',
      '| 设计点 | 来源 | 说明 |',
      '| a.ts | 选手 A | 简洁 |',
      '## 三、取舍说明',
      '- 舍弃方案 B 的额外抽象',
    ].join('\n');

    const strippedBuild = builderPrompt(threePartPlan, { fromJudgeOutput: true });
    expect(strippedBuild).toContain('修改 src/a.ts');
    expect(strippedBuild).not.toContain('舍弃方案 B');
    const keptUserBuild = builderPrompt(threePartPlan, { fromJudgeOutput: false });
    expect(keptUserBuild).toContain('舍弃方案 B');

    const slimAudit = auditPrompt(threePartPlan, 'M src/a.ts (+2/-1)', {
      omitDeliveredSpecBlocks: true,
      deliveredSpecFingerprint: 'deadbeef',
      supplement: '手写补充内容',
      stagedContextBlock: '<ref>参考数据</ref>',
      userNotes: ['重点核查并发锁'],
      reauditMode: 'prior_fail',
      priorIssues: ['src/a.ts:12 漏判空；触发：null'],
    });
    expect(slimAudit).toContain('精简输出纪律');
    expect(slimAudit).toContain('不受本条限制');
    expect(slimAudit).toContain('deadbeef');
    expect(slimAudit).not.toContain('修改 src/a.ts');
    expect(slimAudit).not.toContain('手写补充内容');
    expect(slimAudit).not.toContain('<ref>参考数据</ref>');
    expect(slimAudit).toContain('重点核查并发锁');
    expect(slimAudit).toContain('src/a.ts:12 漏判空');
    expect(slimAudit).toContain('VERDICT: PASS');

    setMainLang('en');
    try {
      const cjk = /[\u4e00-\u9fff]/;
      const enJudge = judgeFusePrompt('Task', [{ label: 'A', plan: 'PA', rebuttal: 'RA' }], 'preferA');
      expect(enJudge).toContain('at most 12 rows');
      expect(enJudge).toContain('at most 3 concise items');
      expect(enJudge).not.toMatch(cjk);

      const enSlimAudit = auditPrompt('1. Do X', 'M src/a.ts (+1/-0)', {
        omitDeliveredSpecBlocks: true,
        deliveredSpecFingerprint: 'cafebabe',
        supplement: 'Extra note',
        stagedContextBlock: '<ref>History</ref>',
        reauditMode: 'prior_fail',
        priorIssues: ['src/a.ts:1 missing check; trigger: null'],
      });
      expect(enSlimAudit).toContain('Output brevity discipline');
      expect(enSlimAudit).toContain('EXEMPT from this cap');
      expect(enSlimAudit).toContain('cafebabe');
      expect(enSlimAudit).not.toContain('1. Do X');
      expect(enSlimAudit).not.toContain('Extra note');
      expect(enSlimAudit).not.toContain('History');
      expect(enSlimAudit).toContain('src/a.ts:1 missing check');
      expect(enSlimAudit).not.toMatch(cjk);
    } finally {
      setMainLang('zh');
    }
  });

  it('审核回归锚点：裸标题回退兜底、双必改小节重开、单路 fault/issues 对齐、多路防误二次裁剪、anyLaneRaw 表头与 round0 防省略', () => {
    // 1) 只有标题行的必须修复小节不得返回裸标题，应落入兜底保留有效内容
    const bareHeaderBody = [
      '### 必须修复的问题',
      '### 分类',
      '1. 位置: src/a.ts:10 缺少判空；触发：传 null 崩溃',
      '### 已通过项',
      '- 样式无误',
    ].join('\n');
    const bareSliced = sliceAuditMustFixForRepair(bareHeaderBody);
    expect(bareSliced).toContain('src/a.ts:10');
    expect(bareSliced).not.toContain('样式无误');

    // 2) 多个必须修复小节：提取器与裁剪器一致保留全部小节
    const multiMustFix = [
      '### 必须修复的问题',
      '1. 位置: src/a.ts:1 问题一；触发：调用报错',
      '### 必须修复的问题',
      '1. 位置: src/b.ts:2 问题二；触发：并发丢失',
      'VERDICT: FAIL',
    ].join('\n');
    const parsedMulti = parseAuditVerdict(multiMustFix);
    expect(parsedMulti.issues).toHaveLength(2);
    expect(parsedMulti.issues[1]).toContain('问题二');
    const multiSliced = sliceAuditMustFixForRepair(multiMustFix);
    expect(multiSliced).toContain('问题一');
    expect(multiSliced).toContain('问题二');

    // 3) 单路 subAudits 的 fault.message 与空 body issues 兜底与多路口径一致
    const singleFault = buildAuditBodyForRepairDetailed({
      subAudits: [{ role: 'auditor', label: '审计 1', passed: false, issues: [], fault: { kind: 'failed', message: '超时失败', at: 1 } }],
    });
    expect(singleFault.body).toBe('超时失败');
    expect(singleFault.anyLaneRaw).toBe(true);

    const singleIssuesOnly = buildAuditBodyForRepairDetailed({
      subAudits: [{ role: 'auditor', label: '审计 1', passed: false, issues: ['src/c.ts:3 漏锁；触发：竞态'] }],
    });
    expect(singleIssuesOnly.body).toBe('- src/c.ts:3 漏锁；触发：竞态');

    // 4) 多路中某路 raw（issuesTruncated）时表头不得谎称已全部裁出必改项
    const mixedRaw = buildAuditBodyForRepairDetailed({
      subAudits: [
        { role: 'auditor', label: '审计 1', passed: false, issues: ['a'], body: '### 必须修复的问题\n1. a' },
        { role: 'auditor2', label: '审计 2', passed: false, issues: ['b'], issuesTruncated: true, body: '### 已通过项\nok\n### 必须修复的问题\n1. b' },
      ],
    });
    expect(mixedRaw.anyLaneRaw).toBe(true);
    const mixedPrompt = repairPrompt(['a', 'b'], {
      auditBody: mixedRaw.body,
      auditBodySliced: true,
      auditBodyHasRawLane: mixedRaw.anyLaneRaw,
    });
    expect(mixedPrompt).not.toContain('已裁出必改项原文');

    // 5) 未传 auditBodySliced 的多路合并体不得被二次裁剪丢 ## label（未通过）头
    const unflaggedMerged = '## 审计 2（未通过）\n\n### 必须修复的问题\n1. x\n\n---\n\n## 审计 3（异常）\n\n超时';
    const guardedPrompt = repairPrompt(['x'], { auditBody: unflaggedMerged });
    expect(guardedPrompt).toContain('## 审计 2（未通过）');
    expect(guardedPrompt).toContain('## 审计 3（异常）');
    expect(guardedPrompt).toContain('超时');

    // 6) workspace_review round 0 即使误传 omitDeliveredSpecBlocks 也不得省略需求
    const round0Ws = auditPrompt('任务正文', '', {
      auditEvidence: 'workspace_review',
      repairRound: 0,
      omitDeliveredSpecBlocks: true,
      deliveredSpecFingerprint: '12345678',
    });
    expect(round0Ws).toContain('任务正文');
    expect(round0Ws).toContain('12345678');

    // 7) priorIssues 单条超长截断防净增体积
    const hugeIssue = `src/big.ts:1 触发：${'X'.repeat(600)}`;
    const cappedAudit = auditPrompt('1. Do X', 'M src/big.ts', {
      omitDeliveredSpecBlocks: true,
      reauditMode: 'prior_fail',
      priorIssues: [hugeIssue],
    });
    expect(cappedAudit).toContain('…');
    expect(cappedAudit).not.toContain('X'.repeat(500));
  });
});
