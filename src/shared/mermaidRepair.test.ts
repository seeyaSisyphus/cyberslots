/**
 * mermaidRepair 双端唯一真源单测（WS-C 梯队 3.2「判后合」）。
 *
 * 来源与口径：
 * - 第一组 7 个用例整体迁自 mobile/src/components/mermaidRepair.test.ts（语义与断言原样保留）；
 *   桌面端原本没有同名测试。
 * - 「特征化 golden」表是**迁移前**端内实现（桌面 5729B / 移动 5716B，实测 98% 同构）逐字节
 *   录制的输出基线：每条输入对应 quoteSquareNodeLabels / normalizeSubgraphs /
 *   buildMermaidRepairCandidates 三路输出的原样字符串，迁移后必须继续逐字节相等。
 * - 分叉裁决（`!match || !match[2]` vs `!match`）见 ./mermaidRepair.ts 文件头：两版在 434 万组
 *   定向穷举 + 12 万组混合语料上输出逐字节相同（守卫恒为假），故取含守卫的桌面形态。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  buildMermaidRepairCandidates,
  escapeMermaidText,
  findParseableMermaidSource,
  normalizeGantt,
  normalizeSubgraphs,
  quoteSquareNodeLabels,
} from './mermaidRepair';

/** FNV-1a 32bit：超长用例不进字面表，用稳定哈希把字节钉死（纯计算，零平台依赖）。 */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

interface GoldenCase {
  /** 用例名（覆盖的边界维度）。 */
  name: string;
  input: string;
  quoted: string;
  normalized: string;
  candidates: string[];
}

/** 迁移前逐字节录制（录制脚本对两版端内实现做了差分：434 万组定向穷举 + 12 万组混合语料零差异）。 */
const GOLDEN: GoldenCase[] = [
  {
    name: "空串",
    input: "",
    quoted: "",
    normalized: "",
    candidates: [""],
  },
  {
    name: "仅图头",
    input: "graph TD",
    quoted: "graph TD",
    normalized: "graph TD",
    candidates: ["graph TD"],
  },
  {
    name: "非 mermaid 文本",
    input: "not a diagram at all",
    quoted: "not a diagram at all",
    normalized: "not a diagram at all",
    candidates: ["not a diagram at all"],
  },
  {
    name: "圆括号节点",
    input: "graph TD\n  A[foo (bar)] --> B",
    quoted: "graph TD\n  A[\"foo (bar)\"] --> B",
    normalized: "graph TD\n  A[foo (bar)] --> B",
    candidates: ["graph TD\n  A[\"foo (bar)\"] --> B", "graph TD\n  A[foo (bar)] --> B"],
  },
  {
    name: "嵌套 [] + 中文 + <br/>",
    input: "graph TD\n  E -->|有活跃会话| F[直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])]",
    quoted: "graph TD\n  E -->|有活跃会话| F[\"直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])\"]",
    normalized: "graph TD\n  E -->|有活跃会话| F[直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])]",
    candidates: ["graph TD\n  E -->|有活跃会话| F[\"直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])\"]", "graph TD\n  E -->|有活跃会话| F[直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])]"],
  },
  {
    name: "特殊形状 [[ 与 [(",
    input: "graph TD\n  A[[Subroutine]] --> B[(Database)]",
    quoted: "graph TD\n  A[[Subroutine]] --> B[(Database)]",
    normalized: "graph TD\n  A[[Subroutine]] --> B[(Database)]",
    candidates: ["graph TD\n  A[[Subroutine]] --> B[(Database)]"],
  },
  {
    name: "特殊形状 [/ 与 [\\",
    input: "graph TD\n  A[/Parallelogram/] --> B[\\Leaning\\]",
    quoted: "graph TD\n  A[/Parallelogram/] --> B[\\Leaning\\]",
    normalized: "graph TD\n  A[/Parallelogram/] --> B[\\Leaning\\]",
    candidates: ["graph TD\n  A[/Parallelogram/] --> B[\\Leaning\\]"],
  },
  {
    name: "尖角形状 >",
    input: "graph TD\n  A>Flag] --> B",
    quoted: "graph TD\n  A>Flag] --> B",
    normalized: "graph TD\n  A>Flag] --> B",
    candidates: ["graph TD\n  A>Flag] --> B"],
  },
  {
    name: "已加引号节点",
    input: "graph TD\n  A[\"已加引号 (x)\"] --> B",
    quoted: "graph TD\n  A[\"已加引号 (x)\"] --> B",
    normalized: "graph TD\n  A[\"已加引号 (x)\"] --> B",
    candidates: ["graph TD\n  A[\"已加引号 (x)\"] --> B"],
  },
  {
    name: "未闭合方括号",
    input: "graph TD\n  A[未闭合 (x] --> B",
    quoted: "graph TD\n  A[\"未闭合 (x\"] --> B",
    normalized: "graph TD\n  A[未闭合 (x] --> B",
    candidates: ["graph TD\n  A[\"未闭合 (x\"] --> B", "graph TD\n  A[未闭合 (x] --> B"],
  },
  {
    name: "空标签",
    input: "graph TD\n  A[] --> B",
    quoted: "graph TD\n  A[] --> B",
    normalized: "graph TD\n  A[] --> B",
    candidates: ["graph TD\n  A[] --> B"],
  },
  {
    name: "CRLF + 中文 subgraph",
    input: "graph TD\r\n  A[foo (bar)] --> B\r\n  subgraph Level 1: 一级界面\r\n    C[中文 (节点)] --> D\r\n  end",
    quoted: "graph TD\r\n  A[\"foo (bar)\"] --> B\r\n  subgraph Level 1: 一级界面\r\n    C[\"中文 (节点)\"] --> D\r\n  end",
    normalized: "graph TD\r\n  A[foo (bar)] --> B\r\n  subgraph Level 1: 一级界面\r\n    C[中文 (节点)] --> D\r\n  end",
    candidates: ["graph TD\r\n  A[\"foo (bar)\"] --> B\r\n  subgraph Level 1: 一级界面\r\n    C[\"中文 (节点)\"] --> D\r\n  end", "graph TD\r\n  A[foo (bar)] --> B\r\n  subgraph Level 1: 一级界面\r\n    C[中文 (节点)] --> D\r\n  end"],
  },
  {
    name: "subgraph 标题引用改写",
    input: "graph TD\n  DS[Design]\n  subgraph Level 1: 一级界面\n    A[Home]\n  end\n  DS --> Level 1\n  Level 1 --> A",
    quoted: "graph TD\n  DS[Design]\n  subgraph Level 1: 一级界面\n    A[Home]\n  end\n  DS --> Level 1\n  Level 1 --> A",
    normalized: "graph TD\n  DS[Design]\n  subgraph mmd_sg_2[\"Level 1: 一级界面\"]\n    A[Home]\n  end\n  DS --> mmd_sg_2\n  mmd_sg_2 --> A",
    candidates: ["graph TD\n  DS[Design]\n  subgraph Level 1: 一级界面\n    A[Home]\n  end\n  DS --> Level 1\n  Level 1 --> A", "graph TD\n  DS[Design]\n  subgraph mmd_sg_2[\"Level 1: 一级界面\"]\n    A[Home]\n  end\n  DS --> mmd_sg_2\n  mmd_sg_2 --> A"],
  },
  {
    name: "空白标题（裁决分支：空白 title）",
    input: "graph TD\n  subgraph   \n    A\n  end",
    quoted: "graph TD\n  subgraph   \n    A\n  end",
    normalized: "graph TD\n  subgraph   \n    A\n  end",
    candidates: ["graph TD\n  subgraph   \n    A\n  end"],
  },
  {
    name: "TAB 空白标题（裁决分支）",
    input: "graph TD\n  subgraph\t\n    A\n  end",
    quoted: "graph TD\n  subgraph\t\n    A\n  end",
    normalized: "graph TD\n  subgraph\t\n    A\n  end",
    candidates: ["graph TD\n  subgraph\t\n    A\n  end"],
  },
  {
    name: "安全标题不动",
    input: "graph TD\n  subgraph Plain\n    A\n  end",
    quoted: "graph TD\n  subgraph Plain\n    A\n  end",
    normalized: "graph TD\n  subgraph Plain\n    A\n  end",
    candidates: ["graph TD\n  subgraph Plain\n    A\n  end"],
  },
  {
    name: "已引号标题不动",
    input: "graph TD\n  subgraph \"quoted title\"\n    A\n  end",
    quoted: "graph TD\n  subgraph \"quoted title\"\n    A\n  end",
    normalized: "graph TD\n  subgraph \"quoted title\"\n    A\n  end",
    candidates: ["graph TD\n  subgraph \"quoted title\"\n    A\n  end"],
  },
  {
    name: "显式 id 标题形态不动",
    input: "graph TD\n  subgraph sg1[Title]\n  end",
    quoted: "graph TD\n  subgraph sg1[Title]\n  end",
    normalized: "graph TD\n  subgraph sg1[Title]\n  end",
    candidates: ["graph TD\n  subgraph sg1[Title]\n  end"],
  },
  {
    name: "别名多档 + 边引用",
    input: "graph TD\n  subgraph A (B): C\n    X\n  end\n  Y --> A (B): C\n  A (B): C --> Z",
    quoted: "graph TD\n  subgraph A (B): C\n    X\n  end\n  Y --> A (B): C\n  A (B): C --> Z",
    normalized: "graph TD\n  subgraph mmd_sg_1[\"A (B): C\"]\n    X\n  end\n  Y --> mmd_sg_1\n  mmd_sg_1 --> Z",
    candidates: ["graph TD\n  subgraph A (B): C\n    X\n  end\n  Y --> A (B): C\n  A (B): C --> Z", "graph TD\n  subgraph mmd_sg_1[\"A (B): C\"]\n    X\n  end\n  Y --> mmd_sg_1\n  mmd_sg_1 --> Z"],
  },
  {
    name: "节点 + subgraph 叠加修复",
    input: "graph TD\n  A[foo (bar)] --> B\n  subgraph Level 1\n    C[no (quote)] --> D\n  end\n  DS --> Level 1",
    quoted: "graph TD\n  A[\"foo (bar)\"] --> B\n  subgraph Level 1\n    C[\"no (quote)\"] --> D\n  end\n  DS --> Level 1",
    normalized: "graph TD\n  A[foo (bar)] --> B\n  subgraph mmd_sg_2[\"Level 1\"]\n    C[no (quote)] --> D\n  end\n  DS --> mmd_sg_2",
    candidates: ["graph TD\n  A[\"foo (bar)\"] --> B\n  subgraph Level 1\n    C[\"no (quote)\"] --> D\n  end\n  DS --> Level 1", "graph TD\n  A[foo (bar)] --> B\n  subgraph mmd_sg_2[\"Level 1\"]\n    C[no (quote)] --> D\n  end\n  DS --> mmd_sg_2", "graph TD\n  A[foo (bar)] --> B\n  subgraph Level 1\n    C[no (quote)] --> D\n  end\n  DS --> Level 1", "graph TD\n  A[\"foo (bar)\"] --> B\n  subgraph mmd_sg_2[\"Level 1\"]\n    C[\"no (quote)\"] --> D\n  end\n  DS --> mmd_sg_2"],
  },
  {
    name: "全候选失败源码",
    input: "graph TD\n  A[foo (bar)] --> B[",
    quoted: "graph TD\n  A[\"foo (bar)\"] --> B[",
    normalized: "graph TD\n  A[foo (bar)] --> B[",
    candidates: ["graph TD\n  A[\"foo (bar)\"] --> B[", "graph TD\n  A[foo (bar)] --> B["],
  },
  {
    name: "多图叠加 invalid 指令",
    input: "invalid directive\n  A[foo (bar)] --> B\n  graph LR\n  C[x (y)] --> D",
    quoted: "invalid directive\n  A[\"foo (bar)\"] --> B\n  graph LR\n  C[\"x (y)\"] --> D",
    normalized: "invalid directive\n  A[foo (bar)] --> B\n  graph LR\n  C[x (y)] --> D",
    candidates: ["invalid directive\n  A[\"foo (bar)\"] --> B\n  graph LR\n  C[\"x (y)\"] --> D", "invalid directive\n  A[foo (bar)] --> B\n  graph LR\n  C[x (y)] --> D"],
  },
  {
    name: "危险字符全集",
    input: "graph TD\n  A[含 | 管道 与 ; 分号 与 & 与冒号: x] --> B",
    quoted: "graph TD\n  A[\"含 | 管道 与 ; 分号 与 & 与冒号: x\"] --> B",
    normalized: "graph TD\n  A[含 | 管道 与 ; 分号 与 & 与冒号: x] --> B",
    candidates: ["graph TD\n  A[\"含 | 管道 与 ; 分号 与 & 与冒号: x\"] --> B", "graph TD\n  A[含 | 管道 与 ; 分号 与 & 与冒号: x] --> B"],
  },
  {
    name: "转义引号与反斜杠",
    input: "graph TD\n  A[x \\\" quote \\\\ back (y)] --> B",
    quoted: "graph TD\n  A[\"x \\\\\\\" quote \\\\\\\\ back (y)\"] --> B",
    normalized: "graph TD\n  A[x \\\" quote \\\\ back (y)] --> B",
    candidates: ["graph TD\n  A[\"x \\\\\\\" quote \\\\\\\\ back (y)\"] --> B", "graph TD\n  A[x \\\" quote \\\\ back (y)] --> B"],
  },
  {
    name: "中文别名引用",
    input: "graph TD\n  subgraph 中文 标题\n    A\n  end\n  中文 标题 --> A",
    quoted: "graph TD\n  subgraph 中文 标题\n    A\n  end\n  中文 标题 --> A",
    normalized: "graph TD\n  subgraph mmd_sg_1[\"中文 标题\"]\n    A\n  end\n  mmd_sg_1 --> A",
    candidates: ["graph TD\n  subgraph 中文 标题\n    A\n  end\n  中文 标题 --> A", "graph TD\n  subgraph mmd_sg_1[\"中文 标题\"]\n    A\n  end\n  mmd_sg_1 --> A"],
  },
  {
    name: "无图头单行",
    input: "A[a(b)]|B[c[d]]",
    quoted: "A[\"a(b)]|B[c[d]\"]",
    normalized: "A[a(b)]|B[c[d]]",
    candidates: ["A[\"a(b)]|B[c[d]\"]", "A[a(b)]|B[c[d]]"],
  },
  {
    name: "纯空白与换行",
    input: "   \n\n\t\n",
    quoted: "   \n\n\t\n",
    normalized: "   \n\n\t\n",
    candidates: ["   \n\n\t\n"],
  },
];

describe('mermaidRepair 修复管线', () => {
  it('给含括号的方括号节点文本补引号', () => {
    const source = 'graph TD\n  A[主目录文件变动 (Working Copy)] --> B';
    expect(quoteSquareNodeLabels(source)).toContain('A["主目录文件变动 (Working Copy)"]');
  });

  it('节点文本内嵌套 [xx] 时，使用真正的结束括号', () => {
    const source = 'graph TD\n  E -->|有活跃会话| F[直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])]';
    const fixed = quoteSquareNodeLabels(source);
    expect(fixed).toContain('F["直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])"]');
    expect(fixed).not.toContain('[新建对话"])');
  });

  it('Mermaid 特殊形状（[[、[( 等）不会被误改成普通节点', () => {
    const source = 'graph TD\n  A[[Subroutine]] --> B[(Database)]';
    expect(quoteSquareNodeLabels(source)).toBe(source);
  });

  it('subgraph 标题含冒号/括号时改为显式 id 并改写边引用', () => {
    const source = [
      'graph TD',
      '  DS[Design]',
      '  subgraph Level 1: 一级界面',
      '    A[Home]',
      '  end',
      '  DS --> Level 1',
      '  Level 1 --> A',
    ].join('\n');
    const fixed = normalizeSubgraphs(source);
    expect(fixed).toContain('subgraph mmd_sg_2["Level 1: 一级界面"]');
    expect(fixed).toContain('DS --> mmd_sg_2');
    expect(fixed).toContain('mmd_sg_2 --> A');
  });

  it('原始源码可解析时不进入修复候选', async () => {
    const parse = vi.fn().mockResolvedValue(undefined);
    const result = await findParseableMermaidSource({ parse }, 'graph TD\n  A --> B');
    expect(result).toEqual({ source: 'graph TD\n  A --> B', repaired: false });
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('原始失败时按候选顺序找到第一个可解析源码', async () => {
    const candidates = buildMermaidRepairCandidates('graph TD\n  A[foo (bar)] --> B');
    expect(candidates.length).toBeGreaterThan(0);
    const parse = vi.fn().mockImplementation(async (source: string) => {
      if (source === candidates[0]) return undefined;
      throw new Error('not this candidate');
    });
    const result = await findParseableMermaidSource({ parse }, 'graph TD\n  A[foo (bar)] --> B');
    expect(result?.repaired).toBe(true);
    expect(result?.source).toBe(candidates[0]);
  });

  it('所有候选都失败时返回 null', async () => {
    const parse = vi.fn().mockRejectedValue(new Error('invalid'));
    const result = await findParseableMermaidSource({ parse }, 'graph TD\n  A[foo (bar)] --> B[');
    expect(result).toBeNull();
    expect(parse.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('特征化 golden：迁移前输出字节基线', () => {
  it('golden 表覆盖 ≥20 组边界输入', () => {
    expect(GOLDEN.length).toBeGreaterThanOrEqual(20);
  });

  it.each(GOLDEN)('$name：三路输出逐字节等于迁移前基线', (c) => {
    expect(quoteSquareNodeLabels(c.input)).toBe(c.quoted);
    expect(normalizeSubgraphs(c.input)).toBe(c.normalized);
    expect(buildMermaidRepairCandidates(c.input)).toEqual(c.candidates);
  });

  it('超长输入（2000 节点 / 72681 字符）长度与哈希不变', () => {
    const input = 'graph TD\n' + Array.from({ length: 2000 }, (_, i) => `  N${i}[节点 (${i})] --> N${i + 1}[下一[层]节点]`).join('\n');
    const quoted = quoteSquareNodeLabels(input);
    const normalized = normalizeSubgraphs(input);
    const candidates = buildMermaidRepairCandidates(input);
    expect(input.length).toBe(72681);
    expect(quoted.length).toBe(80681);
    expect(normalized.length).toBe(72681);
    expect(candidates.map((c) => c.length)).toEqual([80681, 72681]);
    expect(fnv1a(quoted)).toBe('0f364b61');
    expect(fnv1a(normalized)).toBe('e2b9a901');
    expect(candidates.map(fnv1a)).toEqual(['0f364b61', 'e2b9a901']);
  });

  it('裁决分支：空白标题的 subgraph 原样放行，不伪造 mmd_sg_N / 空引号标题', () => {
    const spaceTitle = 'graph TD\n  subgraph   \n    A\n  end';
    const tabTitle = 'graph TD\n  subgraph\t\n    A\n  end';
    for (const source of [spaceTitle, tabTitle]) {
      expect(normalizeSubgraphs(source)).toBe(source);
      expect(buildMermaidRepairCandidates(source)).toEqual([source]);
      expect(source).not.toContain('mmd_sg_');
    }
  });
});

describe('边界补充', () => {
  it('空串与纯空白原样返回', () => {
    expect(quoteSquareNodeLabels('')).toBe('');
    expect(normalizeSubgraphs('')).toBe('');
    expect(buildMermaidRepairCandidates('')).toEqual(['']);
    expect(quoteSquareNodeLabels('   \n\n\t\n')).toBe('   \n\n\t\n');
  });

  it('非 mermaid 文本原样返回（不做任何猜测性改写）', () => {
    const source = 'not a diagram at all';
    expect(quoteSquareNodeLabels(source)).toBe(source);
    expect(normalizeSubgraphs(source)).toBe(source);
    expect(buildMermaidRepairCandidates(source)).toEqual([source]);
  });

  it('CRLF 换行不被改写为 LF', () => {
    const source = 'graph TD\r\n  A[foo (bar)] --> B\r\n';
    const fixed = quoteSquareNodeLabels(source);
    expect(fixed).toBe('graph TD\r\n  A["foo (bar)"] --> B\r\n');
    expect(fixed).toContain('\r\n');
    expect(normalizeSubgraphs(source)).toBe(source);
  });

  it('嵌套 [] 落在 {} / () 形状内部时不被误改', () => {
    const braces = 'graph TD\n  A{foo[bar] (baz)} --> B';
    const round = 'graph TD\n  A(round[内] (x)) --> B';
    expect(quoteSquareNodeLabels(braces)).toBe(braces);
    expect(normalizeSubgraphs(braces)).toBe(braces);
    expect(quoteSquareNodeLabels(round)).toBe(round);
    expect(normalizeSubgraphs(round)).toBe(round);
  });

  it('节点文本未闭合（无 ]）时不猜收口位置，原样返回', () => {
    const source = 'graph TD\n  A[未闭合 (x --> B';
    expect(quoteSquareNodeLabels(source)).toBe(source);
    expect(buildMermaidRepairCandidates(source)).toEqual([source]);
  });

  it('中文节点名/中文 subgraph 标题全程按字节保真', () => {
    const source = 'graph TD\n  subgraph 中文 标题\n    A[中文 (节点)] --> B\n  end\n  中文 标题 --> A';
    const fixed = normalizeSubgraphs(source);
    expect(fixed).toContain('subgraph mmd_sg_1["中文 标题"]');
    expect(fixed).toContain('mmd_sg_1 --> A');
    expect(fixed).toContain('A[中文 (节点)] --> B');
  });

  it('escapeMermaidText 只转义反斜杠与双引号', () => {
    expect(escapeMermaidText('')).toBe('');
    expect(escapeMermaidText('中文 (x) | ; & <br/>')).toBe('中文 (x) | ; & <br/>');
    expect(escapeMermaidText('say "hi"')).toBe(String.raw`say \"hi\"`);
    expect(escapeMermaidText(String.raw`c:\tmp\x`)).toBe(String.raw`c:\\tmp\\x`);
    expect(escapeMermaidText(String.raw`a\"b`)).toBe(String.raw`a\\\"b`);
  });

  it('buildMermaidRepairCandidates 去重且顺序固定（节点引号 → subgraph 显式 id → gantt → 二者叠加）', () => {
    const safe = 'graph TD\n  A --> B';
    expect(buildMermaidRepairCandidates(safe)).toEqual([safe]);
    const mixed = [
      'graph TD',
      '  A[foo (bar)] --> B',
      '  subgraph Level 1',
      '    C[no (quote)] --> D',
      '  end',
      '  DS --> Level 1',
    ].join('\n');
    const candidates = buildMermaidRepairCandidates(mixed);
    expect(candidates).toHaveLength(4);
    expect(new Set(candidates).size).toBe(candidates.length);
    expect(candidates[0]).toContain('A["foo (bar)"]');
    expect(candidates[0]).not.toContain('mmd_sg_');
    expect(candidates[1]).toContain('subgraph mmd_sg_2["Level 1"]');
    expect(candidates[1]).not.toContain('A["foo (bar)"]');
    expect(candidates[2]).toContain('A[foo (bar)]'); // gantt 归一化对 flowchart 无效果
    expect(candidates[2]).not.toContain('mmd_sg_');
    expect(candidates[3]).toContain('A["foo (bar)"]');
    expect(candidates[3]).toContain('subgraph mmd_sg_2["Level 1"]');
  });

  it('findParseableMermaidSource：空串原图可解析时直接返回原文', async () => {
    const parse = vi.fn().mockResolvedValue(undefined);
    await expect(findParseableMermaidSource({ parse }, '')).resolves.toEqual({ source: '', repaired: false });
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('findParseableMermaidSource：空串不可解析时返回 null（候选去重后不再重复尝试）', async () => {
    const parse = vi.fn().mockRejectedValue('boom');
    await expect(findParseableMermaidSource({ parse }, '')).resolves.toBeNull();
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('findParseableMermaidSource：非 Error 拒绝也被吞掉并继续候选', async () => {
    const source = 'graph TD\n  A[foo (bar)] --> B';
    const candidates = buildMermaidRepairCandidates(source);
    const parse = vi.fn().mockImplementation(async (candidate: string) => {
      if (candidate === candidates[0]) return undefined;
      throw 'string-rejection';
    });
    await expect(findParseableMermaidSource({ parse }, source)).resolves.toEqual({
      source: candidates[0],
      repaired: true,
    });
  });

  it('findParseableMermaidSource：尝试次数 = 1 + 去重后与原文相异的候选数', async () => {
    const source = 'graph TD\n  A[foo (bar)] --> B';
    const candidates = buildMermaidRepairCandidates(source);
    const parse = vi.fn().mockRejectedValue(new Error('nope'));
    await expect(findParseableMermaidSource({ parse }, source)).resolves.toBeNull();
    expect(parse.mock.calls.length).toBe(1 + new Set(candidates.filter((c) => c !== source)).size);
    expect(parse.mock.calls.length).toBeLessThanOrEqual(1 + candidates.length);
  });

  it('findParseableMermaidSource：多图叠加 invalid 指令时仍按候选顺序求首个可解析源码', async () => {
    const source = 'invalid directive\n  A[foo (bar)] --> B\n  graph LR\n  C[x (y)] --> D';
    const candidates = buildMermaidRepairCandidates(source);
    expect(candidates[0]).not.toBe(source);
    const parse = vi.fn().mockImplementation(async (candidate: string) => {
      if (candidate === candidates[0]) return undefined;
      throw new Error('nope');
    });
    const result = await findParseableMermaidSource({ parse }, source);
    expect(result).toEqual({ source: candidates[0], repaired: true });
  });
});

describe('normalizeGantt', () => {
  it('非 gantt 图原样返回（恒等）', () => {
    const flowchart = 'graph TD\n  A[foo (bar)] --> B';
    expect(normalizeGantt(flowchart)).toBe(flowchart);
  });

  it('dateFormat 多空格归一化为单空格', () => {
    const input = 'gantt\n  dateFormat  YYYY-MM-DD\n  title test';
    expect(normalizeGantt(input)).toBe('gantt\n  dateFormat YYYY-MM-DD\n  title test');
  });

  it('gantt 任务定义中的中文逗号转英文逗号', () => {
    const input = 'gantt\n  dateFormat YYYY-MM-DD\n  section 准备期\n  Scope guard 初始化\n  :2026-10-20，2d';
    expect(normalizeGantt(input)).toBe('gantt\n  dateFormat YYYY-MM-DD\n  section 准备期\n  Scope guard 初始化 :2026-10-20,2d');
  });

  it('gantt 任务名含冒号时也能合并日期行', () => {
    const input = 'gantt\n  dateFormat YYYY-MM-DD\n  section Phase 1\n  Week 1: Lifecycle Manager\n  :2026-10-25，7d';
    expect(normalizeGantt(input)).toBe('gantt\n  dateFormat YYYY-MM-DD\n  section Phase 1\n  Week 1: Lifecycle Manager :2026-10-25,7d');
  });

  it('gantt 图整体修复：dateFormat + 中文逗号 + 任务名日期合并', () => {
    const input = 'gantt\n  title CyberSlots 架构重构时间表\n  dateFormat  YYYY-MM-DD\n  section 准备期\n  Scope guard 初始化\n  :2026-10-20，2d\n  RFC 编写与评审\n  :2026-10-22，3d';
    const expected = 'gantt\n  title CyberSlots 架构重构时间表\n  dateFormat YYYY-MM-DD\n  section 准备期\n  Scope guard 初始化 :2026-10-20,2d\n  RFC 编写与评审 :2026-10-22,3d';
    expect(normalizeGantt(input)).toBe(expected);
  });
});
