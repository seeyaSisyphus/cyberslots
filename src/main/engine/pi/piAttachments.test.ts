import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectPiImages, formatPiAttachmentNotes, piToolStartContent } from './piAttachments';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('piAttachments helpers', () => {
  it('builds execute and edit tool start content cleanly', () => {
    expect(piToolStartContent('execute', { command: 'npm test' })).toEqual({ command: 'npm test' });
    expect(piToolStartContent('execute', {})).toBeUndefined();
    expect(
      piToolStartContent('edit', { path: 'a.ts', edits: [{ oldText: 'old', newText: 'new' }] }),
    ).toEqual({ diff: { path: 'a.ts', oldText: 'old', newText: 'new' } });
    expect(
      piToolStartContent('edit', { path: 'b.ts', content: 'hello' }),
    ).toEqual({ diff: { path: 'b.ts', newText: 'hello' } });
    expect(piToolStartContent('write', { path: 'b.ts' })).toBeUndefined();
  });

  it('inlines supported images and lists non-inlined files in notes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-attach-'));
    tempDirs.push(dir);
    const gifPath = join(dir, 'sample.gif');
    const txtPath = join(dir, 'notes.txt');
    const missingPng = join(dir, 'missing.png');
    writeFileSync(gifPath, Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
    writeFileSync(txtPath, 'hello');

    const { blocks, inlined } = collectPiImages([gifPath, txtPath, missingPng]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.mimeType).toBe('image/gif');
    expect(inlined.has(gifPath)).toBe(true);
    expect(inlined.has(txtPath)).toBe(false);

    const notes = formatPiAttachmentNotes([gifPath, txtPath, missingPng], inlined);
    expect(notes).toContain(txtPath);
    expect(notes).toContain(missingPng);
    expect(notes).not.toContain(gifPath);
    expect(formatPiAttachmentNotes([gifPath], inlined)).toBeUndefined();
  });
});
