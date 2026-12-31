/**
 * discoverCustomAcp — 本机已安装自定义 ACP CLI 的异步只读自动发现器。
 *
 * 设计原则：
 *  1. 零子进程执行、零联网拉包、零静默挂载：只做有界文件系统扫描与 `resolveCliEntry` 预检；
 *  2. 双层发现：
 *     - 主力：匹配 `CUSTOM_ACP_CATALOG_PRESETS`（第一梯队高频 + 第二梯队官方 ACP Registry）；
 *     - 启发：扫描命名符合 `*-acp` / `*-acp-server` 且不属内置 8 引擎/预设的疑似适配器，提示握手确认；
 *  3. 严格复用 `cliExecutable.ts`（`strictShimUnwrap: true` / `unwrappedShimPolicy: 'reject'` / `rejectUnc: true`），
 *     若 Windows `.cmd`/`.ps1` shim 无法安全解包则如实标注 `runnable: false, issue: 'shim-unwrapped-rejected'`。
 */

import { access, readdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, win32 } from 'node:path';

import {
  defaultColorTokenForProfileId,
  slugifyCustomAcpProfileId,
  type AdminCustomAcpProfile,
  type CustomAcpDiscoveryResult,
  type DiscoveredCustomAcpCandidate,
} from '@shared/customAcp';
import {
  BUILT_IN_ENGINE_EXCLUDED_COMMANDS,
  CUSTOM_ACP_CATALOG_PRESETS,
  KNOWN_CUSTOM_ACP_COMMANDS,
  type CustomAcpCatalogPreset,
} from '@shared/customAcpCatalog';
import { customAcpProfileStore } from '../../config/customAcpProfileStore';
import {
  extractNpmPackageInfoFromPath,
  findBundledNodeRuntimeAsync,
  inspectNpmPackageNameAsync,
} from '../../config/customAcpRuntime';
import {
  extractShimSuggestedTarget,
  isBareCommand,
  isExecutableFile,
  isJsOrNodeShebangEntry,
  isShimScript,
  isUncPath,
  resolveCliEntry,
  stripSurroundingQuotes,
} from '../../platform/cliExecutable';
import { pathEntriesFor } from '../../platform/processEnv';
import { pathKeyOf } from '../../util/pathFlavor';
import { canonicalPathKeyAsync } from '../../util/pathIdentity';

const HEURISTIC_ACP_RE = /^[a-z0-9][a-z0-9._-]*-acp(?:-server)?(?:\.(?:exe|com|cmd|bat|ps1))?$/i;
const WINDOWS_EXT_ORDER = ['.exe', '.com', '.cmd', '.bat', '.ps1'] as const;
const MAX_DIR_ENTRIES = 1024;
const MAX_HEURISTIC_ITEMS = 24;

export interface DiscoverCustomAcpOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly nodeRuntime?: string;
  readonly existingProfiles?: readonly Pick<AdminCustomAcpProfile, 'id' | 'command'>[];
  /** 测试覆盖：显式指定额外扫描目录。 */
  readonly extraDirs?: readonly string[];
  /** 测试覆盖：跳过系统默认安装目录枚举。 */
  readonly skipFallbackDirs?: boolean;
}

function defaultInstallDirs(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  if (platform === 'win32') {
    const bunInstall = env.BUN_INSTALL?.trim();
    const cargoHome = env.CARGO_HOME?.trim();
    const voltaHome = env.VOLTA_HOME?.trim();
    const pnpmHome = env.PNPM_HOME?.trim();
    const npmPrefix = env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim();
    const joinWin = (base: string, sub: string): string => (base.startsWith('/') ? posix.join(base, sub) : win32.join(base, sub));
    if (voltaHome) dirs.push(joinWin(voltaHome, 'bin'));
    if (cargoHome) dirs.push(joinWin(cargoHome, 'bin'));
    if (bunInstall) dirs.push(joinWin(bunInstall, 'bin'));
    if (pnpmHome) dirs.push(pnpmHome);
    if (npmPrefix) dirs.push(npmPrefix);

    const localAppData = env.LOCALAPPDATA?.trim() || win32.join(home, 'AppData', 'Local');
    const appData = env.APPDATA?.trim() || win32.join(home, 'AppData', 'Roaming');
    dirs.push(
      win32.join(appData, 'npm'),
      win32.join(localAppData, 'pnpm'),
      win32.join(home, '.bun', 'bin'),
      win32.join(home, '.volta', 'bin'),
      win32.join(home, '.asdf', 'shims'),
      win32.join(home, '.local', 'bin'),
      win32.join(home, '.cargo', 'bin'),
      win32.join(home, 'scoop', 'shims'),
      win32.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      win32.join(localAppData, 'Programs', 'qwen-code', 'bin'),
      win32.join(localAppData, 'qwen-code', 'bin'),
      win32.join(home, '.grok', 'bin'),
      win32.join(home, '.minimax-code'),
      win32.join(home, '.minimax-code', 'bin'),
    );
    return dirs;
  }

  const bunInstall = env.BUN_INSTALL?.trim();
  const cargoHome = env.CARGO_HOME?.trim();
  const voltaHome = env.VOLTA_HOME?.trim();
  const pnpmHome = env.PNPM_HOME?.trim();
  const npmPrefix = env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim();
  if (voltaHome) dirs.push(posix.join(voltaHome, 'bin'));
  if (cargoHome) dirs.push(posix.join(cargoHome, 'bin'));
  if (bunInstall) dirs.push(posix.join(bunInstall, 'bin'));
  if (pnpmHome) dirs.push(pnpmHome);
  if (npmPrefix) dirs.push(posix.join(npmPrefix, 'bin'));

  dirs.push(
    posix.join(home, '.volta', 'bin'),
    posix.join(home, '.asdf', 'shims'),
    posix.join(home, '.local', 'share', 'mise', 'shims'),
    posix.join(home, '.local', 'bin'),
    posix.join(home, '.cargo', 'bin'),
    posix.join(home, '.npm-global', 'bin'),
    platform === 'darwin' ? posix.join(home, 'Library', 'pnpm') : posix.join(home, '.local', 'share', 'pnpm'),
    posix.join(home, '.yarn', 'bin'),
    posix.join(home, '.bun', 'bin'),
  );
  if (platform === 'darwin') {
    dirs.push('/opt/homebrew/bin');
  }
  dirs.push('/usr/local/bin');
  if (platform === 'linux') {
    dirs.push('/snap/bin', '/home/linuxbrew/.linuxbrew/bin');
  }
  dirs.push(
    '/nix/var/nix/profiles/default/bin',
    posix.join(home, '.nix-profile', 'bin'),
    posix.join(home, '.grok', 'bin'),
    posix.join(home, '.minimax-code', 'bin'),
  );
  if (platform === 'darwin') {
    dirs.push('/opt/local/bin');
  }
  return dirs;
}

function uniqueSearchDirs(opts: DiscoverCustomAcpOptions, platform: NodeJS.Platform): string[] {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? homedir();
  const raw = [
    ...pathEntriesFor(env, platform),
    ...(opts.skipFallbackDirs ? [] : defaultInstallDirs(platform, home, env)),
    ...(opts.extraDirs ?? []),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of raw) {
    const cleaned = dir.trim();
    if (!cleaned || isUncPath(cleaned)) continue;
    const key = pathKeyOf(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function stripWindowsExeExt(name: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return name;
  return name.replace(/\.(?:exe|com|cmd|bat|ps1)$/i, '');
}

async function isRunnableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function listDirExecutables(dir: string): Promise<Map<string, string[]>> {
  const byLowerName = new Map<string, string[]>();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return byLowerName;
  }
  const limit = Math.min(entries.length, MAX_DIR_ENTRIES);
  for (let i = 0; i < limit; i++) {
    const name = entries[i]!;
    const lower = name.toLowerCase();
    const list = byLowerName.get(lower);
    if (list) list.push(name);
    else byLowerName.set(lower, [name]);
  }
  return byLowerName;
}

function matchesPresetPackageConstraints(preset: CustomAcpCatalogPreset, npmPackage: string | undefined): boolean {
  if (!npmPackage) return true;
  if (preset.rejectedNpmPackages?.some((pkg) => pkg.toLowerCase() === npmPackage)) {
    return false;
  }
  if (preset.expectedNpmPackages && preset.expectedNpmPackages.length > 0) {
    return preset.expectedNpmPackages.some((pkg) => pkg.toLowerCase() === npmPackage);
  }
  return true;
}

function matchesDeprioritizedPath(preset: CustomAcpCatalogPreset, candidatePath: string): boolean {
  if (!preset.deprioritizedPathSegments?.length) return false;
  const segments = candidatePath.toLowerCase().split(/[\\/]+/);
  return preset.deprioritizedPathSegments.some((seg) => segments.includes(seg.toLowerCase()));
}

function resolveCandidateEntry(
  candidatePath: string,
  args: readonly string[],
  opts: DiscoverCustomAcpOptions,
  platform: NodeJS.Platform,
): { runnable: boolean; resolvedPath?: string; suggestedPath?: string; issue?: 'shim-unwrapped-rejected' } {
  if (isUncPath(candidatePath)) return { runnable: false, issue: 'shim-unwrapped-rejected' };
  const env = opts.env ?? process.env;
  const spec = resolveCliEntry(candidatePath, [...args], {
    env,
    platform,
    nodeRuntime: opts.nodeRuntime,
    unwrappedShimPolicy: 'reject',
    rejectUnc: true,
    strictShimUnwrap: true,
  });
  if (!spec || isUncPath(spec.realPath)) {
    const suggestedPath = isShimScript(candidatePath)
      ? extractShimSuggestedTarget(candidatePath, { env, platform, rejectUnc: true })
      : undefined;
    return {
      runnable: false,
      issue: 'shim-unwrapped-rejected',
      ...(suggestedPath ? { suggestedPath } : {}),
    };
  }
  return { runnable: true, resolvedPath: spec.realPath };
}

async function detectCandidateNodeRuntime(
  candidatePath: string,
  resolved: { runnable: boolean; resolvedPath?: string },
  opts: DiscoverCustomAcpOptions,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  if (
    !resolved.runnable ||
    !resolved.resolvedPath ||
    !isJsOrNodeShebangEntry(resolved.resolvedPath, { rejectUnc: true })
  ) {
    return undefined;
  }
  return findBundledNodeRuntimeAsync({
    entryPath: resolved.resolvedPath,
    shimPath: isShimScript(candidatePath) ? candidatePath : undefined,
    platform,
    env: opts.env ?? process.env,
    homeDir: opts.homeDir,
  });
}

function buildExistingIndex(
  existingProfiles: readonly Pick<AdminCustomAcpProfile, 'id' | 'command'>[],
  platform: NodeJS.Platform,
): {
  byId: Map<string, string>;
  byBareName: Map<string, string>;
  byPathKey: Map<string, string>;
} {
  const byId = new Map<string, string>();
  const byBareName = new Map<string, string>();
  const byPathKey = new Map<string, string>();
  for (const profile of existingProfiles) {
    byId.set(profile.id.toLowerCase(), profile.id);
    const cleaned = stripSurroundingQuotes(profile.command);
    if (!cleaned) continue;
    if (isBareCommand(cleaned)) {
      byBareName.set(stripWindowsExeExt(cleaned, platform).toLowerCase(), profile.id);
    } else {
      byPathKey.set(pathKeyOf(cleaned), profile.id);
      const base = stripWindowsExeExt(basename(cleaned), platform).toLowerCase();
      if (base) byBareName.set(base, profile.id);
    }
  }
  return { byId, byBareName, byPathKey };
}

async function pickMatchInDir(
  dir: string,
  dirFiles: ReadonlyMap<string, string[]>,
  commandName: string,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const joinFn = platform === 'win32' && !dir.startsWith('/') ? win32.join : join;
  if (platform === 'win32') {
    const lowerCmd = commandName.toLowerCase();
    for (const ext of WINDOWS_EXT_ORDER) {
      const names = dirFiles.get(`${lowerCmd}${ext}`);
      if (!names?.length) continue;
      for (const name of names) {
        const full = joinFn(dir, name);
        if (await isRunnableFile(full, platform)) return full;
      }
    }
    const bare = dirFiles.get(lowerCmd);
    if (bare?.length) {
      for (const name of bare) {
        const full = joinFn(dir, name);
        if (await isRunnableFile(full, platform)) return full;
      }
    }
    return undefined;
  }

  const names = dirFiles.get(commandName.toLowerCase());
  if (!names?.length) return undefined;
  for (const name of names) {
    if (name !== commandName) continue;
    const full = joinFn(dir, name);
    if (await isRunnableFile(full, platform)) return full;
  }
  return undefined;
}

function findExistingProfileId(
  index: ReturnType<typeof buildExistingIndex>,
  candidateId: string,
  commandName: string,
  commandPath: string,
  resolvedPath: string | undefined,
  canonicalKey: string,
): string | undefined {
  return (
    index.byPathKey.get(pathKeyOf(commandPath)) ??
    (resolvedPath ? index.byPathKey.get(pathKeyOf(resolvedPath)) : undefined) ??
    index.byPathKey.get(canonicalKey) ??
    index.byId.get(candidateId.toLowerCase()) ??
    index.byBareName.get(commandName.toLowerCase())
  );
}

const COPILOT_INSTALL_DOC_URL =
  'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli';

function presetToCandidate(
  preset: CustomAcpCatalogPreset,
  commandName: string,
  commandPath: string,
  resolved: ReturnType<typeof resolveCandidateEntry>,
  detectedNodeRuntime: string | undefined,
  existingProfileId: string | undefined,
  deprioritizedForwarder = false,
): DiscoveredCustomAcpCandidate {
  const note = deprioritizedForwarder
    ? `Only a VS Code forwarder shim was found; no standalone GitHub Copilot CLI was detected. Install via npm i -g @github/copilot or see ${COPILOT_INSTALL_DOC_URL}, then rescan and select the real CLI path.`
    : preset.note;
  return {
    id: preset.id,
    label: preset.label,
    kind: preset.tier,
    commandName,
    commandPath,
    ...(resolved.resolvedPath ? { resolvedPath: resolved.resolvedPath } : {}),
    ...(!deprioritizedForwarder && resolved.suggestedPath ? { suggestedPath: resolved.suggestedPath } : {}),
    ...(!deprioritizedForwarder && detectedNodeRuntime ? { detectedNodeRuntime } : {}),
    args: [...preset.args],
    ...(preset.defaultEnv ? { defaultEnv: { ...preset.defaultEnv } } : {}),
    ...(preset.promptUsageMode ? { promptUsageMode: preset.promptUsageMode } : {}),
    colorToken: preset.colorToken,
    ...(preset.homepageUrl ? { homepageUrl: preset.homepageUrl } : {}),
    ...(note ? { note } : {}),
    runnable: deprioritizedForwarder ? false : resolved.runnable,
    ...(deprioritizedForwarder ? { deprioritizedForwarder: true } : {}),
    ...(resolved.issue ? { issue: resolved.issue } : {}),
    alreadyAdded: Boolean(existingProfileId),
    ...(existingProfileId ? { existingProfileId } : {}),
  };
}

/** 异步只读扫描本机已安装的自定义 ACP CLI（零子进程执行）。 */
export async function discoverLocalCustomAcp(
  opts: DiscoverCustomAcpOptions = {},
): Promise<CustomAcpDiscoveryResult> {
  const platform = opts.platform ?? process.platform;
  const searchDirs = uniqueSearchDirs(opts, platform);
  const existingProfiles = opts.existingProfiles ?? customAcpProfileStore.getAdminSnapshot().profiles;
  const existingIndex = buildExistingIndex(existingProfiles, platform);

  // 一次并发读取各目录项（跳过不存在/无权限目录），避免 N×M 串行 stat。
  const dirListings = await Promise.all(
    searchDirs.map(async (dir) => ({ dir, files: await listDirExecutables(dir) })),
  );

  const items: DiscoveredCustomAcpCandidate[] = [];
  const seenPresetIds = new Set<string>();
  const seenCanonicalPaths = new Set<string>();
  interface PresetFoldTarget {
    readonly itemIndex: number;
    readonly commandPath: string;
    readonly resolvedPath: string;
    readonly packageRoot: string;
    npmPkg?: string;
    npmPkgChecked: boolean;
    rootKey?: string;
  }
  const presetFoldTargets: PresetFoldTarget[] = [];
  let foldTargetByRootKey: Map<string, PresetFoldTarget[]> | undefined;
  const allocatedIds = new Set<string>(existingProfiles.map((p) => p.id));

  // 1) 主力层：匹配精选目录（第一梯队优先）。
  for (const preset of CUSTOM_ACP_CATALOG_PRESETS) {
    if (seenPresetIds.has(preset.id)) continue;
    let matched:
      | {
          commandName: string;
          commandPath: string;
          resolved: ReturnType<typeof resolveCandidateEntry>;
          deprioritizedForwarder: boolean;
          npmPkg?: string;
          npmPkgChecked: boolean;
        }
      | undefined;
    let fallbackMatch: typeof matched;
    for (const cmd of preset.commands) {
      for (const listing of dirListings) {
        if (listing.files.size === 0) continue;
        const hit = await pickMatchInDir(listing.dir, listing.files, cmd, platform);
        if (!hit) continue;
        const resolved = resolveCandidateEntry(hit, preset.args, opts, platform);
        let npmPkg: string | undefined;
        let npmPkgChecked = false;
        if (preset.expectedNpmPackages?.length || preset.rejectedNpmPackages?.length) {
          npmPkg = await inspectNpmPackageNameAsync(hit, resolved.resolvedPath, {
            env: opts.env ?? process.env,
            platform,
          });
          npmPkgChecked = true;
          if (!matchesPresetPackageConstraints(preset, npmPkg)) {
            continue;
          }
        }
        const isForwarder =
          matchesDeprioritizedPath(preset, hit) ||
          (resolved.resolvedPath ? matchesDeprioritizedPath(preset, resolved.resolvedPath) : false);
        if (isForwarder) {
          if (!fallbackMatch) {
            fallbackMatch = {
              commandName: cmd,
              commandPath: hit,
              resolved,
              deprioritizedForwarder: true,
              npmPkg,
              npmPkgChecked,
            };
          }
          continue;
        }
        matched = {
          commandName: cmd,
          commandPath: hit,
          resolved,
          deprioritizedForwarder: false,
          npmPkg,
          npmPkgChecked,
        };
        break;
      }
      if (matched) break;
    }
    const chosen = matched ?? fallbackMatch;
    if (!chosen) continue;

    seenPresetIds.add(preset.id);
    const { resolved } = chosen;
    const detectedNodeRuntime = chosen.deprioritizedForwarder
      ? undefined
      : await detectCandidateNodeRuntime(chosen.commandPath, resolved, opts, platform);
    const canonicalKey = await canonicalPathKeyAsync(resolved.resolvedPath ?? chosen.commandPath);
    seenCanonicalPaths.add(canonicalKey);
    const existingProfileId = findExistingProfileId(
      existingIndex,
      preset.id,
      chosen.commandName,
      chosen.commandPath,
      resolved.resolvedPath,
      canonicalKey,
    );
    allocatedIds.add(preset.id);
    const itemIndex = items.length;
    items.push(
      presetToCandidate(
        preset,
        chosen.commandName,
        chosen.commandPath,
        resolved,
        detectedNodeRuntime,
        existingProfileId,
        chosen.deprioritizedForwarder,
      ),
    );
    // 仅当预设本身可运行、非转发器且真实路径位于明确 npm 包根目录时，才参与同包并列启发入口折叠。
    if (resolved.runnable && !chosen.deprioritizedForwarder && resolved.resolvedPath) {
      const pkgInfo = extractNpmPackageInfoFromPath(resolved.resolvedPath);
      if (pkgInfo) {
        presetFoldTargets.push({
          itemIndex,
          commandPath: chosen.commandPath,
          resolvedPath: resolved.resolvedPath,
          packageRoot: pkgInfo.root,
          npmPkg: chosen.npmPkg,
          npmPkgChecked: chosen.npmPkgChecked,
        });
      }
    }
  }

  const ensureFoldTargetIndex = async (): Promise<Map<string, PresetFoldTarget[]>> => {
    if (foldTargetByRootKey) return foldTargetByRootKey;
    const map = new Map<string, PresetFoldTarget[]>();
    for (const target of presetFoldTargets) {
      if (!target.npmPkgChecked) {
        target.npmPkg = await inspectNpmPackageNameAsync(target.commandPath, target.resolvedPath, {
          env: opts.env ?? process.env,
          platform,
        });
        target.npmPkgChecked = true;
      }
      if (!target.npmPkg) continue;
      target.rootKey = await canonicalPathKeyAsync(target.packageRoot);
      const bucket = map.get(target.rootKey);
      if (bucket) bucket.push(target);
      else map.set(target.rootKey, [target]);
    }
    foldTargetByRootKey = map;
    return map;
  };

  // 2) 启发层：匹配未在内置 8 引擎和预设目录中的 `*-acp` / `*-acp-server` 文件（绝不自动运行）。
  let heuristicCount = 0;
  let heuristicProbeCount = 0;
  const maxHeuristicProbes = MAX_HEURISTIC_ITEMS * 4;
  for (const listing of dirListings) {
    if (heuristicCount >= MAX_HEURISTIC_ITEMS || heuristicProbeCount >= maxHeuristicProbes) break;
    const joinFn = platform === 'win32' && !listing.dir.startsWith('/') ? win32.join : join;
    for (const names of listing.files.values()) {
      if (heuristicCount >= MAX_HEURISTIC_ITEMS || heuristicProbeCount >= maxHeuristicProbes) break;
      for (const fileName of names) {
        if (heuristicCount >= MAX_HEURISTIC_ITEMS || heuristicProbeCount >= maxHeuristicProbes) break;
        if (!HEURISTIC_ACP_RE.test(fileName)) continue;
        const baseName = stripWindowsExeExt(fileName, platform);
        const lowerBase = baseName.toLowerCase();
        if (BUILT_IN_ENGINE_EXCLUDED_COMMANDS.has(lowerBase)) continue;
        if (KNOWN_CUSTOM_ACP_COMMANDS.has(lowerBase)) continue;
        heuristicProbeCount += 1;

        const fullPath = joinFn(listing.dir, fileName);
        if (!(await isRunnableFile(fullPath, platform))) continue;
        // 非 win32 仍需额外通过 isExecutableFile 复核常规文件
        if (!isExecutableFile(fullPath, platform)) continue;

        const resolved = resolveCandidateEntry(fullPath, [], opts, platform);
        const canonicalKey = await canonicalPathKeyAsync(resolved.resolvedPath ?? fullPath);
        if (seenCanonicalPaths.has(canonicalKey)) continue;
        const existingProfileId = findExistingProfileId(
          existingIndex,
          baseName,
          baseName,
          fullPath,
          resolved.resolvedPath,
          canonicalKey,
        );
        if (presetFoldTargets.length > 0 && resolved.resolvedPath) {
          const pkgInfo = extractNpmPackageInfoFromPath(resolved.resolvedPath);
          if (pkgInfo) {
            const index = await ensureFoldTargetIndex();
            const rootKey = await canonicalPathKeyAsync(pkgInfo.root);
            const candidates = index.get(rootKey);
            if (candidates?.length) {
              const heuristicNpmPkg = await inspectNpmPackageNameAsync(fullPath, resolved.resolvedPath, {
                env: opts.env ?? process.env,
                platform,
              });
              const matchedTarget = heuristicNpmPkg
                ? candidates.find((t) => t.npmPkg === heuristicNpmPkg)
                : undefined;
              if (matchedTarget) {
                seenCanonicalPaths.add(canonicalKey);
                // 若用户之前已添加过该并列入口，将 alreadyAdded 关联回预设卡片，避免诱导重复添加。
                if (existingProfileId) {
                  const presetItem = items[matchedTarget.itemIndex];
                  if (presetItem && !presetItem.alreadyAdded) {
                    items[matchedTarget.itemIndex] = {
                      ...presetItem,
                      alreadyAdded: true,
                      existingProfileId,
                    };
                  }
                }
                continue;
              }
            }
          }
        }
        seenCanonicalPaths.add(canonicalKey);
        const detectedNodeRuntime = await detectCandidateNodeRuntime(fullPath, resolved, opts, platform);

        const candidateId = slugifyCustomAcpProfileId(baseName, allocatedIds);
        allocatedIds.add(candidateId);
        items.push({
          id: candidateId,
          label: baseName,
          kind: 'heuristic',
          commandName: baseName,
          commandPath: fullPath,
          ...(resolved.resolvedPath ? { resolvedPath: resolved.resolvedPath } : {}),
          ...(resolved.suggestedPath ? { suggestedPath: resolved.suggestedPath } : {}),
          ...(detectedNodeRuntime ? { detectedNodeRuntime } : {}),
          args: [],
          colorToken: defaultColorTokenForProfileId(baseName),
          runnable: resolved.runnable,
          ...(resolved.issue ? { issue: resolved.issue } : {}),
          alreadyAdded: Boolean(existingProfileId),
          ...(existingProfileId ? { existingProfileId } : {}),
        });
        heuristicCount += 1;
      }
    }
  }

  return { items, scannedAt: Date.now() };
}
