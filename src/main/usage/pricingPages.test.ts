import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { ObservedRow, PricingCheckAccounting } from '@shared/pricingCheck';

import {
  VENDOR_SPECS,
  columnIndexByHeader,
  mdCellText,
  observeSource,
  parseMdTables,
} from './pricingPages';

const FIXTURES = resolve(process.cwd(), 'test/fixtures/pricing');

function read(name: string): string {
  return readFileSync(resolve(FIXTURES, name), 'utf8');
}

interface ExpectedVendor {
  status: 'fresh';
  rowCount: number;
  accounting: PricingCheckAccounting;
  warnings: string[];
  rows: ObservedRow[];
}

interface ExpectedFile {
  vendors: Record<string, ExpectedVendor>;
  mutations: Record<string, { status: 'stale'; reason: string }>;
}

const expected = JSON.parse(read('expected.json')) as ExpectedFile;

function fixtureName(id: string): string {
  return id === 'kimi' ? 'kimi.html' : `${id}.md`;
}

function specOf(id: string) {
  const spec = VENDOR_SPECS.find((entry) => entry.id === id);
  if (!spec) throw new Error(`missing spec ${id}`);
  return spec;
}

function expectFresh(id: string, text = read(fixtureName(id))) {
  const result = observeSource(specOf(id), text);
  if (result.status !== 'fresh') {
    throw new Error(`${id} unexpectedly stale: ${result.reason} ${result.detail}`);
  }
  return result;
}

function rowOf(rows: readonly ObservedRow[], model: string, pred: (row: ObservedRow) => boolean = () => true): ObservedRow {
  const row = rows.find((entry) => entry.model === model && pred(entry));
  if (!row) throw new Error(`missing row ${model}`);
  return row;
}

function priceRowCount(text: string): number {
  let count = 0;
  for (const table of parseMdTables(text)) {
    const input = columnIndexByHeader(table.header, (norm) => norm.includes('输入单价'));
    const output = columnIndexByHeader(table.header, (norm) => norm.includes('输出单价'));
    if (input && output) count += table.rows.length;
  }
  return count;
}

/* ------------------------------------------------------------ 五家正例 */

describe('pricingPages fixtures — 五家实测页', () => {
  it('Kimi：manifest 两张表 / 6 行 / 三值与 extras 对齐', () => {
    const result = expectFresh('kimi');
    expect(result.rows).toEqual(expected.vendors.kimi!.rows);
    expect(result.rows).toHaveLength(6);
    expect(result.accounting).toEqual({ tables: 2, consumedRows: 6, skippedRows: 0, ignoredTables: 0 });
    expect(result.warnings).toEqual([]);

    const pro = rowOf(result.rows, 'kimi-k3.1-pro');
    expect([pro.input, pro.output, pro.cacheRead]).toEqual([13, 68, 1.3]);
    expect(pro.extras).toEqual({ cacheWrite5min: '¥13.00 / MTok', cacheWrite1h: '¥26.00 / MTok' });
    const code = rowOf(result.rows, 'kimi-k2.7-code');
    expect([code.input, code.output, code.cacheRead]).toEqual([6.5, 27, 1.3]);
    const k26 = rowOf(result.rows, 'kimi-k2.6');
    expect([k26.input, k26.output, k26.cacheRead]).toEqual([6.5, 27, 1.1]);
  });

  it('DeepSeek：转置表拆峰谷 / 2 模型 4 行', () => {
    const result = expectFresh('deepseek');
    expect(result.rows).toEqual(expected.vendors.deepseek!.rows);
    expect(result.rows).toHaveLength(4);
    expect(result.accounting).toEqual({ tables: 1, consumedRows: 6, skippedRows: 14, ignoredTables: 1 });
    expect(result.warnings).toEqual(['offpeak-window-not-audited']);

    const proBase = rowOf(result.rows, 'deepseek-v4-pro', (row) => row.period === 'base');
    expect([proBase.input, proBase.output, proBase.cacheRead]).toEqual([9, 27, 0.3]);
    const proIdle = rowOf(result.rows, 'deepseek-v4-pro', (row) => row.period === 'offpeak');
    expect([proIdle.input, proIdle.output, proIdle.cacheRead]).toEqual([4.5, 13.5, 0.15]);
    const flashBase = rowOf(result.rows, 'deepseek-flash', (row) => row.period === 'base');
    expect([flashBase.input, flashBase.output, flashBase.cacheRead]).toEqual([2, 8, 0.04]);
  });

  it('MiniMax：基础表 + 标准 tab / 优先 tab 声明跳过', () => {
    const result = expectFresh('minimax');
    expect(result.rows).toEqual(expected.vendors.minimax!.rows);
    expect(result.rows).toHaveLength(3);
    expect(result.accounting).toEqual({ tables: 3, consumedRows: 3, skippedRows: 2, ignoredTables: 16 });
    expect(result.warnings).toEqual([]);

    const flash = rowOf(result.rows, 'minimax-m3.1-flash');
    expect([flash.input, flash.output, flash.cacheRead]).toEqual([1, 4, 0.1]);
    const small = rowOf(result.rows, 'minimax-m3', (row) => row.inputMax === 512_000);
    expect([small.input, small.output, small.cacheRead]).toEqual([2.1, 8.4, 0.42]);
    const large = rowOf(result.rows, 'minimax-m3', (row) => row.inputMax === null);
    expect([large.input, large.output, large.cacheRead]).toEqual([4.2, 16.8, 0.84]);
  });

  it('智谱：5 张表 44 行 / 免费=0 / 输出分档', () => {
    const result = expectFresh('zhipu');
    expect(result.rows).toEqual(expected.vendors.zhipu!.rows);
    expect(result.rows).toHaveLength(44);
    expect(result.accounting).toEqual({ tables: 5, consumedRows: 44, skippedRows: 0, ignoredTables: 9 });
    expect(result.warnings).toEqual([]);

    const glm53 = rowOf(result.rows, 'glm-5.3');
    expect([glm53.input, glm53.output, glm53.cacheRead]).toEqual([8, 28, 2]);
    const glm52 = rowOf(result.rows, 'glm-5.2');
    expect([glm52.input, glm52.output, glm52.cacheRead]).toEqual([8, 28, 2]);
    const free = rowOf(result.rows, 'glm-4-flash-250414');
    expect([free.input, free.output, free.cacheRead]).toEqual([0, 0, 0]);

    const glm47 = result.rows.filter((row) => row.model === 'glm-4.7');
    expect(glm47).toHaveLength(3);
    const tiered = glm47.find((row) => row.outputMax === 200);
    expect(tiered).toBeDefined();
    expect([tiered!.input, tiered!.output, tiered!.cacheRead]).toEqual([2, 8, 0.4]);
    expect(glm47.some((row) => row.outputMax === null && row.inputMax === 32_000)).toBe(true);
    expect(glm47.some((row) => row.inputMax === 200_000)).toBe(true);
  });

  it('火山：section 切片 / 续行继承 / 调整前行跳过 / 峰谷 period', () => {
    const result = expectFresh('volc');
    expect(result.rows).toEqual(expected.vendors.volc!.rows);
    expect(result.rows).toHaveLength(29);
    expect(result.accounting).toEqual({ tables: 1, consumedRows: 29, skippedRows: 2, ignoredTables: 0 });
    expect(result.warnings).toEqual(['offpeak-window-not-audited']);

    const pro = rowOf(result.rows, 'doubao-seed-2.1-pro');
    expect([pro.input, pro.output, pro.cacheRead]).toEqual([6, 30, 1.2]);
    expect(pro.inputMax).toBe(1_024_000);
    const idle = rowOf(result.rows, 'deepseek-v4-1-flash', (row) => row.period === 'offpeak');
    expect([idle.input, idle.output, idle.cacheRead]).toEqual([1, 4, 0.02]);
    const peak = rowOf(result.rows, 'deepseek-v4-1-flash', (row) => row.period === 'base');
    expect([peak.input, peak.output, peak.cacheRead]).toEqual([2, 8, 0.04]);
    // 续行继承：doubao-seed-2.0-pro 的 3 个输入档都保留。
    const tiers = result.rows.filter((row) => row.model === 'doubao-seed-2.0-pro').map((row) => row.inputMax);
    expect(tiers).toEqual([32_000, 128_000, 256_000]);
    // 调整前价格行不进入 observed。
    expect(result.rows.some((row) => row.pageName.includes('调整前'))).toBe(false);
  });

  it('五家 spec 元数据：url/hosts/identity/unit/owns 齐备', () => {
    expect(VENDOR_SPECS.map((spec) => spec.id)).toEqual(['kimi', 'deepseek', 'minimax', 'zhipu', 'volc']);
    for (const spec of VENDOR_SPECS) {
      expect(spec.url.startsWith('https://')).toBe(true);
      expect(spec.hosts.length).toBeGreaterThan(0);
      expect(spec.identity.length).toBeGreaterThan(0);
      expect(spec.unit.required).toBeInstanceOf(RegExp);
      expect(spec.owns).toBeInstanceOf(RegExp);
      expect(spec.minRows).toBeGreaterThan(0);
      expect(typeof spec.parse).toBe('function');
    }
  });
});

/* --------------------------------------------------------- 结构突变反例 */

describe('pricingPages mutations — 突变必须整源 stale', () => {
  it('单位 元/百万→元/千：身份仍通过，单位断言拒绝（structure）', () => {
    const text = read('mutations/zhipu-unit.md');
    const spec = specOf('zhipu');
    expect(spec.identity.every((identity) => identity.test(text))).toBe(true);
    const result = observeSource(spec, text);
    expect(result.status).toBe('stale');
    if (result.status === 'stale') {
      expect(result.reason).toBe('structure');
      expect(result.detail).toContain('元/千 Tokens');
    }
  });

  it('火山峰谷双行丢失：峰谷对不闭合（structure）', () => {
    const text = read('mutations/volc-drop-offpeak.md');
    expect(specOf('volc').identity.every((identity) => identity.test(text))).toBe(true);
    const result = observeSource(specOf('volc'), text);
    expect(result.status).toBe('stale');
    if (result.status === 'stale') {
      expect(result.reason).toBe('structure');
      expect(result.detail).toContain('peak/offpeak');
    }
  });

  it('Kimi 删一行后仍有 5 行（> minRows=3），结构下限必须 stale', () => {
    const text = read('mutations/kimi-drop-rows.md');
    expect(specOf('kimi').identity.every((identity) => identity.test(text))).toBe(true);
    const result = observeSource(specOf('kimi'), text);
    expect(result.status).toBe('stale');
    if (result.status === 'stale') {
      expect(result.reason).toBe('structure');
      expect(result.detail).toContain('5 < 6');
    }
    // 证明不是 minRows 判出来的：5 > spec.minRows。
    expect(5).toBeGreaterThan(specOf('kimi').minRows);
  });

  it('删整张智谱折叠表：剩 25 行仍高于 minRows=20，仍必须 stale', () => {
    const full = read('zhipu.md');
    const start = full.indexOf('> [accordion] 更多文本模型');
    const end = full.indexOf('### 视觉理解', start);
    const mutated = full.slice(0, start) + full.slice(end);
    expect(priceRowCount(mutated)).toBe(25);
    expect(priceRowCount(mutated)).toBeGreaterThan(specOf('zhipu').minRows);
    const result = observeSource(specOf('zhipu'), mutated);
    expect(result.status).toBe('stale');
    if (result.status === 'stale') expect(result.reason).toBe('structure');
  });

  it('Kimi 金额单位改成 $/MTok：structure stale，绝不出 1000 倍假价', () => {
    const mutated = read('kimi.html').replaceAll('¥', '$');
    const result = observeSource(specOf('kimi'), mutated);
    expect(result.status).toBe('stale');
    if (result.status === 'stale') expect(result.reason).toBe('structure');
  });

  it('身份断言：标题被换成另一篇文档 → identity stale', () => {
    const mutated = read('deepseek.md').replace('# 模型 & 价格', '# 别的文档');
    const result = observeSource(specOf('deepseek'), mutated);
    expect(result.status).toBe('stale');
    if (result.status === 'stale') expect(result.reason).toBe('identity');
  });

  it('解析器面对垃圾输入只返回 stale，绝不抛异常', () => {
    for (const spec of VENDOR_SPECS) {
      for (const text of ['', '<html>not the page</html>', '## 在线推理（常规）\n| a | b |\n|---|---|\n| 1 | 2 |']) {
        expect(() => observeSource(spec, text)).not.toThrow();
        expect(observeSource(spec, text).status).toBe('stale');
      }
    }
  });
});

/* ------------------------------------------------------- 业务不变量警告 */

describe('pricingPages warnings — 业务不变量只警告、不 stale', () => {
  it('DeepSeek 空闲价不再是高峰的一半 → fresh + idle-not-half-peak', () => {
    const mutated = read('deepseek.md').replace('0.02元', '0.03元');
    const result = observeSource(specOf('deepseek'), mutated);
    expect(result.status).toBe('fresh');
    if (result.status === 'fresh') {
      expect(result.warnings).toContain('idle-not-half-peak');
      expect(result.warnings).toContain('offpeak-window-not-audited');
    }
  });

  it('MiniMax 优先档不再是标准 1.5 倍 → fresh + priority-not-1.5x', () => {
    const mutated = read('minimax.md').replace('~~6.30~~ 3.15', '~~6.30~~ 2.94');
    const result = observeSource(specOf('minimax'), mutated);
    expect(result.status).toBe('fresh');
    if (result.status === 'fresh') expect(result.warnings).toContain('priority-not-1.5x');
  });
});

/* -------------------------------------------------------------- 三原语 */

describe('parseMdTables / mdCellText / columnIndexByHeader', () => {
  it('parseMdTables：引用块多级前缀 + [tab] + 转义竖线 + <br>', () => {
    const text = [
      '> [tab] 标准',
      '>',
      '> | 模型 | 输入价格 元/百万 tokens |',
      '> | :- | :-: |',
      '> | MiniMax-M3 | ~~4.20~~ 2.10 |',
      '',
      '> > | a | b |',
      '> > | --- | --- |',
      '> > | x\\|y | 2 |',
    ].join('\n');
    const tables = parseMdTables(text);
    expect(tables).toHaveLength(2);
    expect(tables[0]!.quoted).toBe(true);
    expect(tables[0]!.tab).toBe('标准');
    expect(tables[0]!.line).toBe(3);
    expect(tables[0]!.rows).toEqual([['MiniMax-M3', '~~4.20~~ 2.10']]);
    expect(tables[1]!.quoted).toBe(true);
    expect(tables[1]!.rows).toEqual([['x\\|y', '2']]);
    expect(mdCellText(tables[1]!.rows[0]![0]!)).toBe('x|y');
  });

  it('parseMdTables：fenced code 里的竖线不切分', () => {
    const text = ['```', '| a | b |', '| - | - |', '```', '| c | d |', '| - | - |', '| 1 | 2 |'].join('\n');
    const tables = parseMdTables(text);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.header).toEqual(['c', 'd']);
    expect(tables[0]!.rows).toEqual([['1', '2']]);
  });

  it('mdCellText：<br>、删除线、加粗、转义、全角归一', () => {
    expect(mdCellText('**MiniMax-M3** ≤ 512k')).toBe('MiniMax-M3 ≤ 512k');
    expect(mdCellText('~~4.20~~ 2.10')).toBe('4.20 2.10');
    expect(mdCellText('输入长度 \\[0, 32K)')).toBe('输入长度 [0, 32K)');
    expect(mdCellText('输入(非音频)<br><br>元/百万token')).toBe('输入(非音频) 元/百万token');
    expect(mdCellText('缓存存储（元/百万 Tokens/小时）')).toBe('缓存存储(元/百万 Tokens/小时)');
    expect(mdCellText('输出长度 最大 384K<br/>')).toBe('输出长度 最大 384K');
  });

  it('columnIndexByHeader：归一后匹配并返回单位串；单位缺失/被改也能看见', () => {
    const header = ['模型', '输入单价（元/百万 Tokens）', '输出单价（元/百万 Tokens）'];
    const input = columnIndexByHeader(header, (norm) => norm.includes('输入单价'));
    expect(input).toEqual({ index: 1, header: '输入单价()', unit: '元/百万 Tokens' });
    expect(columnIndexByHeader(header, (norm) => norm.includes('不存在'))).toBeNull();

    const perThousand = ['输入单价（元/千 Tokens）'];
    const mutated = columnIndexByHeader(perThousand, (norm) => norm.includes('输入单价'));
    expect(mutated?.unit).toBe('元/千 Tokens');
    expect(/元\/百万\s*Tokens/i.test(mutated?.unit ?? '')).toBe(false);
  });

  it('columnIndexByHeader：火山 <br> 表头可映射且单位正确', () => {
    const header = ['模型名称', '条件<br><br>输入长度：千 token', '输入(非音频)<br><br>元/百万token', '输出<br><br>元/百万token'];
    const condition = columnIndexByHeader(header, (norm) => norm.startsWith('条件'));
    expect(condition?.unit).toContain('千 token');
    const input = columnIndexByHeader(header, (norm) => norm.startsWith('输入') && !norm.includes('(音频)'));
    expect(input?.index).toBe(2);
    expect(input?.unit).toBe('元/百万token');
  });
});
