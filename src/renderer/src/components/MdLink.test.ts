// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { parseLocalFileHref } from './MdLink';

describe('parseLocalFileHref', () => {
  it('parses path:line:col', () => {
    expect(parseLocalFileHref('src/renderer/src/App.tsx:12:3')).toMatchObject({
      path: 'src/renderer/src/App.tsx',
      line: 12,
      column: 3,
    });
  });

  it('parses path#L ranges', () => {
    expect(parseLocalFileHref('src/a.ts#L10-L20')).toMatchObject({
      path: 'src/a.ts',
      line: 10,
      endLine: 20,
    });
  });

  it('parses file:///C:/ paths and strips leading slash before drive', () => {
    expect(parseLocalFileHref('file:///C:/work/app.ts:5')).toMatchObject({
      path: 'C:/work/app.ts',
      line: 5,
    });
  });

  it('rejects non-file config-like strings', () => {
    expect(parseLocalFileHref('reasoning: true')).toBeNull();
    expect(parseLocalFileHref('chain_valid')).toBeNull();
  });
});
