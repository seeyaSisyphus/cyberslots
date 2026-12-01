import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getAppPath: () => '/Applications/CyberSlots.app/Contents/Resources/app.asar',
    isPackaged: true,
  },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  DARWIN_WORKFLOW_NAME,
  buildDarwinQuickActionCommand,
  createDarwinFinderBackend,
  darwinWorkflowDir,
  resolveDarwinAppBundle,
} from './contextMenu/backends/darwin';
import type { ContextMenuEnv } from './contextMenu/env';

let homeDir = '';

function darwinEnv(overrides: Partial<ContextMenuEnv> = {}): ContextMenuEnv {
  return {
    platform: 'darwin',
    isLinux: false,
    home: homeDir,
    desktopEnv: undefined,
    appImage: undefined,
    execPath: '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
    appPath: '/Applications/CyberSlots.app/Contents/Resources/app.asar',
    isPackaged: true,
    ...overrides,
  };
}

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'cyberslots-darwin-ctx-'));
});

afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
});

describe('contextMenu/backends/darwin', () => {
  it('resolves enclosing .app bundle path and quotes shell open arguments safely', () => {
    expect(resolveDarwinAppBundle('/Applications/CyberSlots.app/Contents/MacOS/CyberSlots')).toBe(
      '/Applications/CyberSlots.app',
    );
    expect(resolveDarwinAppBundle('/usr/local/bin/node')).toBeNull();

    const cmd = buildDarwinQuickActionCommand({
      execPath: "/Applications/Cyber's Slots.app/Contents/MacOS/CyberSlots",
      args: [],
    });
    expect(cmd).toContain("/usr/bin/open -a '/Applications/Cyber'\\''s Slots.app' \"$f\"");
    expect(cmd).toContain("/usr/bin/open -b 'com.cyberslots.desktop' \"$f\"");
  });

  it('enable writes Info.plist & document.wflow, probeStatus matches, disable removes owned bundle', async () => {
    const refreshServices = vi.fn(async () => {});
    const env = darwinEnv();
    const backend = createDarwinFinderBackend(env, { refreshServices });
    const dir = darwinWorkflowDir(env)!;

    expect(backend.supported()).toBe(true);
    expect(dir).toBe(join(homeDir, 'Library', 'Services', DARWIN_WORKFLOW_NAME));

    expect(await backend.probeStatus(false, 'zh')).toEqual({
      supported: true,
      enabled: false,
      pathMismatch: false,
    });

    expect(await backend.enable('en')).toEqual({ success: true });
    expect(refreshServices).toHaveBeenCalledTimes(1);

    const infoXml = readFileSync(join(dir, 'Contents', 'Info.plist'), 'utf8');
    const wflowXml = readFileSync(join(dir, 'Contents', 'document.wflow'), 'utf8');
    expect(infoXml).toContain('<string>Open with CyberSlots</string>');
    expect(infoXml).toContain('<string>public.folder</string>');
    expect(infoXml).toContain('<string>com.apple.finder</string>');
    expect(wflowXml).toContain('com.cyberslots.desktop.finder-open');
    expect(wflowXml).toContain('com.apple.RunShellScript');

    expect(await backend.probeStatus(false, 'en')).toEqual({
      supported: true,
      enabled: true,
      pathMismatch: false,
      registeredPath: env.execPath,
    });

    // Moving app bundle triggers pathMismatch.
    const movedBackend = createDarwinFinderBackend(
      darwinEnv({ execPath: '/Users/alice/Applications/CyberSlots.app/Contents/MacOS/CyberSlots' }),
      { refreshServices },
    );
    expect(await movedBackend.probeStatus(true, 'en')).toEqual({
      supported: true,
      enabled: true,
      pathMismatch: true,
      registeredPath: env.execPath,
    });

    expect(await backend.disable()).toEqual({ success: true });
    expect(existsSync(dir)).toBe(false);
    expect(refreshServices).toHaveBeenCalledTimes(2);
  });

  it('refuses to overwrite or delete unmanaged workflow bundle without CyberSlots marker', async () => {
    const env = darwinEnv();
    const dir = darwinWorkflowDir(env)!;
    mkdirSync(join(dir, 'Contents'), { recursive: true });
    writeFileSync(join(dir, 'Contents', 'Info.plist'), '<plist><dict></dict></plist>', 'utf8');
    writeFileSync(join(dir, 'Contents', 'document.wflow'), '<plist><dict></dict></plist>', 'utf8');

    const backend = createDarwinFinderBackend(env, { refreshServices: async () => {} });
    const status = await backend.probeStatus(true, 'zh');
    expect(status.queryFailed).toBe(true);
    expect(status.enabled).toBe(true);

    const enableRes = await backend.enable('zh');
    expect(enableRes.success).toBe(false);
    const disableRes = await backend.disable();
    expect(disableRes.success).toBe(false);
    expect(existsSync(dir)).toBe(true);
  });

  it('reports readOnly in dev mode and does not write workflow files', async () => {
    const env = darwinEnv({ isPackaged: false });
    const backend = createDarwinFinderBackend(env, { refreshServices: async () => {} });
    expect(await backend.probeStatus(true, 'zh')).toEqual({
      supported: true,
      enabled: false,
      pathMismatch: false,
      readOnly: true,
    });
    const res = await backend.enable('en');
    expect(res.success).toBe(false);
    expect(existsSync(darwinWorkflowDir(env)!)).toBe(false);
  });

  it('recovers from a half-written empty workflow directory without jamming', async () => {
    const env = darwinEnv();
    const dir = darwinWorkflowDir(env)!;
    mkdirSync(join(dir, 'Contents'), { recursive: true });

    const backend = createDarwinFinderBackend(env, { refreshServices: async () => {} });
    const status = await backend.probeStatus(false, 'zh');
    expect(status.queryFailed).toBeUndefined();
    expect(status.enabled).toBe(false);

    expect(await backend.enable('zh')).toEqual({ success: true });
    expect(existsSync(join(dir, 'Contents', 'Info.plist'))).toBe(true);
    expect(existsSync(join(dir, 'Contents', 'document.wflow'))).toBe(true);
  });
});
