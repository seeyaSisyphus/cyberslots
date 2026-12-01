import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { createDarwinLaunchAgentBackend } from './autostart/darwin';
import {
  DARWIN_LAUNCH_AGENT_LABEL,
  buildLaunchAgentPlist,
  darwinAutostartEnabled,
  darwinAutostartState,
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

  it('reports unknown when launchctl print-disabled fails and never touches plist during heal; setEnabled throws on launchctl error', () => {
    const oldExec = '/Users/alice/Downloads/CyberSlots.app/Contents/MacOS/CyberSlots';
    const newExec = '/Applications/CyberSlots.app/Contents/MacOS/CyberSlots';
    const plistPath = darwinLaunchAgentPath(homeDir);
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, buildLaunchAgentPlist(oldExec), 'utf8');

    const failLaunchctl = vi.fn(() => ({ ok: false, stdout: '', stderr: 'Domain does not support specified action' }));
    const ports = {
      homeDir,
      execPath: newExec,
      uid: 501,
      platform: 'darwin' as const,
      execLaunchctl: failLaunchctl,
    };

    expect(darwinAutostartState(ports)).toBe('unknown');
    expect(darwinAutostartEnabled(ports)).toBe(false);
    expect(healDarwinAutostart(ports)).toBe(false);
    expect(readFileSync(plistPath, 'utf8')).toContain(oldExec);

    expect(() => setDarwinAutostartEnabled(true, ports)).toThrow(/launchctl enable failed/u);
    expect(readFileSync(plistPath, 'utf8')).toContain(oldExec);

    expect(() => setDarwinAutostartEnabled(false, ports)).toThrow(/launchctl disable failed/u);
    expect(readFileSync(plistPath, 'utf8')).toContain(oldExec);

    // 首次启用但无旧文件时，enable 失败必须删掉新写的 plist（不遗留）。
    rmSync(plistPath, { force: true });
    expect(() => setDarwinAutostartEnabled(true, ports)).toThrow(/launchctl enable failed/u);
    expect(existsSync(plistPath)).toBe(false);

    // 缺失 RunAtLoad 按 false 处理；损坏 XML 判 unknown，heal 不覆写损坏文件。
    const withoutRunAtLoad = buildLaunchAgentPlist(oldExec).replace(/\t<key>RunAtLoad<\/key>\s*<true\/>\n?/u, '');
    expect(parseLaunchAgentPlist(withoutRunAtLoad)?.runAtLoad).toBe(false);
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, '<plist><dict><broken', 'utf8');
    expect(darwinAutostartState({ ...ports, execLaunchctl: () => ({ ok: true, stdout: '', stderr: '' }) })).toBe('unknown');
    expect(healDarwinAutostart({ ...ports, execLaunchctl: () => ({ ok: true, stdout: '', stderr: '' }) })).toBe(false);
    expect(readFileSync(plistPath, 'utf8')).toBe('<plist><dict><broken');
  });

  it('refuses to overwrite or delete a plist that cannot be backed up', () => {
    const plistPath = darwinLaunchAgentPath(homeDir);
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, buildLaunchAgentPlist('/Applications/Old.app/Contents/MacOS/CyberSlots'), 'utf8');
    const writeFileAtomicSync = vi.fn();
    const rmSync = vi.fn();
    const execLaunchctl = vi.fn(() => ({ ok: true, stdout: '', stderr: '' }));
    const ports = {
      homeDir,
      execPath: '/Applications/New.app/Contents/MacOS/CyberSlots',
      uid: 501,
      platform: 'darwin' as const,
      execLaunchctl,
      readFileSync: () => { throw new Error('EACCES'); },
      writeFileAtomicSync,
      rmSync,
    };
    expect(() => setDarwinAutostartEnabled(true, ports)).toThrow(/unreadable LaunchAgent plist/u);
    expect(() => setDarwinAutostartEnabled(false, ports)).toThrow(/unreadable LaunchAgent plist/u);
    expect(writeFileAtomicSync).not.toHaveBeenCalled();
    expect(rmSync).not.toHaveBeenCalled();
    expect(execLaunchctl).not.toHaveBeenCalled();
  });

  it('migrates legacy Electron openAtLogin into LaunchAgent on heal and reflects legacy status when plist absent', () => {
    let hasPlist = false;
    let enabled = false;
    let legacyOpenAtLogin = true;
    const setEnabled = vi.fn((val: boolean) => {
      enabled = val;
      hasPlist = val;
    });
    const heal = vi.fn();
    const clearLegacyLoginItems = vi.fn(() => {
      legacyOpenAtLogin = false;
    });

    const backend = createDarwinLaunchAgentBackend({
      isPackaged: () => true,
      readEnabled: () => enabled,
      readState: () => (hasPlist ? 'enabled' : 'disabled'),
      hasPlist: () => hasPlist,
      readLegacyOpenAtLogin: () => legacyOpenAtLogin,
      setEnabled,
      heal,
      clearLegacyLoginItems,
    });

    expect(backend.readEnabled()).toBe(true);
    backend.heal();
    expect(setEnabled).toHaveBeenCalledWith(true);
    expect(clearLegacyLoginItems).toHaveBeenCalledTimes(1);
    expect(heal).not.toHaveBeenCalled();
    expect(backend.readEnabled()).toBe(true);
    expect(legacyOpenAtLogin).toBe(false);
  });
});
