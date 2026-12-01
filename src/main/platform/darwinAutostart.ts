/**
 * darwinAutostart.ts —— macOS 开机自启实现（LaunchAgent plist）。
 *
 * 落点：`~/Library/LaunchAgents/com.cyberslots.desktop.plist`。
 * 纯 Node 模块（不 import electron），便于用临时目录与注入 launchctl 端口完整单测。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { log } from '../log/logger';
import { writeFileAtomicSync } from '../util/atomicFile';

export const DARWIN_LAUNCH_AGENT_LABEL = 'com.cyberslots.desktop';
export const DARWIN_PLIST_FILENAME = 'com.cyberslots.desktop.plist';
export const DARWIN_LAUNCH_AGENT_MARKER = '<!-- cyberslots:autostart -->';

export interface LaunchctlResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface DarwinAutostartPorts {
  homeDir: string;
  execPath: string;
  label?: string;
  uid?: number;
  platform?: NodeJS.Platform;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string, encoding: BufferEncoding) => string;
  mkdirSync?: (path: string, opts: { recursive: boolean }) => void;
  rmSync?: (path: string, opts: { force: boolean }) => void;
  writeFileAtomicSync?: (path: string, content: string) => void;
  execLaunchctl?: (args: string[]) => LaunchctlResult;
}

export interface ParsedLaunchAgent {
  label?: string;
  programArguments: string[];
  disabled: boolean;
  runAtLoad: boolean;
}

function escapePlistString(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapePlistString(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function defaultExecLaunchctl(args: string[]): LaunchctlResult {
  if (process.platform !== 'darwin') {
    return { ok: false, stdout: '', stderr: '' };
  }
  try {
    const stdout = execFileSync('/bin/launchctl', args, {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout ?? '', stderr: '' };
  } catch (err) {
    const stderr = err instanceof Error ? err.message : String(err);
    return { ok: false, stdout: '', stderr };
  }
}

/** Resolve plist file path inside `~/Library/LaunchAgents/`. */
export function darwinLaunchAgentPath(homeDir: string = homedir()): string {
  return join(homeDir, 'Library', 'LaunchAgents', DARWIN_PLIST_FILENAME);
}

/** Build macOS LaunchAgent plist XML launching cyberSlots binary at Aqua GUI login. */
export function buildLaunchAgentPlist(
  execPath: string,
  label: string = DARWIN_LAUNCH_AGENT_LABEL,
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
${DARWIN_LAUNCH_AGENT_MARKER}
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${escapePlistString(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${escapePlistString(execPath)}</string>
\t</array>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>LimitLoadToSessionType</key>
\t<string>Aqua</string>
\t<key>ProcessType</key>
\t<string>Interactive</string>
</dict>
</plist>
`;
}

/** Parse key fields out of our LaunchAgent plist XML; returns null when malformed. */
export function parseLaunchAgentPlist(xml: string): ParsedLaunchAgent | null {
  if (!xml.includes('<plist') || !xml.includes('<dict>')) return null;

  const labelMatch = /<key>Label<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(xml);
  const argsBlock = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml);
  if (!argsBlock?.[1]) return null;

  const programArguments: string[] = [];
  for (const match of argsBlock[1].matchAll(/<string>([\s\S]*?)<\/string>/g)) {
    programArguments.push(unescapePlistString(match[1] ?? ''));
  }
  if (programArguments.length === 0 || !programArguments[0]) return null;

  const disabledMatch = /<key>Disabled<\/key>\s*<(true|false)\s*\/>/i.exec(xml);
  const runAtLoadMatch = /<key>RunAtLoad<\/key>\s*<(true|false)\s*\/>/i.exec(xml);
  return {
    label: labelMatch?.[1] !== undefined ? unescapePlistString(labelMatch[1]) : undefined,
    programArguments,
    disabled: disabledMatch?.[1]?.toLowerCase() === 'true',
    runAtLoad: runAtLoadMatch?.[1] ? runAtLoadMatch[1].toLowerCase() === 'true' : true,
  };
}

/** Check `launchctl print-disabled gui/<uid>` output for an OS-level disabled override. */
export function isLaunchAgentDisabledOverride(
  stdout: string,
  label: string = DARWIN_LAUNCH_AGENT_LABEL,
): boolean {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*["']?${escaped}["']?\\s*=>\\s*(true|disabled)\\b`, 'im');
  return pattern.test(stdout);
}

function guiDomain(ports: DarwinAutostartPorts): string | null {
  const uid = ports.uid ?? process.getuid?.();
  return typeof uid === 'number' && uid >= 0 ? `gui/${uid}` : null;
}

function resolvePorts(overrides: Partial<DarwinAutostartPorts> = {}) {
  return {
    homeDir: overrides.homeDir ?? homedir(),
    execPath: overrides.execPath ?? process.execPath,
    label: overrides.label ?? DARWIN_LAUNCH_AGENT_LABEL,
    uid: overrides.uid ?? process.getuid?.(),
    platform: overrides.platform ?? process.platform,
    existsSync: overrides.existsSync ?? existsSync,
    readFileSync: overrides.readFileSync ?? ((p: string, enc: BufferEncoding) => readFileSync(p, enc)),
    mkdirSync: overrides.mkdirSync ?? ((p: string, opts: { recursive: boolean }) => mkdirSync(p, opts)),
    rmSync: overrides.rmSync ?? ((p: string, opts: { force: boolean }) => rmSync(p, opts)),
    writeFileAtomicSync: overrides.writeFileAtomicSync ?? writeFileAtomicSync,
    execLaunchctl: overrides.execLaunchctl ?? defaultExecLaunchctl,
  };
}

/** Query whether macOS LaunchAgent autostart is currently enabled. */
export function darwinAutostartEnabled(overrides: Partial<DarwinAutostartPorts> = {}): boolean {
  const ports = resolvePorts(overrides);
  const plistPath = darwinLaunchAgentPath(ports.homeDir);
  if (!ports.existsSync(plistPath)) return false;

  let text = '';
  try {
    text = ports.readFileSync(plistPath, 'utf8');
  } catch {
    return false;
  }
  const parsed = parseLaunchAgentPlist(text);
  if (!parsed || parsed.disabled || !parsed.runAtLoad) return false;

  const domain = guiDomain(ports);
  if (domain && (ports.platform === 'darwin' || overrides.execLaunchctl)) {
    const res = ports.execLaunchctl(['print-disabled', domain]);
    if (res.ok && isLaunchAgentDisabledOverride(res.stdout, ports.label)) {
      return false;
    }
  }
  return true;
}

/** Enable or disable macOS LaunchAgent autostart cleanly without killing the active app process. */
export function setDarwinAutostartEnabled(
  enabled: boolean,
  overrides: Partial<DarwinAutostartPorts> = {},
): void {
  const ports = resolvePorts(overrides);
  const plistPath = darwinLaunchAgentPath(ports.homeDir);
  const domain = guiDomain(ports);

  if (enabled) {
    ports.mkdirSync(dirname(plistPath), { recursive: true });
    ports.writeFileAtomicSync(plistPath, buildLaunchAgentPlist(ports.execPath, ports.label));
    if (domain && (ports.platform === 'darwin' || overrides.execLaunchctl)) {
      const enableRes = ports.execLaunchctl(['enable', `${domain}/${ports.label}`]);
      if (!enableRes.ok) {
        log.warn('app.autostart', 'launchctl enable reported error', {
          label: ports.label,
          stderr: enableRes.stderr,
        });
      }
      // Do NOT `bootout` + `bootstrap`: if this app was launched by launchd, `bootout`
      // terminates the current process, and `bootstrap` with RunAtLoad immediately spawns
      // a duplicate instance stealing focus. LaunchAgent takes effect cleanly at next login.
    }
    return;
  }

  // Delete plist first and disable the service target; NEVER `bootout` the running app job
  // because launchd would SIGTERM the active CyberSlots process before rmSync completes.
  if (ports.existsSync(plistPath)) {
    ports.rmSync(plistPath, { force: true });
  }
  if (domain && (ports.platform === 'darwin' || overrides.execLaunchctl)) {
    const disableRes = ports.execLaunchctl(['disable', `${domain}/${ports.label}`]);
    if (!disableRes.ok) {
      log.warn('app.autostart', 'launchctl disable reported error', {
        label: ports.label,
        stderr: disableRes.stderr,
      });
    }
  }
}

/**
 * Self-heal existing LaunchAgent plist when the app bundle path moved/upgraded.
 * Never resurrects missing or disabled autostart entries.
 */
export function healDarwinAutostart(overrides: Partial<DarwinAutostartPorts> = {}): boolean {
  const ports = resolvePorts(overrides);
  const plistPath = darwinLaunchAgentPath(ports.homeDir);
  if (!ports.existsSync(plistPath)) return false;

  let text = '';
  try {
    text = ports.readFileSync(plistPath, 'utf8');
  } catch {
    return false;
  }
  const parsed = parseLaunchAgentPlist(text);
  if (!parsed || parsed.disabled || !parsed.runAtLoad) return false;

  const domain = guiDomain(ports);
  if (domain && (ports.platform === 'darwin' || overrides.execLaunchctl)) {
    const res = ports.execLaunchctl(['print-disabled', domain]);
    if (res.ok && isLaunchAgentDisabledOverride(res.stdout, ports.label)) {
      return false;
    }
  }

  if (parsed.programArguments[0] === ports.execPath) return false;
  ports.writeFileAtomicSync(plistPath, buildLaunchAgentPlist(ports.execPath, ports.label));
  log.info('app.startup', 'darwin LaunchAgent healed for updated app path', {
    previous: parsed.programArguments[0],
    current: ports.execPath,
  });
  return true;
}
