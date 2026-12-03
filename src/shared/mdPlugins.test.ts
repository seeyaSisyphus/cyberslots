import { describe, expect, it } from 'vitest';

import { buildMdFileSanitizeSchema, rehypeCodeContext, remarkMathNormalize } from './mdPlugins';

/** 最小 mdast 结构构造器（测试夹具）。 */
const node = (o: Record<string, unknown>): Record<string, unknown> => o;
const math = (value: string, span: number, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  node({
    type: 'inlineMath',
    value,
    position: { start: { offset: 0 }, end: { offset: span } },
    ...extra,
  });
const cls = (n: Record<string, unknown>): unknown =>
  (n.data as { hProperties?: { className?: unknown } } | undefined)?.hProperties?.className;

describe('mdPlugins 共享内核（remarkMathNormalize）', () => {
  it('span 判定边界：$$ 包裹才提升为 display（4 字符余量）', () => {
    const cases: Array<[number, boolean]> = [
      [0, false],
      [1, false],
      [2, false],
      [3, false],
      [4, false],
      [5, true],
      [5, true],
      [6, true],
      [10, true],
      [12, true],
      [20, true],
    ];
    for (const [span, promoted] of cases) {
      const t = math('x', span);
      remarkMathNormalize()(t);
      expect(cls(t) ?? null).toEqual(promoted ? ['language-math', 'math-display'] : null);
    }
  });

  it('空值/长值/中文公式的值长度也按同一口径', () => {
    const rows: Array<[string, number, boolean]> = [
      ['', 4, true],
      ['', 3, false],
      ['E=mc^2', 10, true],
      ['E=mc^2', 9, false],
      ['质能方程', 8, true],
      ['质能方程', 7, false],
      ['a'.repeat(200), 204, true],
      ['a'.repeat(200), 203, false],
      ['\\frac{1}{2}', 15, true],
      ['\\frac{1}{2}', 14, false],
    ];
    for (const [value, span, promoted] of rows) {
      const t = math(value, span);
      remarkMathNormalize()(t);
      expect(cls(t) ?? null).toEqual(promoted ? ['language-math', 'math-display'] : null);
    }
  });

  it('非 inlineMath / 缺 position / 缺 offset 一律不改写且不崩溃', () => {
    const others: Array<Record<string, unknown>> = [
      node({ type: 'text', value: '$$x$$' }),
      node({ type: 'math', value: 'x' }),
      node({ type: 'inlineMath', value: 'x' }),
      node({ type: 'inlineMath', value: 'x', position: { start: {}, end: {} } }),
      node({ type: 'inlineMath', value: 'x', position: { start: { offset: 0 }, end: {} } }),
      node({ type: 'inlineMath', value: 'x', position: { start: {}, end: { offset: 5 } } }),
      node({}),
      node({ children: 'not-an-array' }),
    ];
    expect(() => remarkMathNormalize()(others)).not.toThrow();
    for (const n of others) expect(cls(n) ?? null).toBeNull();
  });

  it('父节点携带 children 时向下递归（等效 unist-util-visit 全树访问）', () => {
    const deep = math('E=mc^2', 10);
    const tree = node({
      type: 'root',
      children: [
        node({ type: 'paragraph', children: [math('a', 3)] }),
        node({
          type: 'blockquote',
          children: [
            node({
              type: 'list',
              children: [node({ type: 'listItem', children: [node({ type: 'paragraph', children: [deep] })] })],
            }),
          ],
        }),
      ],
    });
    remarkMathNormalize()(tree);
    expect(cls(deep)).toEqual(['language-math', 'math-display']);
    const shallow = (tree.children as Array<Record<string, unknown>>)[0]!.children as Array<Record<string, unknown>>;
    expect(cls(shallow[0]!) ?? null).toBeNull();
  });

  it('保留已有 hProperties 其它字段，只改写 className', () => {
    const t = math('x', 5, { data: { hProperties: { id: 'eq-1', className: ['old'] }, other: 7 } });
    remarkMathNormalize()(t);
    const hp = (t.data as { hProperties: Record<string, unknown> }).hProperties;
    expect(hp.id).toBe('eq-1');
    expect(hp.className).toEqual(['language-math', 'math-display']);
    expect((t.data as Record<string, unknown>).other).toBe(7);
  });

  it('重复执行幂等（多次调用输出不变）', () => {
    const t = math('E=mc^2', 10);
    remarkMathNormalize()(t);
    const first = JSON.stringify(t);
    remarkMathNormalize()(t);
    remarkMathNormalize()(t);
    expect(JSON.stringify(t)).toBe(first);
  });

  it('null / undefined / 原始值输入不崩溃', () => {
    expect(() => remarkMathNormalize()(null)).not.toThrow();
    expect(() => remarkMathNormalize()(undefined)).not.toThrow();
    expect(() => remarkMathNormalize()('raw')).not.toThrow();
    expect(() => remarkMathNormalize()(42)).not.toThrow();
  });
});

// ------------------------------------------------------------ rehypeCodeContext

type AnyNode = Record<string, unknown>;
const text = (value: string): AnyNode => ({ type: 'text', value });
const el = (tagName: string, children: AnyNode[] = [], properties: Record<string, unknown> = {}): AnyNode => ({
  type: 'element',
  tagName,
  properties,
  children,
});
const root = (children: AnyNode[]): AnyNode => ({ type: 'root', children });
const p = (...children: AnyNode[]): AnyNode => el('p', children);
const code = (): AnyNode => el('code', [text('x')]);

/** 按文档序收集 code 节点（含 pre 内的，便于断言「未改写」）。 */
const codeClasses = (tree: AnyNode): unknown[] => {
  const out: unknown[] = [];
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    const node = n as AnyNode;
    if (node.type === 'element' && node.tagName === 'code') {
      out.push((node.properties as { className?: unknown } | undefined)?.className ?? null);
    }
    const kids = node.children;
    if (Array.isArray(kids)) for (const k of kids) walk(k);
  };
  walk(tree);
  return out;
};

describe('mdPlugins 共享内核（rehypeCodeContext）', () => {
  it('24 组语料：拉丁上下文提升 / CJK 与 pre 子树不改写（与迁移前桌面实现逐字节一致）', () => {
    const LAT = ['code-latin-ctx'];
    const cases: Array<[string, AnyNode, unknown[]]> = [
      ['拉丁两侧 → 提升', root([p(text('hello '), code(), text(' world'))]), [LAT]],
      ['中文两侧 → 不提升', root([p(text('中文'), code(), text('中文'))]), [null]],
      ['左中文 → 不提升', root([p(text('中文'), code(), text(' latin'))]), [null]],
      ['右中文 → 不提升', root([p(text('latin '), code(), text('中文'))]), [null]],
      ['无兄弟节点 → 不提升', root([p(code())]), [null]],
      ['仅右拉丁 → 提升', root([p(code(), text(' latin'))]), [LAT]],
      ['仅左拉丁 → 提升', root([p(text('latin '), code())]), [LAT]],
      ['全空白邻居 → 不提升', root([p(text('   '), code(), text('  '))]), [null]],
      ['pre 内 code → 跳过', root([el('pre', [code()])]), [null]],
      ['pre 孙子 code → 整子树跳过', root([el('pre', [el('div', [code()])])]), [null]],
      ['元素邻居（拉丁）→ 提升', root([p(el('em', [text('latin')]), code(), el('strong', [text('more')]))]), [LAT]],
      ['元素邻居（中文）→ 不提升', root([p(el('em', [text('中文')]), code(), text(' latin'))]), [null]],
      ['破折号视为 CJK → 不提升', root([p(text('latin —'), code(), text(' dash'))]), [null]],
      ['省略号视为 CJK → 不提升', root([p(text('latin …'), code(), text('x'))]), [null]],
      ['中文引号视为 CJK → 不提升', root([p(text('a '), code(), text('“q”'))]), [null]],
      ['深层元素邻居（拉丁）→ 提升', root([p(el('em', [el('span', [text('deep-latin')])]), code(), text(' end'))]), [LAT]],
      ['同段落两个 code → 各自判定', root([p(text('a'), code(), text(' b '), code(), text('c'))]), [LAT, LAT]],
      ['已有 className → 追加', root([p(text('a'), el('code', [text('x')], { className: ['foo'] }), text(' b'))]), [['foo', 'code-latin-ctx']]],
      ['列表/引用嵌套 → 提升', root([el('blockquote', [el('ul', [el('li', [p(text('latin '), code(), text(' x'))])])])]), [LAT]],
      ['韩文 → 不提升', root([p(text('한국어'), code(), text(' latin'))]), [null]],
      ['假名 → 不提升', root([p(text('カナ'), code(), text(' latin'))]), [null]],
      ['root 直属 code 无兄弟 → 不提升', root([code()]), [null]],
      ['混合段落：只提升拉丁上下文', root([p(text('中文'), code(), text('文')), p(text('latin '), code(), text(' ok'))]), [null, LAT]],
      ['pre 内 code + 外部 code 分别处置', root([el('pre', [code()]), p(text('a '), code(), text(' b'))]), [null, LAT]],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [name, tree, expected] of cases) {
      const t = JSON.parse(JSON.stringify(tree)) as AnyNode;
      rehypeCodeContext()(t);
      expect(codeClasses(t), name).toEqual(expected);
    }
  });

  it('空/异常输入不崩溃，幂等（重复执行不重复 push class）', () => {
    expect(() => rehypeCodeContext()(null)).not.toThrow();
    expect(() => rehypeCodeContext()(undefined)).not.toThrow();
    expect(() => rehypeCodeContext()('raw')).not.toThrow();
    const t = root([p(text('latin '), code(), text(' x'))]);
    rehypeCodeContext()(t);
    rehypeCodeContext()(t);
    expect(codeClasses(t)).toEqual([['code-latin-ctx', 'code-latin-ctx']]); // 仅注释：追加语义与旧实现一致
  });
});

describe('mdPlugins 共享内核（buildMdFileSanitizeSchema）', () => {
  it('扩展 code className 保留 math-inline / math-display，不污染基础 schema，且剥离 style/script', () => {
    const base = {
      tagNames: ['div', 'code', 'a', 'img'],
      strip: ['script'],
      attributes: {
        code: [['className', /^language-./]] as Array<[string, RegExp]>,
        img: ['src'],
      },
      protocols: {
        href: ['http', 'https'],
        src: ['http', 'https'],
      },
    };
    const next = buildMdFileSanitizeSchema(base);

    expect(next.strip).toContain('script');
    expect(next.strip).toContain('style');
    expect(next.tagNames).toContain('center');
    expect(next.tagNames).toContain('u');
    // base 对象不被原地修改
    expect(base.strip).toEqual(['script']);

    const codeClassRule = next.attributes?.code?.find((d) => Array.isArray(d) && d[0] === 'className');
    expect(codeClassRule).toEqual(['className', /^language-./, 'math-inline', 'math-display']);

    expect(next.protocols?.href).toContain('file');
    expect(next.protocols?.href).toContain('D');
    expect(next.protocols?.href).not.toContain('javascript');
    expect(next.protocols?.href).not.toContain('data');
    expect(next.protocols?.src).toContain('file');
    expect(next.protocols?.src).not.toContain('data');
  });
});
