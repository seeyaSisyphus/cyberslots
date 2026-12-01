import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { createDarwinLaunchAgentBackend } from './autostart/darwin';
import {
  DARWIN_LAUNCH_AGENT_LABEL,
  buildLaunchAgentPlist,
  darwinAutostartEnabled,
  darwinLaunchAgentPath,
  healDarwinAutostart,
  isLaunchAgentDisabledOverride,
  parseLaunchAgentPlist,
  setDarwinAutostartEnabled,
} from './darwinAutostart';

let homeDir = '';

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'cyberslots-darwin-autostart-'));
});

afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
});

describe('darwinAutostart', () => {
  it('builds XML-escaped LaunchAgent plist and round-trips ProgramArguments', () => {
    const execPath = "/Applications/Cyber's & Slots.app/Contents/MacOS/CyberSlots";
    const xml = buildLaunchAgentPlist(execPath);
    expect(xml).toContain('<key>LimitLoadToSessionType</key>');
    expect(xml).toContain('<string>Aqua</string>');

    const parsed = parseLaunchAgentPlist(xml);
    expect(parsed).toEqual({
      label: DARWIN_LAUNCH_AGENT_LABEL,
      programArguments: [execPath],
      disabled: false,
      runAtLoad: true,
    });
  });

  it('detects launchctl print-disabled overrides accurately', () => {
    const out = [
      'disabled services = {',
      '\t"com.apple.other" => true',
      `\t"${DARWIN_LAUNCH_AGENT_LABEL}" => disabled`,
      '}',
    ].join('\n');
    expect(isLaunchAgentDisabledOverride(out)).toBe(true);
    expect(isLaunchAgentDisabledOverride('"com.cyberslots.desktop" => false')).toBe(false);
  });

  it('enables, reads, disables LaunchAgent cleanly with mocked launchctl', () => {
    const execLaunchctl = vi.fn(() => ({ ok: true, stdout: '', stderr: '' }));
    const execPath = '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots';
    const ports = {
      homeDir,
      execPath,
      uid: 501,
      platform: 'darwin' as const,
      execLaunchctl,
    };

    expect(darwinAutostartEnabled(ports)).toBe(false);

    setDarwinAutostartEnabled(true, ports);
    const plist = darwinLaunchAgentPath(homeDir);
    expect(existsSync(plist)).toBe(true);
    expect(darwinAutostartEnabled(ports)).toBe(true);
    expect(execLaunchctl).toHaveBeenCalledWith(['enable', `gui/501/${DARWIN_LAUNCH_AGENT_LABEL}`]);
    expect(execLaunchctl).not.toHaveBeenCalledWith(['bootout', 'gui/501', plist]);
    expect(execLaunchctl).not.toHaveBeenCalledWith(['bootstrap', 'gui/501', plist]);

    execLaunchctl.mockClear();
    setDarwinAutostartEnabled(false, ports);
    expect(execLaunchctl).toHaveBeenCalledWith(['disable', `gui/501/${DARWIN_LAUNCH_AGENT_LABEL}`]);
    expect(execLaunchctl).not.toHaveBeenCalledWith(['bootout', 'gui/501', plist]);
    expect(existsSync(plist)).toBe(false);
    expect(darwinAutostartEnabled(ports)).toBe(false);
  });

  it('healDarwinAutostart updates moved binary path without resurrecting OS-disabled entries', () => {
    const oldExec = '/Users/alice/Downloads/CyberSlots.app/Contents/MacOS/CyberSlots';
    const newExec = '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots';
    const execLaunchctl = vi.fn(() => ({ ok: true, stdout: '', stderr: '' }));

    setDarwinAutostartEnabled(true, {
      homeDir,
      execPath: oldExec,
      uid: 501,
      platform: 'darwin',
      execLaunchctl,
    });

    expect(
      healDarwinAutostart({
        homeDir,
        execPath: newExec,
        uid: 501,
        platform: 'darwin',
        execLaunchctl,
      }),
    ).toBe(true);
    expect(readFileSync(darwinLaunchAgentPath(homeDir), 'utf8')).toContain(newExec);

    // OS-disabled override must NOT be resurrected or overwritten.
    writeFileSync(
      darwinLaunchAgentPath(homeDir),
      buildLaunchAgentPlist(oldExec),
      'utf8',
    );
    const disabledLaunchctl = vi.fn(() => ({
      ok: true,
      stdout: `"${DARWIN_LAUNCH_AGENT_LABEL}" => true`,
      stderr: '',
    }));
    expect(darwinAutostartEnabled({
      homeDir,
      execPath: newExec,
      uid: 501,
      platform: 'darwin',
      execLaunchctl: disabledLaunchctl,
    })).toBe(false);
    expect(
      healDarwinAutostart({
        homeDir,
        execPath: newExec,
        uid: 501,
        platform: 'darwin',
        execLaunchctl: disabledLaunchctl,
      }),
    ).toBe(false);
    expect(readFileSync(darwinLaunchAgentPath(homeDir), 'utf8')).toContain(oldExec);
  });

  it('backend clears legacy login items on disable and gates writes on isPackaged', () => {
    const setEnabled = vi.fn();
    const heal = vi.fn();
    const clearLegacyLoginItems = vi.fn();
    let packaged = false;

    const backend = createDarwinLaunchAgentBackend({
      isPackaged: () => packaged,
      readEnabled: () => false,
      setEnabled,
      heal,
      clearLegacyLoginItems,
    });

    backend.setEnabled(true);
    backend.heal();
    expect(setEnabled).not.toHaveBeenCalled();
    expect(heal).not.toHaveBeenCalled();

    packaged = true;
    backend.setEnabled(false);
    expect(setEnabled).toHaveBeenCalledWith(false);
    expect(clearLegacyLoginItems).toHaveBeenCalledTimes(1);
    backend.setEnabled(true);
    expect(clearLegacyLoginItems).toHaveBeenCalledTimes(2);
    backend.heal();
    expect(heal).toHaveBeenCalledTimes(1);
  });
});
