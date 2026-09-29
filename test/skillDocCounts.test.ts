/**
 * skill 文档「**活计数**」对账 —— 防 SKILL / references 里的数字随代码演进静默过期。
 *
 * 为什么需要：`DENY_RULES` 从 8 条涨到 10 条时，`SKILL.md` 里三处仍写着「八条」，
 * 靠人眼核对**已经漂过一次**（2026-09-21）。这类数字是「读者据此做判断」的事实
 * （红线有几条、门禁拦几条、矩阵几面），漂了就会误导接入者。
 *
 * **范围纪律（重要，别扩错）**：
 *   · 只检查**能从代码机械推出**的活计数，共五条：门禁规则数（`DENY_RULES.length`）、
 *     红线数（SKILL.md 里 `^\d+\. **禁` 的条数）、元坑数（04-pitfalls 的 `### N.` 条数）、
 *     矩阵面数（`ENGINE_PARITY_FACES.length`）、转录环形上限（`SUBAGENT_TRANSCRIPT_MAX`）；
 *   · `references/06-current-status-semantics.md` 是**历史记录**（里面
 *     `451/452 文件` / `11/11 绿` 之类是某次运行的快照）→ **刻意不纳入**：
 *     把历史数字当活数字对账，只会制造假失败；
 *   · `references/03-subagent.md` 的「八引擎能力矩阵」也不纳入 —— 它的 8 是**表格列数**
 *     （含已移除的 kimi ACP 列，标 † 作历史对照），不是代码里的集合大小。
 *
 * **已知边界（Opus 复核点名，别误以为它能防更多）**：红线数与元坑数的「真值」取自
 * **文档自身**（`^\d+\. **禁` 与 `### N.` 的条数）——这两类清单没有代码侧真源。
 * 所以本检查只防「**数字与清单长度不符**」，**不防**「删掉一条 + 重新编号 + 同步把
 * 声明改成新数字」（那样三条检查全绿）。那类改动要靠人 review 兜（红线/元坑是
 * 「读者据此做判断」的清单，删条目属语义变更，本来也不该静默发生）。
 * 其余三条（门禁规则数 / 矩阵面数 / 转录上限）的真值来自代码，无此边界。
 *
 * 每条检查都配**反例自检**：把真文档里的数字改坏必须被判出不一致。没有这一步，
 * 规则很容易退化成「永远通过」的空转（同 `engineParity` 的 deny 自检纪律）。
 *
 * **跨会话耦合（知情项）**：本检查的真值来源 —— `.agents/skills/engine-onboard/**`
 * 与 `src/main/engine/subagentStream` —— 属**另一并发会话**的编辑面（且 `.agents/`
 * 是未跟踪目录，没有 git 安全网可供 diff 归因）。若全量 vitest 在这里报红而你
 * 本次根本没动这些文件，先定点复跑，很可能是别人正在改的中间态。失败信息末尾
 * 会带上这句提示（`HINT`），避免下次再花时间误判成自己的回归。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SUBAGENT_TRANSCRIPT_MAX } from '../src/main/engine/subagentStream';
import { DENY_RULES } from './engineParity.guard';
import { ENGINE_PARITY_FACES } from './engineParity.matrix';

const SKILL_DIR = join(import.meta.dirname, '..', '.agents', 'skills', 'engine-onboard');
const read = (rel: string): string => readFileSync(join(SKILL_DIR, rel), 'utf8');

/** 抽出「短语声明的数字」（同一行多处都收）。
 *  **先剥 markdown 加粗**：文档里写的是 `**10** 条`，而 `(\d+)\s*条` 匹配不到
 *  `10**` 后面隔着星号的形态 —— 第一版就是漏了这个，靠另一行「裸数字」侥幸通过，
 * 被下面的反例自检逮住（所以两条检查都留着）。 */
function statedCounts(text: string, re: RegExp): number[] {
  const plain = text.replace(/\*\*/g, '');
  const out: number[] = [];
  for (const m of plain.matchAll(re)) out.push(Number(m[1]));
  return out;
}

/**
 * 对账：每个声明的数字都必须等于真值；**空声明列表也算违规**（短语被删 = 检查失效，
 * 不能静默变成「没写就不用查」）。返回违规描述（空数组 = 通过）。
 */
function reconcile(label: string, stated: number[], truth: number): string[] {
  if (stated.length === 0) return [`${label}：文档里找不到该短语（检查失效，请恢复短语或更新本用例）`];
  const bad = stated.filter((n) => n !== truth);
  return bad.length ? [`${label}：文档写 ${bad.join(' / ')}，真值 ${truth}`] : [];
}

/** 只取含某关键词的行（用于「门禁条数」这类散落多处的声明）。 */
const linesWith = (text: string, keyword: string): string[] =>
  text.split('\n').filter((l) => l.includes(keyword));

/** 顶层编号小节 / 列表项的编号是否连续 1..N（防止「加了第 14 条却忘了改总数」的另一半）。 */
function numberingViolations(text: string, re: RegExp, label: string): string[] {
  const nums = [...text.matchAll(re)].map((m) => Number(m[1]));
  const expectSeq = Array.from({ length: nums.length }, (_, i) => i + 1);
  return nums.join(',') === expectSeq.join(',') ? [] : [`${label}：编号序列 ${nums.join(',')} 不连续（应为 1..${nums.length}）`];
}

const skillMd = read('SKILL.md');
const pitfalls = read('references/04-pitfalls.md');
const subagentRef = read('references/03-subagent.md');

/** 失败时的归因提示：见文件头「跨会话耦合」。 */
const HINT =
  '⚠ 归因提示：本检查读 .agents/skills/engine-onboard/** 与 src/main/engine/subagentStream（另一会话的编辑面，.agents/ 且无 git 安全网）。'
  + '若你本次没动这些文件，请先定点复跑并排查并发会话是否正在编辑，再判定是不是自己的回归。';

/** 统一的失败出口：违规项 + 归因提示一起给出。 */
function expectReconciled(violations: string[]): void {
  expect(violations.length ? [...violations, HINT] : violations).toEqual([]);
}

describe('skill 文档活计数对账', () => {
  it('★ 门禁条数：SKILL.md 里所有「N 条」的 DENY_RULES 声明 = 实际规则数', () => {
    const denyLines = linesWith(skillMd, 'DENY_RULES').join('\n');
    const violations = [
      ...reconcile('DENY_RULES 条数', statedCounts(denyLines, /(\d+)\s*条/g), DENY_RULES.length),
      ...reconcile('DENY_RULES 自检条数', statedCounts(denyLines, /断言\s*\**(\d+)\**\s*条/g), DENY_RULES.length),
    ];
    expectReconciled(violations);
  });

  it('★ 红线数：SKILL.md 声明的「N 条核心红线」= 实际红线项数，且编号连续', () => {
    const violations = [
      ...reconcile('红线数', statedCounts(skillMd, /(\d+)\s*条核心红线/g), [...skillMd.matchAll(/^\d+\. \*\*禁/gm)].length),
      ...numberingViolations(skillMd, /^(\d+)\. \*\*禁/gm, '红线编号'),
    ];
    expectReconciled(violations);
  });

  it('★ 元坑数：声明的「N 类元坑」= 04-pitfalls 里的小节数，且编号连续', () => {
    const violations = [
      ...reconcile('元坑数', statedCounts(skillMd, /(\d+)\s*类元坑/g), [...pitfalls.matchAll(/^### \d+\./gm)].length),
      ...numberingViolations(pitfalls, /^### (\d+)\./gm, '元坑编号'),
    ];
    expectReconciled(violations);
  });

  it('★ 矩阵面数：SKILL.md 里每处「N 面」都 = ENGINE_PARITY_FACES.length', () => {
    expectReconciled(reconcile('矩阵面数', statedCounts(skillMd, /(\d+)\s*面/g), ENGINE_PARITY_FACES.length));
  });

  it('★ 共享常量：references/03 写的「环形上限 N 条」= SUBAGENT_TRANSCRIPT_MAX', () => {
    expectReconciled(reconcile('转录环形上限', statedCounts(subagentRef, /环形上限\s*\**(\d+)\**\s*条/g), SUBAGENT_TRANSCRIPT_MAX));
  });

  it('★ 反例自检：对账器真会判出不一致（否则规则会退化成空转）', () => {
    // ① 数字写错 → 必判
    expect(reconcile('x', [8], 10).length).toBeGreaterThan(0);
    // ② 短语被删（空声明）→ 必判（不能变成「没写就不查」）
    expect(reconcile('x', [], 10).length).toBeGreaterThan(0);
    // ③ 真文档被改坏 → 真检查也要判出来（不是只测 helper）
    // 篡改值**随真实条数走**：原先写死 `**10** 条 → **8** 条`，规则数涨到 11 后该
    // 字面量不再命中、替换空转，这条自检就退化成「必然通过」（实测踩过）。
    const tampered = skillMd.replace(/(已覆盖 \*\*)\d+(\*\* 条)/, `$1${DENY_RULES.length + 1}$2`);
    expect(tampered).not.toBe(skillMd);
    const denyLines = linesWith(tampered, 'DENY_RULES').join('\n');
    expect(reconcile('DENY_RULES 条数', statedCounts(denyLines, /(\d+)\s*条/g), DENY_RULES.length).length).toBeGreaterThan(0);
    // ④ 编号断层 → 必判（在真文档文本上模拟删掉第 2 条）
    const missingSecond = pitfalls.replace('### 2. ', '### 99. ');
    expect(missingSecond).not.toBe(pitfalls); // 替换没发生的话这条控制本身失效
    expect(numberingViolations(missingSecond, /^### (\d+)\./gm, '元坑编号').length).toBeGreaterThan(0);
  });
});
