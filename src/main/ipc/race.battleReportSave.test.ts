import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { showSaveDialog, fromWebContents, getFocusedWindow, writeFileMock, getPathMock } = vi.hoisted(() => ({
  showSaveDialog: vi.fn(),
  fromWebContents: vi.fn(() => undefined),
  getFocusedWindow: vi.fn(() => undefined),
  writeFileMock: vi.fn(),
  getPathMock: vi.fn(() => '/mock-docs'),
}));

vi.mock('electron', () => ({
  app: { getPath: getPathMock },
  BrowserWindow: { fromWebContents, getFocusedWindow },
  dialog: { showSaveDialog },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    promises: { ...actual.promises, writeFile: writeFileMock },
  };
});

import { IPC } from '@shared/ipc';
import { resetDialogDirMemory } from '../dialogDir';
import { registerRaceIpc } from './race.ipc';
import type { IpcRegisterContext } from './types';

describe('IPC.raceBattleReportSave', () => {
  let handler: ((e: unknown, req: unknown) => Promise<{ canceled: boolean; path?: string; error?: string }>) | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetDialogDirMemory();
    handler = null;
    const ipcHandleMod = await import('../util/ipcHandle');
    vi.spyOn(ipcHandleMod, 'handleIpc').mockImplementation((ch, fn) => {
      if (ch === IPC.raceBattleReportSave) {
        handler = fn as unknown as typeof handler;
      }
    });
    registerRaceIpc({ race: {}, apps: {} } as unknown as IpcRegisterContext);
    expect(handler).not.toBeNull();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects invalid payloads without opening the save dialog', async () => {
    const res1 = await handler!({ sender: {} }, { filename: 'a.png', ext: 'exe', data: new Uint8Array([1]) });
    const res2 = await handler!({ sender: {} }, { filename: 'a.png', ext: 'png', data: new Uint8Array() });
    const res3 = await handler!({ sender: {} }, { filename: 'a.png', ext: 'png', data: 'not-bytes' });
    expect(res1.error).toBe('invalid_export_payload');
    expect(res2.error).toBe('invalid_export_payload');
    expect(res3.error).toBe('invalid_export_payload');
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it('returns canceled without writing when user dismisses the dialog', async () => {
    showSaveDialog.mockResolvedValueOnce({ canceled: true });
    const res = await handler!({ sender: {} }, { filename: '../evil:report', ext: 'png', data: new Uint8Array([1, 2, 3]) });
    expect(res).toEqual({ canceled: true });
    expect(showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: join('/mock-docs', 'evil_report.png') }),
    );
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it('writes bytes after user confirms, remembers the chosen directory, and reports write errors', async () => {
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/saved/dir/race.png' });
    writeFileMock.mockResolvedValueOnce(undefined);
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const ok = await handler!({ sender: {} }, { filename: 'race.png', ext: 'png', data: bytes });
    expect(ok).toEqual({ canceled: false, path: '/saved/dir/race.png' });
    expect(writeFileMock).toHaveBeenCalledWith('/saved/dir/race.png', Buffer.from(bytes));

    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/saved/dir/race.md' });
    writeFileMock.mockRejectedValueOnce(new Error('ENOSPC'));
    const fail = await handler!({ sender: {} }, { filename: 'race.md', ext: 'md', data: new Uint8Array([35, 32]) });
    expect(showSaveDialog).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultPath: join('/saved', 'dir', 'race.md') }),
    );
    expect(fail).toEqual({ canceled: false, error: 'ENOSPC' });
  });
});
