/**
 * antigravitySessionInput 单测 —— 会话入参构造（P3 第六刀的验收锚点）。
 *
 * 两段各有事故形态：
 *   · `_meta.systemPrompt` 只在「初始化 prompt + 配了 systemPrompt」时出现 —— 无条件写会让
 *     引擎把首轮当「带附加指令」，行为分叉；空白 systemPrompt 也不该写。
 *   · 附件里图片内联、非图片降级 `resource_link`；**空内容必须抛错**（空 prompt 会被引擎拒）。
 */
import { describe, expect, it, vi } from 'vitest';

import { buildPromptBlocks, buildSessionParams } from './antigravitySessionInput';

describe('buildSessionParams', () => {
  it('基础参数：cwd + mcpServers 恒在；无附加目录/无 systemPrompt 时不写可选键', () => {
    expect(buildSessionParams({ cwd: '/repo' }, false)).toEqual({ cwd: '/repo', mcpServers: [] });
  });

  it('extraDirs 非空才写 additionalDirectories', () => {
    expect(buildSessionParams({ cwd: '/repo', extraDirs: ['/a', '/b'] }, false)).toEqual({
      cwd: '/repo',
      mcpServers: [],
      additionalDirectories: ['/a', '/b'],
    });
    // 空数组 = 不写（否则引擎会看到「有附加目录但为空」的怪状态）。
    expect('additionalDirectories' in buildSessionParams({ cwd: '/repo', extraDirs: [] }, false)).toBe(false);
  });

  it('★ systemPrompt 只在 initializeSystemPrompt=true 且非空白时注入；内容要 trim', () => {
    const injected = buildSessionParams({ cwd: '/repo', systemPrompt: '  你是助手  ' }, true);
    expect(injected._meta).toEqual({ antigravity: { systemPrompt: { append: '你是助手' } } });
    // 未初始化 prompt：不注入。
    expect('_meta' in buildSessionParams({ cwd: '/repo', systemPrompt: '你是助手' }, false)).toBe(false);
    // 空白：不注入。
    expect('_meta' in buildSessionParams({ cwd: '/repo', systemPrompt: '   ' }, true)).toBe(false);
  });
});

describe('buildPromptBlocks', () => {
  it('正文 + 图片内联 + 非图片降级 resource_link', () => {
    const blocks = buildPromptBlocks({
      text: '看这两张',
      attachments: ['/tmp/a.png', '/tmp/b.txt'],
      readImage: (path) => (path.endsWith('.png') ? { data: 'BASE64', mediaType: 'image/png' } : undefined),
    });
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toEqual({ type: 'text', text: '看这两张' });
    expect(blocks[1]).toMatchObject({ type: 'image', data: 'BASE64', mimeType: 'image/png' });
    // 非图片降级为 resource_link（文件名取 basename）。
    expect(blocks[2]).toMatchObject({ type: 'resource_link', name: 'b.txt' });
    expect(String((blocks[2] as { uri: string }).uri)).toContain('/tmp/b.txt');
  });

  it('空白正文 + 无附件 → 抛错（空 prompt 会被引擎拒）', () => {
    expect(() => buildPromptBlocks({ text: '   ', readImage: () => undefined })).toThrow(/空内容/);
  });

  it('正文空白但有附件 → 不写 text 块，仍然可发送', () => {
    const readImage = vi.fn(() => ({ data: 'X', mediaType: 'image/png' }));
    const blocks = buildPromptBlocks({ text: '   ', attachments: ['/tmp/a.png'], readImage });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: 'image' });
    expect(readImage).toHaveBeenCalledWith('/tmp/a.png');
  });
});
