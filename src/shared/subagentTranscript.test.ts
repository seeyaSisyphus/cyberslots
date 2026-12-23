/**
 * `captureTaskPrompt`（子代理任务书捕获，双端 + 各引擎唯一真源）单测。
 * 覆盖四条验收线：① 非字面字符串 / 空串不产出字段（绝不 String(value) 兜成
 * `[object Object]`、绝不产出空任务书让卡片展开区空一块）；② 正常字符串 trim
 * 后原样产出且显式给出 `taskPromptTruncated: false`；③ **不计大小全文产出** ——
 * 远超旧上限（64KB 乃至 200KB+）的任务书一字不丢，且 `taskPromptTruncated` 恒为
 * false（用户 2026-09-23 要求：任务书是下游 AI 的行动依据，截断即无据可依）；
 * ④ 边界值（旧上限处）不再有任何特殊行为。
 */
import { describe, expect, it } from 'vitest';

import {
  buildTranscriptMessages,
  captureTaskPrompt,
  extractStructuredOutputResult,
  isReceiptRowRedundant,
  isSummaryRedundantByTranscript,
  resolveSubagentResultSummary,
  shouldRenderSubagentResult,
  stripToolCallArgEcho,
  SUBAGENT_TRANSCRIPT_WINDOW,
  tailWindowStart,
  truncateMiddle,
} from './subagentTranscript';

/**
 * 旧任务书上限的字面量（`TASK_PROMPT_MAX` 已在 2026-09-23 随去截断一并删除）。
 * 用例刻意用**字面量**跨过它：旧刀口一旦复活（按 64KB 截断），下面这些哨兵断言
 * 立刻变红 —— 反向锚点的守卫力不依赖已删常量。
 */
const LEGACY_TASK_PROMPT_MAX = 65536;

describe('captureTaskPrompt 子代理任务书捕获', () => {
  it('非字面字符串一律不产出字段（结构化派发 / 数字 / null / undefined）', () => {
    expect(captureTaskPrompt(undefined)).toBeUndefined();
    expect(captureTaskPrompt(null)).toBeUndefined();
    expect(captureTaskPrompt(42)).toBeUndefined();
    expect(captureTaskPrompt(true)).toBeUndefined();
    expect(captureTaskPrompt(['派发'])).toBeUndefined();
    expect(captureTaskPrompt({ prompt: '派发' })).toBeUndefined();
  });

  it('空串 / 纯空白不产出字段（宁可缺字段也不要空任务书）', () => {
    expect(captureTaskPrompt('')).toBeUndefined();
    expect(captureTaskPrompt('   ')).toBeUndefined();
    expect(captureTaskPrompt('\n\t  \r\n')).toBeUndefined();
  });

  it('正常任务书 trim 后原样产出，并显式给出未截断布尔', () => {
    expect(captureTaskPrompt('  审计 SessionManager 的重试链  ')).toEqual({
      taskPrompt: '审计 SessionManager 的重试链',
      taskPromptTruncated: false,
    });
  });

  it('上限足够容纳真实长任务书：10KB 级派发任务书逐字不截（绝对断言，不随常量缩放）', () => {
    // 回归锚点：竞赛定稿类任务书（用户原话 + 两份选手方案）实测 8.2KB，曾被 8KB 上限
    // 拦腰截断、手机端打出「派发任务内容已截断」。这里用**绝对长度**断言。
    // 2026-09-23 起捕获层已无任何尺寸上限（上限常量已删），故只断言「逐字全量」。
    const REALISTIC_PROMPT = 12 * 1024;
    const body = 'x'.repeat(REALISTIC_PROMPT);
    const captured = captureTaskPrompt(body);
    expect(captured?.taskPromptTruncated).toBe(false);
    expect(captured?.taskPrompt).toBe(body);
    expect(captured?.taskPrompt.length).toBe(REALISTIC_PROMPT);
  });

  it('不计大小全文产出：>200KB 任务书（含旧上限 64KB 处）一字不丢，标记恒为 false', () => {
    // 2026-09-23 用户要求：任务书是下游 AI 的行动依据，截断即无据可依 —— 捕获层
    // 不再有尺寸上限（旧口径 truncateMiddle 截到 TASK_PROMPT_MAX 已废）。
    // 哨兵跨过旧上限（TASK_PROMPT_MAX = 64KB）落在中段与尾段，长度逐字对账。
    const body = `HEAD哨兵${'x'.repeat(LEGACY_TASK_PROMPT_MAX)}MID哨兵${'y'.repeat(140 * 1024)}TAIL哨兵`;
    const captured = captureTaskPrompt(`  ${body}  `);
    expect(captured?.taskPrompt).toBe(body); // 只 trim，不截断
    expect(captured?.taskPromptTruncated).toBe(false);
    expect(captured!.taskPrompt.length).toBeGreaterThan(200 * 1024);
    expect(captured!.taskPrompt).toContain('HEAD哨兵');
    expect(captured!.taskPrompt).toContain('MID哨兵');
    expect(captured!.taskPrompt).toContain('TAIL哨兵');
    // 反向断言：旧口径的截断痕迹一个都不许有。
    expect(captured!.taskPrompt).not.toContain('…');
    expect(captured!.taskPrompt).not.toContain('已截断');
  });

  it('恰为旧上限 / 超一字符：两者都原样全量产出（旧上限处不再有特殊行为）', () => {
    const exact = 'x'.repeat(LEGACY_TASK_PROMPT_MAX);
    expect(captureTaskPrompt(exact)).toEqual({ taskPrompt: exact, taskPromptTruncated: false });

    const over = `${'x'.repeat(LEGACY_TASK_PROMPT_MAX)}TAIL`;
    expect(captureTaskPrompt(over)).toEqual({ taskPrompt: over, taskPromptTruncated: false });
  });
});

/**
 * `isSummaryRedundantByTranscript`（结果摘要等价去重判据，双端唯一真源）单测。
 *
 * 覆盖七条边界：① 末条正文包含摘要 → 抑制；② 短摘要走精确相等（包含不算）；
 * ③ 末条是「会被 buildStream 丢弃」的两类文本时**不**抑制（否则文本消失）；
 * ④ 相邻同类 text 条目按气泡合并后再判；⑤ 无转录 / 空摘要 → 不抑制；
 * ⑥ 中间陈述被折进 Worked for 的那条**不算**「末条」（取末条而非任意条目）；
 * ⑦ 短摘要的逐段（`\n\n`）相等 → 抑制（dsh 一卡多回合的空行分段口径）。
 */
describe('isSummaryRedundantByTranscript', () => {
  const t = (text: string, seq = 1) => ({ kind: 'text', text, seq });

  it('末条正文包含摘要 → 抑制（真机主路径：摘要 == 末条正文）', () => {
    const body = 'A'.repeat(100);
    expect(isSummaryRedundantByTranscript(body, [t('earlier'), t(body, 2)])).toBe(true);
    // 截断副本（kimi 截 2000 / ACP 截 4000）：摘要是末条的**前缀**，同样抑制。
    expect(isSummaryRedundantByTranscript(body.slice(0, 60), [t(body)])).toBe(true);
  });

  it('短摘要走精确相等：仅被包含不算（`完成` ⊄ `任务完成。其余见上文。`）', () => {
    expect(isSummaryRedundantByTranscript('完成', [t('任务完成。其余见上文。')])).toBe(false);
    expect(isSummaryRedundantByTranscript('完成', [t('完成')])).toBe(true);
  });

  it('短摘要的逐段（`\\n\\n`）相等 → 抑制（dsh 一卡多回合：末回合产出 == 结算摘要）', () => {
    // dsh 适配器为逐回合条目在条目间插空行；合并后末气泡 = 「第 1 回合\\n\\n末回合」。
    expect(isSummaryRedundantByTranscript('复核：无遗漏', [t('调研结论：三条'), t('\n\n复核：无遗漏', 2)])).toBe(true);
    // 段内不精确相等仍不抑制（防误杀：粗判「包含」在短摘要上不采纳）。
    expect(isSummaryRedundantByTranscript('遗漏', [t('调研结论：三条'), t('\n\n复核：无遗漏', 2)])).toBe(false);
  });

  it('末条是会被 buildStream 丢弃的文本 → 不抑制（否则该文本屏幕上无处可见）', () => {
    // 围栏碎片
    expect(isSummaryRedundantByTranscript('```', [t('```')])).toBe(false);
    // 引擎记账信封（omp 压缩摘要器形态）
    const book = '<analysis>核对完毕</analysis><summary>结论：全部通过</summary>';
    expect(isSummaryRedundantByTranscript('结论：全部通过', [t(book)])).toBe(false);
  });

  it('相邻同类 text 条目按气泡合并后再判（引擎按 delta 下发时会拼成一条）', () => {
    const parts = ['AB', 'CD', 'EF'];
    const summary = 'ABCDEF';
    expect(isSummaryRedundantByTranscript(summary, parts.map((p, i) => t(p, i)))).toBe(true);
  });

  it('无转录 / 空摘要 → 不抑制（无转录卡必须保留摘要段）', () => {
    expect(isSummaryRedundantByTranscript('结论', [])).toBe(false);
    expect(isSummaryRedundantByTranscript('结论', undefined)).toBe(false);
    expect(isSummaryRedundantByTranscript('', [t('结论')])).toBe(false);
    expect(isSummaryRedundantByTranscript('   ', [t('结论')])).toBe(false);
  });

  it('只认末条：中间陈述那条即使包含摘要也不算（它会被折进 Worked for）', () => {
    const mid = 'MID_CONCLUSION_BODY';
    // 末条是另一段不同文本 → 不抑制（即使中间那条包含摘要）
    expect(isSummaryRedundantByTranscript(mid, [t(mid), t('tool_call'), t('FINAL_OTHER', 3)])).toBe(false);
  });

  it('Kimi completed 信封（agent_id…[summary] + resume_hint:）剥壳后与末气泡同文 → 抑制', () => {
    const body = '阶段 1 已完成，未提交 git、未改 docs。\n\n## 改动文件\n- `src/a.ts` — 更新判据逻辑并补全回归测试。';
    const kimiSummary =
      `agent_id: agent-0\nactual_subagent_type: coder\nstatus: completed\nstop_reason: completed\n\n[summary]\n${body}\n\n` +
      'resume_hint: Continue with Agent(resume="agent-0", prompt="..."). Use agent_id only.';
    expect(isSummaryRedundantByTranscript(kimiSummary, [t(body)])).toBe(true);
  });

  it('Kimi 非 completed 状态信封（failed/killed 等）→ 保留，不因正文重合吞掉状态头', () => {
    const body = 'A'.repeat(100);
    const failedSummary = `agent_id: agent-1\nactual_subagent_type: coder\nstatus: failed\nstop_reason: cancel\n\n[summary]\n${body}`;
    expect(isSummaryRedundantByTranscript(failedSummary, [t(body)])).toBe(false);
  });

  it('跨引擎 handback + harness 中和转义 + 缩进归一 → 抑制', () => {
    const body = '# 审核结论\n\n<tag>正文内容与结构化检查全部通过，无阻断项，可以合入。</tag>';
    const wrapped =
      '[harness: subagent output matched instruction-shaped pattern(s): bypass-permissions. Control tags below are neutralized (`<` → `<\\`).]\n' +
      '[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n' +
      '  # 审核结论\n\n  <\\tag>正文内容与结构化检查全部通过，无阻断项，可以合入。</tag>\n' +
      'agentId: a40fe75892 (use SendMessage with to: \'a40fe75892\' to continue this agent)\n' +
      '<usage>subagent_tokens: 1200\ntool_uses: 5\nduration_ms: 9000</usage>';
    // 卡上没有结构化 stats 块时必须保留（<usage> 可能是唯一用量出处）。
    expect(isSummaryRedundantByTranscript(wrapped, [t(body)], { statsPresent: false })).toBe(false);
    // 卡上已有 stats 块时可安全剥离 <usage> 与 agentId 并抑制重复。
    expect(isSummaryRedundantByTranscript(wrapped, [t(body)], { statsPresent: true })).toBe(true);
  });

  it('尾注顺序互换（<usage> 在 agentId 之前）+ statsPresent=true → 同样抑制', () => {
    const body = 'B'.repeat(80);
    const wrapped = `${body}\n<usage>total_tokens: 42</usage>\nagentId: sub-1 (use SendMessage to continue)`;
    expect(isSummaryRedundantByTranscript(wrapped, [t(body)], { statsPresent: false })).toBe(false);
    expect(isSummaryRedundantByTranscript(wrapped, [t(body)], { statsPresent: true })).toBe(true);
  });

  it('尾截断省略号（… / ...）：长核心抑制，短串不放行子串，恰好同文的短/41字结尾省略号不误杀', () => {
    const body = 'C'.repeat(100);
    expect(isSummaryRedundantByTranscript(`${body.slice(0, 60)}…`, [t(body)])).toBe(true);
    expect(isSummaryRedundantByTranscript(`${body.slice(0, 60)}...`, [t(body)])).toBe(true);
    // 剥掉 ... 后不足 40 字：不得走子串包含误杀。
    expect(isSummaryRedundantByTranscript('Done...', [t('Done, see details above.')])).toBe(false);
    // 恰好 41 字且与末气泡完全相同（本身就以 ... 结尾）→ 仍应判冗余。
    const exact41 = `${'D'.repeat(38)}...`;
    expect(isSummaryRedundantByTranscript(exact41, [t(exact41)])).toBe(true);
  });

  it('多气泡拼接 + 可见占比闸（>=80% 在末气泡才隐藏，<80% 落在折叠区则保留）', () => {
    const head = '先查看相关文件。';
    const tail = 'E'.repeat(100);
    const entries = [t(head, 1), { kind: 'tool_call', text: 'read', seq: 2 }, t(tail, 3)];
    // 绝大多数内容在末气泡（100/108 = 0.926 >= 0.8）→ 抑制
    expect(isSummaryRedundantByTranscript(`${head}\n${tail}`, entries)).toBe(true);

    // 大部分内容在工具调用前的 earlier 气泡（会被折进 Worked for）→ 保留
    const bigHead = 'F'.repeat(120);
    const smallTail = 'G'.repeat(20);
    const foldedEntries = [t(bigHead, 1), { kind: 'tool_call', text: 'read', seq: 2 }, t(smallTail, 3)];
    expect(isSummaryRedundantByTranscript(`${bigHead}\n${smallTail}`, foldedEntries)).toBe(false);
  });

  it('旧 omp tool-arg echo 剥除后与摘要同文 → 抑制', () => {
    const body = 'H'.repeat(80);
    const echo = JSON.stringify({ path: 'src/a.ts' });
    expect(isSummaryRedundantByTranscript(body, [t(`${body}${echo}`)])).toBe(true);
  });

  it('非白名单错误包装与尾部超出正文的新增句 → 必须保留', () => {
    const body = 'API Error: Request rejected (429) · You have reached your weekly usage limit.';
    const errWrap = `Agent terminated early due to an API error: ${body}`;
    expect(isSummaryRedundantByTranscript(errWrap, [t(body)])).toBe(false);

    const longer = `${'J'.repeat(80)}，额外补全的末尾结论（转录里没有这段）。`;
    expect(isSummaryRedundantByTranscript(longer, [t('J'.repeat(80))])).toBe(false);
  });
});

/**
 * 派发回执行是否被任务书取代（跨引擎按**数据**分流，2026-10-07 用户裁定）。
 *
 * 判据一句话：**卡上有派发任务书 ⇒ 回执行不呈现**。五引擎逐格核查（真实落盘数据佐证）：
 *   · 带任务书的四个通道（dsh / opencode / kimi KAP / omp task）→ 命中隐藏，回执纯冗余；
 *   · 拿不到任务书的通道（claude 后台 Bash 命令卡等）→ 保留 ——
 *     回执文案是它们**唯一**交代去向的地方，信息不得丢。
 */
describe('isReceiptRowRedundant', () => {
  it('★ 回执 + 任务书在场 → 冗余（本判据的全部意义）', () => {
    expect(isReceiptRowRedundant(true, '调研 opencode 目录残缺的根因')).toBe(true);
  });

  it('★ 回执但**无**任务书 → 不冗余（claude 后台 Bash：回执是唯一交代去向的地方）', () => {
    expect(isReceiptRowRedundant(true, undefined)).toBe(false);
    expect(isReceiptRowRedundant(true, '')).toBe(false);
    // 纯空白任务书不算「有任务书」（`captureTaskPrompt` 本就不产空白，此为兜底）。
    expect(isReceiptRowRedundant(true, '   ')).toBe(false);
  });

  it('★ 双端同构：判据只认「任务书正文在不在」，**不读** `taskPromptMissing`（对抗审核逮到的端差）', () => {
    // 背景：`taskPromptMissing` 与 `taskPrompt` 同时在场是**自相矛盾的陈旧旗标**（codex 收卡按
    // `taskPromptSent` 挂 missing，而 taskPrompt 由浅合并保活）。旧实现让 missing 压过正文 ⇒
    // 桌面读 IR 原字段（保留回执行）而手机读投影（`settingsProjection` 在有正文时抹掉 missing
    // ⇒ 隐藏）—— 同一张卡两端不一致。现在判据只吃两个参数，该端差在**类型层**就不可能复现。
    expect(isReceiptRowRedundant.length).toBe(2); // 形参个数：多传第三个也不会再影响判定
    expect(isReceiptRowRedundant(true, '任务书正文')).toBe(true);
  });

  it('非回执卡一律不冗余（本判据只管回执行，不得波及普通结果摘要）', () => {
    expect(isReceiptRowRedundant(undefined, '任务书')).toBe(false);
    expect(isReceiptRowRedundant(false, '任务书')).toBe(false);
  });
});

/**
 * `shouldRenderSubagentResult`（结果摘要段是否渲染，卡内 / 大窗 / 宿主三处同源）单测。
 *
 * 判据顺序即契约：① 空摘要 ② 与任务书同文 ③ 回执已被任务书取代 ④ 非回执卡被
 * 转录正文覆盖；任一命中都不渲染。第 ③④ 步的「回执例外」是重点：回执文案不是
 * 结论，不得被等价去重抑制（否则用户看不到「已派发」）。
 */
describe('shouldRenderSubagentResult 结果摘要段三处同源', () => {
  const t = (text: string, seq = 1) => ({ kind: 'text', text, seq });
  const base = { summary: '结论', taskPrompt: undefined, entries: [], receipt: undefined } as const;

  it('空摘要（undefined / 空串 / 纯空白）→ 不渲染', () => {
    expect(shouldRenderSubagentResult({ ...base, summary: undefined })).toBe(false);
    expect(shouldRenderSubagentResult({ ...base, summary: '' })).toBe(false);
    expect(shouldRenderSubagentResult({ ...base, summary: '   ' })).toBe(false);
  });

  it('摘要与任务书同文 → 不渲染（KAP 的卡 text 就是派发任务书，气泡已承载）', () => {
    expect(shouldRenderSubagentResult({ ...base, summary: '任务书正文', taskPrompt: '任务书正文' })).toBe(false);
  });

  it('回执 + 任务书 → 不渲染（回执行被任务书取代，第 ③ 步）', () => {
    expect(
      shouldRenderSubagentResult({
        ...base,
        summary: 'started subagent 3f2a…',
        taskPrompt: '调研 opencode 目录残缺的根因',
        entries: [t('过程正文')],
        receipt: true,
      }),
    ).toBe(false);
  });

  it('回执但无任务书 → 渲染（回执是唯一交代去向处；第 ④ 步对回执卡不生效）', () => {
    expect(
      shouldRenderSubagentResult({
        ...base,
        summary: '已在后台运行，完成后自动汇报…',
        entries: [t('已在后台运行，完成后自动汇报…')],
        receipt: true,
      }),
    ).toBe(true);
  });

  it('非回执卡：摘要已被转录正文覆盖 → 不渲染（第 ④ 步）', () => {
    const body = 'A'.repeat(100);
    expect(shouldRenderSubagentResult({ ...base, summary: body, entries: [t(body)] })).toBe(false);
  });

  it('非回执卡：摘要与转录无关 / 无转录 → 渲染（否则结论丢失）', () => {
    expect(shouldRenderSubagentResult({ ...base, summary: '结论', entries: [t('过程正文')] })).toBe(true);
    expect(shouldRenderSubagentResult({ ...base, summary: '结论', entries: [] })).toBe(true);
  });

  it('statsPresent 透传：含 <usage> 尾注的冗余摘要只在有 stats 块时隐藏', () => {
    const body = 'K'.repeat(80);
    const summary = `${body}\n<usage>total_tokens: 100</usage>`;
    expect(shouldRenderSubagentResult({ ...base, summary, entries: [t(body)], statsPresent: false })).toBe(true);
    expect(shouldRenderSubagentResult({ ...base, summary, entries: [t(body)], statsPresent: true })).toBe(false);
  });
});

/**
 * 旧 omp 子代理转录的**显示层自愈**：2026-10-19 前，适配器把
 * `assistantMessageEvent.toolcall_delta`（工具入参 JSON 分片）当正文灌进转录，
 * 每个工具行前夹一段 `{"command":…,"cwd":…,"i":…}`。适配器已修，但已落库的
 * 旧条目仍在（journal 会重放）—— 还原消息流时按结构剥除，双端与历史数据同享。
 */
describe('stripToolCallArgEcho + buildTranscriptMessages 旧 omp 污染自愈', () => {
  const BASH = JSON.stringify({
    command: 'ls && cat AGENTS.md',
    cwd: '/repo',
    i: 'Listing repo root',
    timeout: 30,
    pty: false,
    async: false,
    name: 'ls',
    ready: null,
  });
  const READ = JSON.stringify({ i: 'Reading historySeed.ts', path: 'src/main/engine/historySeed.ts' });

  it('正文前后的工具入参分片被剥除，正文逐字保留（含多个连续分片）', () => {
    expect(stripToolCallArgEcho(`I'll read the files.${BASH}${READ} Done.`)).toBe("I'll read the files. Done.");
    expect(stripToolCallArgEcho(`${BASH}${READ}`)).toBe('');
  });

  it('命令字符串里的花括号 / 转义引号不破坏配平；未闭合的 JSON 原样保留', () => {
    const nested = JSON.stringify({
      command: 'printf \'{"a":1}\'',
      cwd: '/repo',
      i: 'Echo braces',
      timeout: 30,
      pty: false,
      async: false,
      name: 'x',
      ready: null,
    });
    expect(stripToolCallArgEcho(`before${nested}after`)).toBe('beforeafter');
    expect(stripToolCallArgEcho('hello {"command":"ls"')).toBe('hello {"command":"ls"');
  });

  it('非工具入参的 JSON 一律不误伤（未知键 / 无 intent / 普通对象）', () => {
    expect(stripToolCallArgEcho('see {"foo":1}')).toBe('see {"foo":1}');
    expect(stripToolCallArgEcho('see {"i":"x","path":"a","extra":true}')).toBe('see {"i":"x","path":"a","extra":true}');
    // 执行期 args 会被引擎剥掉 `i`（真实落库形态）—— 单键工具入参也必须剥。
    expect(stripToolCallArgEcho('{"path":"a"}')).toBe('');
    expect(stripToolCallArgEcho('x{"pattern":"model-switch"}y')).toBe('xy');
    expect(stripToolCallArgEcho('plain text')).toBe('plain text');
  });

  it('纯 echo 正文条目整条丢弃，不产出空气泡；相邻真实正文照常合并', () => {
    const msgs = buildTranscriptMessages([
      { seq: 1, kind: 'text', text: `Hello.${BASH}`, ts: 1 },
      { seq: 2, kind: 'text', text: READ, ts: 2 },
      { seq: 3, kind: 'text', text: ' world', ts: 3 },
    ]);
    expect(msgs.filter((m) => m.kind === 'text')).toHaveLength(1);
    expect(msgs[0]?.text).toBe('Hello. world');
  });

  it('工具条目：toolName 与展示目标分离；旧条目无 toolName 时按 text 兜底', () => {
    const msgs = buildTranscriptMessages([
      { seq: 1, kind: 'tool_call', toolCallId: 'a', toolName: 'read', text: 'src/a.ts', toolKind: 'read', ts: 1 },
      { seq: 2, kind: 'tool_call', toolCallId: 'b', text: 'legacy-tool', ts: 2 },
    ]);
    expect(msgs[0]).toMatchObject({ title: 'src/a.ts', toolName: 'read', toolKind: 'read' });
    // 历史条目把工具名放在 text 里 —— toolName 缺省时不得丢动词判据。
    expect(msgs[1]).toMatchObject({ title: 'legacy-tool', toolName: 'legacy-tool', toolKind: 'other' });
  });
});

/**
 * 旧 omp 条目（2026-10-19 前落库）的显示层还原：当时只把工具名写进 `text`，
 * 没有 toolName/toolKind，但入参 JSON 仍在 `input` 里 —— 历史卡也该出
 * 「命令卡 / Read 路径 / Grepped pattern」，而不是停在裸 `bash` 行。
 */
describe('buildTranscriptMessages 旧 omp 工具条目还原', () => {
  it('text=工具名 + input=入参 JSON → 还原展示目标 / toolName / toolKind', () => {
    // 真实落库形态：执行期 args 已剥掉 `i`/`ready`（只剩工具自己认的字段）。
    const bashInput = JSON.stringify({
      command: 'ls -la',
      cwd: '/repo',
      timeout: 30,
      pty: false,
      async: false,
      name: 'ls',
    });
    const msgs = buildTranscriptMessages([
      { seq: 1, kind: 'tool_call', toolCallId: 'a', text: 'bash', input: bashInput, ts: 1 },
      { seq: 2, kind: 'tool_call', toolCallId: 'b', text: 'read', input: '{"path":"src/a.ts"}', ts: 2 },
    ]);
    expect(msgs[0]).toMatchObject({ title: 'ls -la', toolName: 'bash', toolKind: 'execute' });
    expect(msgs[1]).toMatchObject({ title: 'src/a.ts', toolName: 'read', toolKind: 'read' });
  });

  it('非 omp 形态的旧条目不被误还原（text=命令 / input 非对象）', () => {
    const msgs = buildTranscriptMessages([
      { seq: 1, kind: 'tool_call', toolCallId: 'a', text: 'ls -la', input: 'ls -la', toolKind: 'execute', ts: 1 },
    ]);
    expect(msgs[0]).toMatchObject({ title: 'ls -la', toolName: 'ls -la', toolKind: 'execute' });
  });

  it('dsh 子代理转录（toolKind 已设置但 text 为裸工具名 + input 为 JSON）也能还原展示目标 title', () => {
    const msgs = buildTranscriptMessages([
      { seq: 1, kind: 'tool_call', toolCallId: 'g1', text: 'glob', input: '{"pattern":"src/**/*.ts"}', toolKind: 'search', ts: 1 },
      { seq: 2, kind: 'tool_call', toolCallId: 'r1', text: 'read', input: '{"file_path":"/repo/README.md"}', toolKind: 'read', ts: 2 },
      { seq: 3, kind: 'tool_call', toolCallId: 'p1', text: 'pwsh', input: '{"command":"Get-ChildItem"}', toolKind: 'execute', ts: 3 },
    ]);
    expect(msgs[0]).toMatchObject({ title: 'src/**/*.ts', toolName: 'glob', toolKind: 'search' });
    expect(msgs[1]).toMatchObject({ title: '/repo/README.md', toolName: 'read', toolKind: 'read' });
    expect(msgs[2]).toMatchObject({ title: 'Get-ChildItem', toolName: 'pwsh', toolKind: 'execute' });
  });
});

describe('stripToolCallArgEcho 非工具 JSON 的保留与线性扫描', () => {
  it('嵌套代码块 / 非工具 JSON 原样保留（平衡对象整段跳过，不逐字符重扫）', () => {
    const code = 'function f() { if (x) { return {a:1}; } }';
    expect(stripToolCallArgEcho(code)).toBe(code);
    const big = `prefix ${'{'.repeat(2000)}x${'}'.repeat(2000)} suffix`;
    expect(stripToolCallArgEcho(big)).toBe(big);
  });
});

/**
 * 子代理 notice / streaming（2026-10-19 OMP 子代理体验修复）：
 *   · streaming=true 的 partial output 不得被提前判 completed（否则工具还在跑就显示完成）；
 *   · closed=true 时忽略 streaming：有 output → completed；无 output 的 dangling 工具
 *     → canceled（终帧丢失也不会永久转圈）；
 *   · notice 独立成条，绝不并入相邻模型正文。
 */
describe('buildTranscriptMessages 子代理 notice / streaming', () => {
  it('streaming=true 且有 output 仍为 in_progress；closed=true 时按 output 判 completed', () => {
    const entries = [
      { seq: 1, kind: 'tool_call' as const, toolCallId: 't1', toolName: 'bash', output: 'partial output', streaming: true, ts: 1 },
    ];
    const live = buildTranscriptMessages(entries);
    expect(live[0]).toMatchObject({ kind: 'tool_call', status: 'in_progress', content: { text: 'partial output' } });
    const closed = buildTranscriptMessages(entries, { closed: true });
    expect(closed[0]).toMatchObject({ kind: 'tool_call', status: 'completed' });
    // 契约 150：整段子代理执行严格归属**单一逻辑回合**（turnId: 0），且工具条目 kind
    // 恒定保持 tool_call（结果就地回填 output/status，不改 kind 导致工具名解绑）。
    expect(live.every((message) => message.turnId === 0), '所有转录消息都必须归属 turnId 0').toBe(true);
    expect(closed.every((message) => message.turnId === 0)).toBe(true);
    expect(closed[0]!.kind).toBe('tool_call');
  });

  it('closed=true 无 output 的 dangling 工具 → canceled；live 仍 in_progress；ok:false 仍 failed', () => {
    const dangling = [
      { seq: 1, kind: 'tool_call' as const, toolCallId: 't1', toolName: 'bash', ts: 1 },
    ];
    // live：终态未到，保持转圈。
    expect(buildTranscriptMessages(dangling)[0]).toMatchObject({ kind: 'tool_call', status: 'in_progress' });
    // closed：不会再有任何后续帧 → 按取消收口，绝不永久 in_progress。
    expect(buildTranscriptMessages(dangling, { closed: true })[0]).toMatchObject({ kind: 'tool_call', status: 'canceled' });

    const failed = [
      { seq: 1, kind: 'tool_call' as const, toolCallId: 't2', toolName: 'bash', ok: false, output: 'boom', ts: 1 },
    ];
    expect(buildTranscriptMessages(failed, { closed: true })[0]).toMatchObject({ kind: 'tool_call', status: 'failed' });
  });

  it('ok=true 即使无 output 也 completed；生产端保留的空 tool_result 经 builder 收口', () => {
    // 自足工具条目带成功终帧但没有输出：不得落进 canceled / in_progress。
    const done = [
      { seq: 1, kind: 'tool_call' as const, toolCallId: 't1', toolName: 'bash', ok: true, ts: 1 },
    ];
    expect(buildTranscriptMessages(done, { closed: true })[0]).toMatchObject({ kind: 'tool_call', status: 'completed' });

    // 生产端（dshTranscript）已保留的空 output 结果：成功 → completed，失败 → failed。
    const matched = [
      { seq: 1, kind: 'tool_call' as const, toolCallId: 't2', toolName: 'bash', ts: 1 },
      { seq: 2, kind: 'tool_result' as const, toolCallId: 't2', output: '', ok: true, ts: 2 },
    ];
    expect(buildTranscriptMessages(matched, { closed: true })[0]).toMatchObject({ kind: 'tool_call', status: 'completed' });
    const failed = [
      { seq: 1, kind: 'tool_call' as const, toolCallId: 't3', toolName: 'bash', ts: 1 },
      { seq: 2, kind: 'tool_result' as const, toolCallId: 't3', output: '', ok: false, ts: 2 },
    ];
    expect(buildTranscriptMessages(failed, { closed: true })[0]).toMatchObject({ kind: 'tool_call', status: 'failed' });
  });

  it('notice 独立成条，不并入相邻正文（前后 text 各自成气泡）', () => {
    const msgs = buildTranscriptMessages([
      { seq: 1, kind: 'text', text: 'before', ts: 1 },
      { seq: 2, kind: 'notice', text: 'Compacting context…', noticeLevel: 'warning', ts: 2 },
      { seq: 3, kind: 'text', text: 'after', ts: 3 },
    ]);
    expect(msgs.map((m) => m.kind)).toEqual(['text', 'notice', 'text']);
    expect(msgs[1]).toMatchObject({ kind: 'notice', text: 'Compacting context…', noticeLevel: 'warning' });
  });

  it('★ 同 toolCallId 重复 tool_call（裸名 → enriched → tool_result）原地合并为 1 条终态工具，不遗留 in_progress 幽灵条目', () => {
    // 复现 KAP 二次 tool.call.started 历史数据：旧实现推两条 tool_call 且覆写 toolAt，
    // 第一条裸 Bash 永久停在 in_progress 并使步数翻倍。
    const msgs = buildTranscriptMessages(
      [
        { seq: 1, kind: 'tool_call', toolCallId: 'tc-1', text: 'Bash', input: '', toolKind: 'other', ts: 100 },
        {
          seq: 2,
          kind: 'tool_call',
          toolCallId: 'tc-1',
          text: 'cd /repo && git diff',
          input: '{"command":"cd /repo && git diff"}',
          toolKind: 'execute',
          ts: 101,
        },
        { seq: 3, kind: 'tool_result', toolCallId: 'tc-1', output: 'diff body', ok: true, ts: 102 },
        // 迟到的裸副本不得把已终态的卡回退为 in_progress 或降级标题/分类/正文。
        { seq: 4, kind: 'tool_call', toolCallId: 'tc-1', text: 'Bash', input: '', toolKind: 'other', ts: 103 },
      ],
      { closed: false },
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      id: 'st-1',
      kind: 'tool_call',
      toolCallId: 'tc-1',
      title: 'cd /repo && git diff',
      toolName: 'Bash',
      toolKind: 'execute',
      status: 'completed',
      content: { text: 'diff body' },
      createdAt: 100,
    });
  });
});

/**
 * `tailWindowStart`（尾部窗口起点，双端唯一实现）单测。
 *
 * 语义锚点：state 存的是**窗口起点**而不是「已多放的条数」—— 子代理流式追加时，
 * 按条数记会让窗口整体右移，刚放出的历史又被推回不可见（看起来像展开进度被重置）。
 * 本组同时钉住：① 未点过时跟住尾部（`total - step`，负值钳 0）；② 用户锚点就是
 * 窗口起点且不得超过尾部起点；③ 追加新条目时显式锚点原地不动。
 */
describe('tailWindowStart 尾部窗口起点', () => {
  const W = SUBAGENT_TRANSCRIPT_WINDOW;

  it('步长就是共享件常量（默认 120，端内不许再写第二份）', () => {
    expect(W).toBe(120);
    expect(tailWindowStart(2000, null)).toBe(2000 - W);
  });

  it('total 0 / 120 / 121 / 2000：未点「显示更早」时跟住尾部，且不为负', () => {
    expect(tailWindowStart(0, null)).toBe(0);
    expect(tailWindowStart(120, null)).toBe(0); // 恰好一窗：没有更早的
    expect(tailWindowStart(121, null)).toBe(1);
    expect(tailWindowStart(2000, null)).toBe(1880);
    // 短序列（total < step）同样钳到 0，不出现负起点。
    expect(tailWindowStart(1, null)).toBe(0);
  });

  it('anchor null / 0 / 1880：用户锚点就是窗口起点，且不得超过尾部起点', () => {
    expect(tailWindowStart(2000, null)).toBe(1880);
    expect(tailWindowStart(2000, 0)).toBe(0);
    expect(tailWindowStart(2000, 1880)).toBe(1880); // 恰好一窗
    // 锚点比尾部起点更靠后（异常/陈旧值）→ 由尾部起点兜底，绝不把尾部切掉。
    expect(tailWindowStart(2000, 1990)).toBe(1880);
  });

  it('自定义 step：两端传自己的步长别名时口径一致', () => {
    expect(tailWindowStart(2000, null, 50)).toBe(1950);
    expect(tailWindowStart(2000, 1000, 50)).toBe(1000);
    expect(tailWindowStart(2000, 1990, 50)).toBe(1950);
  });

  it('★ 流式追加：显式锚点原地不动（按「条数」记会整体右移 → 红）', () => {
    // 400 条、默认窗口 120 → 尾部起点 280；点一次「显示更早」→ 锚点 160。
    const anchor = tailWindowStart(400, null) - W;
    expect(anchor).toBe(160);
    expect(tailWindowStart(400, anchor)).toBe(160);
    // 追加 60 条：旧「条数」语义会把起点算成 160 + 60 = 220（刚放出的历史又被推走）。
    expect(tailWindowStart(460, anchor)).toBe(160);
    expect(tailWindowStart(460, anchor)).not.toBe(220);
    // 一路追加到 2000 条仍原地不动，直到用户再点。
    expect(tailWindowStart(2000, anchor)).toBe(160);
    // 对照：未点过（anchor=null）时窗口跟住尾部 —— 这是刻意语义，不是右移缺陷。
    expect(tailWindowStart(460, null)).toBe(340);
  });
});

/**
 * `truncateMiddle`（头 + … + 尾截断）代理对安全单测：头/尾两个刀口都不得劈开
 * UTF-16 代理对 —— 劈出的孤立代理项 JS 侧能忍，但会整行毒死 codex
 * （serde_json 拒收孤立代理转义）、落 UTF-8 即 U+FFFD 实损。
 */
describe('truncateMiddle 头尾刀口代理对安全', () => {
  // max=10 → head=6、tail=4；😀 占 2 码元。
  it('头刀口落在代理对中间 → 回退一位；尾段整对保留', () => {
    const out = truncateMiddle('abcde😀fghij', 10);
    expect(out).toBe('abcde…ghij');
    expect(out.includes('\ud83d')).toBe(false);
    expect(out.includes('\ude00')).toBe(false);
  });

  it('尾刀口起点落在代理对后半 → 让过孤立低代理项，尾段少一位', () => {
    // 长度 12、tail=4 → 起点 8 恰是 😀 的低代理项 → 让位后尾段只剩 3 码元。
    const out = truncateMiddle('abcdefg😀hij', 10);
    expect(out).toBe('abcdef…hij');
    expect(out.startsWith('\ude00')).toBe(false);
  });
});

describe('buildTranscriptMessages 多波次续跑（kind: user + 分回合 turn_end）', () => {
  it('遇 user 条目自动封闭上一波次（turn_end）并递增 turnId；进行中 Wave 2 不封尾', () => {
    const entries = [
      { seq: 1, kind: 'tool_call' as const, toolCallId: 'w1-t1', toolName: 'read_file', ts: 10 },
      { seq: 2, kind: 'tool_result' as const, toolCallId: 'w1-t1', ok: true, output: 'ok', ts: 15 },
      { seq: 3, kind: 'text' as const, text: 'Wave 1 完整审核报告', ts: 20 },
      { seq: 4, kind: 'user' as const, text: '请继续核查 Wave 2', ts: 30 },
      { seq: 5, kind: 'tool_call' as const, toolCallId: 'w2-t1', toolName: 'read_file', ts: 40 },
    ];
    const live = buildTranscriptMessages(entries, { closed: false });
    expect(live.map((m) => [m.kind, m.turnId])).toEqual([
      ['tool_call', 0],
      ['text', 0],
      ['turn_end', 0],
      ['user', 1],
      ['tool_call', 1],
    ]);
    expect(live[2]).toMatchObject({ kind: 'turn_end', turnId: 0, createdAt: 20 });
    expect(live[3]).toMatchObject({ id: 'st-user-4', kind: 'user', turnId: 1, text: '请继续核查 Wave 2' });
    expect(live[4]).toMatchObject({ kind: 'tool_call', status: 'in_progress', turnId: 1 });

    const closed = buildTranscriptMessages(
      [...entries, { seq: 6, kind: 'text' as const, text: 'Wave 2 结论', ts: 50 }],
      { closed: true },
    );
    expect(closed.at(-1)).toMatchObject({ id: 'st-end', kind: 'turn_end', turnId: 1, createdAt: 50 });
  });

  it('send_message 报告与简短 ack 按 \\n\\n 分段后，短/长摘要均被 shouldRenderSubagentResult 自动去重', () => {
    const shortReport = '4 项 P0 确认完成';
    const ack = '已完成核验并发送给主代理。';
    expect(
      shouldRenderSubagentResult({
        summary: shortReport,
        taskPrompt: '请核验',
        entries: [
          { kind: 'text', text: shortReport },
          { kind: 'text', text: `\n\n${ack}` },
        ],
        receipt: undefined,
        statsPresent: true,
      }),
    ).toBe(false);
  });

  it('编辑类工具在实时增量、结果配对与历史回放时均完整保留或从 input JSON 还原 diff / patch / locations（且不丢于 tool_result）', () => {
    const msgs = buildTranscriptMessages(
      [
        // 1. 历史只有 input JSON 的编辑条目
        {
          seq: 1,
          kind: 'tool_call',
          toolCallId: 'e-hist',
          toolName: 'replace_file_content',
          toolKind: 'edit',
          text: 'Edit src/a.ts',
          input: JSON.stringify({
            TargetFile: 'src/a.ts',
            TargetContent: 'alpha\n',
            ReplacementContent: 'beta\ngamma\n',
          }),
          ts: 100,
        },
        { seq: 2, kind: 'tool_result', toolCallId: 'e-hist', ok: true, output: 'done', ts: 101 },
        // 2. XAgent/ACP 首帧裸 in_progress，随后就地 patch 结构化 diff，最终以 tool_result 收尾
        {
          seq: 3,
          kind: 'tool_call',
          toolCallId: 'e-live',
          toolKind: 'edit',
          text: 'Edit scripts/engine-candidate-eval.mjs',
          streaming: true,
          ts: 102,
        },
        {
          seq: 4,
          kind: 'tool_call',
          toolCallId: 'e-live',
          toolKind: 'edit',
          toolName: 'edit_file',
          text: 'Edited scripts/engine-candidate-eval.mjs',
          locations: ['scripts/engine-candidate-eval.mjs'],
          diff: { path: 'scripts/engine-candidate-eval.mjs', oldText: 'v1', newText: 'v2' },
          changeKind: 'modify',
          additions: 1,
          deletions: 1,
          ts: 103,
        },
        { seq: 5, kind: 'tool_result', toolCallId: 'e-live', ok: true, output: 'Applied', ts: 104 },
        // 3. DSH apply_patch：结构化 locations/diff 在 tool_result 上补回
        {
          seq: 6,
          kind: 'tool_call',
          toolCallId: 'e-dsh',
          toolName: 'apply_patch',
          toolKind: 'edit',
          text: 'apply_patch',
          ts: 105,
        },
        {
          seq: 7,
          kind: 'tool_result',
          toolCallId: 'e-dsh',
          ok: true,
          output: 'patched',
          locations: ['src/dsh.ts'],
          diff: { path: 'src/dsh.ts', oldText: 'a', newText: 'b' },
          ts: 106,
        },
      ],
      { closed: false },
    );

    expect(msgs).toHaveLength(3);
    expect(msgs[0]).toMatchObject({
      kind: 'tool_call',
      status: 'completed',
      locations: ['src/a.ts'],
      content: {
        text: 'done',
        diff: { path: 'src/a.ts', oldText: 'alpha\n', newText: 'beta\ngamma\n' },
      },
    });
    expect(msgs[0]!.content?.changeKind).toBeUndefined();

    expect(msgs[1]).toMatchObject({
      kind: 'tool_call',
      status: 'completed',
      toolName: 'edit_file',
      locations: ['scripts/engine-candidate-eval.mjs'],
      content: {
        text: 'Applied',
        diff: { path: 'scripts/engine-candidate-eval.mjs', oldText: 'v1', newText: 'v2' },
        changeKind: 'modify',
        additions: 1,
        deletions: 1,
      },
    });

    expect(msgs[2]).toMatchObject({
      kind: 'tool_call',
      status: 'completed',
      locations: ['src/dsh.ts'],
      content: {
        text: 'patched',
        diff: { path: 'src/dsh.ts', oldText: 'a', newText: 'b' },
      },
    });
  });

  it('toolKind 为空/other/write 的编辑工具统一归一为 edit；多文件 locations 不被 tool_result 单 diff 缩窄', () => {
    const msgs = buildTranscriptMessages(
      [
        {
          seq: 1,
          kind: 'tool_call',
          toolCallId: 'k-empty',
          toolName: 'StrReplaceFile',
          toolKind: '',
          text: 'StrReplaceFile',
          ts: 1,
        },
        {
          seq: 2,
          kind: 'tool_call',
          toolCallId: 'w-kind',
          toolName: 'Write',
          toolKind: 'write',
          text: 'Write src/w.ts',
          input: JSON.stringify({ file_path: 'src/w.ts', content: 'hi\n' }),
          ts: 2,
        },
        {
          seq: 3,
          kind: 'tool_call',
          toolCallId: 'multi-1',
          toolName: 'apply_patch',
          toolKind: 'edit',
          text: 'apply_patch',
          input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** Update File: src/b.ts\n@@\n-3\n+4\n*** End Patch',
          ts: 3,
        },
        {
          seq: 4,
          kind: 'tool_result',
          toolCallId: 'multi-1',
          ok: true,
          output: 'Applied',
          // 模拟上游 pickStructuredEditPayload 从单文件 diff.path 自动合成 locations 的形态
          locations: ['src/a.ts'],
          diff: { path: 'src/a.ts', oldText: '1', newText: '2' },
          ts: 4,
        },
        {
          seq: 5,
          kind: 'tool_call',
          toolCallId: 'hist-view',
          toolName: 'str_replace_editor',
          toolKind: 'edit',
          text: 'str_replace_editor',
          input: JSON.stringify({ command: 'view', path: 'src/v.ts' }),
          ts: 5,
        },
        // 重复 tool_call 携带空 input（或无 input）且仍标 toolKind:'edit' 时不得把已归一的 read 翻回 edit
        {
          seq: 6,
          kind: 'tool_call',
          toolCallId: 'hist-view',
          toolName: 'str_replace_editor',
          toolKind: 'edit',
          text: 'str_replace_editor',
          input: '',
          ts: 6,
        },
        {
          seq: 7,
          kind: 'tool_result',
          toolCallId: 'hist-view',
          ok: true,
          output: 'file contents',
          ts: 7,
        },
        // 孤立 tool_result 只在 text 携带 str_replace_editor 时同样归一为 read
        {
          seq: 8,
          kind: 'tool_result',
          toolCallId: 'orphan-view',
          toolKind: 'edit',
          text: 'str_replace_editor',
          input: JSON.stringify({ command: 'view', path: 'src/orphan.ts' }),
          ok: true,
          output: 'orphan contents',
          ts: 8,
        },
      ],
      { closed: false },
    );

    expect(msgs[0]).toMatchObject({ kind: 'tool_call', toolKind: 'edit', status: 'in_progress' });
    expect(msgs[1]).toMatchObject({
      kind: 'tool_call',
      toolKind: 'edit',
      locations: ['src/w.ts'],
      content: { diff: { path: 'src/w.ts', newText: 'hi\n' } },
    });
    expect(msgs[2]).toMatchObject({
      kind: 'tool_call',
      toolKind: 'edit',
      locations: ['src/a.ts', 'src/b.ts'],
      content: { patch: expect.stringContaining('@@ src/b.ts @@') },
    });
    expect(msgs[3]).toMatchObject({
      kind: 'tool_call',
      toolKind: 'read',
      status: 'completed',
      content: { text: 'file contents' },
    });
    expect(msgs[4]).toMatchObject({
      kind: 'tool_call',
      toolKind: 'read',
      status: 'completed',
      content: { text: 'orphan contents' },
    });
  });

  it('tool_result 覆盖 content.text 时保留开卡时的 content.input；extractStructuredOutputResult 只取当前波次最后一次成功的 structured_output', () => {
    const badJson = JSON.stringify({ verdict: 'fail', findings: 'not-an-array' });
    const firstOkJson = JSON.stringify({ verdict: 'revise', summary: 'FIRST_OK_STALE' });
    const okJson = JSON.stringify({ verdict: 'pass', summary: 'looks good', findings: [] });
    const entries = [
      { seq: 1, kind: 'text' as const, text: '我先读取需要的上下文。', ts: 10 },
      {
        seq: 2,
        kind: 'tool_call' as const,
        toolCallId: 'so-1',
        toolName: 'structured_output',
        text: 'structured_output',
        input: badJson,
        ts: 20,
      },
      { seq: 3, kind: 'tool_result' as const, toolCallId: 'so-1', ok: false, output: 'value.findings must be an array', ts: 21 },
      {
        seq: 4,
        kind: 'tool_call' as const,
        toolCallId: 'so-ok-1',
        toolName: 'structured_output',
        text: 'structured_output',
        input: firstOkJson,
        ts: 25,
      },
      { seq: 5, kind: 'tool_result' as const, toolCallId: 'so-ok-1', ok: true, output: 'Structured output recorded.', ts: 26 },
      {
        seq: 6,
        kind: 'tool_call' as const,
        toolCallId: 'so-2',
        toolName: 'structured_output',
        text: 'structured_output',
        input: okJson,
        ts: 30,
      },
      // 重复 tool_call 与 tool_result 携带空/空白 input 时均不得擦除前序 input。
      {
        seq: 7,
        kind: 'tool_call' as const,
        toolCallId: 'so-2',
        toolName: 'structured_output',
        text: 'structured_output',
        input: '   ',
        ts: 31,
      },
      { seq: 8, kind: 'tool_result' as const, toolCallId: 'so-2', ok: true, input: '', output: 'Structured output recorded.', ts: 32 },
      // 末次成功调用若 input 为空白，继续向前查找。
      {
        seq: 9,
        kind: 'tool_call' as const,
        toolCallId: 'so-empty',
        toolName: 'structured_output',
        text: 'structured_output',
        input: '   ',
        ts: 35,
      },
      { seq: 10, kind: 'tool_result' as const, toolCallId: 'so-empty', ok: true, output: 'ok', ts: 36 },
      {
        seq: 11,
        kind: 'tool_call' as const,
        toolCallId: 'so-3',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify({ verdict: 'draft' }),
        ts: 40,
      },
    ];
    const msgs = buildTranscriptMessages(entries, { closed: false });
    const so1 = msgs.find((m) => m.toolCallId === 'so-1');
    const so2 = msgs.find((m) => m.toolCallId === 'so-2');
    expect(so1?.content).toMatchObject({ text: 'value.findings must be an array', input: badJson });
    expect(so2?.content).toMatchObject({ text: 'Structured output recorded.', input: okJson });

    const extracted = extractStructuredOutputResult(entries);
    expect(extracted).toMatch(/^```json\n/);
    expect(extracted).toMatch(/\n```$/);
    expect(extracted).toContain('"verdict": "pass"');
    expect(extracted).toContain('"summary": "looks good"');
    expect(extracted).not.toContain('FIRST_OK_STALE');
    expect(extracted).not.toContain('not-an-array');
    expect(extracted).not.toContain('"draft"');

    // 显式 summary 优先（空白 summary 视为缺失回落）；只有失败调用时不返回结果。
    expect(resolveSubagentResultSummary('EXPLICIT_SUMMARY', entries)).toBe('EXPLICIT_SUMMARY');
    expect(resolveSubagentResultSummary('   ', entries)).toBe(extracted);
    expect(resolveSubagentResultSummary(undefined, entries)).toBe(extracted);
    expect(extractStructuredOutputResult(entries.slice(0, 3))).toBeUndefined();
    expect(extractStructuredOutputResult([{ seq: 1, kind: 'text', text: '普通正文结论', ts: 1 }])).toBeUndefined();

    // 已有普通正文时 structured_output JSON 与正文不重合 → 结果段仍会呈现。
    expect(
      shouldRenderSubagentResult({
        summary: resolveSubagentResultSummary(undefined, entries),
        taskPrompt: undefined,
        entries,
        receipt: undefined,
      }),
    ).toBe(true);

    // 跨多波次续跑（kind: 'user'）：不得把第 1 波陈旧 structured_output 当成第 2 波结论。
    const multiWave = [
      ...entries,
      { seq: 12, kind: 'user' as const, text: '进入第 2 波', ts: 50 },
      { seq: 13, kind: 'text' as const, text: '第 2 波只返回普通正文', ts: 55 },
    ];
    expect(extractStructuredOutputResult(multiWave)).toBeUndefined();

    // 缺失 toolName（仅 text === 'structured_output'）与非 JSON 原文保留。
    const rawFallback = extractStructuredOutputResult([
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'so-raw',
        text: 'structured_output',
        input: 'plain structured text',
        ok: true,
        output: 'ok',
        ts: 1,
      },
    ]);
    expect(rawFallback).toBe('```\nplain structured text\n```');

    // JSON 字符串内含三反引号时围栏自动加长，且内部 JSON 可无损还原。
    const fencedPayload = { summary: '```js\nconst a = 1;\n```' };
    const fencedJson = extractStructuredOutputResult([
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'so-fence',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify(fencedPayload),
        ok: true,
        output: 'Structured output recorded.',
        ts: 1,
      },
    ]);
    expect(fencedJson).toMatch(/^````json\n/);
    expect(fencedJson).toMatch(/\n````$/);
    expect(JSON.parse(fencedJson!.replace(/^````json\n|\n````$/g, ''))).toEqual(fencedPayload);

    // 超大量反引号片段不得触发 Math.max(...spread) 栈溢出。
    const manyTicks = { summary: Array.from({ length: 15_000 }, () => '`').join(' ') };
    const safeFenced = extractStructuredOutputResult([
      {
        seq: 1,
        kind: 'tool_call',
        toolCallId: 'so-many-ticks',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify(manyTicks),
        ok: true,
        output: 'ok',
        ts: 1,
      },
    ]);
    expect(safeFenced).toMatch(/^```json\n/);
    expect(safeFenced).toMatch(/\n```$/);
  });
});
