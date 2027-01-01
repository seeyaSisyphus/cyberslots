/**
 * Pure, dependency-free helper to strip judge-only sections ("II. Design Provenance" / "III. Trade-offs")
 * when assembling execution and audit prompts, while keeping `g.finalPlan` untouched for UI/reports.
 *
 * Fail-closed design: if source origin is ambiguous, headings are duplicated/out-of-order,
 * trailing non-provenance sections follow II/III (ATX of any depth, bold, numbered Chinese, or bare headers),
 * constraints or open questions would be lost, or the resulting Section I is empty,
 * the full text is returned unchanged.
 */

import type { RaceGroup } from './race';

export type StrippedJudgePlanSection = 'provenance' | 'tradeoffs';

export interface StripJudgePlanResult {
  readonly text: string;
  readonly stripped: boolean;
  readonly strippedSections: readonly StrippedJudgePlanSection[];
}

export interface StripJudgePlanOptions {
  /** Only strip when the plan came verbatim from judge output (`full` / `plan_only`, or unedited `build_audit` continuation). */
  readonly fromJudgeOutput: boolean;
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const ATX_HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*$/;
const STANDALONE_BOLD_RE = /^\s*(?:\*\*|__)([^*\n_]+?)(?:\*\*|__)(\s*[:：].*)?\s*$/;
const CN_NUMBERED_SECTION_RE = /^\s*[一二三四五六七八九十]+[、.．)\s]/;
const LIST_OR_TABLE_OR_QUOTE_RE = /^\s*(?:[|>*+-]\s*|[•·]\s*|\d+[.)]\s+|\d+、\s*|(?:[-*_]\s*){3,}$)/;
const TRAILING_SECTION_KEYWORD_RE =
  /验收(?:标准|方式|条件)?|测试|步骤|风险|回滚|里程碑|附录|备注|遗留|待确认|目标|范围|实施|方案|总结|结论|约束|Acceptance|Verification|Tests?|Steps?|Risks?|Rollback|Milestones?|Appendix|Notes?|Open\s+Questions?|Goals?|Scope|Summary|Constraints?/i;
const SENTENCE_END_RE = /[。.!！;；]\s*$/;

const SEC_ONE_RE = /^(?:一[、.．)\s]+最终方案|I\.\s*Final\s+Plan)(?:\s*[:：].*)?$/i;
const SEC_TWO_RE = /^(?:二[、.．)\s]+设计溯源|II\.\s*Design\s+Provenance)(?:\s*[（(][^）)\n]{1,36}[）)])?(?:\s*[:：].*)?$/i;
const SEC_THREE_RE = /^(?:三[、.．)\s]+取舍说明|III\.\s*Trade-?offs?)(?:\s*[:：].*)?$/i;

const CONSTRAINTS_MARKER_RE = /约束与不做的事|Constraints\s*(?:&|and)\s*Non-Goals/i;
const PENDING_CONFIRM_MARKER_RE = /待确认项|Open\s+Questions/i;

/**
 * 判断该场赛马的 `finalPlan` 是否确定来源于未改写的裁判输出：
 * - `mode` 使用原始白名单判断（未知新枚举值 fail-closed 视为非裁判产出）；
 * - `build_audit` + `continuation` 仅在建场时确认与上游 `finalPlan` 逐字一致（`judgeProducedPlan === true`）才放行。
 */
export function isJudgeProducedPlan(
  g: Pick<RaceGroup, 'mode' | 'continuation' | 'judgeProducedPlan' | 'finalPlan'>,
): boolean {
  if (!g.finalPlan?.trim()) return false;
  if (g.mode === undefined || g.mode === 'full' || g.mode === 'plan_only') return true;
  if (g.mode === 'build_audit' && Boolean(g.continuation?.fromRaceId) && g.judgeProducedPlan === true) {
    return true;
  }
  return false;
}

interface PlanHeadingMatch {
  lineIndex: number;
  kind: 'atx' | 'bold' | 'plain';
  /** ATX 层级 1..6；非 ATX 标题为 7。 */
  level: number;
  titleText: string;
}

function parsePlanHeading(raw: string): PlanHeadingMatch | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const atx = ATX_HEADING_RE.exec(trimmed);
  if (atx) {
    return {
      lineIndex: -1,
      kind: 'atx',
      level: atx[1]!.length,
      titleText: atx[2]!.replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)$/, '$1').trim(),
    };
  }
  const bold = STANDALONE_BOLD_RE.exec(trimmed);
  if (bold) {
    const inner = `${bold[1]!.trim()}${bold[2] ?? ''}`.trim();
    if (SEC_ONE_RE.test(inner) || SEC_TWO_RE.test(inner) || SEC_THREE_RE.test(inner)) {
      return { lineIndex: -1, kind: 'bold', level: 7, titleText: inner };
    }
  }
  if (SEC_ONE_RE.test(trimmed) || SEC_TWO_RE.test(trimmed) || SEC_THREE_RE.test(trimmed)) {
    return { lineIndex: -1, kind: 'plain', level: 7, titleText: trimmed };
  }
  return null;
}

function isNextNonEmptyListOrTable(lines: readonly string[], startIdx: number): boolean {
  for (let j = startIdx; j < lines.length; j++) {
    const t = lines[j]!.trim();
    if (!t) continue;
    return LIST_OR_TABLE_OR_QUOTE_RE.test(t) || ATX_HEADING_RE.test(t);
  }
  return false;
}

function looksLikeTrailingNonJudgeHeading(raw: string, lines: readonly string[], lineIdx: number): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (ATX_HEADING_RE.test(trimmed)) return true;
  if (STANDALONE_BOLD_RE.test(trimmed)) return true;
  if (CN_NUMBERED_SECTION_RE.test(trimmed)) return true;
  if (LIST_OR_TABLE_OR_QUOTE_RE.test(trimmed)) return false;
  if (trimmed.length <= 28 && !SENTENCE_END_RE.test(trimmed)) {
    if (TRAILING_SECTION_KEYWORD_RE.test(trimmed)) return true;
    if (isNextNonEmptyListOrTable(lines, lineIdx + 1)) return true;
  }
  return false;
}

function updateFenceState(
  raw: string,
  state: { char: '`' | '~' | null; len: number },
): boolean {
  const m = FENCE_OPEN_RE.exec(raw);
  if (!state.char) {
    if (!m) return false;
    state.char = m[1]![0] as '`' | '~';
    state.len = m[1]!.length;
    return true;
  }
  if (!m) return false;
  const trimmed = raw.trim();
  if (m[1]![0] === state.char && m[1]!.length >= state.len && trimmed === m[1]) {
    state.char = null;
    state.len = 0;
    return true;
  }
  return false;
}

function keepOriginal(plan: string): StripJudgePlanResult {
  return { text: plan, stripped: false, strippedSections: [] };
}

/**
 * 仅在满足全部安全守卫时剥离裁判三段式文末的「二、设计溯源」与「三、取舍说明」：
 * 1. 来源门禁 `fromJudgeOutput === true`（直传/已手工改写方案原样放行）；
 * 2. CommonMark 代码围栏感知（同字符且闭栏不短于开栏，忽略围栏内假标题，未闭合围栏回退）；
 * 3. 严格先见唯一的「一、最终方案」，其后出现唯一的「二、设计溯源」（可选唯一「三、取舍说明」）；
 * 4. 「二、」之后除「三、」自身外不得再出现任何 ATX（不限层级）、独立加粗、中文编号或疑似裸行章节头；
 * 5. 保留的「一、最终方案」非空，且不丢失原方案中的【约束与不做的事】或「待确认项」标记。
 */
export function stripJudgePlanProvenance(
  plan: string,
  opts: StripJudgePlanOptions,
): StripJudgePlanResult {
  if (!opts.fromJudgeOutput || !plan) return keepOriginal(plan);

  const lines = plan.split(/\r?\n/);
  const secOnes: PlanHeadingMatch[] = [];
  const secTwos: PlanHeadingMatch[] = [];
  const secThrees: PlanHeadingMatch[] = [];
  const unfencedLines: Array<{ lineIndex: number; raw: string }> = [];

  const fence = { char: null as '`' | '~' | null, len: 0 };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const wasInFence = fence.char !== null;
    const toggled = updateFenceState(raw, fence);
    if (wasInFence || toggled) continue;
    unfencedLines.push({ lineIndex: i, raw });
    const h = parsePlanHeading(raw);
    if (!h) continue;
    h.lineIndex = i;
    if (SEC_ONE_RE.test(h.titleText)) secOnes.push(h);
    else if (SEC_TWO_RE.test(h.titleText)) secTwos.push(h);
    else if (SEC_THREE_RE.test(h.titleText)) secThrees.push(h);
  }

  // 未闭合代码围栏一律 fail-closed。
  if (fence.char !== null) return keepOriginal(plan);

  // 必须先见过唯一的「一、最终方案」与唯一的「二、设计溯源」，最多一个「三、取舍说明」。
  if (secOnes.length !== 1 || secTwos.length !== 1 || secThrees.length > 1) {
    return keepOriginal(plan);
  }

  const one = secOnes[0]!;
  const two = secTwos[0]!;
  const three = secThrees[0];

  if (two.lineIndex <= one.lineIndex) return keepOriginal(plan);
  if (three && three.lineIndex <= two.lineIndex) return keepOriginal(plan);

  // 若「一、」为 ATX 标题，禁止匹配比它更深层级（如 ###）的伪二/三小节。
  if (one.kind === 'atx' && two.kind === 'atx' && two.level > one.level) {
    return keepOriginal(plan);
  }
  if (three && two.kind === 'atx' && three.kind === 'atx' && three.level > two.level) {
    return keepOriginal(plan);
  }

  // 校验二/三为文末章节：二之后除三自身行外，不得出现任何 ATX（任意深度）、加粗、中文编号或裸行节标题。
  for (const entry of unfencedLines) {
    if (entry.lineIndex <= two.lineIndex) continue;
    if (entry.lineIndex === three?.lineIndex) continue;
    if (looksLikeTrailingNonJudgeHeading(entry.raw, lines, entry.lineIndex)) {
      return keepOriginal(plan);
    }
  }

  const keptText = lines.slice(0, two.lineIndex).join('\n').trimEnd();
  const droppedText = lines.slice(two.lineIndex).join('\n');

  if (!keptText.trim()) return keepOriginal(plan);

  // 若原文含【约束与不做的事】或「待确认项」，剥离后必须仍存活（否则整份回退防丢约束）。
  if (CONSTRAINTS_MARKER_RE.test(plan) && !CONSTRAINTS_MARKER_RE.test(keptText)) {
    return keepOriginal(plan);
  }
  if (PENDING_CONFIRM_MARKER_RE.test(droppedText)) {
    return keepOriginal(plan);
  }

  const strippedSections: StrippedJudgePlanSection[] = three ? ['provenance', 'tradeoffs'] : ['provenance'];
  return {
    text: keptText,
    stripped: true,
    strippedSections,
  };
}
