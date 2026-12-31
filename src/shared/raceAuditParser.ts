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

/** 裁决行正则：冒号接受半角与全角（中文标点习惯的审计员会写 `VERDICT：FAIL`，
 *  只认半角会把它误判成「未交卷」而白烧一次重审）。 */
const VERDICT_LINE = /VERDICT[:：]\s*(PASS|FAIL)/i;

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
    if (VERDICT_LINE.test(line)) break;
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
        const isNonIssue = NON_ISSUE_SECTION_RE.test(header.title);
        const isIssueBullet = isIssueBulletHeader(header, parsedLines, i, p.quoteDepth);
        let endsCapture = isNonIssue;
        if (!endsCapture) {
          if (captureHeader.kind === 'atx') {
            endsCapture = header.kind === 'atx' && header.level <= captureHeader.level;
          } else if (captureHeader.kind === 'bold' || captureHeader.kind === 'plain') {
            endsCapture =
              header.kind === 'atx' ||
              ((header.kind === 'bold' || header.kind === 'plain') && header.indent <= captureHeader.indent);
          } else {
            // captureHeader 为 bullet-bold（如 `- **必须修复的问题**：`）：
            // 若节内条目确实缩进在它之下，回到同级同类型 bullet-bold 视为下一节；
            // 若节内条目本身是零缩进平铺写法（如直接跟 `1. ...` / `- **...**：`），则不因同级问题条目提前终止。
            endsCapture =
              header.kind === 'atx' ||
              ((header.kind === 'bold' || header.kind === 'plain') && header.indent <= captureHeader.indent) ||
              (header.kind === 'bullet-bold' &&
                header.indent <= captureHeader.indent &&
                Boolean(header.numbered) === Boolean(captureHeader.numbered) &&
                (sectionHadIndentedItem || !isIssueBullet));
          }
        }
        if (endsCapture) {
          flushOpenIssue();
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
    if ((titleCounts.get(c.text) ?? 0) > 1) {
      const distinctSub =
        c.subLines.find((s) => !isBareSubLabel(s) && !c.text.includes(s)) ??
        (c.rescued ? undefined : (c.firstSubItem ?? c.fallbackSubItem));
      if (distinctSub) return appendSubText(c.text, distinctSub);
    }
    return c.text;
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
export function parseAuditVerdict(transcript: string): {
  passed: boolean;
  issues: string[];
  issuesTruncated: boolean;
  body: string;
  hasVerdict: boolean;
} {
  const text = transcript.trim();
  const m = VERDICT_LINE.exec(text);
  const keywordPass = /审计通过|通过审计|no issues/i.test(text);
  const passed = m ? m[1]!.toUpperCase() === 'PASS' : keywordPass;
  // Strip the machine-readable VERDICT line from the display body.
  const body = text.replace(/^.*VERDICT[:：]\s*(PASS|FAIL).*$/im, '').trim();
  const extracted = passed ? [] : extractAuditIssuesForText(text, false);
  const issuesTruncated = !passed && extracted.length > MAX_AUDIT_ISSUES;
  return {
    passed,
    issues: extracted.slice(0, MAX_AUDIT_ISSUES),
    issuesTruncated,
    body,
    hasVerdict: !!m || keywordPass,
  };
}
