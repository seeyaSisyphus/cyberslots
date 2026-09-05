import { describe, expect, it } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { buildSessionExportContent, buildSessionJson, buildSessionMarkdown, buildSessionPlainText } from './sessionExport';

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

  it('respects includeThinking and includeTools filters', () => {
    const messages = [
      { kind: 'thinking', id: 'th1', turnId: 1, text: 'deep thoughts', createdAt: 2 },
      { kind: 'tool_call', id: 't1', turnId: 1, title: 'run tests', toolKind: 'execute', status: 'completed', createdAt: 3 },
    ] as UnifiedMessage[];
    const withAll = buildSessionMarkdown(meta, messages);
    expect(withAll).toContain('Thinking');
    expect(withAll).toContain('deep thoughts');
    expect(withAll).toContain('### Tool');

    const without = buildSessionMarkdown(meta, messages, { includeThinking: false, includeTools: false });
    expect(without).not.toContain('Thinking');
    expect(without).not.toContain('deep thoughts');
    expect(without).not.toContain('### Tool');
  });

  it('exports valid formatted JSON', () => {
    const messages = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'world', createdAt: 2 },
    ] as UnifiedMessage[];
    const jsonStr = buildSessionJson(meta, messages);
    const parsed = JSON.parse(jsonStr);
    expect(parsed.version).toBe(1);
    expect(parsed.session.id).toBe('s1');
    expect(parsed.messages).toHaveLength(2);
  });

  it('exports readable plain text', () => {
    const messages = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'world', createdAt: 2 },
    ] as UnifiedMessage[];
    const txt = buildSessionPlainText(meta, messages);
    expect(txt).toContain('测试会话');
    expect(txt).toContain('[User]\nhello');
    expect(txt).toContain('[Assistant]\nworld');
  });

  it('dispatches format via buildSessionExportContent', () => {
    const messages = [{ kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 }] as UnifiedMessage[];
    expect(buildSessionExportContent(meta, messages, { format: 'json' })).toContain('"version": 1');
    expect(buildSessionExportContent(meta, messages, { format: 'text' })).toContain('[User]\nhi');
    expect(buildSessionExportContent(meta, messages, { format: 'markdown' })).toContain('## User\n\nhi');
  });
});
