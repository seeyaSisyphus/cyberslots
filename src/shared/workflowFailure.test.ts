/**
 * workflowFailure 单测 —— 共享真源 `src/shared/workflowFailure.ts`（失败原因清洗、
 * 兜底串识别、回落、摘要去重与卡头意图的唯一出口）。
 *
 * 每条用例都标注「能红点」：把对应实现还原成修复前形态（显示层直接渲染 `wf.error` /
 * 直接渲染 `wf.summary`、`headerIntent` 恒 'card' 或按阶段数判）时，哪条断言会失败。
 */

import { describe, expect, it } from 'vitest';

import {
  cleanWorkflowFailureText,
  WORKFLOW_FAILURE_MISSING_KEY,
  workflowFailureView,
} from './workflowFailure';

describe('cleanWorkflowFailureText：只做空白归一，不截断', () => {
  it('★ 剥除 <tool_use_error> 包裹（大小写不敏感、跨行）', () => {
    // 能红点：去掉清洗步骤 → 输出仍含 `<tool_use_error>` 标签（用户会看到 XML）。
    expect(
      cleanWorkflowFailureText('<tool_use_error>派发被拒\n第 2 行</tool_use_error>'),
    ).toBe('派发被拒\n第 2 行');
    expect(cleanWorkflowFailureText('<TOOL_USE_ERROR>派发被拒</TOOL_USE_ERROR>')).toBe('派发被拒');
    expect(cleanWorkflowFailureText('<tool_use_error>  派发被拒  </tool_use_error>')).toBe('派发被拒');
  });

  it('★ 半截标签（流式截断）也不得漏到用户面前', () => {
    // 能红点：只做「成对包裹」剥除而不处理孤立标签 → 残留 `<tool_use_error>` > 断言红。
    expect(cleanWorkflowFailureText('<tool_use_error>派发被拒')).toBe('派发被拒');
    expect(cleanWorkflowFailureText('派发被拒</tool_use_error>')).toBe('派发被拒');
    expect(cleanWorkflowFailureText('</TOOL_USE_ERROR>派发<tool_use_error>被拒')).toBe('派发被拒');
  });

  it('★ trim + 逐行去行尾空白 + 空行收敛 + 换行归一', () => {
    // 能红点：去掉任一步 → 输出带多余空行 / 尾随空格 / 残留 \\r（toEqual 全等直接红）。
    expect(cleanWorkflowFailureText('  A  \n\n\n\nB\t\n')).toBe('A\n\nB');
    expect(cleanWorkflowFailureText('A\r\nB\rC')).toBe('A\nB\nC');
    // 行尾空白剥掉，但非首行的行首缩进必须保留（错误正文里的代码/行列号靠它对齐）。
    expect(cleanWorkflowFailureText('A  \n  B\t')).toBe('A\n  B');
  });

  it('空 / 纯空白输入清洗为空串', () => {
    // 能红点：不做 trim 或 typeof 判断 → 纯空白被当成「有原因」→ 渲染空原因块。
    expect(cleanWorkflowFailureText('')).toBe('');
    expect(cleanWorkflowFailureText('   ')).toBe('');
    expect(cleanWorkflowFailureText('\n\n\t\r\n ')).toBe('');
  });

  it('★ 非字符串一律为空串（不 String() 强转）', () => {
    // 能红点：改成 `String(raw)` → null 变 'null'、42 变 '42'，断言红。
    for (const raw of [null, undefined, 42, {}, [], true]) {
      expect(cleanWorkflowFailureText(raw), `${String(raw)} 应清洗为 ''`).toBe('');
    }
  });

  it('★ 超长正文不截断（契约 225：共享层只归一空白，裁切交给显示层）', () => {
    // 能红点：共享层若顺手截断（例如 slice(0, 200)）→ 长度与结尾断言红。
    const longLine = 'x'.repeat(20_000);
    const cleaned = cleanWorkflowFailureText(`${longLine}\n\n第二段`);
    expect(cleaned.length).toBe(longLine.length + '\n\n第二段'.length);
    expect(cleaned.endsWith('第二段')).toBe(true);
  });
});

describe('workflowFailureView：兜底、回落、去重与卡头意图', () => {
  it('导出「引擎未提供失败原因」的字典键常量（双端同名，冻结）', () => {
    // 能红点：键名被改 → 双端字典查找落空（渲染层 t() 静默空白），断言钉住冻结值。
    expect(WORKFLOW_FAILURE_MISSING_KEY).toBe('workflowFailureUnknown');
  });

  it('★ 引擎内部兜底串归为「未提供」（大小写 / 首尾空白 / 标点）', () => {
    // 能红点：去掉 placeholder 判定 → text 变成英文内部串 `workflow failed` / `WORKFLOW REJECTED.`。
    const cases = ['workflow failed', '  WORKFLOW REJECTED.  ', 'Workflow Failed！', 'workflow    rejected'];
    for (const error of cases) {
      const view = workflowFailureView({ status: 'failed', error, memberCount: 0 });
      expect(view.show, error).toBe(true);
      expect(view.text, error).toBe('');
      expect(view.headerIntent, error).toBe('none');
    }
    // 兜底串后面还带着真实正文时不得吞掉：那是唯一有效信息。
    expect(
      workflowFailureView({ status: 'failed', error: 'workflow failed: 脚本第 3 行', memberCount: 0 })
        .text,
    ).toBe('workflow failed: 脚本第 3 行');
  });

  it('★ error 缺失 → 回落 summary，且摘要不重复渲染', () => {
    // 能红点：不做回落 → text 为空，用户看到「引擎未提供失败原因」而 summary 里其实有原因。
    const view = workflowFailureView({
      status: 'failed',
      error: '   ',
      summary: '<tool_use_error>派发被拒绝</tool_use_error>',
      memberCount: 0,
    });
    expect(view.text).toBe('派发被拒绝');
    expect(view.summaryText, '已回落到 summary 的内容不得在底部再出现一次').toBe('');
    expect(view.headerIntent).toBe('reason');
  });

  it('★ error 与 summary 相同 → 只显示一次', () => {
    // 能红点：不做去重 → summaryText 非空，同屏出现两遍「部署被拒」。
    const view = workflowFailureView({
      status: 'failed',
      error: '部署被拒',
      summary: '部署被拒',
      memberCount: 0,
    });
    expect(view.text).toBe('部署被拒');
    expect(view.summaryText).toBe('');
  });

  it('error 与 summary 不同 → 摘要照常保留（两条信息各有价值）', () => {
    // 能红点：恒清空 summaryText → 底部结论丢失。
    const view = workflowFailureView({
      status: 'failed',
      error: '原因A',
      summary: '结论B',
      memberCount: 0,
    });
    expect(view.text).toBe('原因A');
    expect(view.summaryText).toBe('结论B');
    expect(view.headerIntent, '有独立摘要时卡头应翻列表/摘要').toBe('card');
  });

  it('★ summary 只有内部兜底串 → 摘要清空（不把英文内部串甩给用户）', () => {
    // 能红点：不判 summary 的 placeholder → summaryText === 'workflow failed'。
    const withError = workflowFailureView({
      status: 'failed',
      error: '原因A',
      summary: 'workflow failed',
      memberCount: 0,
    });
    expect(withError.text).toBe('原因A');
    expect(withError.summaryText).toBe('');

    const onlySentinel = workflowFailureView({
      status: 'failed',
      error: 'workflow rejected',
      summary: 'workflow failed',
      memberCount: 0,
    });
    expect(onlySentinel.text).toBe('');
    expect(onlySentinel.summaryText).toBe('');
    expect(onlySentinel.headerIntent).toBe('none');
  });

  it('★ 空 / 纯空白失败正文 → 未提供 + 卡头禁用（消灭死操作）', () => {
    // 能红点：不归一空白 → text 非空（看起来有原因但渲染出来是空块）、headerIntent 变 'reason'。
    const view = workflowFailureView({ status: 'failed', error: '  ', summary: '\n\t', memberCount: 0 });
    expect(view.show, 'failed 仍要渲染原因块（块内显示「未提供」兜底句）').toBe(true);
    expect(view.text).toBe('');
    expect(view.summaryText).toBe('');
    expect(view.headerIntent).toBe('none');
  });

  it('★ 非 failed 五值：不渲染原因块，摘要同样清洗（空白摘要不留空块）', () => {
    // 能红点：show 恒 true → 运行/完成/取消卡也长出一块「失败原因」；
    // 摘要不清洗 → summaryText 保留首尾空白（'  结论  '）。
    const statuses = ['in_progress', 'pending', 'proposed', 'completed', 'canceled'];
    for (const status of statuses) {
      const view = workflowFailureView({
        status,
        error: '引擎错误原文',
        summary: '  结论  ',
        memberCount: 0,
      });
      expect(view, status).toEqual({
        show: false,
        text: '',
        summaryText: '结论',
        headerIntent: 'card',
      });
    }
    // summary 非字符串（缺失）→ 空串，不得渲染出 "null"/"undefined"。
    expect(workflowFailureView({ status: 'completed', memberCount: 0 }).summaryText).toBe('');
  });

  it('★ 非 failed 零成员且无摘要：卡头禁用（不再留一个点了没变化的开关）', () => {
    // 能红点：headerIntent 恒 'card' → 0 成员完成/取消卡仍可点，而 `open` 只控制
    // 一个空的 step 列表，点下去画面毫无变化（与失败卡那条死操作同源）。
    for (const status of ['completed', 'canceled', 'proposed']) {
      const view = workflowFailureView({ status, summary: '   \n\t ', memberCount: 0 });
      expect(view.summaryText, `${status} 空白摘要必须清空`).toBe('');
      expect(view.headerIntent, `${status} 无可收放内容 → 禁用`).toBe('none');
    }
    // 有成员 / 有真实摘要时仍可翻列表。
    expect(workflowFailureView({ status: 'completed', memberCount: 1 }).headerIntent).toBe('card');
    expect(workflowFailureView({ status: 'completed', summary: '结论', memberCount: 0 }).headerIntent).toBe('card');
  });

  it('★ 卡头意图矩阵：成员数 / 原因 / 摘要三者决定', () => {
    // 能红点：恒 'card' → 第一个用例红；恒 'reason' → 第二、三个红；
    // 仍按阶段数判（旧实现）→ 0 成员失败卡拿不到 'reason' / 'none'。
    const reasonOnly = workflowFailureView({ status: 'failed', error: '派发被拒', memberCount: 0 });
    expect(reasonOnly.headerIntent).toBe('reason');

    const withSummary = workflowFailureView({
      status: 'failed',
      error: '原因A',
      summary: '结论B',
      memberCount: 0,
    });
    expect(withSummary.headerIntent).toBe('card');

    const noReason = workflowFailureView({ status: 'failed', memberCount: 0 });
    expect(noReason.headerIntent).toBe('none');

    const hasMembers = workflowFailureView({ status: 'failed', memberCount: 2 });
    expect(hasMembers.headerIntent, '有成员时卡头始终可翻列表').toBe('card');
  });

  it('memberCount 不影响原因与摘要文本', () => {
    // 能红点：判据误用 memberCount 清空原因（例如 memberCount === 0 才保留）→ 红。
    for (const memberCount of [0, 1, 5]) {
      const view = workflowFailureView({
        status: 'failed',
        error: '原因A',
        summary: '结论B',
        memberCount,
      });
      expect(view.show).toBe(true);
      expect(view.text, `memberCount=${memberCount}`).toBe('原因A');
      expect(view.summaryText, `memberCount=${memberCount}`).toBe('结论B');
    }
  });
});
