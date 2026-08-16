import { describe, expect, it } from 'vitest';

import type { DiffComment } from './types';
import { buildDiffCommentsPrompt, formatDiffComments, unsentDiffComments } from './diffComments';

const c = (over: Partial<DiffComment> = {}): DiffComment => ({
  id: 'c1',
  path: 'src/a.ts',
  line: 12,
  body: 'rename this',
  createdAt: 1,
  ...over,
});

describe('diffComments formatting', () => {
  it('formats file path, line and body as stable agent payload', () => {
    expect(formatDiffComments([c()])).toBe('File: src/a.ts\nLine: 12\nComment: rename this');
  });

  it('uses file scope for line 0 comments', () => {
    expect(formatDiffComments([c({ line: 0 })]).split('\n')[1]).toBe('Scope: file');
  });

  it('filters unsent comments and builds prompt', () => {
    const sent = c({ id: 'c2', sentAt: 2 });
    expect(unsentDiffComments([c(), sent]).map((x) => x.id)).toEqual(['c1']);
    expect(buildDiffCommentsPrompt('src/a.ts', [c()])).toContain('src/a.ts');
    expect(buildDiffCommentsPrompt('src/a.ts', [c()])).toContain('Line: 12');
  });
});
