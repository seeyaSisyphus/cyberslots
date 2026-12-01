/**
 * racePrompts 纯函数单测：审计问题解析（必须修复小节提取，防表格/标题
 * 挤掉真实条目）、最终方案完整性门槛（防「状态声明/占位符」交付），以及
 * 摘录分发（taskWithSeed 双模式导语 + 裁判的【约束与不做的事】承载）。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { serializeContextSeed, type RaceSeedItem } from '@shared/raceSeed';
import { setMainLang } from '../i18n';

import {
  auditPrompt,
  builderPrompt,
  finalPlanProblems,
  followUpTurnPrompt,
  judgeFusePrompt,
  judgePlanFixPrompt,
  judgeRevisePrompt,
  parseAuditVerdict,
  parsePreJudgeRecommendation,
  planPrompt,
  preJudgePrompt,
  READONLY_GUARD_EN,
  rebuttalPrompt,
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

    // 关键词兜底 PASS 仍算有效交卷（兼容旧审计员，不缩紧既有语义）。
    const keyword = parseAuditVerdict('本次审计通过，无问题。');
    expect(keyword.passed).toBe(true);
    expect(keyword.hasVerdict).toBe(true);
  });

  it('审计 prompt 含「未交卷会被整体重审」的合同告知', () => {
    const prompt = auditPrompt('方案正文', 'M a.ts (+1/-1)');
    expect(prompt).toContain('未交卷');
    expect(prompt).toContain('VERDICT: PASS');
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
});

describe('repairPrompt（沿用原执行者 vs 换新执行者交接）', () => {
  it('沿用原执行者（无 finalPlan）保持精简，不重复灌入最终方案，可选附带完整审计报告', () => {
    const basic = repairPrompt(['缺少边界校验']);
    expect(basic).toContain('审计未通过');
    expect(basic).toContain('1. 缺少边界校验');
    expect(basic).not.toContain('【最终方案】');
    expect(basic).not.toContain('新切换的执行者');

    const withBody = repairPrompt(['缺少边界校验'], { auditBody: '## 审计详情\nLine 42 缺 null 判空。' });
    expect(withBody).toContain('【完整审计报告');
    expect(withBody).toContain('Line 42 缺 null 判空');
    expect(withBody).not.toContain('【最终方案】');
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
  });
});

describe('taskWithSeed', () => {
  it('无摘录时原样返回任务书', () => {
    expect(taskWithSeed('把 X 改成 Y')).toBe('把 X 改成 Y');
    expect(taskWithSeed('把 X 改成 Y', '')).toBe('把 X 改成 Y');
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
    expect(audit).not.toMatch(cjk);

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
});
