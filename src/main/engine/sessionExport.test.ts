import { describe, expect, it } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { buildSessionMarkdown } from './sessionExport';

const meta = {
  id: 's1',
  engine: 'codex',
  title: '测试会话',
  cwd: '/tmp/proj',
  chatMode: 'work',
} as SessionMeta;

describe('buildSessionMarkdown', () => {
  it('renders user and assistant turns with metadata', () => {
    const messages = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'world', streaming: false, createdAt: 2 },
    ] as UnifiedMessage[];
    const md = buildSessionMarkdown(meta, messages);
    expect(md).toContain('# 测试会话');
    expect(md).toContain('## User');
    expect(md).toContain('hello');
    expect(md).toContain('## Assistant');
    expect(md).toContain('world');
  });

  it('summarizes tool calls without dumping raw payloads', () => {
    const messages = [
      {
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        title: 'run tests',
        toolKind: 'execute',
        toolName: 'bash',
        status: 'completed',
        content: { text: 'ok' },
        createdAt: 3,
      },
    ] as UnifiedMessage[];
    const md = buildSessionMarkdown(meta, messages);
    expect(md).toContain('Execute: bash');
    expect(md).toContain('ok');
  });
});
