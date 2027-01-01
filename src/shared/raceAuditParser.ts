/**
 * Pure, dependency-free race audit verdict parser, hierarchical issue extractor,
 * and legacy flat-truncation reconciler.
 *
 * Lives in `src/shared` so `src/main/config/schemaVersion.ts` (startup migration),
 * `src/main/race/racePrompts.ts`, `src/main/race/RaceRepository.ts`, and
 * `src/main/race/RaceOrchestrator.ts` share a single source of truth without
 * violating main-process layer boundaries (check-deps D6).
 */

import type { RaceAuditResult, RaceGroup } from './race';

/** 从可信需求/提炼稿中抽取的外部路径候选与语义意图（供主进程拍照对比，不采信审计员自由文本）。 */
export interface ExtractedExternalTargetPath {
  path: string;
  intent: 'write' | 'reference' | 'ambiguous';
}

export interface ExternalTargetExtractionResult {
  paths: ExtractedExternalTargetPath[];
  ambiguous: boolean;
  hasGlob: boolean;
  hasUnc: boolean;
}

const WRITE_INTENT_RE =
  /(?:写入|写出|写到|输出到?|保存到?|生成到?|导出到?|创建|新建|修改|编辑|更新|删除|移除|覆盖|write\s+to|save\s+to|output\s+to|export\s+to|create|update|modify|edit|delete|remove)\s*$/i;
const REF_INTENT_RE =
  /(?:参考|读取|阅读|依据|参照|基于|查看|读入|对比|根据|read\s+from|based\s+on|refer(?:ence)?(?:\s+to)?|compare\s+with)\s*$/i;
const GLOB_META_RE = /[*?[\]]/;
const PROJECT_REL_FILE_RE =
  /(?:^|[\s`'"（(【])(?:\.\/)?(?:[A-Za-z0-9._-]+\/[\w./-]+\.[A-Za-z0-9]{1,8}|(?:package\.json|package-lock\.json|pnpm-lock\.yaml|tsconfig(?:\.[A-Za-z0-9_-]+)?\.json|[\w.-]+\.config\.(?:ts|js|mjs|cjs)|AGENTS\.md|README\.md|Dockerfile|Makefile|index\.html))(?=$|[\s`'"）)】，,。;；:：])/i;

function trimTrailingPunctuation(raw: string): string {
  return raw.replace(/[，,。;；:：)）\]】'"]+$/, '').trim();
}

function classifyPathIntent(prefix: string): 'write' | 'reference' | 'ambiguous' {
  const tail = prefix.slice(-32);
  if (WRITE_INTENT_RE.test(tail)) return 'write';
  if (REF_INTENT_RE.test(tail)) return 'reference';
  return 'ambiguous';
}

/** 从需求文本抽取绝对路径或 `~` 路径（引号/反引号优先以保留空格路径；最多 `maxPaths` 个）。 */
export function extractExternalTargetPaths(
  text: string,
  opts: { maxPaths?: number; isWin32: boolean },
): ExternalTargetExtractionResult {
  const maxPaths = opts.maxPaths ?? 16;
  const allowDrive = opts.isWin32;
  const paths: ExtractedExternalTargetPath[] = [];
  const seen = new Set<string>();
  let ambiguous = false;
  let hasGlob = false;
  let hasUnc = false;

  const isCandidateExternal = (raw: string): boolean => {
    if (/^\\\\/.test(raw)) return true;
    if (/^~(?:[\\/]|$)/.test(raw)) return true;
    if (/^\/(?!\/)/.test(raw) && !raw.startsWith('/api/')) return true;
    if (allowDrive && /^[A-Za-z]:[\\/]/.test(raw)) return true;
    return false;
  };

  const pushCandidate = (raw: string, startIdx: number): void => {
    const cleaned = trimTrailingPunctuation(raw.trim());
    if (!cleaned || !isCandidateExternal(cleaned)) return;
    if (/^\\\\/.test(cleaned)) {
      hasUnc = true;
      return;
    }
    if (GLOB_META_RE.test(cleaned)) {
      hasGlob = true;
      return;
    }
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    if (paths.length >= maxPaths) {
      ambiguous = true;
      return;
    }
    const intent = classifyPathIntent(text.slice(Math.max(0, startIdx - 40), startIdx));
    if (intent === 'ambiguous') ambiguous = true;
    paths.push({ path: cleaned, intent });
  };

  // 1) 引号 / 反引号包裹（支持带空格与中文路径）
  const maskedSpans: Array<[number, number]> = [];
  const quotedRe = /[`'"]([^`'"\r\n]{2,260})[`'"]/g;
  let m: RegExpExecArray | null;
  while ((m = quotedRe.exec(text)) !== null) {
    maskedSpans.push([m.index, m.index + m[0].length]);
    pushCandidate(m[1]!, m.index);
  }

  const inMasked = (idx: number): boolean => maskedSpans.some(([s, e]) => idx >= s && idx < e);

  // 2) 裸路径（POSIX `/...`、`~/...`、Win32 `C:\...` / `\\host\...`）
  const bareRe = allowDrive
    ? /(?:\\\\[^\s`'"]+|[A-Za-z]:[\\/][^\s`'"，,。;；)）]+|~[\\/][^\s`'"，,。;；)）]+|\/[^\s`'"，,。;；)）]+)/g
    : /(?:\\\\[^\s`'"]+|~[\\/][^\s`'"，,。;；)）]+|\/[^\s`'"，,。;；)）]+)/g;
  while ((m = bareRe.exec(text)) !== null) {
    if (inMasked(m.index)) continue;
    const prev = m.index > 0 ? text[m.index - 1]! : '';
    if (prev && /[A-Za-z0-9:._-]/.test(prev)) continue;
    pushCandidate(m[0]!, m.index);
  }

  return { paths, ambiguous, hasGlob, hasUnc };
}

/** 保守检测需求文本是否提及项目内常见相对路径（供混合任务防误豁免）。 */
export function textMentionsProjectFile(text: string): boolean {
  return PROJECT_REL_FILE_RE.test(text);
}

/** 历史扁平解析器的无锚点裁决行正则，专供 {@link extractAuditIssuesLegacy} 精确重放旧版落盘数据。 */
const LEGACY_VERDICT_LINE = /VERDICT[:：]\s*(PASS|FAIL)/i;

/** 独立裁决行正则：仅匹配独占一行的 `VERDICT: PASS/FAIL`（接受全角冒号及行级 Markdown 修饰），
 *  防止正文摘要行内提及 `` `VERDICT: FAIL` `` 时误截断问题提取或吞掉整段结论（2027-01-01 事故）。 */
const VERDICT_LINE =
  /^\s*(?:#{1,6}\s+)?(?:\*\*|__|`|~~)?\s*VERDICT(?:\*\*|__)?\s*[:：](?:\*\*|__)?\s*(PASS|FAIL)(?:\*\*|__|`|~~)?\s*[.。]?\s*$/i;

/** 仅在工作区 diff 为空、且审计员经只读取证核实工作区外目标路径/非文件终态满足方案时声明的显式凭据行。 */
const EXTERNAL_VERIFIED_LINE = /^\s*EXTERNAL_TARGET_VERIFIED[:：]\s*(.+?)\s*$/i;
const EXTERNAL_READONLY_EXCUSE_RE =
  /本轮只读|只做规划|不要修改文件|不要写文件|read[- ]only\s+planning|analysis\s+and\s+planning\s+only|no\s+changes?\s+required\s+by\s+read[- ]only/i;

/** 判断审计正文（跳过代码围栏）是否附带有效的外部目标只读核验凭据行（防懒 PASS 与只读串话伪造）。 */
export function hasExternalTargetVerification(raw: string): boolean {
  if (!raw) return false;
  let inFence = false;
  for (const line of raw.split(/\r?\n/)) {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = EXTERNAL_VERIFIED_LINE.exec(line);
    if (!m) continue;
    const evidence = m[1]!.replace(/\s+/g, ' ').trim();
    if (evidence.length >= 4 && !EXTERNAL_READONLY_EXCUSE_RE.test(evidence)) {
      return true;
    }
  }
  return false;
}

/** Markdown ATX 章节标题行（提取层级与标题正文）。 */
const MD_HEADING_CAPTURE = /^\s*(#{1,6})\s+(.+?)\s*$/;
/** 独立加粗小节行（如 `**必须修复的问题**：` / `**已通过项**`）。 */
const STANDALONE_BOLD_HEADER = /^\s*(?:\*\*|__)([^*\n_]+?)(?:\*\*|__)(\s*[:：])?\s*$/;
/** 列表项包装的纯加粗小节头（如 `- **已通过项**：` / `1. **必须修复的问题**：`，冒号后无正文）。 */
const BULLET_BOLD_HEADER = /^\s*(?:([-*+]\s+|[•·]\s*)|(\d+[.)]\s+|\d+、\s*))(?:\*\*|__)([^*\n_]+?)(?:\*\*|__)(\s*[:：])?\s*$/;
/** 代码围栏起止行（避免把代码块里的注释/行误收为审计条目）。 */
const FENCE_LINE = /^\s*(?:```|~~~)/;
/** Markdown 水平分隔线（避免在必改小节内被当成一条问题）。 */
const HR_LINE = /^(?:[-*_]\s*){3,}$/;
/** 有序数字编号列表项行首（用于识别无编号分组标签下挂载的编号问题）。 */
const NUMBERED_LIST_LINE = /^(?:\d+[.)]\s+|\d+、\s*)/;

/** 单轮审计提取并透传给 UI 与修复指令的最大顶层问题数（防异常超长输出，正常审计远小于此）。 */
export const MAX_AUDIT_ISSUES = 100;
const LEGACY_MAX_AUDIT_ISSUES = 20;

/** 归一章节标题文本：剥离加粗、序号前缀（如 `2.` / `二、`）、尾部括号计数说明（如 `（共 3 项）`）及冒号。 */
function normalizeAuditSectionTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:\*\*|__)(.+?)(?:\*\*|__)$/, '$1')
    .trim()
    .replace(/^(?:[一二三四五六七八九十]+[、.．)\s]+|\d+[.)、]\s*)/, '')
    .trim()
    .replace(/(?:\s*[（(][^）)\n]{1,32}[）)])+\s*[:：]?\s*$/, '')
    .replace(/\s*[:：]\s*$/, '')
    .trim();
}

/** 「必须修复的问题」类小节标题（中英同义兼容，归一后整串匹配，防正文句子误触发）。 */
const MUST_FIX_SECTION_RE =
  /^(?:必须修复的问题|需要修复的问题|待修复(?:的)?问题|待修复项|必改项|必须修复|需修复|需要修复|需修改的问题|需要修改的问题|未通过(?:的)?(?:项|问题|检查)|阻塞(?:问题|项)|阻断(?:问题|项)|发现的问题|存在的问题|主要问题|核心问题|问题清单|问题列表|缺陷清单|缺陷列表|Must[- ]fix(?:ed)?(?:\s+(?:issues?|problems?|items?))?|Issues?\s+to\s+fix|Required\s+fix(?:es)?|Blocking\s+(?:issues?|items?|problems?)|Failed\s+(?:items?|checks?)|Issues?\s+found|Problems?\s+found|Critical\s+issues?|Defects?)$/i;

/** 「已通过项 / 非阻塞建议 / 总结」类非待修小节标题：兜底提取跳过，必改小节遇到时终止采集。 */
const NON_ISSUE_SECTION_RE =
  /^(?:已通过(?:的)?(?:项|检查|检查项|项目|验证)?|通过(?:的)?(?:项|检查|检查项)|已验证(?:项|通过)?|验证通过(?:项)?|核查通过(?:项)?|符合项|审查通过(?:项)?|非阻塞(?:建议|项|问题|说明|提示)?|可选(?:建议|改进|优化|项)|优化建议|改进建议|次要建议|建议项|建议|总结|审计总结|审查概要|审查结论|Passed(?:\s+(?:items?|checks?))?|Verified(?:\s+(?:items?|checks?))?|What\s+passed|Checks?\s+passed|Non[- ]blocking(?:\s+(?:issues?|items?|suggestions?|notes?))?|Optional(?:\s+(?:suggestions?|improvements?))?|Suggestions?|Nice\s+to\s+have|Summary)$/i;

interface ParsedAuditSectionHeader {
  kind: 'atx' | 'bold' | 'bullet-bold' | 'plain';
  /** ATX 层级 1..6；非 ATX 标题为 7。 */
  level: number;
  indent: number;
  title: string;
  /** bullet-bold 是否为带数字编号前缀（`1. **...**：`）。 */
  numbered?: boolean;
}

/** CommonMark 4 列制表位缩进计算（`  ` + `\t` 按列对齐，避免 2 空格父项 + 1 Tab 子项被判成同缩进）。 */
function lineIndent(raw: string): number {
  const m = /^[ \t]*/.exec(raw);
  if (!m) return 0;
  let n = 0;
  for (const ch of m[0]) n += ch === '\t' ? 4 - (n % 4) : 1;
  return n;
}

/** 历史扁平解析器的缩进口径（严格按前导空白字符数计，专供 legacy 重放精确等价）。 */
function legacyLineIndent(raw: string): number {
  return raw.match(/^\s*/)?.[0].length ?? 0;
}

function parseAuditSectionHeader(raw: string, useLegacyIndent = false): ParsedAuditSectionHeader | null {
  const indent = useLegacyIndent ? legacyLineIndent(raw) : lineIndent(raw);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const atx = MD_HEADING_CAPTURE.exec(trimmed);
  if (atx) {
    return { kind: 'atx', level: atx[1]!.length, indent, title: normalizeAuditSectionTitle(atx[2]!) };
  }
  const bold = STANDALONE_BOLD_HEADER.exec(trimmed);
  if (bold) {
    const title = normalizeAuditSectionTitle(bold[1]!);
    const hasColon = Boolean(bold[2]);
    if (MUST_FIX_SECTION_RE.test(title) || NON_ISSUE_SECTION_RE.test(title) || (hasColon && title.length <= 24)) {
      return { kind: 'bold', level: 7, indent, title };
    }
  }
  const bulletBold = BULLET_BOLD_HEADER.exec(trimmed);
  if (bulletBold) {
    const numbered = Boolean(bulletBold[2]);
    const title = normalizeAuditSectionTitle(bulletBold[3]!);
    const hasColon = Boolean(bulletBold[4]);
    if (MUST_FIX_SECTION_RE.test(title) || NON_ISSUE_SECTION_RE.test(title) || (hasColon && title.length <= 24)) {
      return { kind: 'bullet-bold', level: 7, indent, title, numbered };
    }
  }
  const plainTitle = normalizeAuditSectionTitle(trimmed);
  if (plainTitle && (MUST_FIX_SECTION_RE.test(plainTitle) || NON_ISSUE_SECTION_RE.test(plainTitle))) {
    return { kind: 'plain', level: 7, indent, title: plainTitle };
  }
  return null;
}

/** 列表项前缀正则：`-`/`*`/`+` 与 ASCII 编号 `1.`/`1)` 后必须跟空白，绝不能吞掉 `**加粗**`、`*斜体*` 或误把 `0.1ms` 小数点当编号列表；中文 `1、` 保留 `\s*` 兼容。 */
const AUDIT_ISSUE_LIST_LINE = /^\s*(?:[-*+]\s+|[•·]\s*|\d+[.)]\s+|\d+、\s*)/;
const AUDIT_ISSUE_MARKER_HEAD = /^\s*(?:[-*+]\s+|[•·]\s*|\d+[.)]\s+|\d+、\s*)/;
const AUDIT_ISSUE_SECONDARY_BULLET = /^(?:[-*+]\s+|[•·]\s*)/;

function stripListMarker(line: string): string {
  return line
    .replace(AUDIT_ISSUE_MARKER_HEAD, '')
    .replace(AUDIT_ISSUE_SECONDARY_BULLET, '')
    .trim();
}

interface ParsedLine {
  quoteDepth: number;
  /** 每层 `>` 之前在该层内部的前导缩进（`quoteLevelIndents[0]` 为最外层缩进，`quoteLevelIndents[d]` 为第 `d` 层引用块内部的缩进）。 */
  quoteLevelIndents: number[];
  unquoted: string;
  indent: number;
  trimmed: string;
}

/** 按 CommonMark 剥离行首 blockquote 前缀（每层允许 0..3 空格 + `>` + 可选 1 空格 / Tab 展开）。 */
function parseLine(raw: string): ParsedLine {
  const quoteLevelIndents: number[] = [];
  let s = raw;
  let quoteDepth = 0;
  while (true) {
    const levelIndent = lineIndent(s);
    const m = /^[ ]{0,3}>/.exec(s);
    if (!m) break;
    quoteLevelIndents.push(levelIndent);
    quoteDepth += 1;
    s = s.slice(m[0].length);
    if (s.startsWith(' ')) {
      s = s.slice(1);
    } else if (s.startsWith('\t')) {
      s = '   ' + s.slice(1);
    }
  }
  const indent = lineIndent(s);
  quoteLevelIndents.push(indent);
  return {
    quoteDepth,
    quoteLevelIndents,
    unquoted: s,
    indent,
    trimmed: s.trim(),
  };
}

function isBareSubLabel(text: string): boolean {
  return STANDALONE_BOLD_HEADER.test(text) && /[:：]\s*(?:\*\*|__)?\s*$/.test(text);
}

interface OpenAuditIssue {
  text: string;
  indent: number;
  quoteDepth: number;
  fromList: boolean;
  hasSubItems: boolean;
  /** 非列表冒号前导语之后是否已出现空行（空行后跟列表仍丢弃导语，跟普通段落则先冲刷不误拼）。 */
  hadBlankLine?: boolean;
  /** 首个非空且非纯子标签的子项内容（用于短父标题抢救与重复父标题消歧）。 */
  firstSubItem?: string;
  /** 若所有子项都是子标签时的兜底首行。 */
  fallbackSubItem?: string;
  /** 全部子行原文，用于按「父标题 + 全部子项」块指纹去重。 */
  subLines: string[];
}

interface CollectedAuditIssue {
  text: string;
  rescued?: boolean;
  firstSubItem?: string;
  fallbackSubItem?: string;
  subLines: string[];
  fingerprint: string;
}

/**
 * 历史扁平提取器精确重放：仅用于 {@link reconcileAuditResult} 精确比对旧版已落盘的
 * `audit.issues`，保证与改前实现 100% 行为等价（含 `\t` 字符长度、不剥 blockquote、不过滤 HR）。
 */
function extractAuditIssuesLegacy(text: string, afterHeaderOnly: boolean): string[] {
  const issues: string[] = [];
  let capturing = !afterHeaderOnly;
  let captureHeader: ParsedAuditSectionHeader | null = null;
  let skippingNonIssue: ParsedAuditSectionHeader | null = null;
  let inFence = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (LEGACY_VERDICT_LINE.test(line)) break;
    const header = parseAuditSectionHeader(raw, true);
    if (afterHeaderOnly) {
      if (!captureHeader) {
        if (header && MUST_FIX_SECTION_RE.test(header.title)) {
          captureHeader = header;
          capturing = true;
        }
        continue;
      }
      if (header) {
        const isNonIssue = NON_ISSUE_SECTION_RE.test(header.title);
        const endsCapture =
          isNonIssue ||
          (captureHeader.kind === 'atx'
            ? header.kind === 'atx' && header.level <= captureHeader.level
            : header.kind === 'atx' ||
              (header.kind !== 'bullet-bold' && captureHeader.kind !== 'bullet-bold') ||
              header.indent <= captureHeader.indent);
        if (endsCapture) break;
        continue;
      }
    } else {
      if (header) {
        if (NON_ISSUE_SECTION_RE.test(header.title)) {
          skippingNonIssue = header;
        } else if (skippingNonIssue) {
          const endsSkip =
            skippingNonIssue.kind === 'atx'
              ? header.kind === 'atx' && header.level <= skippingNonIssue.level
              : header.kind === 'atx' || header.indent <= skippingNonIssue.indent;
          if (endsSkip) skippingNonIssue = null;
        }
        continue;
      }
      if (skippingNonIssue) continue;
      if (!AUDIT_ISSUE_LIST_LINE.test(line)) continue;
    }
    if (!capturing) continue;
    if (!line || line.startsWith('|')) continue;
    const item = stripListMarker(line);
    if (!item || item.length <= 4) continue;
    if (!issues.includes(item)) issues.push(item);
  }
  return issues;
}

/** 向前窥视：无编号 `bullet-bold`（如 `- **安全类**：`）仅在下一条有效行是更深缩进的编号列表或 ATX 标题时视作分组标签跳过；
 *  若下一条是无编号详情子项（`- **纯读工具误拒**：\n  - OMP...`），则它本身是顶层问题。 */
function isUnnumberedGroupLabel(
  parsedLines: readonly ParsedLine[],
  idx: number,
  indent: number,
  quoteDepth: number,
): boolean {
  let fence = false;
  for (let j = idx + 1; j < parsedLines.length; j++) {
    const next = parsedLines[j]!;
    if (FENCE_LINE.test(next.trimmed)) {
      fence = !fence;
      continue;
    }
    if (fence || !next.trimmed || HR_LINE.test(next.trimmed)) continue;
    if (VERDICT_LINE.test(next.trimmed)) return false;
    if (next.quoteDepth !== quoteDepth || next.indent <= indent) return false;
    return NUMBERED_LIST_LINE.test(next.trimmed) || MD_HEADING_CAPTURE.test(next.trimmed);
  }
  return false;
}

function isIssueBulletHeader(
  header: ParsedAuditSectionHeader,
  parsedLines: readonly ParsedLine[],
  idx: number,
  quoteDepth: number,
): boolean {
  if (header.kind !== 'bullet-bold') return false;
  if (MUST_FIX_SECTION_RE.test(header.title) || NON_ISSUE_SECTION_RE.test(header.title)) return false;
  if (header.numbered) return true;
  return !isUnnumberedGroupLabel(parsedLines, idx, header.indent, quoteDepth);
}

function appendSubText(title: string, sub: string): string {
  if (/：\s*$/.test(title)) return `${title.trimEnd()}${sub}`;
  if (/:\s*$/.test(title)) return `${title.trimEnd()} ${sub}`;
  return `${title}：${sub}`;
}

/** 判定当前小节头是否终止「必须修复的问题」采集（供层级提取与修复正文裁剪共用单一真源）。 */
function doesHeaderEndMustFixCapture(
  captureHeader: ParsedAuditSectionHeader,
  header: ParsedAuditSectionHeader,
  parsedLines: readonly ParsedLine[],
  idx: number,
  quoteDepth: number,
  sectionHadIndentedItem: boolean,
): { endsCapture: boolean; isIssueBullet: boolean } {
  const isNonIssue = NON_ISSUE_SECTION_RE.test(header.title);
  const isIssueBullet = isIssueBulletHeader(header, parsedLines, idx, quoteDepth);
  if (isNonIssue) return { endsCapture: true, isIssueBullet };
  if (captureHeader.kind === 'atx') {
    return { endsCapture: header.kind === 'atx' && header.level <= captureHeader.level, isIssueBullet };
  }
  if (captureHeader.kind === 'bold' || captureHeader.kind === 'plain') {
    return {
      endsCapture:
        header.kind === 'atx' ||
        ((header.kind === 'bold' || header.kind === 'plain') && header.indent <= captureHeader.indent),
      isIssueBullet,
    };
  }
  // captureHeader 为 bullet-bold（如 `- **必须修复的问题**：`）：
  // 若节内条目确实缩进在它之下，回到同级同类型 bullet-bold 视为下一节；
  // 若节内条目本身是零缩进平铺写法（如直接跟 `1. ...` / `- **...**：`），则不因同级问题条目提前终止。
  return {
    endsCapture:
      header.kind === 'atx' ||
      ((header.kind === 'bold' || header.kind === 'plain') && header.indent <= captureHeader.indent) ||
      (header.kind === 'bullet-bold' &&
        header.indent <= captureHeader.indent &&
        Boolean(header.numbered) === Boolean(captureHeader.numbered) &&
        (sectionHadIndentedItem || !isIssueBullet)),
    isIssueBullet,
  };
}

/**
 * 审计正文 → 顶层可执行问题条目（层级折叠版）：
 * - `afterHeaderOnly=true`：只取「必须修复的问题」类小节内的顶层条目；
 * - `afterHeaderOnly=false`（兜底）：取全文顶层列表条目，跳过表格、标题、代码块与「已通过项 / 非阻塞建议」小节。
 * 规则要点：
 * 1. 先检查是否位于当前开放列表项的更深缩进内（避免缩进子标签 `   - **受影响文件**：` / `   - **建议**：` 误判成小节头）；
 * 2. 剥离引用块前缀 `>`，保留引用块内列表与代码围栏层级语义，同时防止条目内缩进引用块泄露裸 `> `；
 * 3. 非 ATX 必改标题下零缩进 `1. **短标题**：` / `- **短标题**：` 视为本节问题而非结束信号；
 * 4. 短父标题（≤4 字）带子项时拼入首条实质子项避免整组被过滤消失；
 * 5. 按「父标题 + 全部子项」块指纹去重，并在多个不同问题共享相同父标题时附首条子项消歧。
 */
function extractAuditIssuesHierarchical(text: string, afterHeaderOnly: boolean): string[] {
  const parsedLines = text.split('\n').map(parseLine);
  const collected: CollectedAuditIssue[] = [];
  const seenFingerprints = new Set<string>();
  let capturing = !afterHeaderOnly;
  let captureHeader: ParsedAuditSectionHeader | null = null;
  let sectionHadIndentedItem = false;
  let skippingNonIssue: ParsedAuditSectionHeader | null = null;
  let inFence = false;
  let openIssue: OpenAuditIssue | null = null;

  const flushOpenIssue = (): void => {
    if (!openIssue) return;
    const cur = openIssue;
    openIssue = null;
    let item = cur.text.trim();
    if (!item) return;
    let rescued = false;
    const rescueSub = cur.firstSubItem ?? cur.fallbackSubItem;
    if (cur.hasSubItems && item.length <= 4 && rescueSub) {
      item = appendSubText(item, rescueSub);
      rescued = true;
    }
    if (!cur.hasSubItems && item.length <= 4) return;
    const fingerprint = cur.subLines.length > 0 ? `${item}\n${cur.subLines.join('\n')}` : item;
    if (seenFingerprints.has(fingerprint)) return;
    seenFingerprints.add(fingerprint);
    collected.push({
      text: item,
      rescued,
      firstSubItem: cur.firstSubItem,
      fallbackSubItem: cur.fallbackSubItem,
      subLines: cur.subLines,
      fingerprint,
    });
  };

  for (let i = 0; i < parsedLines.length; i++) {
    const p = parsedLines[i]!;
    const line = p.trimmed;

    const nestedInOpenList =
      capturing &&
      !skippingNonIssue &&
      openIssue !== null &&
      openIssue.fromList &&
      ((p.quoteDepth === openIssue.quoteDepth && p.indent > openIssue.indent) ||
        (p.quoteDepth > openIssue.quoteDepth && (p.quoteLevelIndents[openIssue.quoteDepth] ?? 0) > openIssue.indent));

    const fenceBelongsToOpenList =
      capturing &&
      !skippingNonIssue &&
      openIssue !== null &&
      openIssue.fromList &&
      (nestedInOpenList || p.quoteDepth === openIssue.quoteDepth);

    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      if (fenceBelongsToOpenList && openIssue) {
        openIssue.hasSubItems = true;
        openIssue.subLines.push(line);
      } else if (inFence && openIssue && !openIssue.fromList) {
        flushOpenIssue();
      }
      continue;
    }
    if (inFence) {
      if (fenceBelongsToOpenList && openIssue && line) {
        openIssue.hasSubItems = true;
        openIssue.subLines.push(line);
      }
      continue;
    }
    if (VERDICT_LINE.test(line)) break;

    // 1. 当前开放列表项内部更深缩进的行：一律归属当前父条目，严禁被误判成小节切换或清空 openIssue。
    //    仅当 ATX 标题本身达到或高于外层 ATX 必改小节级别时才允许跳出（条目内缩进的 `#### 建议` 归属父条目）。
    const nestedAtx = nestedInOpenList ? MD_HEADING_CAPTURE.exec(line) : null;
    const nestedAtxBreaksOuterSection = Boolean(
      nestedAtx && captureHeader?.kind === 'atx' && nestedAtx[1]!.length <= captureHeader.level,
    );
    if (nestedInOpenList && openIssue && !nestedAtxBreaksOuterSection) {
      if (!line) continue;
      if (line.startsWith('|') || HR_LINE.test(line) || nestedAtx) {
        openIssue.hasSubItems = true;
        openIssue.subLines.push(line);
        continue;
      }
      if (p.quoteDepth > openIssue.quoteDepth || line.startsWith('>')) {
        const qText = line.replace(/^>\s*/, '').trim();
        openIssue.hasSubItems = true;
        if (qText) {
          openIssue.subLines.push(qText);
          if (!openIssue.fallbackSubItem) openIssue.fallbackSubItem = qText;
        }
        continue;
      }
      if (
        AUDIT_ISSUE_LIST_LINE.test(line) ||
        STANDALONE_BOLD_HEADER.test(line) ||
        BULLET_BOLD_HEADER.test(line)
      ) {
        openIssue.hasSubItems = true;
        const subText = stripListMarker(line);
        if (subText) {
          openIssue.subLines.push(subText);
          if (!openIssue.firstSubItem && !isBareSubLabel(subText)) openIssue.firstSubItem = subText;
          if (!openIssue.fallbackSubItem) openIssue.fallbackSubItem = subText;
        }
        continue;
      }
      if (!openIssue.hasSubItems) {
        openIssue.text = `${openIssue.text} ${line}`;
      } else {
        openIssue.subLines.push(line);
        if (!openIssue.firstSubItem) openIssue.firstSubItem = line;
        if (!openIssue.fallbackSubItem) openIssue.fallbackSubItem = line;
      }
      continue;
    }

    const header = parseAuditSectionHeader(p.unquoted, false);
    if (afterHeaderOnly) {
      if (!captureHeader) {
        if (header && MUST_FIX_SECTION_RE.test(header.title)) {
          captureHeader = header;
          sectionHadIndentedItem = false;
          capturing = true;
        }
        continue;
      }
      if (header) {
        const { endsCapture, isIssueBullet } = doesHeaderEndMustFixCapture(
          captureHeader,
          header,
          parsedLines,
          i,
          p.quoteDepth,
          sectionHadIndentedItem,
        );
        if (endsCapture) {
          flushOpenIssue();
          if (MUST_FIX_SECTION_RE.test(header.title)) {
            captureHeader = header;
            sectionHadIndentedItem = false;
            continue;
          }
          break;
        }
        if (!isIssueBullet) {
          flushOpenIssue();
          continue;
        }
      }
    } else {
      // 兜底模式：脱离列表加粗型非待修块（如 `- **已通过项**：`）后的同级/更浅普通行应解除跳过。
      if (
        skippingNonIssue &&
        skippingNonIssue.kind === 'bullet-bold' &&
        line &&
        !header &&
        p.indent <= skippingNonIssue.indent
      ) {
        skippingNonIssue = null;
      }
      if (header) {
        const isNonIssue = NON_ISSUE_SECTION_RE.test(header.title);
        if (isNonIssue) {
          flushOpenIssue();
          skippingNonIssue = header;
          continue;
        }
        if (skippingNonIssue) {
          const endsSkip =
            skippingNonIssue.kind === 'atx'
              ? header.kind === 'atx' && header.level <= skippingNonIssue.level
              : header.kind === 'atx' || header.indent <= skippingNonIssue.indent;
          if (endsSkip) skippingNonIssue = null;
        }
        if (skippingNonIssue) continue;
        if (!isIssueBulletHeader(header, parsedLines, i, p.quoteDepth)) {
          flushOpenIssue();
          continue;
        }
      }
      if (skippingNonIssue) continue;
    }

    if (!capturing) continue;
    if (!line) {
      if (openIssue && !openIssue.fromList) {
        // 冒号结尾的非列表导语（如 `以下问题必须修复：\n\n1. ...`）暂缓冲刷，待下一有效行确认是否为列表。
        if (/[:：]\s*$/.test(openIssue.text)) {
          openIssue.hadBlankLine = true;
        } else {
          flushOpenIssue();
        }
      }
      continue;
    }
    if (line.startsWith('|')) continue;
    if (HR_LINE.test(line)) {
      flushOpenIssue();
      continue;
    }

    const isListLine = AUDIT_ISSUE_LIST_LINE.test(line);
    if (isListLine) {
      const itemText = stripListMarker(line);
      if (openIssue && !openIssue.fromList && /[:：]\s*$/.test(openIssue.text)) {
        // 列表前导语（如 `以下问题必须修复：` 后直接或隔空行跟 `1. ...`）不作为独立问题计数。
        openIssue = null;
      } else {
        flushOpenIssue();
      }
      if (itemText) {
        if (captureHeader?.kind === 'bullet-bold' && p.indent > captureHeader.indent) {
          sectionHadIndentedItem = true;
        }
        openIssue = {
          text: itemText,
          indent: p.indent,
          quoteDepth: p.quoteDepth,
          fromList: true,
          hasSubItems: false,
          subLines: [],
        };
      }
      continue;
    }

    if (
      openIssue &&
      !openIssue.fromList &&
      !openIssue.hadBlankLine &&
      p.quoteDepth === openIssue.quoteDepth &&
      p.indent > openIssue.indent
    ) {
      openIssue.text = `${openIssue.text} ${line}`;
      continue;
    }

    flushOpenIssue();
    if (afterHeaderOnly) {
      openIssue = {
        text: line,
        indent: p.indent,
        quoteDepth: p.quoteDepth,
        fromList: false,
        hasSubItems: false,
        subLines: [],
      };
    }
  }

  flushOpenIssue();

  // 多个不同问题共享相同父标题时，附首条尚未出现的实质子项消歧（唯一标题保持原样，避免短标题抢救后二次叠拼）。
  const titleCounts = new Map<string, number>();
  for (const c of collected) {
    titleCounts.set(c.text, (titleCounts.get(c.text) ?? 0) + 1);
  }
  return collected.map((c) => {
    let text = c.text;
    if ((titleCounts.get(c.text) ?? 0) > 1) {
      const distinctSub =
        c.subLines.find((s) => !isBareSubLabel(s) && !c.text.includes(s)) ??
        (c.rescued ? undefined : (c.firstSubItem ?? c.fallbackSubItem));
      if (distinctSub) text = appendSubText(c.text, distinctSub);
    }
    // 父标题与子行合起来满足实锤门槛时，仅附加证据行；路径孤证不改变问题清单展示。
    if (auditIssueHasConcreteEvidence(text)) return text;
    const hasSubPath = c.subLines.some((line) => AUDIT_PATH_LINE_RE.test(line));
    if (!auditIssueHasConcreteEvidence([text, ...c.subLines].join('\n')) && !(hasSubPath && /不会恢复|超时|阻塞/.test(text))) {
      return text;
    }
    const evidenceLines = c.subLines.filter((line) =>
      AUDIT_PATH_LINE_RE.test(line) || AUDIT_TRIGGER_RE.test(line) || AUDIT_OUTCOME_RE.test(line),
    );
    return evidenceLines.length > 0 ? `${text}\n${evidenceLines.join('\n')}` : text;
  });
}

function extractAuditIssuesForText(text: string, flattenNested = false): string[] {
  const extractor = flattenNested ? extractAuditIssuesLegacy : extractAuditIssuesHierarchical;
  let issues = extractor(text, true);
  // 有「必须修复的问题」标题但小节为空/未命中 → 兜底提取全文列表行。
  if (issues.length === 0) issues = extractor(text, false);
  return issues;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function buildReconciledAudit(
  audit: RaceAuditResult,
  issues: string[],
  truncated: boolean,
): RaceAuditResult {
  const { issuesTruncated: _prevTruncated, ...rest } = audit;
  return {
    ...rest,
    issues,
    ...(truncated ? { issuesTruncated: true } : {}),
  };
}

/**
 * 纠偏存量审计结论中被旧解析器「缩进拆条 + 20 条截断」破坏的 `issues` 列表：
 * 仅当 `!audit.passed`、存在 `audit.body` 且现有 `audit.issues` **精确匹配**
 * 旧扁平解析结果（含 20 条硬截断及 `VERDICT` 后尾注截断点候选）而新层级解析产出不同非空列表时才替换，
 * 避免误改单测或人工构造的占位 fixture。
 */
export function reconcileAuditResult(audit: RaceAuditResult): RaceAuditResult {
  if (!audit || typeof audit !== 'object') return audit;
  // 防御畸形落盘的非字符串 body（如数字/对象/数组）：受控清理而非让 `.trim()` 抛 TypeError 拖垮整份 races.json。
  if (audit.body !== undefined && typeof audit.body !== 'string') {
    const { body: _badBody, ...rest } = audit;
    return rest;
  }
  // 多路审计聚合结果保留按角色分节结构与公平截断标记，禁止走单路旧版反向前缀纠偏（否则会 O(N²) 并损坏 issuesTruncated）。
  if (Array.isArray(audit.subAudits) && audit.subAudits.length > 0) {
    return audit;
  }
  if (audit.passed || !Array.isArray(audit.issues) || typeof audit.body !== 'string' || !audit.body.trim()) {
    return audit;
  }
  const body = audit.body.trim();
  const fullExtracted = extractAuditIssuesForText(body, false);
  const fullNext = fullExtracted.slice(0, MAX_AUDIT_ISSUES);
  const fullTruncated = fullExtracted.length > MAX_AUDIT_ISSUES;

  if (fullNext.length > 0 && arraysEqual(audit.issues, fullNext)) {
    if (Boolean(audit.issuesTruncated) !== fullTruncated) {
      return buildReconciledAudit(audit, fullNext, fullTruncated);
    }
    return audit;
  }

  const legacyFull = extractAuditIssuesForText(body, true).slice(0, LEGACY_MAX_AUDIT_ISSUES);
  if (arraysEqual(audit.issues, legacyFull)) {
    if (fullNext.length === 0) return audit;
    return buildReconciledAudit(audit, fullNext, fullTruncated);
  }

  // `parseAuditVerdict` 在 `VERDICT:` 行即停，但持久化 `body` 仅删掉该行而保留其后尾注。
  // 当全文 legacy 因尾注失配时，反向枚举候选停止行；仅在所有命中位置产出唯一一致新结果时才纠偏。
  const bodyLines = body.split('\n');
  if (audit.issues.length > 0 && bodyLines.length > 1 && bodyLines.length <= 500) {
    let matched: { issues: string[]; truncated: boolean } | null = null;
    for (let k = bodyLines.length - 1; k >= 1; k--) {
      const prefix = bodyLines.slice(0, k).join('\n');
      const prefixLegacy = extractAuditIssuesForText(prefix, true).slice(0, LEGACY_MAX_AUDIT_ISSUES);
      if (!arraysEqual(audit.issues, prefixLegacy)) continue;
      const prefixExtracted = extractAuditIssuesForText(prefix, false);
      const prefixNext = prefixExtracted.slice(0, MAX_AUDIT_ISSUES);
      const prefixTruncated = prefixExtracted.length > MAX_AUDIT_ISSUES;
      if (prefixNext.length === 0) continue;
      if (!matched) {
        matched = { issues: prefixNext, truncated: prefixTruncated };
      } else if (!arraysEqual(matched.issues, prefixNext) || matched.truncated !== prefixTruncated) {
        return audit;
      }
    }
    if (matched) {
      if (arraysEqual(audit.issues, matched.issues) && Boolean(audit.issuesTruncated) === matched.truncated) {
        return audit;
      }
      return buildReconciledAudit(audit, matched.issues, matched.truncated);
    }
  }

  return audit;
}

/**
 * 对单场赛马的 `audit` 与 `repairHistory` 做无损纠偏（无变化原引用返回）。
 * 若某在途修复轮次在旧版已向 builder 发过残缺问题清单（`builderStartedFor` 已落位且尚未收笔）
 * 且 `trigger` 发生纠偏，则标 `triggerReconciledPending: true`，供下次 `resume` 改发一次增量补遗提示词。
 */
export function reconcileRaceGroupAudits(group: RaceGroup): { group: RaceGroup; changed: boolean } {
  if (!group || typeof group !== 'object') return { group, changed: false };
  const nextAudit = group.audit ? reconcileAuditResult(group.audit) : undefined;
  const auditChanged = Boolean(group.audit && nextAudit !== group.audit);
  let histChanged = false;
  const nextHistory = Array.isArray(group.repairHistory)
    ? group.repairHistory.map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const nextTrigger = entry.trigger ? reconcileAuditResult(entry.trigger) : entry.trigger;
        const nextOutcome = entry.outcome ? reconcileAuditResult(entry.outcome) : undefined;
        const triggerChanged = Boolean(entry.trigger && nextTrigger !== entry.trigger);
        const outcomeChanged = Boolean(entry.outcome && nextOutcome !== entry.outcome);
        if (!triggerChanged && !outcomeChanged) return entry;
        histChanged = true;
        const needsResumeAddendum =
          triggerChanged &&
          group.stage !== 'done' &&
          !nextOutcome &&
          entry.endedAt === undefined &&
          entry.decision === undefined &&
          Boolean(entry.builderStartedFor);
        return {
          ...entry,
          ...(triggerChanged ? { trigger: nextTrigger } : {}),
          ...(outcomeChanged ? { outcome: nextOutcome } : {}),
          ...(needsResumeAddendum ? { triggerReconciledPending: true } : {}),
        };
      })
    : undefined;
  if (!auditChanged && !histChanged) return { group, changed: false };
  return {
    group: {
      ...group,
      ...(auditChanged ? { audit: nextAudit } : {}),
      ...(histChanged ? { repairHistory: nextHistory } : {}),
    },
    changed: true,
  };
}

function isRaceLikeRecord(item: unknown): item is RaceGroup {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec.stage === 'string' &&
    Boolean(rec.roles && typeof rec.roles === 'object') &&
    ('audit' in rec || 'repairHistory' in rec)
  );
}

/**
 * 持久化 v3 → v4 纯迁移步骤（`src/main/config/schemaVersion.ts` 接入）：
 * 兼容 `{ schemaVersion, races: RaceGroup[] }` 信封与历史裸数组形态；
 * 对非赛马数据文件（`settings.json` / `sessions.json` / `cron-tasks.json`）严格原样返回。
 */
export function migrateRacesAuditIssues(data: unknown): unknown {
  if (Array.isArray(data)) {
    let changed = false;
    const next = data.map((item) => {
      if (!isRaceLikeRecord(item)) return item;
      const r = reconcileRaceGroupAudits(item);
      if (r.changed) changed = true;
      return r.group;
    });
    return changed ? next : data;
  }
  if (!data || typeof data !== 'object') return data;
  const obj = data as Record<string, unknown>;
  if (!Array.isArray(obj.races)) return data;
  let changed = false;
  const nextRaces = obj.races.map((item) => {
    if (!isRaceLikeRecord(item)) return item;
    const r = reconcileRaceGroupAudits(item);
    if (r.changed) changed = true;
    return r.group;
  });
  return changed ? { ...obj, races: nextRaces } : data;
}

/**
 * Parse the auditor's reply into a verdict. Looks for the machine-readable
 * `VERDICT: PASS/FAIL` line; falls back to keyword heuristics.
 * 问题条目只从「必须修复的问题」小节提取（缺失时兜底取全文列表行），
 * 按缩进层级归并子条目而不将子列表拆成独立问题，不再把 markdown 表格/标题当成审计问题。
 *
 * `hasVerdict` = 审计员是否真的交卷（有裁决行，或关键词兜底命中 PASS）。
 * 为 false 时说明它中途收笔（如正文只剩「让我再确认一下」就 end_turn），
 * 此时 passed=false 与 issues=[] 都是**缺省值而非审计结论** —— 调用方据此
 * 走「未交卷重审」而不是把它当成「FAIL 且无可修条目」去空转修复回合
 * （2026-08-19 事故：空条目修复指令烧掉了最后一个修复配额）。
 */
const AUDIT_PATH_LINE_RE = /(?:^|[\s`'"([{<])(?:[A-Za-z]:[\\/]|\/|\.{0,2}[\\/])?[^\s`'"<>()[\]{}]+\.[A-Za-z0-9]+:\d+(?::\d+)?(?:-\d+)?/;
const AUDIT_TRIGGER_RE = /触发|复现|反例|调用链|执行路径|触发路径|使用[^\n]{0,40}时|when\b|repro(?:duce|duction)?\b|trigger(?:ed|ing)?\b|scenario\b/i;
const AUDIT_OUTCOME_RE = /导致|抛(?:出|异常)?|报错|崩溃|绕过|无法|拒绝|失败|异常|错误|返回(?:了)?\s*\S+|throws?\b|fails?\b|errors?\b|crash(?:es)?\b|bypass(?:es|ed)?\b|reject(?:s|ed)?\b|invalid\b|unexpected\b/i;

/** Must-Fix 进入修复回环的最低机械证据：文件/行号与真实触发路径（或反例）缺一不可。 */
export function auditIssueHasConcreteEvidence(issue: string): boolean {
  const pathLine = AUDIT_PATH_LINE_RE.test(issue);
  const trigger = AUDIT_TRIGGER_RE.test(issue) || AUDIT_OUTCOME_RE.test(issue);
  return pathLine && trigger;
}

/** 仅匹配显式 `race-verdict` 围栏（严禁匹配普通 `json` 围栏，防代码引用劫持裁决）。 */
const VERDICT_JSON_FENCE_ALL_RE = /```race-verdict[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;
const ABS_EXTERNAL_PATH_RE = /^(?:\/(?!\/)|~(?:[\\/]|$)|[A-Za-z]:[\\/])/;

export interface ParsedAuditVerdict {
  passed: boolean;
  issues: string[];
  issuesTruncated: boolean;
  body: string;
  hasVerdict: boolean;
  /** 结构化判决块中显式声明已核验的外部目标路径（仅供主进程与快照变更全覆盖校验）。 */
  verifiedExternalPaths?: string[];
  /** 是否命中结构化 JSON 判决块。 */
  structured?: boolean;
}

function findStandaloneVerdictLine(text: string): RegExpExecArray | null {
  let inFence = false;
  let last: RegExpExecArray | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = VERDICT_LINE.exec(line);
    if (m) last = m;
  }
  return last;
}

function stripVerdictFencesAndLines(text: string): string {
  const withoutFences = text.replace(VERDICT_JSON_FENCE_ALL_RE, '');
  const out: string[] = [];
  let inFence = false;
  for (const raw of withoutFences.split(/\r?\n/)) {
    const line = raw.trim();
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      out.push(raw);
      continue;
    }
    if (!inFence && VERDICT_LINE.test(line)) continue;
    out.push(raw);
  }
  return out.join('\n').trim();
}

function sanitizeVerifiedExternalPaths(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const p = item.trim();
    if (!p || p.length > 1024 || !ABS_EXTERNAL_PATH_RE.test(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= 16) break;
  }
  return out.length > 0 ? out : undefined;
}

function tryParseStructuredVerdict(text: string, lineVerdictMatch: RegExpExecArray | null): ParsedAuditVerdict | null {
  VERDICT_JSON_FENCE_ALL_RE.lastIndex = 0;
  let lastRawJson: string | undefined;
  let match: RegExpExecArray | null;
  while ((match = VERDICT_JSON_FENCE_ALL_RE.exec(text)) !== null) {
    lastRawJson = match[1];
  }
  if (!lastRawJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(lastRawJson.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const rawVerdict = typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '';
  if (rawVerdict !== 'PASS' && rawVerdict !== 'FAIL') return null;
  const passed = rawVerdict === 'PASS';
  const strippedBody = stripVerdictFencesAndLines(text);

  // 若同时存在显式 `VERDICT:` 行且两者矛盾，一律判未交卷走重审，绝不静默采信任一方。
  if (lineVerdictMatch) {
    const linePassed = lineVerdictMatch[1]!.toUpperCase() === 'PASS';
    if (linePassed !== passed) {
      return {
        passed: false,
        issues: [],
        issuesTruncated: false,
        body: strippedBody,
        hasVerdict: false,
      };
    }
  }

  const rawIssues = Array.isArray(obj.issues) ? obj.issues : [];
  const issues: string[] = [];
  for (const item of rawIssues) {
    if (typeof item === 'string' && item.trim()) {
      issues.push(item.trim());
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const it = item as Record<string, unknown>;
      const loc = typeof it.location === 'string' ? it.location.trim() : '';
      const summary = typeof it.summary === 'string' ? it.summary.trim() : '';
      const trigger = typeof it.trigger === 'string' ? it.trigger.trim() : '';
      const parts = [loc, summary, trigger ? `触发：${trigger}` : ''].filter(Boolean);
      if (parts.length > 0) issues.push(parts.join('；'));
    }
  }
  const verifiedExternalPaths = sanitizeVerifiedExternalPaths(obj.verifiedExternalPaths);
  const textWithoutFences = text.replace(VERDICT_JSON_FENCE_ALL_RE, '').trim();
  // 结构化 FAIL 缺/空 issues 时回落正文 markdown 必改小节提取（保留 VERDICT 行供截断尾注），防止误停摆。
  const finalIssues = passed
    ? []
    : issues.length > 0
      ? issues
      : extractAuditIssuesForText(textWithoutFences, false);
  const issuesTruncated = !passed && finalIssues.length > MAX_AUDIT_ISSUES;
  return {
    passed,
    issues: finalIssues.slice(0, MAX_AUDIT_ISSUES),
    issuesTruncated,
    body: strippedBody,
    hasVerdict: true,
    structured: true,
    ...(verifiedExternalPaths ? { verifiedExternalPaths } : {}),
  };
}

export function parseAuditVerdict(transcript: string): ParsedAuditVerdict {
  const text = transcript.trim();
  const m = findStandaloneVerdictLine(text);
  const structured = tryParseStructuredVerdict(text, m);
  if (structured) return structured;
  // 移除 keywordPass 兜底：`/审计通过|通过审计|no issues/i` 会把「尚未审计通过」误判成 PASS；
  // 无显式 `VERDICT: PASS/FAIL` 一律视为 `hasVerdict: false` 走重审。
  const passed = m ? m[1]!.toUpperCase() === 'PASS' : false;
  // 展示正文统一剥离 race-verdict 围栏（含解析失败的残片）与 VERDICT 行；
  // 问题提取保留 VERDICT 行边界，避免把 VERDICT 之后的附注误收进问题清单。
  const textWithoutFences = text.replace(VERDICT_JSON_FENCE_ALL_RE, '').trim();
  const body = stripVerdictFencesAndLines(text);
  const extracted = passed ? [] : extractAuditIssuesForText(textWithoutFences, false);
  const issuesTruncated = !passed && extracted.length > MAX_AUDIT_ISSUES;
  return {
    passed,
    issues: extracted.slice(0, MAX_AUDIT_ISSUES),
    issuesTruncated,
    body,
    hasVerdict: Boolean(m),
  };
}

const FENCE_OPEN_CAPTURE_RE = /^\s*(`{3,}|~{3,})/;

function advanceFenceState(
  line: string,
  state: { char: '`' | '~' | null; len: number },
): boolean {
  const m = FENCE_OPEN_CAPTURE_RE.exec(line);
  if (!state.char) {
    if (!m) return false;
    state.char = m[1]![0] as '`' | '~';
    state.len = m[1]!.length;
    return true;
  }
  if (!m) return false;
  if (m[1]![0] === state.char && m[1]!.length >= state.len && line.trim() === m[1]) {
    state.char = null;
    state.len = 0;
    return true;
  }
  return false;
}

/**
 * 裁剪单路审计正文以供修复提示词使用（复用解析器同一套小节词法、缩进与代码围栏状态机）：
 * - 命中一个或多个标准「必须修复的问题」小节且**标题下含非空正文** → 原样保留这些小节（含全部子项、代码围栏与表格）；
 * - 必改小节只有裸标题或未命中标准小节（如结构化 `race-verdict` 或自由正文）→ 剔除「已通过项 / 非阻塞建议 / 总结」等非待修小节；
 * - 异常或裁剪结果为空 → fail-open 返回原文（绝不漏修）。
 */
export function sliceAuditMustFixForRepair(body: string): string {
  const trimmedBody = body.trim();
  if (!trimmedBody) return '';
  try {
    const rawLines = trimmedBody.split('\n');
    const parsedLines = rawLines.map(parseLine);

    const sections: string[] = [];
    const fence = { char: null as '`' | '~' | null, len: 0 };
    let captureHeader: ParsedAuditSectionHeader | null = null;
    let sectionLines: string[] = [];
    let sectionHadIndentedItem = false;
    let openListIndent: number | null = null;
    let openListQuoteDepth = 0;

    const flushSection = (): void => {
      if (sectionLines.length > 0) {
        const joined = sectionLines.join('\n').trimEnd();
        const bodyOnly = sectionLines.slice(1).join('\n').trim();
        if (joined && bodyOnly) sections.push(joined);
      }
      captureHeader = null;
      sectionLines = [];
      sectionHadIndentedItem = false;
      openListIndent = null;
    };

    for (let i = 0; i < parsedLines.length; i++) {
      const raw = rawLines[i]!;
      const p = parsedLines[i]!;
      const line = p.trimmed;

      const wasInFence = fence.char !== null;
      const toggled = advanceFenceState(line, fence);
      if (wasInFence || toggled) {
        if (captureHeader) sectionLines.push(raw);
        continue;
      }
      if (VERDICT_LINE.test(line)) {
        flushSection();
        break;
      }

      const nestedInOpenList =
        captureHeader !== null &&
        openListIndent !== null &&
        ((p.quoteDepth === openListQuoteDepth && p.indent > openListIndent) ||
          (p.quoteDepth > openListQuoteDepth && (p.quoteLevelIndents[openListQuoteDepth] ?? 0) > openListIndent));

      const nestedAtx = nestedInOpenList ? MD_HEADING_CAPTURE.exec(line) : null;
      const nestedAtxBreaksOuter = Boolean(
        nestedAtx && captureHeader?.kind === 'atx' && nestedAtx[1]!.length <= captureHeader.level,
      );
      if (captureHeader && nestedInOpenList && !nestedAtxBreaksOuter) {
        sectionLines.push(raw);
        continue;
      }

      const header = parseAuditSectionHeader(p.unquoted, false);
      if (!captureHeader) {
        if (header && MUST_FIX_SECTION_RE.test(header.title)) {
          captureHeader = header;
          sectionLines = [raw];
          sectionHadIndentedItem = false;
          openListIndent = null;
        }
        continue;
      }

      if (header) {
        const { endsCapture } = doesHeaderEndMustFixCapture(
          captureHeader,
          header,
          parsedLines,
          i,
          p.quoteDepth,
          sectionHadIndentedItem,
        );
        if (endsCapture) {
          flushSection();
          if (MUST_FIX_SECTION_RE.test(header.title)) {
            captureHeader = header;
            sectionLines = [raw];
            sectionHadIndentedItem = false;
            openListIndent = null;
          }
          continue;
        }
      }

      sectionLines.push(raw);
      if (!line) continue;
      if (AUDIT_ISSUE_LIST_LINE.test(line)) {
        if (captureHeader.kind === 'bullet-bold' && p.indent > captureHeader.indent) {
          sectionHadIndentedItem = true;
        }
        openListIndent = p.indent;
        openListQuoteDepth = p.quoteDepth;
      } else if (openListIndent !== null && (p.quoteDepth < openListQuoteDepth || p.indent <= openListIndent)) {
        openListIndent = null;
      }
    }
    flushSection();

    if (sections.length > 0) {
      return sections.join('\n\n');
    }

    // 兜底：无可用标准「必须修复的问题」小节时，剔除非待修小节（保留其余全部正文与结构细节）。
    const kept: string[] = [];
    let skipping: ParsedAuditSectionHeader | null = null;
    const fbFence = { char: null as '`' | '~' | null, len: 0 };
    let fbOpenListIndent: number | null = null;
    let fbOpenListQuoteDepth = 0;

    for (let i = 0; i < parsedLines.length; i++) {
      const raw = rawLines[i]!;
      const p = parsedLines[i]!;
      const line = p.trimmed;

      const wasInFence = fbFence.char !== null;
      const toggled = advanceFenceState(line, fbFence);
      if (wasInFence || toggled) {
        if (!skipping) kept.push(raw);
        continue;
      }
      if (VERDICT_LINE.test(line)) break;

      const fbNestedInList =
        !skipping &&
        fbOpenListIndent !== null &&
        ((p.quoteDepth === fbOpenListQuoteDepth && p.indent > fbOpenListIndent) ||
          (p.quoteDepth > fbOpenListQuoteDepth && (p.quoteLevelIndents[fbOpenListQuoteDepth] ?? 0) > fbOpenListIndent));
      if (fbNestedInList) {
        kept.push(raw);
        continue;
      }

      if (
        skipping &&
        skipping.kind === 'bullet-bold' &&
        line &&
        !parseAuditSectionHeader(p.unquoted, false) &&
        p.indent <= skipping.indent
      ) {
        skipping = null;
      }

      const header = parseAuditSectionHeader(p.unquoted, false);
      if (header) {
        if (NON_ISSUE_SECTION_RE.test(header.title)) {
          skipping = header;
          fbOpenListIndent = null;
          continue;
        }
        if (skipping) {
          const endsSkip =
            skipping.kind === 'atx'
              ? header.kind === 'atx' && header.level <= skipping.level
              : header.kind === 'atx' || header.indent <= skipping.indent;
          if (endsSkip) skipping = null;
        }
      }
      if (skipping) continue;
      kept.push(raw);
      if (!line) continue;
      if (AUDIT_ISSUE_LIST_LINE.test(line)) {
        fbOpenListIndent = p.indent;
        fbOpenListQuoteDepth = p.quoteDepth;
      } else if (fbOpenListIndent !== null && (p.quoteDepth < fbOpenListQuoteDepth || p.indent <= fbOpenListIndent)) {
        fbOpenListIndent = null;
      }
    }

    const fallbackResult = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return fallbackResult || trimmedBody;
  } catch {
    return trimmedBody;
  }
}

export interface RepairAuditBodyResult {
  body?: string;
  /** true = 至少有一路保留了未裁剪完整原文（供修复提示词选用准确表头）。 */
  anyLaneRaw: boolean;
}

/**
 * 为修复提示词构造按槽位裁剪的审计正文（含是否包含未裁剪原文路标记）：
 * - 多路 `subAudits` 逐路处理，跳过通过路、保留 `## label（状态）` 头行；
 * - 某路自身 `issuesTruncated` 或提取异常时仅该路保留完整原文，其余路照常裁剪；
 * - 单路与多路口径统一（含 `fault.message` 与空 `body` 回落 `- issue`）。
 */
export function buildAuditBodyForRepairDetailed(
  audit: Pick<RaceAuditResult, 'body' | 'issuesTruncated' | 'subAudits'>,
  lang: 'zh' | 'en' = 'zh',
): RepairAuditBodyResult {
  try {
    const subs = audit.subAudits;
    if (Array.isArray(subs) && subs.length > 0) {
      if (subs.length === 1) {
        const single = subs[0]!;
        if (single.fault?.message?.trim()) {
          return { body: single.fault.message.trim(), anyLaneRaw: true };
        }
        const raw = single.body?.trim() || audit.body?.trim() || '';
        if (!raw) {
          if (single.issues.length > 0) {
            return { body: single.issues.map((it) => `- ${it}`).join('\n'), anyLaneRaw: false };
          }
          return { anyLaneRaw: false };
        }
        if (single.issuesTruncated || audit.issuesTruncated) return { body: raw, anyLaneRaw: true };
        const sliced = sliceAuditMustFixForRepair(raw);
        return sliced ? { body: sliced, anyLaneRaw: false } : { body: raw, anyLaneRaw: true };
      }
      const sections: string[] = [];
      let anyLaneRaw = false;
      for (let i = 0; i < subs.length; i++) {
        const sub = subs[i]!;
        if (sub.passed && !sub.fault) continue;
        const label = sub.label?.trim() || (lang === 'en' ? `Auditor ${i + 1}` : `审计 ${i + 1}`);
        const statusText = sub.fault
          ? lang === 'en'
            ? 'Fault'
            : '异常'
          : lang === 'en'
            ? 'FAIL'
            : '未通过';
        const rawSubBody = sub.body?.trim() ?? '';
        let content: string;
        if (sub.fault) {
          content = sub.fault.message?.trim() || rawSubBody || statusText;
          anyLaneRaw = true;
        } else if (rawSubBody) {
          if (sub.issuesTruncated) {
            content = rawSubBody;
            anyLaneRaw = true;
          } else {
            const sliced = sliceAuditMustFixForRepair(rawSubBody);
            if (sliced) content = sliced;
            else {
              content = rawSubBody;
              anyLaneRaw = true;
            }
          }
        } else if (sub.issues.length > 0) {
          content = sub.issues.map((it) => `- ${it}`).join('\n');
        } else {
          content = statusText;
        }
        sections.push(`## ${label}（${statusText}）\n\n${content}`);
      }
      if (sections.length > 0) return { body: sections.join('\n\n---\n\n'), anyLaneRaw };
      const fallback = audit.body?.trim();
      return fallback ? { body: fallback, anyLaneRaw: true } : { anyLaneRaw: false };
    }

    const rawBody = audit.body?.trim();
    if (!rawBody) return { anyLaneRaw: false };
    if (audit.issuesTruncated) return { body: rawBody, anyLaneRaw: true };
    const sliced = sliceAuditMustFixForRepair(rawBody);
    return sliced ? { body: sliced, anyLaneRaw: false } : { body: rawBody, anyLaneRaw: true };
  } catch {
    const rawFallback = audit.body?.trim();
    return rawFallback ? { body: rawFallback, anyLaneRaw: true } : { anyLaneRaw: false };
  }
}

export function buildAuditBodyForRepair(
  audit: Pick<RaceAuditResult, 'body' | 'issuesTruncated' | 'subAudits'>,
  lang: 'zh' | 'en' = 'zh',
): string | undefined {
  return buildAuditBodyForRepairDetailed(audit, lang).body;
}
