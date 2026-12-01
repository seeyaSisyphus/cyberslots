/**
 * codec/subagentCard 回归锚点 —— 跨引擎**单一真源**的判据 / 目标正文 / 结果正文 /
 * 计数，按矩阵逐格钉死（**不是**只测 happy path）。
 *
 * 本档是**单元级**：只喂 IR（`UnifiedMessage`），不经过任何 codec。五个引擎各自的
 * **落位形态**另有回归锚点（claude / codex / omp / opencode / dsh 的 `*Codec.test.ts`），
 * 本档管的是它们**共用的那一份判断**。分工是刻意的：共享件改错，这里先红；某个引擎
 * 漏接共享件，那边的锚点红。
 *
 * 重点守的两条（均为 2026-09-23 刚修的行为）：
 *
 *  ① **派发回执 ≠ 结果**：`receipt === true` 的判定必须排在**正文之前**。旧实现是
 *     「正文判在前」—— 回执带正文时直接把回执文案当成子代理产出，而真实生产者在终态
 *     **仍带这段文案**（omp fanout 写 `Background task X complete.`、opencode 写
 *     「已在后台运行，完成后自动汇报 — X」），所以只防「回执且无正文」等于没防：
 *     下游模型据此以为「活儿干完且有产出」（假排队）。
 *
 *  ② **判据五条**：`toolKind:'task'` / `taskPrompt` / `taskPromptMissing` /
 *     `taskPromptTruncated` / `content.subagent`，任一命中即是子代理卡。少一条判据，
 *     某个引擎的**整批**卡会认不出来 —— 产物里只表现为「那张卡没了」，排障几无下手处。
 */

import { describe, expect, it } from 'vitest';

import { setMainLang } from '../../i18n';

import type { UnifiedMessage } from '@shared/types';

import {
  SUBAGENT_PROMPT_MISSING,
  SUBAGENT_PROMPT_TRUNCATED,
  SUBAGENT_RECEIPT_NO_RESULT,
  isSubagentCard,
  subagentGoalText,
  subagentResultBody,
  subagentResultText,
  tallySubagentCard,
  type SubagentCardMsg,
  type SubagentTally,
} from './subagentCard';

/** 结果正文的两个占位 —— 与五个 codec 传给共享件的实参同款
 *  （claude/codex/omp/opencode/dsh 都是 `{unfinished: '（未完成/被中断）', empty: '（无输出）'}`）。
 *  本档用同一份，是为了让「共享件在某个引擎上被换了参数」这类分叉在这里就能看出。 */
const MARKS = { unfinished: '（未完成/被中断）', empty: '（无输出）' } as const;

/** 子代理卡的最小真实形状（`toolKind:'task'` + 任务书 + 角色徽标）。 */
const card = (over: Partial<SubagentCardMsg> = {}): SubagentCardMsg => ({
  kind: 'tool_call',
  id: 't1',
  turnId: 1,
  toolCallId: 'toolu_1',
  title: '子代理',
  toolKind: 'task',
  status: 'completed',
  createdAt: 1,
  ...over,
});

/** 各引擎回执文案的**真实原文**（注释里引用的就是这两句，别改成编的）：
 *  omp fanout 终态 / opencode 后台派发侧分别写它们。 */
const RECEIPT_WORDINGS = [
  'Background task task-7 complete.',
  '已在后台运行，完成后自动汇报 — 调研方案',
] as const;

// ─────────────────────────────────────────────────────────────────────────────
// ① 结果正文：receipt 守卫必须**优先于**正文 —— 本轮的核心修复
// ─────────────────────────────────────────────────────────────────────────────

describe('subagentResultText：结果正文（含「派发回执 ≠ 结果」守卫）', () => {
  it('★ 回执带正文 → 仍标注「结果未回传」+ 保留原文，绝不得把回执文案本身当结果（旧实现「正文判在前」在本条上必然假绿）', () => {
    for (const receiptText of RECEIPT_WORDINGS) {
      const got = subagentResultText(card({ status: 'completed', content: { receipt: true, text: receiptText } }), MARKS);
      // 正向：标注在前，回执文案原样保留在**标记之后**（供人/AI 取证，不是丢掉）。
      expect(got).toBe(`${SUBAGENT_RECEIPT_NO_RESULT}\n\n${receiptText}`);
      expect(got.startsWith(SUBAGENT_RECEIPT_NO_RESULT)).toBe(true);
      expect(got.endsWith(receiptText)).toBe(true);
      // ★ 证伪旧行为的三条（旧实现返回的正是 body 本身）：
      expect(got).not.toBe(receiptText);
      expect(got).not.toBe(`（无输出）`); // 也不得因为「有正文」就当成完成态产出
      expect(got).not.toBe('（未完成/被中断）');
    }
  });

  it('★ 回执带正文时「看起来像真结果」也不改判：不按长度/内容猜 —— 长正文同样先标注', () => {
    const long = `HEAD${'x'.repeat(25_000)}TAIL`;
    const got = subagentResultText(card({ status: 'completed', content: { receipt: true, text: long } }), MARKS);
    expect(got).toBe(`${SUBAGENT_RECEIPT_NO_RESULT}\n\n${long}`);
    expect(got).not.toBe(long); // 旧实现：正文判在前 → 原样返回长正文
    expect(got).toContain('TAIL'); // 回执文案仍全文保留（不截断、不吞掉证据）
  });

  it('回执 + in_progress + 正文 → 仍走回执标注（回执守卫也优先于「未完成标记」）', () => {
    const got = subagentResultText(
      card({ status: 'in_progress', content: { receipt: true, text: 'r' } }),
      MARKS,
    );
    expect(got).toBe(`${SUBAGENT_RECEIPT_NO_RESULT}\n\nr`);
    expect(got).not.toContain(MARKS.unfinished);
  });

  it('回执 + 只有 patch（无 text）→ 同样标注 + patch 原文保留（receipt 守卫与 subagentResultBody 正交）', () => {
    const got = subagentResultText(
      card({ status: 'completed', content: { receipt: true, patch: '@@ -1 +1 @@' } }),
      MARKS,
    );
    expect(got).toBe(`${SUBAGENT_RECEIPT_NO_RESULT}\n\n@@ -1 +1 @@`);
  });

  it('回执且**无**正文 → 仅标注（既有分支不许退化）', () => {
    expect(subagentResultText(card({ status: 'completed', content: { receipt: true } }), MARKS)).toBe(
      SUBAGENT_RECEIPT_NO_RESULT,
    );
    // 空串 / 纯空白视同无正文（不许落一段空白）。
    expect(subagentResultText(card({ status: 'in_progress', content: { receipt: true, text: '   ' } }), MARKS)).toBe(
      SUBAGENT_RECEIPT_NO_RESULT,
    );
  });

  it('有正文 + 完成态 → 原文全文，不加任何标记', () => {
    expect(subagentResultText(card({ content: { text: '共 42 个导出点' } }), MARKS)).toBe('共 42 个导出点');
  });

  it('有正文 + failed（终态）→ 同样给原文，不套未完成标记', () => {
    expect(subagentResultText(card({ status: 'failed', content: { text: '崩了：ENOENT' } }), MARKS)).toBe('崩了：ENOENT');
  });

  it('有正文 + 未完成态 → 未完成标记 + 已落下的原文（结果没到就是没到，但有半截也如实给）', () => {
    expect(subagentResultText(card({ status: 'in_progress', content: { text: '半截输出' } }), MARKS)).toBe(
      `${MARKS.unfinished}\n\n半截输出`,
    );
  });

  it('无正文 + 完成态 → 空占位（不装作有产出）', () => {
    expect(subagentResultText(card({ content: undefined }), MARKS)).toBe('（无输出）');
    expect(subagentResultText(card({ content: { text: '  ' } }), MARKS)).toBe('（无输出）');
  });

  it('无正文 + 未完成态 → 未完成标记（与完成态的占位**不同**，别退化成同一个）', () => {
    const got = subagentResultText(card({ status: 'in_progress', content: undefined }), MARKS);
    expect(got).toBe(MARKS.unfinished);
    expect(got).not.toBe('（无输出）');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ② 结果正文取用：text / patch 并列、trim、零截断
// ─────────────────────────────────────────────────────────────────────────────

describe('subagentResultBody：text 与 patch 并列、trim、全文不截断', () => {
  it('text + patch 都在 → 换行并列（text 常是「已编辑」这类短标签，patch 才是真 diff）', () => {
    expect(subagentResultBody(card({ content: { text: '已编辑 f.ts', patch: '@@ -1 +1 @@' } }))).toBe(
      '已编辑 f.ts\n\n@@ -1 +1 @@',
    );
  });

  it('patch === text → 只留一份（不把同一段正文写两遍，纯浪费下游上下文）', () => {
    expect(subagentResultBody(card({ content: { text: 'SAME', patch: 'SAME' } }))).toBe('SAME');
  });

  it('两侧空白 trim；都不在 / 全空白 → 空串（调用方据此走占位分支）', () => {
    expect(subagentResultBody(card({ content: { text: '  结果  ' } }))).toBe('结果');
    expect(subagentResultBody(card({ content: undefined }))).toBe('');
    expect(subagentResultBody(card({ content: { text: ' \n ', patch: '\t' } }))).toBe('');
  });

  it('★ 全文不截断：>25k 正文原样返回（头/中/尾哨兵全在）—— 数据层不得偷偷加刀口', () => {
    const big = `HEAD-9f1c\n${'甲'.repeat(25_000)}\nMID-9f1c\n${'乙'.repeat(25_000)}\nTAIL-9f1c`;
    const body = subagentResultBody(card({ content: { text: big } }));
    expect(body).toBe(big);
    expect(body).toHaveLength(big.length);
    expect(body).toContain('HEAD-9f1c');
    expect(body).toContain('MID-9f1c');
    expect(body).toContain('TAIL-9f1c');
    expect(body).not.toContain('原文'); // 反向：截断标记不得复现在共享件里
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 目标正文：缺失 / 截断如实标注，绝不伪造任务书
// ─────────────────────────────────────────────────────────────────────────────

describe('subagentGoalText：任务书缺失 / 截断的如实标注', () => {
  it('有任务书 → 原文（trim），不加任何标注', () => {
    expect(subagentGoalText(card({ content: { taskPrompt: '  盘点 cron  ' } }))).toBe('盘点 cron');
  });

  it('任务书缺失（空串 / 纯空白 / 无 content）→ 「（任务书缺失）」，不编一本假的', () => {
    expect(subagentGoalText(card({ content: { taskPrompt: '   ' } }))).toBe(SUBAGENT_PROMPT_MISSING);
    expect(subagentGoalText(card({ content: { taskPromptMissing: true } }))).toBe(SUBAGENT_PROMPT_MISSING);
    expect(subagentGoalText(card({ content: undefined }))).toBe(SUBAGENT_PROMPT_MISSING);
  });

  it('缺失优先于截断（没有正文就无所谓截断，不得同时印两句互相矛盾的标注）', () => {
    const got = subagentGoalText(card({ content: { taskPromptMissing: true, taskPromptTruncated: true } }));
    expect(got).toBe(SUBAGENT_PROMPT_MISSING);
    expect(got).not.toContain(SUBAGENT_PROMPT_TRUNCATED);
  });

  it('任务书已截断 → 正文尾附「（任务书已截断）」（不静默、不装作完整）', () => {
    expect(subagentGoalText(card({ content: { taskPrompt: '头…尾', taskPromptTruncated: true } }))).toBe(
      `头…尾\n\n${SUBAGENT_PROMPT_TRUNCATED}`,
    );
  });

  it('taskPromptTruncated 为 false（显式假）→ 不附标注（只认显式真，不靠省略号反推）', () => {
    expect(subagentGoalText(card({ content: { taskPrompt: '头…尾', taskPromptTruncated: false } }))).toBe('头…尾');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ 判据：五条任意命中（跨引擎对齐的硬闸门）
// ─────────────────────────────────────────────────────────────────────────────

describe('isSubagentCard：五条判据任意命中（任一缺失 = 某引擎整批卡消失）', () => {
  it('判据 1：toolKind === \'task\'（claude / codex / omp 的显式归一化类目）', () => {
    expect(isSubagentCard(card({ toolKind: 'task', content: undefined }))).toBe(true);
  });

  it('判据 2：content.taskPrompt 在场（子代理捕获点唯一写入者，普通工具卡永不写）', () => {
    expect(isSubagentCard(card({ toolKind: 'other', content: { taskPrompt: '盘点' } }))).toBe(true);
  });

  it('判据 3：content.taskPromptMissing 为真（引擎未下发任务书也是子代理卡）', () => {
    expect(isSubagentCard(card({ toolKind: 'other', content: { taskPromptMissing: true } }))).toBe(true);
  });

  it('判据 4：content.taskPromptTruncated 为真', () => {
    expect(isSubagentCard(card({ toolKind: 'other', content: { taskPromptTruncated: true } }))).toBe(true);
  });

  it('判据 5：content.subagent 在场（模型/统计/角色元数据 —— 唯一写入者是子代理路径）', () => {
    expect(isSubagentCard(card({ toolKind: 'other', content: { subagent: { agentType: 'Explore' } } }))).toBe(true);
  });

  it('★ opencode 形态（toolKind:\'other\' + 只有 taskPrompt）：判据 1/3/4/5 全不命中，靠判据 2 认出 —— 这正是「只按 toolKind 判会漏掉整批卡」的那批', () => {
    const opencodeShaped = card({ toolKind: 'other', toolName: 'task', title: 'task', content: { taskPrompt: '盘点 cron' } });
    expect(opencodeShaped.toolKind).not.toBe('task'); // 用例前提：opencode 的 mapToolKind 没有 task 分支
    expect(isSubagentCard(opencodeShaped)).toBe(true);

    // 同形态但**任务书整段缺失**（入参非字面字符串时不产 taskPrompt）→ 必须靠 taskPromptMissing 兜住。
    expect(isSubagentCard(card({ toolKind: 'other', content: { taskPromptMissing: true } }))).toBe(true);
  });

  it('普通工具卡**不被吞进**子代理分支（判据一旦放宽，普通卡会被套上子代理口径）', () => {
    expect(isSubagentCard(card({ toolKind: 'read', content: { text: 'a.txt' } }))).toBe(false);
    expect(isSubagentCard(card({ toolKind: 'execute', content: { text: 'OUT', exitCode: 0 } }))).toBe(false);
    expect(isSubagentCard(card({ toolKind: 'other', content: undefined }))).toBe(false);
    expect(isSubagentCard(card({ toolKind: 'other' }))).toBe(false);
  });

  it('显式 false / undefined 不算命中（只认在场与显式真，不靠 falsy 边角）', () => {
    expect(isSubagentCard(card({ toolKind: 'other', content: { taskPromptMissing: false, taskPromptTruncated: false } }))).toBe(
      false,
    );
    expect(isSubagentCard(card({ toolKind: 'other', content: { subagent: undefined } }))).toBe(false);
    expect(isSubagentCard(card({ toolKind: 'read', content: { text: 'x', receipt: true, background: true } }))).toBe(false);
  });

  it('★ 回执 / 后台标记**不是**判据（它们描述「这段文字是什么」，不描述「这张卡是不是子代理」）', () => {
    // 反向锚点：别把 receipt 当成第六条判据 —— 那会让任何带回执标记的普通卡被当子代理。
    expect(isSubagentCard(card({ toolKind: 'bash', content: { receipt: true } }))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 计数：只在真有子代理卡时建键，且缺失/截断只认显式真
// ─────────────────────────────────────────────────────────────────────────────

describe('tallySubagentCard：如实计数（进 stats.extra）', () => {
  const empty = (): SubagentTally => ({ cards: 0, promptMissing: 0, promptTruncated: 0 });

  it('普通卡 → 返回 false 且三个计数一律不动（不给每个会话挂恒 0 噪声）', () => {
    const t = empty();
    expect(tallySubagentCard(t, card({ toolKind: 'read', content: { text: 'x' } }))).toBe(false);
    expect(tallySubagentCard(t, card({ toolKind: 'other', content: undefined }))).toBe(false);
    expect(t).toEqual({ cards: 0, promptMissing: 0, promptTruncated: 0 });
  });

  it('子代理卡 → 返回 true 并累加 cards；缺失/截断只在**真置位**时各计一次', () => {
    const t = empty();
    expect(tallySubagentCard(t, card({ content: { taskPrompt: '盘点' } }))).toBe(true);
    expect(tallySubagentCard(t, card({ content: { taskPromptMissing: true } }))).toBe(true);
    expect(tallySubagentCard(t, card({ content: { taskPrompt: 'x', taskPromptTruncated: true } }))).toBe(true);
    expect(t).toEqual({ cards: 3, promptMissing: 1, promptTruncated: 1 });
  });

  it('cards 是**累加**不是覆盖（多次调用后仍是总数）', () => {
    const t = empty();
    for (let i = 0; i < 5; i++) tallySubagentCard(t, card({ content: { taskPrompt: `第 ${i} 单` } }));
    expect(t.cards).toBe(5);
  });

  it('★ 混批：普通卡混在子代理卡里 → 计数只数子代理卡（判据与计数同一口径，不许两套）', () => {
    const t = empty();
    const batch: SubagentCardMsg[] = [
      card({ content: { taskPrompt: 'a' } }),
      card({ toolKind: 'read', content: { text: 'b' } }),
      card({ toolKind: 'bash', content: { receipt: true, text: 'c' } }),
      card({ content: { taskPromptMissing: true } }),
      card({ toolKind: 'other', content: { taskPrompt: 'd', taskPromptTruncated: true } }),
    ];
    for (const m of batch) tallySubagentCard(t, m);
    expect(t).toEqual({ cards: 3, promptMissing: 1, promptTruncated: 1 });
  });

  it('缺失与截断可以同时置位时各计一次（互不屏蔽 —— 标注侧由 goal 文本决定优先，计数侧如实各记）', () => {
    const t = empty();
    tallySubagentCard(t, card({ content: { taskPromptMissing: true, taskPromptTruncated: true } }));
    expect(t).toEqual({ cards: 1, promptMissing: 1, promptTruncated: 1 });
  });
});


describe('subagentCard (English localization)', () => {
  it('returns English placeholders and receipt markers when mainLang is en', () => {
    setMainLang('en');
    try {
      expect(subagentGoalText(card({ content: {} }))).toBe('(task prompt missing)');
      expect(subagentGoalText(card({ content: { taskPrompt: 'inspect logs', taskPromptTruncated: true } }))).toBe(
        'inspect logs\n\n(task prompt truncated)',
      );
      expect(
        subagentResultText(card({ status: 'in_progress', content: { receipt: true, text: 'dispatched' } }), {
          unfinished: '(incomplete/interrupted)',
          empty: '(no output)',
        }),
      ).toBe('(dispatch receipt: result not returned)\n\ndispatched');
    } finally {
      setMainLang('zh');
    }
  });
});
