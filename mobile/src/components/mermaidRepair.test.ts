import { describe, expect, it, vi } from 'vitest';

import {
  buildMermaidRepairCandidates,
  findParseableMermaidSource,
  normalizeSubgraphs,
  quoteSquareNodeLabels,
} from './mermaidRepair';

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
