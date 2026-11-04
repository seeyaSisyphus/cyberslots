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
});
