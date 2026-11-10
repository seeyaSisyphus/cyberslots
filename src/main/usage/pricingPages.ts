/**
 * pricingPages — 五家国内厂商官网定价页的**纯解析层**（`pricing-check` 巡检的 P2 切片）。
 *
 * 权威设计见 `.dev/pricing-check-spec.md` §1.1（实测结构）、§5（解析层）、§7（不变量）：
 *   - 只吃字符串：本文件不 import node 内置 / electron / 文件系统，也不读任何文件；
 *     抓取、重定向与字节上限全部由维护脚本负责（§5.6）。
 *   - 类型只来自 `@shared/pricingCheck`：`ObservedRow` / `VendorId` / `Reason`。
 *   - 整源 all-or-nothing：任何结构/单位/值域异常都抛内部 `ParseFailure`，由
 *     `observeSource` 转成 `{ status: 'stale', reason }`；解析器绝不部分采信、绝不把
 *     异常抛给调用方。
 *
 * 账目式完整性（§5.5，B3）：每个消费表都必须闭合
 *   `数据行数 === 解析行数 + 声明跳过行数`
 * 且发现的「价格形状表」数必须等于消费表数 + 声明忽略表数。`minRows` 只是 sanity
 * floor，不承担完整性判定（用 minRows 判「整表被删」会假 fresh）。
 *
 * 一处必要的补充（I-3 / B3）：账目只能证明「已经看见的行被消费了」，无法证明「本该
 * 看见的行没被删」。因此每个厂商另钉一个**实测数据行下限**（`*_DATA_ROW_FLOOR`），
 * 与 spec §1.1 的 44/6/31… 对齐；删掉整张表 / 删掉一行会落到下限以下 → `structure`
 * stale，而不是用一个更大的 minRows 冒充完整性。
 */
import { cutText } from '@shared/text';
import type { ObservedRow, PricingCheckAccounting, Reason, VendorId } from '@shared/pricingCheck';

/* ------------------------------------------------------------------ 类型 */

export interface ParsedPage {
  rows: ObservedRow[];
  accounting: PricingCheckAccounting;
  warnings: string[];
}

export type ParseFailureReason = Extract<Reason, 'structure' | 'values'>;

export interface VendorSpec {
  id: VendorId;
  url: string;
  kind: 'html' | 'markdown';
  /** 逐跳校验用（精确相等，不做后缀匹配）。 */
  hosts: string[];
  /** 全命中才算「这一页还是它」。 */
  identity: RegExp[];
  /** 价格列单位断言；解析器逐列校验表头/金额单元格。 */
  unit: { required: RegExp };
  /** 本家自有家族；非命中行进 audit 的 resale 桶，解析层照常保留。 */
  owns: RegExp;
  /** sanity floor：**自有**模型去重后的最少数量，不是完整性传感器。 */
  minRows: number;
  parse(text: string): ParsedPage;
}

export type ObserveResult =
  | ({ status: 'fresh' } & ParsedPage)
  | { status: 'stale'; reason: Reason; detail: string };

export interface MdTable {
  header: string[];
  rows: string[][];
  /** 是否位于 `>` 引用块内（智谱 accordion / MiniMax tab 块）。 */
  quoted: boolean;
  /** 表头所在源码行号（1-based）。 */
  line: number;
  /** 最近的 `[tab] …` 标签（MiniMax 标准/优先）。 */
  tab?: string;
}

export interface HeaderColumn {
  index: number;
  /** 归一后的表头文本（去单位、去空白、全角→半角）。 */
  header: string;
  /** 该列表头里的单位串；没有则空串。 */
  unit: string;
}

/* ------------------------------------------------------------------ 基础 */

class ParseFailure extends Error {
  constructor(readonly reason: ParseFailureReason, detail: string) {
    super(detail);
    this.name = 'ParseFailure';
  }
}

function fail(reason: ParseFailureReason, detail: string): never {
  throw new ParseFailure(reason, detail);
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function cell(row: readonly string[], index: number): string {
  const value = row[index];
  if (value === undefined) fail('structure', `missing cell #${index}`);
  return value;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const hit = haystack.indexOf(needle, from);
    if (hit < 0) return count;
    count += 1;
    from = hit + needle.length;
  }
}

/* ------------------------------------------------------------- md 三原语 */

/**
 * 把 markdown 切成表格列表。识别：
 *   - `>` 多级引用前缀（`> | … |` 与 `> > | … |`）；
 *   - 转义竖线 `\|`（不切分）与行内 code 里的竖线；
 *   - `<br>` 原样保留（由 `mdCellText` 处理）；
 *   - fenced code block 内的竖线一律不切分；
 *   - `> [tab] 标准` 上下文（MiniMax 两个 tab 的价格表）。
 */
export function parseMdTables(text: string): MdTable[] {
  const lines = text.split(/\r?\n/);
  const tables: MdTable[] = [];
  let inFence = false;
  let tab: string | undefined;
  let index = 0;
  while (index < lines.length) {
    const current = stripQuote(lines[index] ?? '');
    if (/^\s*(```|~~~)/.test(current.content)) {
      inFence = !inFence;
      index += 1;
      continue;
    }
    if (inFence) {
      index += 1;
      continue;
    }
    const tabMatch = /^\s*\[tab\]\s*(.+?)\s*$/.exec(current.content);
    if (tabMatch) {
      tab = tabMatch[1] ?? '';
      index += 1;
      continue;
    }
    if (!isPipeLine(current.content)) {
      index += 1;
      continue;
    }
    const next = stripQuote(lines[index + 1] ?? '');
    if (!isDelimiterRow(next.content)) {
      index += 1;
      continue;
    }
    const header = splitRow(current.content);
    const rows: string[][] = [];
    let rowIndex = index + 2;
    while (rowIndex < lines.length) {
      const rowLine = stripQuote(lines[rowIndex] ?? '');
      if (!isPipeLine(rowLine.content)) break;
      if (isDelimiterRow(rowLine.content)) break;
      rows.push(splitRow(rowLine.content));
      rowIndex += 1;
    }
    const table: MdTable = {
      header,
      rows,
      quoted: current.quoted,
      line: index + 1,
    };
    if (tab !== undefined) table.tab = tab;
    tables.push(table);
    index = rowIndex;
  }
  return tables;
}

/**
 * 单元格文本归一：`<br>` 组合→空格、剥 `**`/`~~`、反转义 `\*`/`\|`/`\[`/`\]` 等、
 * 全角括号与斜线→半角、折叠空白。调用方若需要删除线原价，必须在调用前自己取。
 */
export function mdCellText(value: string): string {
  let text = value.replace(/<br\s*\/?>/gi, ' ');
  text = text.replace(/\*\*/g, '').replace(/~~/g, '');
  text = text.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
  text = text.replace(/\\([\\|*_[\]-])/g, '$1');
  text = text.replace(/（/g, '(').replace(/）/g, ')').replace(/／/g, '/').replace(/：/g, ':');
  return text.replace(/\s+/g, ' ').trim();
}

const UNIT_PATTERN =
  /(?:元|¥|\$)\s*\/\s*(?:百万|千|1M|1K)\s*(?:tokens?|MTok)(?:\s*\/\s*(?:小时|hour|h))?|(?:百万|千)\s*(?:tokens?|MTok)(?:\s*\/\s*(?:小时|hour|h))?/i;

/**
 * 按归一后的表头谓词找列，同时返回该列单位串（§5.2）。
 * 归一 = `mdCellText` → 去掉单位子串 → 去掉全部空白；谓词只看这个形状，
 * 单位断言由调用方对返回的 `unit` 做（单位缺失/被改成 `元/千` 就会当场红）。
 */
export function columnIndexByHeader(
  header: readonly string[],
  pred: (normalized: string, text: string) => boolean,
): HeaderColumn | null {
  for (let index = 0; index < header.length; index += 1) {
    const text = mdCellText(header[index] ?? '');
    const unitMatch = UNIT_PATTERN.exec(text);
    const unit = unitMatch ? unitMatch[0].trim().replace(/\s+/g, ' ') : '';
    const normalized = (unit ? text.replace(unit, '') : text).replace(/\s+/g, '');
    if (pred(normalized, text)) return { index, header: normalized, unit };
  }
  return null;
}

function stripQuote(line: string): { content: string; quoted: boolean } {
  let content = line;
  let quoted = false;
  for (;;) {
    const match = /^\s*>\s?/.exec(content);
    if (!match) return { content, quoted };
    quoted = true;
    content = content.slice(match[0].length);
  }
}

function isPipeLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let codeFence = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '`') codeFence = !codeFence;
    else if (ch === '|' && !codeFence) return true;
  }
  return false;
}

function isDelimiterRow(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = splitRow(line);
  if (cells.length === 0) return false;
  return cells.every((value) => /^:?-{1,}:?$/.test(value.trim()));
}

function splitRow(line: string): string[] {
  const text = line.trim();
  const cells: string[] = [];
  let buffer = '';
  let inCode = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '\\' && i + 1 < text.length) {
      buffer += ch + (text[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      buffer += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(buffer);
      buffer = '';
      continue;
    }
    buffer += ch;
  }
  cells.push(buffer);
  if (text.startsWith('|')) cells.shift();
  if (text.endsWith('|') && cells.length > 0) cells.pop();
  return cells.map((value) => value.trim());
}

/* ------------------------------------------------------------ 账目/值域 */

interface Ledger {
  dataRows: number;
  consumedRows: number;
  skippedRows: number;
}

interface Draft {
  rows: ObservedRow[];
  warnings: string[];
  ledgers: Ledger[];
  ignoredTables: number;
}

function finish(draft: Draft): ParsedPage {
  let consumedRows = 0;
  let skippedRows = 0;
  for (const ledger of draft.ledgers) {
    if (ledger.dataRows !== ledger.consumedRows + ledger.skippedRows) {
      fail(
        'structure',
        `accounting ${ledger.dataRows} != ${ledger.consumedRows}+${ledger.skippedRows}`,
      );
    }
    consumedRows += ledger.consumedRows;
    skippedRows += ledger.skippedRows;
  }
  return {
    rows: draft.rows,
    accounting: {
      tables: draft.ledgers.length,
      consumedRows,
      skippedRows,
      ignoredTables: draft.ignoredTables,
    },
    warnings: draft.warnings,
  };
}

function requireColumn(
  header: readonly string[],
  pred: (normalized: string, text: string) => boolean,
  label: string,
): HeaderColumn {
  const found = columnIndexByHeader(header, pred);
  if (!found) fail('structure', `${label} column missing`);
  return found;
}

function requireUnit(column: HeaderColumn, required: RegExp, label: string): void {
  if (!required.test(column.unit)) {
    fail('structure', `${label} unit "${column.unit || 'none'}" rejected`);
  }
}

/** 页面数值写法 → number；`免费`/`限时免费` 是真实的 0（§5.4）。 */
function moneyValue(raw: string, label: string): number {
  const text = mdCellText(raw);
  if (text === '免费' || text === '限时免费') return 0;
  if (text === '不支持' || text === '—' || text === '-') fail('values', `${label} not billable`);
  const match = /^(\d+(?:\.\d+)?)\s*元?$/.exec(text);
  if (!match) fail('values', `${label} unparsable "${cutText(text, 40)}"`);
  return round6(Number(match[1]));
}

/** 缓存命中列的「没有缓存计费」写法 → 0；input/output 不接受这个语义。 */
function cacheReadValue(raw: string, label: string): number {
  const text = mdCellText(raw);
  if (text === '不支持' || text === '—' || text === '-' || text === '\\-') return 0;
  return moneyValue(raw, label);
}

function parseCny(raw: string, label: string): number {
  const text = mdCellText(raw);
  if (text === '免费' || text === '限时免费') return 0;
  const match = /^(\d+(?:\.\d+)?)\s*元?$/.exec(text);
  if (!match) fail('values', `${label} unparsable "${cutText(text, 40)}"`);
  return round6(Number(match[1]));
}

/* ------------------------------------------------------------------ Kimi */

/** 从 `data-mint` manifest 里按平衡方括号取块；载荷内无嵌套方括号（§5.3）。 */
function balancedEnd(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '\\') {
      index += 1;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  fail('structure', 'unbalanced brackets');
}

/** 按顶层逗号切分（尊重 `[] {} ()` 与反引号字符串）。 */
function splitTopLevel(text: string, separator = ','): string[] {
  const parts: string[] = [];
  let buffer = '';
  let depth = 0;
  let inBacktick = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index] ?? '';
    if (ch === '\\' && index + 1 < text.length) {
      buffer += ch + (text[index + 1] ?? '');
      index += 1;
      continue;
    }
    if (ch === '`') {
      inBacktick = !inBacktick;
      buffer += ch;
      continue;
    }
    if (!inBacktick) {
      if (ch === '[' || ch === '{' || ch === '(') depth += 1;
      else if (ch === ']' || ch === '}' || ch === ')') depth -= 1;
      else if (ch === separator && depth === 0) {
        parts.push(buffer);
        buffer = '';
        continue;
      }
    }
    buffer += ch;
  }
  if (buffer.trim()) parts.push(buffer);
  return parts;
}

function backtickStrings(text: string): string[] {
  const out: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '`') continue;
    let value = '';
    index += 1;
    while (index < text.length && text[index] !== '`') {
      if (text[index] === '\\' && index + 1 < text.length) {
        value += text[index + 1];
        index += 2;
      } else {
        value += text[index];
        index += 1;
      }
    }
    out.push(value);
  }
  return out;
}

function lastBacktick(text: string): string {
  const values = backtickStrings(text);
  const last = values[values.length - 1];
  if (last === undefined) fail('structure', 'cell without backtick payload');
  return last.trim();
}

function kimiColumnTitle(column: string): string {
  const titleAt = column.indexOf('title:');
  if (titleAt < 0) fail('structure', 'column without title');
  const rest = column.slice(titleAt + 'title:'.length).trimStart();
  if (rest.startsWith('`')) {
    const value = backtickStrings(rest)[0];
    if (value !== undefined) return value.trim();
  }
  const childrenAt = rest.indexOf('children:`');
  if (childrenAt >= 0) {
    const value = backtickStrings(rest.slice(childrenAt + 'children:'.length))[0];
    if (value !== undefined) return value.trim();
  }
  fail('structure', 'column title unreadable');
}

const KIMI_AMOUNT = /^¥(\d+(?:\.\d+)?) \/ MTok$/;

export function parseKimi(text: string): ParsedPage {
  const manifestAt = text.indexOf('<template data-mint="manifest">');
  if (manifestAt < 0) fail('structure', 'manifest template missing');
  const payload = text.slice(manifestAt);
  const columnBlocks = countOccurrences(payload, 'columns:[');
  const rowBlocks = countOccurrences(payload, 'rows:[[');
  // 实测两两成对；缺一对就是整张表被删 → structure（不是 minRows 能看见的）。
  if (columnBlocks < 2 || rowBlocks < 2 || columnBlocks !== rowBlocks) {
    fail('structure', `manifest tables ${columnBlocks}/${rowBlocks}`);
  }
  const draft: Draft = { rows: [], warnings: [], ledgers: [], ignoredTables: 0 };
  let cursor = 0;
  while (cursor < payload.length) {
    const columnAt = payload.indexOf('columns:[', cursor);
    if (columnAt < 0) break;
    const columnOpen = payload.indexOf('[', columnAt);
    const columnEnd = balancedEnd(payload, columnOpen);
    const rowAt = payload.indexOf('rows:[[', columnEnd);
    if (rowAt < 0) fail('structure', 'columns without rows');
    const rowOpen = payload.indexOf('[', rowAt);
    const rowEnd = balancedEnd(payload, rowOpen);
    const header = splitTopLevel(payload.slice(columnOpen + 1, columnEnd)).map(kimiColumnTitle);
    const rowTexts = splitTopLevel(payload.slice(rowOpen + 1, rowEnd));
    if (rowTexts.length === 0) fail('structure', 'kimi table without rows');

    const columns = header.map((title) => mdCellText(title).replace(/\s+/g, ''));
    const modelColumn = columns.findIndex((title) => title === '模型');
    const inputColumn = columns.findIndex((title) => title === '输入');
    const outputColumn = columns.findIndex((title) => title === '输出');
    const cacheColumn = columns.findIndex((title) => title.includes('缓存命中'));
    const write5mColumn = columns.findIndex((title) => title.includes('缓存写入') && title.includes('5min'));
    const write1hColumn = columns.findIndex((title) => title.includes('缓存写入') && title.includes('1h'));
    if (modelColumn < 0 || inputColumn < 0 || outputColumn < 0 || cacheColumn < 0) {
      fail('structure', 'kimi required column missing');
    }
    const mapped = new Set([modelColumn, inputColumn, outputColumn, cacheColumn]);
    if (write5mColumn >= 0) mapped.add(write5mColumn);
    if (write1hColumn >= 0) mapped.add(write1hColumn);
    if (mapped.size !== columns.length) fail('structure', 'kimi unmapped column');

    for (const rowText of rowTexts) {
      const inner = rowText.trim().replace(/^\[/, '').replace(/\]$/, '');
      const cells = splitTopLevel(inner);
      if (cells.length !== columns.length) {
        fail('structure', `kimi row cells ${cells.length} != ${columns.length}`);
      }
      const amounts = new Map<number, number>();
      for (const column of [inputColumn, outputColumn, cacheColumn]) {
        const raw = lastBacktick(cell(cells, column));
        const match = KIMI_AMOUNT.exec(raw);
        if (!match) fail('structure', `kimi unit rejected "${cutText(raw, 40)}"`);
        amounts.set(column, round6(Number(match[1])));
      }
      const pageName = lastBacktick(cell(cells, modelColumn));
      if (!pageName) fail('structure', 'kimi empty model');
      const extras: Record<string, string> = {};
      if (write5mColumn >= 0) extras.cacheWrite5min = lastBacktick(cell(cells, write5mColumn));
      if (write1hColumn >= 0) extras.cacheWrite1h = lastBacktick(cell(cells, write1hColumn));
      const input = amounts.get(inputColumn);
      const output = amounts.get(outputColumn);
      const cacheRead = amounts.get(cacheColumn);
      if (input === undefined || output === undefined || cacheRead === undefined) {
        fail('structure', 'kimi amount missing');
      }
      draft.rows.push({
        model: pageName.toLowerCase(),
        pageName,
        currency: 'cny',
        input,
        output,
        cacheRead,
        unit: 'cny-per-mtok',
        ...(Object.keys(extras).length > 0 ? { extras } : {}),
      });
    }
    draft.ledgers.push({ dataRows: rowTexts.length, consumedRows: rowTexts.length, skippedRows: 0 });
    cursor = rowEnd + 1;
  }
  if (draft.rows.length < 6) fail('structure', `kimi rows ${draft.rows.length} < 6`);
  return finish(draft);
}

/* -------------------------------------------------------------- DeepSeek */

interface DeepseekPrices {
  input?: number;
  output?: number;
  cacheRead?: number;
}

export function parseDeepSeek(text: string): ParsedPage {
  const tables = parseMdTables(text);
  const draft: Draft = { rows: [], warnings: [], ledgers: [], ignoredTables: 0 };
  let priceRows = 0;
  for (const table of tables) {
    const rows = table.rows.filter((row) => /^价格\(\d+\)$/.test(mdCellText(cell(row, 0))));
    if (rows.length === 0) {
      draft.ignoredTables += 1;
      continue;
    }
    if (rows.length < 6) fail('structure', `deepseek price rows ${rows.length} < 6`);
    const modelCount = rows[0]!.length - 3;
    if (modelCount < 1) fail('structure', 'deepseek model count');
    const modelNames = table.header.slice(-modelCount).map((name) => {
      const pageName = mdCellText(name);
      return { pageName, model: pageName.replace(/\(\d+\)$/, '').toLowerCase() };
    });
    if (modelNames.length !== modelCount) fail('structure', 'deepseek header/models mismatch');
    const prices = modelNames.map(() => ({ base: {} as DeepseekPrices, offpeak: {} as DeepseekPrices }));
    for (const row of rows) {
      const metric = mdCellText(cell(row, 1)).replace(/\s+/g, '');
      if (!metric.includes('百万tokens')) fail('structure', `deepseek unit "${cutText(metric, 40)}"`);
      const periodText = mdCellText(cell(row, 2));
      const period = periodText.includes('空闲') ? 'offpeak' : periodText.includes('高峰') ? 'base' : null;
      if (!period) fail('structure', `deepseek period "${periodText}"`);
      const field = metric.includes('缓存未命中')
        ? 'input'
        : metric.includes('缓存命中')
          ? 'cacheRead'
          : metric.includes('输出')
            ? 'output'
            : null;
      if (!field) fail('structure', `deepseek metric "${cutText(metric, 40)}"`);
      for (let index = 0; index < modelCount; index += 1) {
        const value = parseCny(cell(row, 3 + index), `deepseek ${field}`);
        const slot = period === 'base' ? prices[index]!.base : prices[index]!.offpeak;
        if (slot[field] !== undefined) fail('structure', `deepseek duplicate ${period}/${field}`);
        slot[field] = value;
      }
    }
    for (let index = 0; index < modelCount; index += 1) {
      const { pageName, model } = modelNames[index]!;
      const base = prices[index]!.base;
      const offpeak = prices[index]!.offpeak;
      if (base.input === undefined || base.output === undefined || base.cacheRead === undefined) {
        fail('structure', `deepseek base incomplete ${model}`);
      }
      if (offpeak.input === undefined || offpeak.output === undefined || offpeak.cacheRead === undefined) {
        fail('structure', `deepseek offpeak incomplete ${model}`);
      }
      draft.rows.push({
        model,
        pageName,
        currency: 'cny',
        input: base.input,
        output: base.output,
        cacheRead: base.cacheRead,
        period: 'base',
        unit: 'cny-per-mtok',
      });
      draft.rows.push({
        model,
        pageName,
        currency: 'cny',
        input: offpeak.input,
        output: offpeak.output,
        cacheRead: offpeak.cacheRead,
        period: 'offpeak',
        unit: 'cny-per-mtok',
      });
      for (const field of ['input', 'output', 'cacheRead'] as const) {
        if (Math.abs(base[field]! - offpeak[field]! * 2) > 1e-6) {
          if (!draft.warnings.includes('idle-not-half-peak')) draft.warnings.push('idle-not-half-peak');
        }
      }
    }
    priceRows += rows.length;
    draft.ledgers.push({
      dataRows: table.rows.length,
      consumedRows: rows.length,
      skippedRows: table.rows.length - rows.length,
    });
  }
  if (draft.ledgers.length === 0) fail('structure', 'deepseek price table missing');
  if (priceRows < 6) fail('structure', `deepseek rows ${priceRows} < 6`);
  draft.warnings.push('offpeak-window-not-audited');
  return finish(draft);
}

/* --------------------------------------------------------------- MiniMax */

interface MiniMaxPrice {
  model: string;
  pageName: string;
  inputMax?: number | null;
  values: [number, number, number];
}

function miniMaxValue(raw: string, label: string): number {
  // 先剥删除线原价（§5.3），剩下的最后一项才是现价。
  const withoutStrike = raw.replace(/~~[^~]*~~/g, '');
  const text = mdCellText(withoutStrike);
  const match = /(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!match) fail('values', `${label} unparsable "${cutText(text, 40)}"`);
  return round6(Number(match[1]));
}

function miniMaxInputMax(modelText: string): number | null | undefined {
  if (/≤\s*512k/i.test(modelText)) return 512_000;
  if (/>\s*512k/i.test(modelText)) return null;
  return undefined;
}

export function parseMiniMax(text: string): ParsedPage {
  const tables = parseMdTables(text);
  const draft: Draft = { rows: [], warnings: [], ledgers: [], ignoredTables: 0 };
  const standard: MiniMaxPrice[] = [];
  const priority: MiniMaxPrice[] = [];
  let priceTables = 0;
  for (const table of tables) {
    const inputColumn = columnIndexByHeader(table.header, (norm) => norm.startsWith('输入价格'));
    const outputColumn = columnIndexByHeader(table.header, (norm) => norm.startsWith('输出价格'));
    const cacheColumn = columnIndexByHeader(table.header, (norm) => norm.startsWith('缓存读取'));
    if (!inputColumn || !outputColumn || !cacheColumn) {
      draft.ignoredTables += 1;
      continue;
    }
    priceTables += 1;
    requireUnit(inputColumn, /元\/百万\s*tokens?/i, 'minimax input');
    requireUnit(outputColumn, /元\/百万\s*tokens?/i, 'minimax output');
    requireUnit(cacheColumn, /元\/百万\s*tokens?/i, 'minimax cache');
    const modelColumn = requireColumn(table.header, (norm) => norm.includes('模型'), 'minimax model');
    const isPriority = (table.tab ?? '').includes('优先');
    let consumed = 0;
    for (const row of table.rows) {
      const modelText = mdCellText(cell(row, modelColumn.index));
      const firstToken = modelText.split(/\s+/)[0];
      if (!firstToken) fail('structure', 'minimax empty model');
      const entry: MiniMaxPrice = {
        model: firstToken.toLowerCase(),
        pageName: firstToken,
        values: [
          miniMaxValue(cell(row, inputColumn.index), 'minimax input'),
          miniMaxValue(cell(row, outputColumn.index), 'minimax output'),
          miniMaxValue(cell(row, cacheColumn.index), 'minimax cache'),
        ],
      };
      const inputMax = miniMaxInputMax(modelText);
      if (inputMax !== undefined) entry.inputMax = inputMax;
      if (isPriority) {
        priority.push(entry);
      } else {
        standard.push(entry);
        const [input, output, cacheRead] = entry.values;
        draft.rows.push({
          model: entry.model,
          pageName: entry.pageName,
          currency: 'cny',
          input,
          output,
          cacheRead,
          ...(entry.inputMax !== undefined ? { inputMax: entry.inputMax } : {}),
          unit: 'cny-per-mtok',
        });
        consumed += 1;
      }
    }
    draft.ledgers.push({
      dataRows: table.rows.length,
      consumedRows: consumed,
      skippedRows: table.rows.length - consumed,
    });
  }
  if (priceTables < 3) fail('structure', `minimax price tables ${priceTables} < 3`);
  for (const premium of priority) {
    const base = standard.find((entry) => entry.inputMax === premium.inputMax);
    if (!base) continue;
    for (let field = 0; field < 3; field += 1) {
      if (Math.abs(premium.values[field]! - base.values[field]! * 1.5) > 1e-6) {
        if (!draft.warnings.includes('priority-not-1.5x')) draft.warnings.push('priority-not-1.5x');
      }
    }
  }
  return finish(draft);
}

/* ----------------------------------------------------------------- 智谱 */

interface ZhipuTier {
  inputMax?: number | null;
  outputMax?: number | null;
}

function kToken(value: string, unit: string | undefined): number {
  const scale = unit === 'M' ? 1_000_000 : 1000;
  return Math.round(Number(value) * scale);
}

function zhipuTier(raw: string): ZhipuTier {
  const text = mdCellText(raw).replace(/\s+/g, '');
  const tier: ZhipuTier = {};
  const input = /输入(?:长度)?(?:\[([\d.]+)([KM]?),([\d.]+)([KM]?)\)|≥([\d.]+)([KM]?))/.exec(text);
  if (input) {
    if (input[5] !== undefined) tier.inputMax = null;
    else tier.inputMax = kToken(input[3] ?? '0', input[4]);
  }
  const output = /输出(?:\[([\d.]+)([KM]?),([\d.]+)([KM]?)\)|≥([\d.]+)([KM]?))/.exec(text);
  if (output) {
    if (output[5] !== undefined) tier.outputMax = null;
    else tier.outputMax = kToken(output[3] ?? '0', output[4]);
  }
  return tier;
}

export function parseZhipu(text: string): ParsedPage {
  const tables = parseMdTables(text);
  const draft: Draft = { rows: [], warnings: [], ledgers: [], ignoredTables: 0 };
  let priceTables = 0;
  let dataRows = 0;
  for (const table of tables) {
    const inputColumn = columnIndexByHeader(table.header, (norm) => norm.includes('输入单价'));
    const outputColumn = columnIndexByHeader(table.header, (norm) => norm.includes('输出单价'));
    if (!inputColumn || !outputColumn) {
      draft.ignoredTables += 1;
      continue;
    }
    priceTables += 1;
    requireUnit(inputColumn, /元\/百万\s*Tokens?/i, 'zhipu input');
    requireUnit(outputColumn, /元\/百万\s*Tokens?/i, 'zhipu output');
    const modelColumn = requireColumn(table.header, (norm) => norm.includes('模型名称'), 'zhipu model');
    const contextColumn = requireColumn(table.header, (norm) => norm.startsWith('上下文'), 'zhipu context');
    const cacheColumn = columnIndexByHeader(table.header, (norm) => norm.includes('缓存命中'));
    const storageColumn = columnIndexByHeader(table.header, (norm) => norm.includes('缓存存储'));
    for (const row of table.rows) {
      const pageName = mdCellText(cell(row, modelColumn.index));
      if (!pageName) fail('structure', 'zhipu empty model');
      const tier = zhipuTier(cell(row, contextColumn.index));
      const input = moneyValue(cell(row, inputColumn.index), `zhipu ${pageName} input`);
      const output = moneyValue(cell(row, outputColumn.index), `zhipu ${pageName} output`);
      const cacheRead = cacheColumn
        ? cacheReadValue(cell(row, cacheColumn.index), `zhipu ${pageName} cache`)
        : 0;
      const extras: Record<string, string> = {};
      if (storageColumn) {
        const storage = mdCellText(cell(row, storageColumn.index));
        if (storage) extras.cacheStorage = storage;
      }
      draft.rows.push({
        model: pageName.toLowerCase(),
        pageName,
        currency: 'cny',
        input,
        output,
        cacheRead,
        ...(tier.inputMax !== undefined ? { inputMax: tier.inputMax } : {}),
        ...(tier.outputMax !== undefined ? { outputMax: tier.outputMax } : {}),
        unit: 'cny-per-mtok',
        ...(Object.keys(extras).length > 0 ? { extras } : {}),
      });
    }
    dataRows += table.rows.length;
    draft.ledgers.push({
      dataRows: table.rows.length,
      consumedRows: table.rows.length,
      skippedRows: 0,
    });
  }
  // 实测 5 张价格表 / 44 行（§1.1）；删一张折叠表后 25 行仍 > minRows=20。
  if (priceTables < 5) fail('structure', `zhipu price tables ${priceTables} < 5`);
  if (dataRows < 44) fail('structure', `zhipu rows ${dataRows} < 44`);
  return finish(draft);
}

/* ----------------------------------------------------------------- 火山 */

function volcSlot(raw: string, label: string): number {
  const text = mdCellText(raw);
  if (text === '-' || text === '—' || text === '不支持') fail('values', `${label} not billable`);
  return parseCny(raw, label);
}

function volcInputMax(condition: string): number | null | undefined {
  const text = mdCellText(condition);
  if (!text || text === '-' || text === '—') return undefined;
  const numbers = text.match(/\d+(?:\.\d+)?/g);
  if (!numbers || numbers.length < 2) return undefined;
  return Math.round(Number(numbers[numbers.length - 1]) * 1000);
}

export function parseVolc(text: string): ParsedPage {
  const heading = '## 在线推理（常规）';
  const start = text.indexOf(heading);
  if (start < 0) fail('structure', 'volc section missing');
  const rest = text.slice(start + heading.length);
  const nextHeading = /^## /m.exec(rest);
  const section = nextHeading && nextHeading.index !== undefined
    ? rest.slice(0, nextHeading.index)
    : rest;
  const tables = parseMdTables(section);
  const priceTables = tables.filter((table) => {
    const model = columnIndexByHeader(table.header, (norm) => norm.startsWith('模型名称'));
    const condition = columnIndexByHeader(table.header, (norm) => norm.startsWith('条件'));
    return Boolean(model && condition);
  });
  if (priceTables.length === 0) fail('structure', 'volc price table missing');
  const draft: Draft = { rows: [], warnings: [], ledgers: [], ignoredTables: 0 };
  let dataRows = 0;
  for (const table of tables) {
    const modelColumn = columnIndexByHeader(table.header, (norm) => norm.startsWith('模型名称'));
    const conditionColumn = columnIndexByHeader(table.header, (norm) => norm.startsWith('条件'));
    if (!modelColumn || !conditionColumn) {
      draft.ignoredTables += 1;
      continue;
    }
    requireUnit(conditionColumn, /千\s*token/i, 'volc condition');
    const inputColumn = requireColumn(
      table.header,
      (norm) => norm.startsWith('输入') && !norm.includes('(音频)'),
      'volc input',
    );
    const outputColumn = requireColumn(table.header, (norm) => norm === '输出', 'volc output');
    const cacheColumn = requireColumn(
      table.header,
      (norm) => norm.includes('缓存命中') && !norm.includes('(音频)'),
      'volc cache',
    );
    const audioInputColumn = columnIndexByHeader(
      table.header,
      (norm) => norm.startsWith('输入') && norm.includes('(音频)'),
    );
    const storageColumn = columnIndexByHeader(table.header, (norm) => norm.includes('缓存存储'));
    const audioCacheColumn = columnIndexByHeader(
      table.header,
      (norm) => norm.includes('缓存命中') && norm.includes('(音频)'),
    );
    for (const column of [inputColumn, outputColumn, cacheColumn]) {
      requireUnit(column, /元\/百万\s*token/i, `volc ${column.header}`);
    }
    let previousModel = '';
    const explicitPeriods = new Map<string, Set<'base' | 'offpeak'>>();
    let consumed = 0;
    let skipped = 0;
    for (const row of table.rows) {
      const modelText = mdCellText(cell(row, modelColumn.index));
      if (/调整前价格|起不适用/.test(modelText)) {
        skipped += 1;
        continue;
      }
      const pageName = modelText || previousModel;
      if (!pageName) fail('structure', 'volc continuation before first model');
      previousModel = pageName;
      const condition = mdCellText(cell(row, conditionColumn.index));
      const explicit = condition.includes('空闲') || condition.includes('高峰');
      const period = condition.includes('空闲') ? 'offpeak' : 'base';
      if (explicit) {
        const key = pageName.toLowerCase();
        const seen = explicitPeriods.get(key) ?? new Set<'base' | 'offpeak'>();
        seen.add(period);
        explicitPeriods.set(key, seen);
      }
      const input = volcSlot(cell(row, inputColumn.index), `volc ${pageName} input`);
      const output = volcSlot(cell(row, outputColumn.index), `volc ${pageName} output`);
      const cacheRead = cacheReadValue(cell(row, cacheColumn.index), `volc ${pageName} cache`);
      const extras: Record<string, string> = {};
      if (audioInputColumn) extras.audioInput = mdCellText(cell(row, audioInputColumn.index));
      if (storageColumn) extras.cacheStorage = mdCellText(cell(row, storageColumn.index));
      if (audioCacheColumn) extras.audioCacheHit = mdCellText(cell(row, audioCacheColumn.index));
      const inputMax = volcInputMax(condition);
      draft.rows.push({
        model: pageName.toLowerCase(),
        pageName,
        currency: 'cny',
        input,
        output,
        cacheRead,
        ...(inputMax !== undefined ? { inputMax } : {}),
        period,
        unit: 'cny-per-mtok',
        ...(Object.keys(extras).length > 0 ? { extras } : {}),
      });
      consumed += 1;
    }
    for (const [model, periods] of explicitPeriods) {
      if (!periods.has('base') || !periods.has('offpeak')) {
        fail('structure', `volc ${model} peak/offpeak pair missing`);
      }
    }
    dataRows += table.rows.length;
    draft.ledgers.push({ dataRows: table.rows.length, consumedRows: consumed, skippedRows: skipped });
  }
  // 实测 31 行（19 豆包 + 10 resale + 2 调整前跳过）；续行被整体删掉会低于 31。
  if (dataRows < 31) fail('structure', `volc rows ${dataRows} < 31`);
  draft.warnings.push('offpeak-window-not-audited');
  return finish(draft);
}

/* ------------------------------------------------------------ 规格与入口 */

export const VENDOR_SPECS: readonly VendorSpec[] = [
  {
    id: 'kimi',
    url: 'https://platform.kimi.com/docs/pricing/chat',
    kind: 'html',
    hosts: ['platform.kimi.com'],
    identity: [/模型推理价格说明/, /data-mint="manifest"/, /columns:\[/, /rows:\[\[/],
    unit: { required: /¥[\d.]+ \/ MTok/ },
    owns: /^(kimi-|k3-)/,
    minRows: 3,
    parse: parseKimi,
  },
  {
    id: 'deepseek',
    url: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md',
    kind: 'markdown',
    hosts: ['api-docs.deepseek.com'],
    identity: [/^# 模型 & 价格/m, /百万 tokens/, /价格\(\d\)/],
    unit: { required: /百万tokens/ },
    owns: /^deepseek-/,
    minRows: 2,
    parse: parseDeepSeek,
  },
  {
    id: 'minimax',
    url: 'https://platform.minimaxi.com/docs/pricing/overview.md',
    kind: 'markdown',
    hosts: ['platform.minimaxi.com', 'platform.minimax.cn'],
    identity: [/^# 定价概览/m, /^## 语言模型/m],
    unit: { required: /元\/百万\s*tokens/i },
    owns: /^minimax-/i,
    minRows: 2,
    parse: parseMiniMax,
  },
  {
    id: 'zhipu',
    url: 'https://docs.bigmodel.cn/cn/guide/start/pricing.md',
    kind: 'markdown',
    hosts: ['docs.bigmodel.cn'],
    identity: [/^# API 定价/m, /输入单价（元\/百万 Tokens）/, /输出单价（元\/百万 Tokens）/],
    unit: { required: /元\/百万\s*Tokens/i },
    owns: /^glm-/i,
    minRows: 20,
    parse: parseZhipu,
  },
  {
    id: 'volc',
    url: 'https://docs.volcengine.com/docs/zh/ark/model-pricing.md',
    kind: 'markdown',
    hosts: ['docs.volcengine.com', 'www.volcengine.com'],
    identity: [/^## 在线推理（常规）/m, /模型名称/, /输入\(非音频\)/, /输出/],
    unit: { required: /元\/百万\s*token/i },
    owns: /^doubao/i,
    minRows: 10,
    parse: parseVolc,
  },
] as const;

/**
 * 身份断言 + 解析 + floor 校验的唯一入口。整源 all-or-nothing：
 * 任何失败都返回 `{ status:'stale', reason, detail }`，绝不抛异常。
 */
export function observeSource(spec: VendorSpec, text: string): ObserveResult {
  if (typeof text !== 'string' || text.length === 0) {
    return { status: 'stale', reason: 'identity', detail: 'empty body' };
  }
  for (const identity of spec.identity) {
    identity.lastIndex = 0;
    if (!identity.test(text)) {
      return { status: 'stale', reason: 'identity', detail: `identity ${identity.source} missing` };
    }
  }
  try {
    const parsed = spec.parse(text);
    for (const row of parsed.rows) {
      for (const [field, value] of [
        ['input', row.input],
        ['output', row.output],
        ['cacheRead', row.cacheRead],
      ] as const) {
        if (!Number.isFinite(value) || value < 0) {
          return { status: 'stale', reason: 'values', detail: `${row.model} ${field} invalid` };
        }
      }
      if (row.unit !== 'cny-per-mtok') {
        return { status: 'stale', reason: 'structure', detail: `${row.model} unit ${row.unit}` };
      }
    }
    const owned = new Set(parsed.rows.filter((row) => spec.owns.test(row.model)).map((row) => row.model));
    if (owned.size < spec.minRows) {
      return { status: 'stale', reason: 'structure', detail: `owned models ${owned.size} < ${spec.minRows}` };
    }
    return { status: 'fresh', ...parsed };
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'parser failure';
    const reason: Reason = error instanceof ParseFailure ? error.reason : 'structure';
    return { status: 'stale', reason, detail: cutText(detail, 160) };
  }
}
