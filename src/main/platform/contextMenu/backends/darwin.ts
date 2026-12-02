/**
 * contextMenu/backends/darwin.ts —— macOS Finder 快速操作（Quick Action / Services）后端。
 *
 * 落点：`~/Library/Services/Open with CyberSlots.workflow/`（Automator Services bundle）。
 * 通过 `NSSendFileTypes = ["public.folder", "public.directory"]` 与 `NSRequiredContext = com.apple.finder`
 * 限定仅在 Finder 目录右键菜单「快速操作 / 服务」中展示，不污染桌面其它上下文。
 */

import { execFile as nodeExecFile } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { log } from '../../../log/logger';
import { writeFileAtomicSync } from '../../../util/atomicFile';
import { defaultContextMenuLabel, devUserConfigWriteAllowed } from '../core';
import type { ContextMenuBackend, ContextMenuBackendStatus, ContextMenuResult } from '../core';
import { launchCommandFor, type ContextMenuEnv } from '../env';
import { escapeXmlText } from './thunar';

const SCOPE = 'platform.contextMenu.darwin';

export const DARWIN_WORKFLOW_NAME = 'Open with CyberSlots.workflow';
export const DARWIN_WORKFLOW_OWNERSHIP = 'com.cyberslots.desktop.finder-open';
export const DARWIN_BUNDLE_ID = 'com.cyberslots.desktop';
export const DARWIN_WORKFLOW_MARKER = `<!-- ${DARWIN_WORKFLOW_OWNERSHIP} -->`;

const DEFAULT_SHELL_UUID = 'E4F5A6B7-8C9D-4E0F-A1B2-C3D4E5F60718';
const DEFAULT_ACTION_UUID = 'A1B2C3D4-E5F6-4789-90AB-CDEF01234567';

export interface DarwinFinderPorts {
  refreshServices?: () => Promise<void>;
  iconSourcePath?: string;
  bundleVersion?: string;
  renameSync?: typeof renameSync;
}

function escapeXml(value: string): string {
  return escapeXmlText(value).replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Extract enclosing `.app` bundle directory from `.../Foo.app/Contents/MacOS/Foo` when packaged. */
export function resolveDarwinAppBundle(execPath: string): string | null {
  const normalized = process.platform === 'win32' ? execPath.replace(/\\/g, '/') : execPath;
  const match = /^(.*\/[^/]+\.app)\/Contents\/MacOS\/[^/]+$/.exec(normalized);
  return match?.[1] ? execPath.slice(0, match[1].length) : null;
}

/** Resolve workflow bundle directory under `~/Library/Services/`. */
export function darwinWorkflowDir(env: ContextMenuEnv): string | null {
  return env.home ? join(env.home, 'Library', 'Services', DARWIN_WORKFLOW_NAME) : null;
}

/** Build `Contents/Info.plist` declaring Finder directory Quick Action + standard CFBundle + ownership metadata. */
export function buildDarwinServiceInfoPlist(options: {
  menuText: string;
  launchPath: string;
  bundleVersion?: string;
  hasIcon?: boolean;
}): string {
  const version = options.bundleVersion ?? '1.0.0';
  const iconEntry = options.hasIcon ? '\n\t<key>CFBundleIconFile</key>\n\t<string>icon</string>' : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleIdentifier</key>
\t<string>${escapeXml(DARWIN_WORKFLOW_OWNERSHIP)}</string>
\t<key>CFBundleName</key>
\t<string>Open with CyberSlots</string>
\t<key>CFBundlePackageType</key>
\t<string>BNDL</string>
\t<key>CFBundleShortVersionString</key>
\t<string>${escapeXml(version)}</string>
\t<key>CFBundleVersion</key>
\t<string>${escapeXml(version)}</string>${iconEntry}
\t<key>CyberSlotsManagedBy</key>
\t<string>${escapeXml(DARWIN_WORKFLOW_OWNERSHIP)}</string>
\t<key>CyberSlotsLaunchPath</key>
\t<string>${escapeXml(options.launchPath)}</string>
\t<key>NSServices</key>
\t<array>
\t\t<dict>
\t\t\t<key>NSMenuItem</key>
\t\t\t<dict>
\t\t\t\t<key>default</key>
\t\t\t\t<string>${escapeXml(options.menuText)}</string>
\t\t\t</dict>
\t\t\t<key>NSMessage</key>
\t\t\t<string>runWorkflowAsService</string>
\t\t\t<key>NSRequiredContext</key>
\t\t\t<dict>
\t\t\t\t<key>NSApplicationIdentifier</key>
\t\t\t\t<string>com.apple.finder</string>
\t\t\t</dict>
\t\t\t<key>NSSendFileTypes</key>
\t\t\t<array>
\t\t\t\t<string>public.folder</string>
\t\t\t\t<string>public.directory</string>
\t\t\t</array>
\t\t</dict>
\t</array>
</dict>
</plist>
`;
}

/** Build Automator shell command invoked for selected Finder directories (`$@`). */
export function buildDarwinQuickActionCommand(command: {
  execPath: string;
  args: readonly string[];
}): string {
  const bundle = command.args.length === 0 ? resolveDarwinAppBundle(command.execPath) : null;
  if (bundle) {
    return [
      'for f in "$@"; do',
      `  /usr/bin/open -a ${shellSingleQuote(bundle)} "$f" || /usr/bin/open -b ${shellSingleQuote(DARWIN_BUNDLE_ID)} "$f"`,
      'done',
    ].join('\n');
  }
  const argv = [command.execPath, ...command.args].map(shellSingleQuote).join(' ');
  return `for f in "$@"; do\n  ${argv} "$f" >/dev/null 2>&1 &\ndone`;
}

/** Build `Contents/document.wflow` Automator RunShellScript service workflow. */
export function buildDarwinDocumentWflow(shellCommand: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
${DARWIN_WORKFLOW_MARKER}
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>AMApplicationBuild</key>
\t<string>523</string>
\t<key>AMApplicationVersion</key>
\t<string>2.10</string>
\t<key>AMDocumentVersion</key>
\t<string>2</string>
\t<key>actions</key>
\t<array>
\t\t<dict>
\t\t\t<key>action</key>
\t\t\t<dict>
\t\t\t\t<key>AMAccepts</key>
\t\t\t\t<dict>
\t\t\t\t\t<key>Container</key>
\t\t\t\t\t<string>List</string>
\t\t\t\t\t<key>Optional</key>
\t\t\t\t\t<true/>
\t\t\t\t\t<key>Types</key>
\t\t\t\t\t<array>
\t\t\t\t\t\t<string>com.apple.cocoa.string</string>
\t\t\t\t\t</array>
\t\t\t\t</dict>
\t\t\t\t<key>AMActionVersion</key>
\t\t\t\t<string>2.0.3</string>
\t\t\t\t<key>AMProvides</key>
\t\t\t\t<dict>
\t\t\t\t\t<key>Container</key>
\t\t\t\t\t<string>List</string>
\t\t\t\t\t<key>Types</key>
\t\t\t\t\t<array>
\t\t\t\t\t\t<string>com.apple.cocoa.string</string>
\t\t\t\t\t</array>
\t\t\t\t</dict>
\t\t\t\t<key>ActionBundlePath</key>
\t\t\t\t<string>/System/Library/Automator/Run Shell Script.action</string>
\t\t\t\t<key>ActionName</key>
\t\t\t\t<string>Run Shell Script</string>
\t\t\t\t<key>ActionParameters</key>
\t\t\t\t<dict>
\t\t\t\t\t<key>COMMAND_STRING</key>
\t\t\t\t\t<string>${escapeXml(shellCommand)}</string>
\t\t\t\t\t<key>CheckedForUserDefaultShell</key>
\t\t\t\t\t<true/>
\t\t\t\t\t<key>inputMethod</key>
\t\t\t\t\t<integer>1</integer>
\t\t\t\t\t<key>shell</key>
\t\t\t\t\t<string>/bin/sh</string>
\t\t\t\t\t<key>source</key>
\t\t\t\t\t<string></string>
\t\t\t\t</dict>
\t\t\t\t<key>BundleIdentifier</key>
\t\t\t\t<string>com.apple.RunShellScript</string>
\t\t\t\t<key>UUID</key>
\t\t\t\t<string>${DEFAULT_ACTION_UUID}</string>
\t\t\t</dict>
\t\t</dict>
\t</array>
\t<key>connectors</key>
\t<dict/>
\t<key>workflowMetaData</key>
\t<dict>
\t\t<key>applicationBundleID</key>
\t\t<string>com.apple.finder</string>
\t\t<key>applicationBundleIDsByPath</key>
\t\t<dict>
\t\t\t<key>/System/Library/CoreServices/Finder.app</key>
\t\t\t<string>com.apple.finder</string>
\t\t</dict>
\t\t<key>serviceApplicationBundleID</key>
\t\t<string>com.apple.finder</string>
\t\t<key>serviceApplicationPath</key>
\t\t<string>/System/Library/CoreServices/Finder.app</string>
\t\t<key>serviceInputTypeIdentifier</key>
\t\t<string>com.apple.Automator.fileSystemObject.folder</string>
\t\t<key>serviceOutputTypeIdentifier</key>
\t\t<string>com.apple.Automator.nothing</string>
\t\t<key>serviceProcessesInput</key>
\t\t<integer>0</integer>
\t\t<key>workflowTypeIdentifier</key>
\t\t<string>com.apple.Automator.servicesMenu</string>
\t\t<key>UUID</key>
\t\t<string>${DEFAULT_SHELL_UUID}</string>
\t</dict>
</dict>
</plist>
`;
}

function readPlistStringKey(xml: string, key: string): string | undefined {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<key>${escapedKey}</key>\\s*<string>([\\s\\S]*?)</string>`).exec(xml);
  return match?.[1] !== undefined ? unescapeXml(match[1]) : undefined;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Strictly verify that an incomplete `workflowDir` contains only an empty skeleton (no user files or side payloads). */
function isEmptyHalfRemnant(workflowDir: string): boolean {
  try {
    const rootStat = lstatSync(workflowDir);
    if (!rootStat.isDirectory()) return false;
    const entries = readdirSync(workflowDir);
    if (entries.length === 0) return true;
    if (entries.length !== 1 || entries[0] !== 'Contents') return false;
    const contentsDir = join(workflowDir, 'Contents');
    const contentsStat = lstatSync(contentsDir);
    if (!contentsStat.isDirectory()) return false;
    return readdirSync(contentsDir).length === 0;
  } catch {
    return false;
  }
}

function resolveWorkflowIconAndVersion(
  execPath: string,
  ports: DarwinFinderPorts,
): { iconSourcePath: string | null; bundleVersion: string } {
  const bundle = resolveDarwinAppBundle(execPath);
  let iconSourcePath: string | null = null;
  if (ports.iconSourcePath && existsSync(ports.iconSourcePath)) {
    iconSourcePath = ports.iconSourcePath;
  } else if (bundle) {
    const candidate = join(bundle, 'Contents', 'Resources', 'icon.icns');
    if (existsSync(candidate)) iconSourcePath = candidate;
  }
  let bundleVersion = ports.bundleVersion;
  if (!bundleVersion && bundle) {
    const appInfo = readText(join(bundle, 'Contents', 'Info.plist'));
    bundleVersion = appInfo ? readPlistStringKey(appInfo, 'CFBundleShortVersionString') : undefined;
  }
  return { iconSourcePath, bundleVersion: bundleVersion || '1.0.0' };
}

async function defaultRefreshServices(): Promise<void> {
  await new Promise<void>((resolve) => {
    nodeExecFile(
      '/System/Library/CoreServices/pbs',
      ['-update'],
      { timeout: 3000, shell: false },
      () => resolve(),
    );
  });
}

function isDarwinEnv(env: ContextMenuEnv): boolean {
  if (env.platform) return env.platform === 'darwin';
  return !env.isLinux && process.platform === 'darwin';
}

/** Create the macOS Finder Quick Action context menu backend. */
export function createDarwinFinderBackend(
  env: ContextMenuEnv,
  ports: DarwinFinderPorts = {},
): ContextMenuBackend {
  const refresh = ports.refreshServices ?? defaultRefreshServices;
  const renameDir = ports.renameSync ?? renameSync;
  const supported = (): boolean => isDarwinEnv(env) && env.home !== undefined;
  const writable = (): boolean => supported() && (env.isPackaged || devUserConfigWriteAllowed());

  return {
    id: 'darwin-finder',
    scope: SCOPE,
    supported,
    displayName: (lang) =>
      lang === 'en' ? 'Finder Quick Action' : '访达快速操作（Finder Services）',

    async probeStatus(preferredEnabled, lang = 'zh'): Promise<ContextMenuBackendStatus> {
      const command = launchCommandFor(env);
      const workflowDir = darwinWorkflowDir(env);
      if (!supported() || !command || !workflowDir) {
        return { supported: false, enabled: false, pathMismatch: false };
      }
      const readOnly = !writable();
      if (!existsSync(workflowDir)) {
        return {
          supported: true,
          enabled: false,
          pathMismatch: false,
          ...(readOnly ? { readOnly: true } : {}),
        };
      }

      const infoPath = join(workflowDir, 'Contents', 'Info.plist');
      const wflowPath = join(workflowDir, 'Contents', 'document.wflow');
      const infoXml = readText(infoPath);
      const wflowXml = readText(wflowPath);
      if (infoXml === null && wflowXml === null && isEmptyHalfRemnant(workflowDir)) {
        // Truly empty skeleton left by an interrupted write: treat as disabled/recoverable, not wedged.
        return {
          supported: true,
          enabled: false,
          pathMismatch: false,
          ...(readOnly ? { readOnly: true } : {}),
        };
      }
      if (infoXml === null || wflowXml === null) {
        log.warn(SCOPE, 'workflow bundle unreadable; state unknown', { workflowDir });
        return {
          supported: true,
          enabled: preferredEnabled,
          pathMismatch: false,
          queryFailed: true,
          ...(readOnly ? { readOnly: true } : {}),
        };
      }

      const owned =
        readPlistStringKey(infoXml, 'CyberSlotsManagedBy') === DARWIN_WORKFLOW_OWNERSHIP ||
        wflowXml.includes(DARWIN_WORKFLOW_MARKER);
      if (!owned) {
        log.warn(SCOPE, 'existing workflow bundle lacks CyberSlots marker', { workflowDir });
        return {
          supported: true,
          enabled: preferredEnabled,
          pathMismatch: false,
          queryFailed: true,
          ...(readOnly ? { readOnly: true } : {}),
        };
      }

      const registeredPath = readPlistStringKey(infoXml, 'CyberSlotsLaunchPath');
      const commandStr = buildDarwinQuickActionCommand(command);
      const expectedWflow = buildDarwinDocumentWflow(commandStr);
      const { iconSourcePath, bundleVersion } = resolveWorkflowIconAndVersion(command.execPath, ports);
      const hasIcon = Boolean(iconSourcePath);
      const expectedInfo = buildDarwinServiceInfoPlist({
        menuText: defaultContextMenuLabel(lang),
        launchPath: command.execPath,
        bundleVersion,
        hasIcon,
      });
      const bundledIcon = join(workflowDir, 'Contents', 'Resources', 'icon.icns');
      const iconMissing = hasIcon && !existsSync(bundledIcon);
      let iconMismatch = false;
      if (hasIcon && iconSourcePath && !iconMissing) {
        try {
          iconMismatch = !readFileSync(iconSourcePath).equals(readFileSync(bundledIcon));
        } catch {
          iconMismatch = true;
        }
      }
      const pathMismatch =
        registeredPath !== command.execPath || wflowXml !== expectedWflow || infoXml !== expectedInfo || iconMissing || iconMismatch;
      return {
        supported: true,
        enabled: true,
        pathMismatch,
        ...(registeredPath ? { registeredPath } : {}),
        ...(readOnly ? { readOnly: true } : {}),
      };
    },

    async enable(lang): Promise<ContextMenuResult> {
      const command = launchCommandFor(env);
      const workflowDir = darwinWorkflowDir(env);
      if (!supported() || !command || !workflowDir) {
        return { success: false, error: 'Finder Quick Action not supported in current environment' };
      }
      if (!writable()) {
        return {
          success: false,
          error:
            lang === 'en'
              ? 'Finder Quick Action registration requires packaged app build'
              : '开发模式不写入访达服务目录，打包后可用',
        };
      }

      const contentsDir = join(workflowDir, 'Contents');
      const infoPath = join(contentsDir, 'Info.plist');
      const wflowPath = join(contentsDir, 'document.wflow');
      let hasHalfRemnant = false;
      if (existsSync(workflowDir)) {
        const existingInfo = readText(infoPath);
        const existingWflow = readText(wflowPath);
        if (existingInfo === null && existingWflow === null && isEmptyHalfRemnant(workflowDir)) {
          hasHalfRemnant = true;
        } else {
          const owned =
            existingInfo !== null &&
            existingWflow !== null &&
            (readPlistStringKey(existingInfo, 'CyberSlotsManagedBy') === DARWIN_WORKFLOW_OWNERSHIP ||
              existingWflow.includes(DARWIN_WORKFLOW_MARKER));
          if (!owned) {
            return {
              success: false,
              error: `Existing workflow at ${workflowDir} is not managed by CyberSlots`,
            };
          }
        }
      }

      const stagingDir = `${workflowDir}.tmp-${process.pid}-${Date.now()}`;
      let backupDir: string | null = null;
      try {
        const stagingContents = join(stagingDir, 'Contents');
        mkdirSync(stagingContents, { recursive: true });
        const { iconSourcePath, bundleVersion } = resolveWorkflowIconAndVersion(command.execPath, ports);
        let hasIcon = false;
        if (iconSourcePath) {
          try {
            const resourcesDir = join(stagingContents, 'Resources');
            mkdirSync(resourcesDir, { recursive: true });
            copyFileSync(iconSourcePath, join(resourcesDir, 'icon.icns'));
            hasIcon = true;
          } catch (iconErr) {
            log.warn(SCOPE, 'failed to copy workflow icon, continuing without icon', { iconSourcePath }, iconErr);
          }
        }
        const menuText = defaultContextMenuLabel(lang);
        const infoXml = buildDarwinServiceInfoPlist({
          menuText,
          launchPath: command.execPath,
          bundleVersion,
          hasIcon,
        });
        const wflowXml = buildDarwinDocumentWflow(buildDarwinQuickActionCommand(command));
        writeFileAtomicSync(join(stagingContents, 'Info.plist'), infoXml);
        writeFileAtomicSync(join(stagingContents, 'document.wflow'), wflowXml);
        if (existsSync(workflowDir) || hasHalfRemnant) {
          backupDir = `${workflowDir}.bak-${process.pid}-${Date.now()}`;
          renameDir(workflowDir, backupDir);
        }
        renameDir(stagingDir, workflowDir);
        if (backupDir) {
          try {
            rmSync(backupDir, { recursive: true, force: true });
          } catch {
            /* ignore cleanup error after swap */
          }
          backupDir = null;
        }
        await refresh();
        return { success: true };
      } catch (err) {
        let rollbackErrorMsg = '';
        if (backupDir && existsSync(backupDir) && !existsSync(workflowDir)) {
          try {
            renameDir(backupDir, workflowDir);
          } catch (rbErr) {
            rollbackErrorMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
            log.error(SCOPE, 'failed to restore Finder Quick Action backup after write error', { workflowDir, backupDir }, rbErr);
          }
        }
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          /* ignore cleanup error */
        }
        const baseError = err instanceof Error ? err.message : String(err);
        const error = rollbackErrorMsg
          ? `${baseError}; rollback failed (backup preserved at ${backupDir}): ${rollbackErrorMsg}`
          : baseError;
        log.error(SCOPE, 'failed to write Finder Quick Action workflow', { workflowDir }, err);
        return { success: false, error };
      }
    },

    async disable(): Promise<ContextMenuResult> {
      const workflowDir = darwinWorkflowDir(env);
      if (!supported() || !workflowDir) {
        return { success: false, error: 'Finder Quick Action not supported in current environment' };
      }
      if (!writable()) {
        return {
          success: false,
          error: 'Finder Quick Action disable skipped in read-only dev mode',
        };
      }
      if (!existsSync(workflowDir)) {
        return { success: true };
      }

      const infoXml = readText(join(workflowDir, 'Contents', 'Info.plist')) ?? '';
      const wflowXml = readText(join(workflowDir, 'Contents', 'document.wflow')) ?? '';
      const owned =
        readPlistStringKey(infoXml, 'CyberSlotsManagedBy') === DARWIN_WORKFLOW_OWNERSHIP ||
        wflowXml.includes(DARWIN_WORKFLOW_MARKER);
      if (!owned) {
        return {
          success: false,
          error: `Refusing to remove unmanaged workflow bundle at ${workflowDir}`,
        };
      }

      try {
        rmSync(workflowDir, { recursive: true, force: true });
        await refresh();
        return { success: true };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        log.error(SCOPE, 'failed to remove Finder Quick Action workflow', { workflowDir }, err);
        return { success: false, error };
      }
    },
  };
}
