/**
 * opencodeFrames 纯函数单测 —— S1 抽取的「零行为变化」锚点 + T10 语义变化。
 *
 * T10（§9.2）：`mapToolKind('todowrite' | 'todoread') === 'other'`。这是抽取时
 * **唯一**允许的行为变化：删掉该分支后 `todowrite` 会因含 `write` 退回 `edit`、
 * `todoread` 因含 `read` 退回 `read`，子代理转录会把待办画成编辑/读取卡。
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  SUBAGENT_TOOL,
  firstString,
  mapToolKind,
  num,
  rawOf,
  stripSubagentEnvelope,
  tokensOf,
  toolInputContent,
  toolResultText,
} from './opencodeFrames';

describe('★ T10 mapToolKind：待办工具不归编辑/读取', () => {
  it("todowrite / todoread → 'other'（大小写不敏感）", () => {
    expect(mapToolKind('todowrite')).toBe('other');
    expect(mapToolKind('todoread')).toBe('other');
    // 工具名来自引擎，不能假设小写。
    expect(mapToolKind('TodoWrite')).toBe('other');
    expect(mapToolKind('TODOread')).toBe('other');
  });

  it("subagent / task 仍归 'task'", () => {
    expect(mapToolKind('subagent')).toBe('task');
    expect(mapToolKind('task')).toBe('task');
    expect(mapToolKind('SUBAGENT')).toBe('task');
  });

  it('常规工具分类不漂移', () => {
    expect(mapToolKind('bash')).toBe('execute');
    expect(mapToolKind('shell_exec')).toBe('execute');
    expect(mapToolKind('edit')).toBe('edit');
    expect(mapToolKind('write_file')).toBe('edit');
    expect(mapToolKind('apply_patch')).toBe('edit');
    expect(mapToolKind('grep')).toBe('search');
    expect(mapToolKind('glob')).toBe('search');
    expect(mapToolKind('read_file')).toBe('read');
    expect(mapToolKind('list_directory')).toBe('read');
    expect(mapToolKind('webfetch')).toBe('fetch');
    expect(mapToolKind('web_search')).toBe('fetch');
    expect(mapToolKind('mystery')).toBe('other');
  });

  it('SUBAGENT_TOOL 导出且与 v2 工具名一致', () => {
    expect(SUBAGENT_TOOL).toBe('subagent');
  });

  it('禁止反向 import OpencodeAdapter（抽取不得退回循环依赖）', () => {
    const src = readFileSync(new URL('./opencodeFrames.ts', import.meta.url), 'utf8');
    // 只匹配真正的 import/export 说明符：文件头的说明文字可以提到适配器，但不得真的 import 它。
    expect(src).not.toMatch(/^\s*(?:import|export)[^\n]*from\s+['"]\.\/OpencodeAdapter(?:\.ts)?['"]/m);
  });
});

describe('搬出函数保真（S1 零行为变化）', () => {
  it('tokensOf：v2 信封 → 扁平桶；缺失/非数值回落 0', () => {
    expect(tokensOf({ input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } })).toEqual({
      input: 10,
      output: 20,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 5,
    });
    expect(tokensOf({})).toEqual({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    expect(tokensOf({ input: Number.NaN, output: Infinity, cache: { read: '9' } })).toEqual({
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('toolResultText：字符串原样；数组按 text/file 投影并过滤空段', () => {
    expect(toolResultText({ content: 'raw' })).toBe('raw');
    expect(toolResultText({ content: [{ type: 'text', text: 'a' }, { type: 'file', uri: 'file:///x' }, { type: 'other' }] })).toBe(
      'a\n[文件] file:///x',
    );
    expect(toolResultText({ content: [{ type: 'file', name: 'b.txt' }] })).toBe('[文件] b.txt');
    expect(toolResultText({ content: '' })).toBe('');
    expect(toolResultText({})).toBe('');
  });

  it('stripSubagentEnvelope：只留信封正文并 trim；无信封时 trim 原文', () => {
    expect(stripSubagentEnvelope('<subagent state="completed">  正文  </subagent>')).toBe('正文');
    expect(stripSubagentEnvelope('<subagent>a\nb</subagent>')).toBe('a\nb');
    expect(stripSubagentEnvelope('  裸正文  ')).toBe('裸正文');
  });

  it('toolInputContent：command 优先；write 类才取 content；无内容返回 undefined', () => {
    expect(toolInputContent('bash', { command: 'ls', content: 'ignored' })).toEqual({ text: 'ls' });
    expect(toolInputContent('write', { content: 'x' })).toEqual({ text: 'x' });
    expect(toolInputContent('read', { content: 'x' })).toBeUndefined();
    expect(toolInputContent('grep', { matches: 3 })).toEqual({ matches: 3 });
    expect(toolInputContent('bash', {})).toBeUndefined();
  });

  it('num / firstString / rawOf 的小语义原样保留', () => {
    expect(num(3)).toBe(3);
    expect(num('3')).toBe(0);
    expect(num(Number.POSITIVE_INFINITY)).toBe(0);
    expect(firstString(undefined, '', 'a', 'b')).toBe('a');
    expect(firstString('', 7)).toBeUndefined();
    expect(rawOf({ json: undefined })).toBeUndefined();
    expect(rawOf({ json: 'raw-text' })).toBe('raw-text');
    expect(rawOf({ json: { a: 1 } })).toBe('{"a":1}');
  });
});
