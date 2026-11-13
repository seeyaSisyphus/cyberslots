/**
 * piAdapterInputs 单测 —— 启动参数 / 消息模型 slug / 开卡正文（P3 第九刀）。
 *
 * 钉住三条历史形态：
 *   · resume 优先于 fork；模型/思考档 trim 后才判断，思考档缺省必须 `max`；
 *   · 消息缺 provider 或 model 任一半 → 回落会话模型（不许拼出 `provider/`）；
 *   · edit 开卡正文：diff 三件套优先，其次「写入内容 + path」，两者不全就不给正文。
 */
import { describe, expect, it } from 'vitest';

import { buildPiLaunchArgs, piMessageModelSlug, piToolStartContent } from './piAdapterInputs';

describe('buildPiLaunchArgs', () => {
  it('基础参数恒在；无 model/无 resume → 只有 mode/session-dir/thinking', () => {
    expect(buildPiLaunchArgs({ sessionDir: '/s' })).toEqual([
      '--mode', 'rpc', '--session-dir', '/s', '--thinking', 'max',
    ]);
  });

  it('★ resume 优先于 fork（两者都给只带 --session）', () => {
    const args = buildPiLaunchArgs({ sessionDir: '/s', resumePath: '/r.json', forkFrom: '/f.json' });
    expect(args).toContain('--session');
    expect(args).toContain('/r.json');
    expect(args).not.toContain('--fork');
  });

  it('fork 只在没有 resume 时出现', () => {
    expect(buildPiLaunchArgs({ sessionDir: '/s', forkFrom: '/f.json' })).toEqual([
      '--mode', 'rpc', '--session-dir', '/s', '--fork', '/f.json', '--thinking', 'max',
    ]);
  });

  it('★ 模型/思考档 trim 后为空不写；显式档位覆盖 max；system-prompt 传原文', () => {
    const args = buildPiLaunchArgs({
      sessionDir: '/s',
      modelId: '  ',
      effort: ' low ',
      systemPrompt: '  你是助手  ',
    });
    expect(args).not.toContain('--model');
    expect(args[args.indexOf('--thinking') + 1]).toBe('low');
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe('  你是助手  ');
    // 空白 systemPrompt 不追加。
    expect(buildPiLaunchArgs({ sessionDir: '/s', systemPrompt: '   ' })).not.toContain('--append-system-prompt');
  });
});

describe('piMessageModelSlug', () => {
  it('provider + model 都在 → 拼成 provider/model', () => {
    expect(piMessageModelSlug({ provider: 'wb', model: 'deepseek-flash' }, 'fallback')).toBe('wb/deepseek-flash');
  });

  it('★ 缺任一半 → 回落会话模型（不拼半截 provider/）', () => {
    expect(piMessageModelSlug({ provider: 'wb' }, 'fallback')).toBe('fallback');
    expect(piMessageModelSlug({ model: 'x' }, 'fallback')).toBe('fallback');
    expect(piMessageModelSlug({}, '')).toBeUndefined();
  });
});

describe('piToolStartContent', () => {
  it('execute 只认 command；没有则不给正文', () => {
    expect(piToolStartContent('execute', { command: 'ls' })).toEqual({ command: 'ls' });
    expect(piToolStartContent('execute', {})).toBeUndefined();
    expect(piToolStartContent('execute', { command: '' })).toBeUndefined();
  });

  it('★ edit：diff 三件套优先（含 oldText）', () => {
    const content = piToolStartContent('edit', {
      path: 'a.ts',
      edits: [{ oldText: 'old', newText: 'new' }],
    });
    expect(content).toEqual({ diff: { path: 'a.ts', oldText: 'old', newText: 'new' } });
  });

  it('★ edit：没有 diff 时用写入内容 + path；缺 path 就不给正文', () => {
    const written = piToolStartContent('edit', { path: 'a.ts', content: 'written' });
    expect(written).toEqual({ diff: { path: 'a.ts', newText: 'written' } });
    expect(piToolStartContent('edit', { content: 'written' })).toBeUndefined();
  });

  it('其它 kind → 不给正文', () => {
    expect(piToolStartContent('read', { path: 'a.ts' })).toBeUndefined();
  });
});
