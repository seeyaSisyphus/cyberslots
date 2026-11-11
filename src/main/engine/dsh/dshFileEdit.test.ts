import { describe, expect, it } from 'vitest';

import { dshToolCardParts } from './dshFileEdit';

describe('dshFileEdit · str_replace_editor view', () => {
  it('view 必须带文件路径 locations（否则文件卡丢失位置）', () => {
    const parts = dshToolCardParts(
      'str_replace_editor',
      JSON.stringify({ command: 'view', path: '/repo/src/a.ts' }),
      'edit',
    );
    expect(parts.toolKind).toBe('read');
    expect(parts.locations).toEqual(['/repo/src/a.ts']);
    expect(parts.content?.diff).toBeUndefined();
  });
});

describe('dshFileEdit · execute 命令原文', () => {
  it('JSON 入参解出 command，归因与命令卡共用 shell 原文', () => {
    const command = "cd /repo && python3 - <<'PY'\np='src/a.ts'\nopen(p,'w').write('x')\nPY";
    const parts = dshToolCardParts('bash', JSON.stringify({ command, description: 'write a' }), 'execute');
    expect(parts.content?.command).toBe(command);
  });

  it('非 JSON execute 入参保持原文，不做二次改写', () => {
    const parts = dshToolCardParts('bash', 'git status --short', 'execute');
    expect(parts.content?.command).toBe('git status --short');
  });

  it('JSON 入参提取真实展示目标 title（execute / read / search / fetch），避免卡标题退化为裸工具名', () => {
    expect(dshToolCardParts('bash', JSON.stringify({ command: 'npm run typecheck' }), 'execute').title).toBe('npm run typecheck');
    const readParts = dshToolCardParts('read', JSON.stringify({ file_path: '/repo/src/index.ts' }), 'read');
    expect(readParts.title).toBe('/repo/src/index.ts');
    expect(readParts.locations).toBeUndefined();
    const globParts = dshToolCardParts('glob', JSON.stringify({ pattern: 'src/**/*.ts', path: '/repo' }), 'search');
    expect(globParts.title).toBe('src/**/*.ts');
    expect(globParts.locations).toBeUndefined();
    const grepParts = dshToolCardParts('grep', JSON.stringify({ pattern: 'explainNpmFailure', path: 'src/main' }), 'search');
    expect(grepParts.title).toBe('explainNpmFailure');
    const fetchParts = dshToolCardParts('web_fetch', JSON.stringify({ url: 'https://example.com/docs' }), 'fetch');
    expect(fetchParts.title).toBe('https://example.com/docs');
  });
});

describe('dshFileEdit · apply_patch 路径提取', () => {
  it('★ 从 patch 头行提取 add/update/delete/move 路径并去重（变更归因）', () => {
    const input = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '*** Move to: src/b.ts',
      '*** Add File: src/c.ts',
      '*** Delete File: src/d.ts',
      '*** End Patch',
    ].join('\n');
    const parts = dshToolCardParts('apply_patch', JSON.stringify({ input }), 'edit');
    expect(parts.toolKind).toBe('edit');
    expect(parts.locations).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
  });

  it('无 input / 无头行：不猜路径（locations 缺省，卡面仍以原文展示）', () => {
    expect(dshToolCardParts('apply_patch', '{}', 'edit').locations).toBeUndefined();
    expect(dshToolCardParts('apply_patch', JSON.stringify({ input: '*** Begin Patch\n*** End Patch' }), 'edit').locations).toBeUndefined();
  });
});
