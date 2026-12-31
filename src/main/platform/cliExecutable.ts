import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

import { isWindowsPath } from '../util/pathFlavor';
import { isExtensionlessPath, probeNodeShebangFile } from './cliNodeShebang';
import { expandWindowsEnvRefs, pathEntriesFor } from './processEnv';

export interface CliResolveFileSystem {
  isFile(path: string): boolean;
  fileSize?(path: string): number | undefined;
  accessExecutable(path: string): void;
  readFile(path: string): Buffer;
  realpath(path: string): string;
}

export interface CliResolveOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fileSystem?: CliResolveFileSystem;
  requireExecutable?: boolean;
}

export interface CliCommandSpec {
  command: string;
  args: string[];
  label: string;
  shell?: boolean;
  windowsCmdPassThrough?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedCliEntry extends CliCommandSpec {
  realPath: string;
  unwrapped: boolean;
}

export interface ResolveCliEntryOptions extends CliResolveOptions {
  nodeRuntime?: string;
  buildJsSpec?: (filePath: string, extraArgs: string[]) => CliCommandSpec | undefined;
  fallbackJsLookup?: (dirname: string) => string | undefined;
  unwrappedShimPolicy?: 'reject' | 'shell';
  /** 拒绝 UNC 路径（`\\host\share` 或 `//host/share`），用于高风险自定义本地 CLI。 */
  rejectUnc?: boolean;
  /** 严格 shim 解包：先按原路径解析 `%~dp0` 再 realpath，且拒绝多分支指向不同目标的 shim。 */
  strictShimUnwrap?: boolean;
}

export function isUncPath(filePath: string): boolean {
  const trimmed = filePath.trim();
  return /^(\\\\|\/\/)/.test(trimmed);
}

type ElectronProcess = NodeJS.Process & { noAsar?: boolean };

/**
 * Electron 主进程对 `node:fs` 注入了 ASAR 拦截，物理 `.asar` 归档会被 `statSync`
 * 报成 `{ isFile: false, isDirectory: true, size: 0 }`。仅对以 `.asar` 结尾的路径临时
 * 置 `process.noAsar = true` 并在 `try/finally` 中复原（对齐 `dataDir.ts`），
 * 归档内部子路径（如 `app.asar/.../cli.js`）不受影响。
 */
export function withNoAsarForPath<T>(filePath: string, fn: () => T): T {
  if (!/\.asar$/i.test(filePath)) return fn();
  const ep = process as ElectronProcess;
  const prevNoAsar = ep.noAsar;
  ep.noAsar = true;
  try {
    return fn();
  } finally {
    ep.noAsar = prevNoAsar;
  }
}

function nodeStatSize(filePath: string): number | undefined {
  try {
    return withNoAsarForPath(filePath, () => {
      const st = statSync(filePath);
      return st.isFile() ? st.size : undefined;
    });
  } catch {
    return undefined;
  }
}

const nodeFileSystem: CliResolveFileSystem = {
  isFile: (filePath) => nodeStatSize(filePath) !== undefined,
  fileSize: nodeStatSize,
  accessExecutable: (filePath) => accessSync(filePath, constants.X_OK),
  readFile: (filePath) => readFileSync(filePath),
  realpath: (filePath) =>
    withNoAsarForPath(filePath, () =>
      typeof realpathSync.native === 'function' ? realpathSync.native(filePath) : realpathSync(filePath),
    ),
};

export function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const quote = trimmed[0];
    if ((quote === '"' || quote === "'") && trimmed.endsWith(quote) && !trimmed.slice(1, -1).includes(quote)) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function isBareCommand(command: string): boolean {
  return command.length > 0 && !/[\\/]/.test(command) && !/^[A-Za-z]:/.test(command);
}

export function isJsEntry(filePath: string): boolean {
  return /\.(mjs|cjs|js)$/i.test(filePath);
}

/** 仅对无扩展名、非 `.asar`（及按需非 UNC）常规文件探测首行 `#!...node` shebang。 */
export function isNodeShebangEntry(
  filePath: string,
  opts: { fileSystem?: CliResolveFileSystem; rejectUnc?: boolean } = {},
): boolean {
  const customFs = opts.fileSystem && opts.fileSystem !== nodeFileSystem ? opts.fileSystem : undefined;
  return probeNodeShebangFile(filePath, {
    fileSystem: customFs,
    rejectUnc: opts.rejectUnc,
    isUnc: isUncPath,
    withNoAsar: withNoAsarForPath,
  });
}

/** 判定路径为 `.js/.mjs/.cjs` 或首行 `#!...node` 的无扩展名常规文件。 */
export function isJsOrNodeShebangEntry(
  filePath: string,
  opts: { fileSystem?: CliResolveFileSystem; rejectUnc?: boolean } = {},
): boolean {
  return isJsEntry(filePath) || isNodeShebangEntry(filePath, opts);
}

export function isShimScript(filePath: string): boolean {
  return /\.(cmd|bat|ps1)$/i.test(filePath);
}

export function isRegularFile(filePath: string, fileSystem: CliResolveFileSystem = nodeFileSystem): boolean {
  return fileSystem.isFile(filePath);
}

/** 判定文件存在且在 POSIX 下具备可执行位（win32 仅检查常规文件）。 */
export function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
  fileSystem: CliResolveFileSystem = nodeFileSystem,
): boolean {
  if (!fileSystem.isFile(filePath)) return false;
  if (platform === 'win32') return true;
  try {
    fileSystem.accessExecutable(filePath);
    return true;
  } catch {
    return false;
  }
}

export function resolveCliRealpath(filePath: string, fileSystem: CliResolveFileSystem = nodeFileSystem): string {
  try {
    return fileSystem.realpath(filePath);
  } catch {
    return filePath;
  }
}

/**
 * 读取非空常规文件且严格限制在 `maxBytes` 以内（拒绝 0 字节、超限、`maxBytes <= 0`/`NaN` 及任意 IO 异常）。
 * 默认 `nodeFileSystem` 走 `openSync` + `fstatSync` + 有界 `readSync(maxBytes + 1)`，避免 stat 与 read 间的 TOCTOU 膨胀。
 */
export function readCliFileBounded(
  filePath: string,
  maxBytes: number,
  fileSystem: CliResolveFileSystem = nodeFileSystem,
): Buffer | undefined {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return undefined;
  if (fileSystem === nodeFileSystem) {
    let fd: number | undefined;
    try {
      const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
      fd = withNoAsarForPath(filePath, () => openSync(filePath, flags));
      const st = fstatSync(fd);
      if (!st.isFile() || st.size === 0 || st.size > maxBytes) return undefined;
      const limit = maxBytes + 1;
      const buf = Buffer.allocUnsafe(limit);
      let offset = 0;
      while (offset < limit) {
        const read = readSync(fd, buf, offset, limit - offset, null);
        if (read === 0) break;
        offset += read;
      }
      if (offset === 0 || offset > maxBytes) return undefined;
      return buf.subarray(0, offset);
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore close error */
        }
      }
    }
  }
  try {
    if (fileSystem.fileSize) {
      const size = fileSystem.fileSize(filePath);
      if (size === undefined || size === 0 || size > maxBytes) return undefined;
    }
    const buf = fileSystem.readFile(filePath);
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) return undefined;
    return buf;
  } catch {
    return undefined;
  }
}

export type ExplicitCliTarget =
  | { kind: 'file'; path: string }
  | { kind: 'missing'; path: string; bare: boolean };

/**
 * Resolves a user-configured explicit CLI entry (file path, Windows extensionless
 * file path, or bare PATH command) without silently falling back to auto-detection.
 */
export function resolveExplicitCliTarget(
  explicitEntry: string | undefined,
  opts: CliResolveOptions = {},
): ExplicitCliTarget | undefined {
  let explicit = explicitEntry ? stripSurroundingQuotes(explicitEntry) : '';
  if (!explicit) return undefined;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32' && (explicit === '~' || explicit.startsWith('~/'))) {
    const home = opts.env?.HOME?.trim() || homedir();
    if (home) {
      explicit = explicit === '~' ? home : posix.join(home, explicit.slice(2));
    }
  } else if (platform === 'win32' && explicit.includes('%')) {
    explicit = stripSurroundingQuotes(expandWindowsEnvRefs(explicit, opts.env ?? process.env));
    if (!explicit) return undefined;
  }
  const fileSystem = opts.fileSystem ?? nodeFileSystem;
  if (isRegularFile(explicit, fileSystem)) return { kind: 'file', path: explicit };
  if (platform === 'win32' && /[\\/]/.test(explicit) && !/\.(?:exe|com|cmd|bat|ps1|js|mjs|cjs)$/i.test(explicit)) {
    for (const extension of ['.exe', '.com', '.cmd', '.bat', '.ps1']) {
      const candidate = `${explicit}${extension}`;
      if (isRegularFile(candidate, fileSystem)) return { kind: 'file', path: candidate };
    }
  }
  if (isBareCommand(explicit)) {
    const hit = resolveCommandOnPath(explicit, opts);
    return hit ? { kind: 'file', path: hit } : { kind: 'missing', path: explicit, bare: true };
  }
  return { kind: 'missing', path: explicit, bare: false };
}

export function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const exact = env[key];
  if (exact !== undefined) return exact;
  const lower = key.toLowerCase();
  const hit = Object.keys(env).find((name) => name.toLowerCase() === lower && env[name] !== undefined);
  return hit ? env[hit] : undefined;
}

function windowsExtensions(command: string, env: NodeJS.ProcessEnv): string[] {
  if (/\.(exe|com|cmd|bat|ps1|js|mjs|cjs)$/i.test(command)) return [''];
  const supported = ['.com', '.exe', '.bat', '.cmd', '.ps1'];
  const configured = (readEnvCaseInsensitive(env, 'PATHEXT') ?? '')
    .split(';')
    .map((extension) => extension.trim().toLowerCase())
    .filter(Boolean);
  let extensions = configured.filter((extension) => supported.includes(extension));
  if (extensions.length === 0) extensions = ['.exe', '.com', '.cmd', '.bat', '.ps1'];
  if (!extensions.includes('.ps1')) extensions.push('.ps1');
  return extensions;
}

export function findCommandOnPath(
  command: string,
  opts: CliResolveOptions = {},
  accept: (candidate: string) => boolean = () => true,
): string | undefined {
  if (!isBareCommand(command)) return undefined;
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const fileSystem = opts.fileSystem ?? nodeFileSystem;
  const entries = pathEntriesFor(env, platform);
  if (platform === 'win32') {
    for (const entry of entries) {
      for (const extension of windowsExtensions(command, env)) {
        const candidate = win32.join(entry, `${command}${extension}`);
        if (fileSystem.isFile(candidate) && accept(candidate)) return candidate;
      }
    }
    return undefined;
  }
  for (const entry of entries) {
    const candidate = posix.join(entry, command);
    if (!fileSystem.isFile(candidate)) continue;
    if (opts.requireExecutable !== false) {
      try {
        fileSystem.accessExecutable(candidate);
      } catch {
        // A non-executable namesake does not participate in POSIX PATH lookup.
        continue;
      }
    }
    if (accept(candidate)) return candidate;
  }
  return undefined;
}

export function resolveCommandOnPath(command: string, opts: CliResolveOptions = {}): string | undefined {
  return findCommandOnPath(command, opts);
}

const SHIM_READ_LIMIT = 64 * 1024;
const ALLOWED_SHIM_ENV = new Set(['dp0', '_prog', 'pathext', 'node_path', '_applied', 'basedir']);
const BASE_VAR_PREFIX_RE = /^(?:%dp0%|%~dp0|\$\{?(?:basedir|PSScriptRoot)\}?)/i;
const PS_ENV_ASSIGN_RE = /\$env:([A-Za-z_][A-Za-z0-9_]*)\s*(?:\+=|=(?!=))/gi;
const PS_BRACED_ENV_ASSIGN_RE = /\$\{env:([^}\r\n]+)\}\s*(?:\+=|=(?!=))/gi;
const PS_SET_ITEM_ENV_RE = /\b(?:Set-Item|New-Item|Set-Content|si)\b[^\r\n;|&]*?(?:["']|\b)Env:(?:[\\/])?([^\s"';|&)]*)/gi;
const PS_ENV_API_RE = /\[(?:System\.)?Environment\]::SetEnvironmentVariable\b/i;
const BATCH_SET_RE = /(?:^|[(\s&|])@?set(?:\s+\/[ap])?\s+"?([A-Za-z_][A-Za-z0-9_-]*)"?\s*(?:[+\-*/%&|^]?=(?!=))/gi;
const BATCH_SETX_RE = /(?:^|[(\s&|])@?setx(?:\s+\/[mk])?\s+"?([A-Za-z_][A-Za-z0-9_.-]*)"?(?=\s|$)/gi;

type ShimScriptKind = 'cmd' | 'ps1' | 'unknown';

interface InvocationToken {
  value: string;
  quoted: boolean;
}

/**
 * Strips UTF-8 BOM, blank lines, batch `@echo off`/`rem`/`::` comments, and
 * PowerShell `#` / `<#...#>` comments before analyzing shim statements.
 */
function activeShimLines(text: string): string[] {
  const withoutBom = text.replace(/^\uFEFF/, '');
  const lines: string[] = [];
  let inPsBlockComment = false;
  for (const rawLine of withoutBom.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (inPsBlockComment) {
      const closeIdx = line.indexOf('#>');
      if (closeIdx < 0) continue;
      line = line.slice(closeIdx + 2).trim();
      inPsBlockComment = false;
      if (!line) continue;
    }
    if (/^@?echo\s+off$/i.test(line)) continue;
    if (/^@?rem(?:\s|$)/i.test(line)) continue;
    if (line.startsWith('::') || line.startsWith('#')) continue;
    while (true) {
      const openIdx = line.indexOf('<#');
      if (openIdx < 0) break;
      const closeIdx = line.indexOf('#>', openIdx + 2);
      if (closeIdx < 0) {
        line = line.slice(0, openIdx).trim();
        inPsBlockComment = true;
        break;
      }
      line = `${line.slice(0, openIdx)} ${line.slice(closeIdx + 2)}`.trim();
    }
    if (!line) continue;
    lines.push(line);
  }
  return lines;
}

function stripPsInlineComment(line: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (quote === '"' && ch === '`') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i).trim();
  }
  return line;
}

function hasUnquotedDoubleAmp(line: string): boolean {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '&' && line[i + 1] === '&') return true;
  }
  return false;
}

function hasUnquotedChainOp(line: string): boolean {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '&' || ch === '|') return true;
  }
  return false;
}

export function hasCustomShimEnvironment(text: string): boolean {
  for (const line of activeShimLines(text)) {
    for (const match of line.matchAll(PS_ENV_ASSIGN_RE)) {
      const name = match[1]?.toLowerCase();
      if (name && !ALLOWED_SHIM_ENV.has(name)) return true;
    }
    for (const match of line.matchAll(PS_BRACED_ENV_ASSIGN_RE)) {
      const name = match[1]?.trim().toLowerCase();
      if (!name || !ALLOWED_SHIM_ENV.has(name)) return true;
    }
    for (const match of line.matchAll(PS_SET_ITEM_ENV_RE)) {
      const name = match[1]?.trim().toLowerCase();
      if (!name || !ALLOWED_SHIM_ENV.has(name)) return true;
    }
    if (PS_ENV_API_RE.test(line)) return true;
    for (const match of line.matchAll(BATCH_SET_RE)) {
      const name = match[1]?.toLowerCase();
      if (name && !ALLOWED_SHIM_ENV.has(name)) return true;
    }
    for (const match of line.matchAll(BATCH_SETX_RE)) {
      const name = match[1]?.toLowerCase();
      if (name && !ALLOWED_SHIM_ENV.has(name)) return true;
    }
  }
  return false;
}

function readShimText(shimPath: string, fileSystem: CliResolveFileSystem): string | undefined {
  const buf = readCliFileBounded(shimPath, SHIM_READ_LIMIT, fileSystem);
  if (!buf) return undefined;
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

function pathOpsFor(filePath: string, platform: NodeJS.Platform) {
  if (isWindowsPath(filePath)) return win32;
  return platform === 'win32' && !posix.isAbsolute(filePath) ? win32 : posix;
}

function tokenizeInvocation(body: string): InvocationToken[] | undefined {
  const tokens: InvocationToken[] = [];
  let current = '';
  let inToken = false;
  let quoted = false;
  let quoteChar: '"' | "'" | undefined;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      inToken = true;
      quoted = true;
      continue;
    }
    if (ch === '&' || ch === '|' || ch === ';' || ch === '>' || ch === '<') {
      return undefined;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push({ value: current, quoted });
        current = '';
        inToken = false;
        quoted = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quoteChar) return undefined;
  if (inToken) tokens.push({ value: current, quoted });
  return tokens;
}

function isJsInterpreterToken(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  if (/^%_prog%$/i.test(trimmed)) return true;
  const stripped = trimmed.replace(BASE_VAR_PREFIX_RE, '');
  const segments = stripped.split(/[\\/]+/).filter(Boolean);
  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  return (
    base === 'node' ||
    base === 'node.exe' ||
    base === 'node$exe' ||
    base === 'nodejs' ||
    base === 'nodejs.exe' ||
    base === 'bun' ||
    base === 'bun.exe' ||
    base === 'bun$exe'
  );
}

function extractPurePassthroughInvocation(
  line: string,
  scriptKind: ShimScriptKind,
): { target: string; interpreter?: string } | undefined {
  let body = scriptKind === 'ps1' ? line : line.replace(/^@\s*/, '');
  if (scriptKind !== 'ps1') {
    body = body.replace(/^endLocal\s*&\s*goto\s+#_undefined_#\s*2>NUL\s*\|\|\s*title\s+%COMSPEC%\s*&\s*/i, '');
  }
  if (scriptKind !== 'cmd') {
    body = body.replace(/^\$input\s*\|\s*/i, '').replace(/^&\s*/, '');
  }
  const tokens = tokenizeInvocation(body);
  if (!tokens || tokens.length < 2 || tokens.length > 3) return undefined;
  const last = tokens[tokens.length - 1]!;
  if (last.quoted) return undefined;
  if (scriptKind === 'cmd' && last.value !== '%*') return undefined;
  if (scriptKind === 'ps1' && !/^\$args$/i.test(last.value)) return undefined;
  if (scriptKind === 'unknown' && last.value !== '%*' && !/^\$args$/i.test(last.value)) return undefined;

  if (tokens.length === 2) {
    const target = tokens[0]!.value;
    return target && !target.startsWith('-') ? { target } : undefined;
  }
  const [interp, target] = [tokens[0]!, tokens[1]!];
  if (!isJsInterpreterToken(interp.value) || (!isJsEntry(target.value) && !isExtensionlessPath(target.value))) {
    return undefined;
  }
  return { target: target.value, interpreter: interp.value };
}

function extractPurePassthroughTarget(line: string, scriptKind: ShimScriptKind): string | undefined {
  return extractPurePassthroughInvocation(line, scriptKind)?.target;
}

function hasDisallowedCall(line: string): boolean {
  for (const match of line.matchAll(/(?:^|[(\s&|])@?call\s+([^\s&|)]+)/gi)) {
    const target = match[1]?.toLowerCase();
    if (target !== ':find_dp0') return true;
  }
  return false;
}

function isAllowedBatchBoilerplate(line: string): boolean {
  if (hasUnquotedDoubleAmp(line) || hasDisallowedCall(line)) return false;
  if (/^:[^\s]+$/.test(line)) return true;
  if (/^@?goto\s+[^\s&|]+$/i.test(line)) return true;
  if (/^@?exit(?:\s+\/b)?(?:\s+(?:\d+|%\w+%))?$/i.test(line)) return true;
  if (/^@?(?:setlocal|endlocal)(?:\s+(?:enabledelayedexpansion|disabledelayedexpansion|enableextensions|disableextensions))?$/i.test(line)) {
    return true;
  }
  if (/^@?call\s+:find_dp0$/i.test(line)) return true;
  if (/^(?:\)\s*else\s*\(|else\s*\(|\))$/i.test(line)) return true;
  if (/^@?set(?:\s+\/[ap])?\s+"?[A-Za-z_][A-Za-z0-9_-]*"?\s*=/i.test(line) && !hasUnquotedChainOp(line)) {
    return true;
  }
  if (/^@?if\s+(?:not\s+)?(?:exist|defined)\s+[^&|()]+?\($/i.test(line)) return true;
  if (/^@?if\b/i.test(line) && /\bset\b/i.test(line) && !hasUnquotedChainOp(line)) return true;
  return false;
}

function isAllowedPs1Boilerplate(line: string): boolean {
  if (hasUnquotedDoubleAmp(line)) return false;
  if (/^(?:\}[ \t]*else(?:if\b[^;]*)?[ \t]*\{|else[ \t]*\{|\{|\})$/i.test(line)) return true;
  if (/^exit(?:\s+(?:\d+|\$[A-Za-z_][A-Za-z0-9_]*))?$/i.test(line)) return true;
  if (/^if\s*\(.+\)\s*\{$/i.test(line) && !/\$args\b/i.test(line) && !hasUnquotedChainOp(line) && !hasUnquotedSemicolon(line)) {
    return true;
  }
  if (/^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_:]*)\s*=/i.test(line) && !hasUnquotedChainOp(line) && !hasUnquotedSemicolon(line)) {
    return true;
  }
  return false;
}

function hasUnquotedSemicolon(line: string): boolean {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ';') return true;
  }
  return false;
}

function isAllowedBoilerplateLine(line: string, scriptKind: ShimScriptKind): boolean {
  if (scriptKind === 'cmd') return isAllowedBatchBoilerplate(line);
  if (scriptKind === 'ps1') return isAllowedPs1Boilerplate(line);
  return isAllowedBatchBoilerplate(line) || isAllowedPs1Boilerplate(line);
}

function scriptKindOf(shimPath: string): ShimScriptKind {
  if (/\.ps1$/i.test(shimPath)) return 'ps1';
  if (/\.(?:cmd|bat)$/i.test(shimPath)) return 'cmd';
  return 'unknown';
}

/**
 * Extracts pure passthrough target tokens from a shim script, rejecting any
 * script that runs extra commands (`call`, `&&`, side-effect lines) or passes
 * extra flags / interpreter pre-args.
 */
function inspectShimPassthrough(text: string, shimPath: string): string[] {
  const scriptKind = scriptKindOf(shimPath);
  const targets: string[] = [];
  for (const rawLine of activeShimLines(text)) {
    const line = scriptKind === 'ps1' ? stripPsInlineComment(rawLine) : rawLine;
    if (!line) continue;
    const target = extractPurePassthroughTarget(line, scriptKind);
    if (target !== undefined) {
      targets.push(target);
      continue;
    }
    if (!isAllowedBoilerplateLine(line, scriptKind)) return [];
  }
  return targets;
}

function resolveAnchoredPath(rawTarget: string, shimPath: string, platform: NodeJS.Platform): string | undefined {
  const shimOps = pathOpsFor(shimPath, platform);
  if (BASE_VAR_PREFIX_RE.test(rawTarget)) {
    let relative = rawTarget.replace(BASE_VAR_PREFIX_RE, '').replace(/^[\\/]+/, '');
    if (shimOps === posix) relative = relative.replace(/\\/g, '/');
    return shimOps.normalize(shimOps.join(shimOps.dirname(shimPath), relative));
  }
  if (isWindowsPath(rawTarget)) return win32.normalize(rawTarget);
  if (posix.isAbsolute(rawTarget)) {
    return shimOps === win32 ? win32.normalize(rawTarget) : posix.normalize(rawTarget);
  }
  return undefined;
}

function unwrapPackageShimFromTargets(
  rawTargets: string[],
  shimPath: string,
  platform: NodeJS.Platform,
  fileSystem: CliResolveFileSystem,
  opts?: { strictSingleTarget?: boolean; rejectUnc?: boolean; allowNodeShebang?: boolean },
): string | undefined {
  const shimOps = pathOpsFor(shimPath, platform);
  const normalizedShimDir = shimOps.normalize(shimOps.dirname(shimPath)).replace(/[\\/]+$/, '');
  const inBinDir = /[\\/]node_modules[\\/]\.bin$/i.test(normalizedShimDir);

  if (opts?.strictSingleTarget) {
    const resolvedTargets: string[] = [];
    for (const raw of rawTargets) {
      const isKnownExt = /\.(?:js|mjs|cjs|exe)$/i.test(raw);
      if (!isKnownExt && !(opts.allowNodeShebang && isExtensionlessPath(raw))) return undefined;
      const target = resolveAnchoredPath(raw, shimPath, platform);
      if (!target) return undefined;
      if (opts.rejectUnc && isUncPath(target)) return undefined;
      if (!inBinDir && !/[\\/]node_modules[\\/]/i.test(target)) return undefined;
      if (/\.asar[\\/]/i.test(target)) return undefined;
      const realTarget = resolveCliRealpath(target, fileSystem);
      if (opts.rejectUnc && isUncPath(realTarget)) return undefined;
      if (/\.asar(?:[\\/]|$)/i.test(realTarget)) return undefined;
      if (!isKnownExt && !isNodeShebangEntry(realTarget, { fileSystem, rejectUnc: opts.rejectUnc })) {
        return undefined;
      }
      resolvedTargets.push(target);
    }
    if (resolvedTargets.length === 0) return undefined;
    const keyOf = (p: string): string => (shimOps === win32 ? p.toLowerCase() : p);
    const firstKey = keyOf(resolvedTargets[0]!);
    if (resolvedTargets.some((t) => keyOf(t) !== firstKey)) return undefined;
    const target = resolvedTargets[0]!;
    return fileSystem.isFile(target) ? target : undefined;
  }

  for (const raw of rawTargets) {
    if (!/\.(?:js|mjs|cjs|exe)$/i.test(raw)) continue;
    const target = resolveAnchoredPath(raw, shimPath, platform);
    if (!target) continue;
    if (opts?.rejectUnc && isUncPath(target)) continue;
    if (!inBinDir && !/[\\/]node_modules[\\/]/i.test(target)) continue;
    // Electron 对 .asar 子路径的 isFile/statSync 会永久打开并缓存归档句柄，且普通 Node 无法直接执行归档内 JS。
    if (/\.asar[\\/]/i.test(target)) continue;
    if (fileSystem.isFile(target)) return target;
  }
  return undefined;
}

export function unwrapPackageShim(shimPath: string, opts: CliResolveOptions = {}): string | undefined {
  const fileSystem = opts.fileSystem ?? nodeFileSystem;
  const text = readShimText(shimPath, fileSystem);
  if (!text || hasCustomShimEnvironment(text)) return undefined;
  const platform = opts.platform ?? process.platform;
  const rawTargets = inspectShimPassthrough(text, shimPath);
  if (rawTargets.length === 0) return undefined;
  return unwrapPackageShimFromTargets(rawTargets, shimPath, platform, fileSystem);
}

const SHIM_PROG_SET_RE = /(?:^|[(\s&|])@?set\s+"?_prog=([^"\r\n&|]+)"?/i;
const SHIM_IF_EXIST_RE = /\b(?:if\s+exist|test-path)\s+(?:\(\s*)?["']([^"'\r\n]+)["']/i;
const SHIM_NODE_MODULES_PKG_RE = /node_modules[\\/](@[a-z0-9._-]+[\\/][a-z0-9._-]+|[a-z0-9._-]+)/gi;

function isValidNpmPackageHint(raw: string): boolean {
  const segments = raw.split('/');
  if (segments.length === 0 || segments.length > 2) return false;
  return segments.every((seg) => seg.length > 0 && !seg.startsWith('.'));
}

/**
 * 从纯包管理器 `.cmd`/`.bat`/`.ps1` shim 文本中提取锚定于 shim 目录的随附 JS 解释器路径
 * （例如 npm shim 的 `SET "_prog=%dp0%\node.exe"` 或 pnpm/PowerShell 的 `"$basedir/node$exe"`）。
 * 仅返回磁盘上实际存在、非 UNC、非 `.asar` 且非套娃脚本的本地可执行文件。
 */
export function extractShimBundledInterpreters(
  shimPath: string,
  opts: CliResolveOptions & { rejectUnc?: boolean } = {},
): string[] {
  if (!isShimScript(shimPath)) return [];
  const fileSystem = opts.fileSystem ?? nodeFileSystem;
  const text = readShimText(shimPath, fileSystem);
  if (!text) return [];
  const platform = opts.platform ?? process.platform;
  const scriptKind = scriptKindOf(shimPath);
  const rawCandidates: string[] = [];

  for (const rawLine of activeShimLines(text)) {
    const line = scriptKind === 'ps1' ? stripPsInlineComment(rawLine) : rawLine;
    if (!line) continue;
    const inv = extractPurePassthroughInvocation(line, scriptKind);
    if (inv?.interpreter && !/^%_prog%$/i.test(inv.interpreter)) {
      rawCandidates.push(inv.interpreter);
    }
    const progMatch = line.match(SHIM_PROG_SET_RE);
    if (progMatch?.[1]) rawCandidates.push(progMatch[1].trim());
    const existMatch = line.match(SHIM_IF_EXIST_RE);
    if (existMatch?.[1]) rawCandidates.push(existMatch[1].trim());
  }

  const seen = new Set<string>();
  const resolved: string[] = [];
  const ops = pathOpsFor(shimPath, platform);
  const exeSuffix = platform === 'win32' ? '.exe' : '';

  for (const raw of rawCandidates) {
    const expanded = raw.replace(/\$exe\b/gi, exeSuffix).trim();
    if (!expanded || !isJsInterpreterToken(expanded)) continue;
    if (!BASE_VAR_PREFIX_RE.test(expanded) && !isWindowsPath(expanded) && !posix.isAbsolute(expanded)) continue;
    const target = resolveAnchoredPath(expanded, shimPath, platform);
    if (!target) continue;
    if (opts.rejectUnc && isUncPath(target)) continue;
    if (/\.asar(?:[\\/]|$)/i.test(target) || isShimScript(target)) continue;
    const key = ops === win32 ? target.toLowerCase() : target;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isExecutableFile(target, platform, fileSystem)) {
      resolved.push(target);
    }
  }
  return resolved;
}

/**
 * 仅用于只读包身份识别：在 shim 无法解包时，从脚本文本里的 `node_modules/<pkg>` 路径段提取包名提示。
 */
export function extractShimNpmPackageHint(shimPath: string, opts: CliResolveOptions = {}): string | undefined {
  if (!isShimScript(shimPath)) return undefined;
  const fileSystem = opts.fileSystem ?? nodeFileSystem;
  const text = readShimText(shimPath, fileSystem);
  if (!text) return undefined;
  const scriptKind = scriptKindOf(shimPath);
  let lastValid: string | undefined;
  for (const rawLine of activeShimLines(text)) {
    const line = scriptKind === 'ps1' ? stripPsInlineComment(rawLine) : rawLine;
    if (!line) continue;
    for (const match of line.matchAll(SHIM_NODE_MODULES_PKG_RE)) {
      if (!match[1]) continue;
      const normalized = match[1].replace(/\\/g, '/').toLowerCase();
      if (isValidNpmPackageHint(normalized)) {
        lastValid = normalized;
      }
    }
  }
  return lastValid;
}

/**
 * 仅用于 UI 预填提示：在严格 shim 解包被拒绝时，从脚本透传目标里只读提取首个存在、
 * 非 UNC、非 `.asar`、非套娃脚本的本地可执行/JS/Node shebang 真实文件路径（绝不直接用于自动执行）。
 */
export function extractShimSuggestedTarget(
  shimPath: string,
  opts: CliResolveOptions & { rejectUnc?: boolean } = {},
): string | undefined {
  if (!isShimScript(shimPath)) return undefined;
  if (opts.rejectUnc && isUncPath(shimPath)) return undefined;
  const fileSystem = opts.fileSystem ?? nodeFileSystem;
  const text = readShimText(shimPath, fileSystem);
  if (!text) return undefined;
  const platform = opts.platform ?? process.platform;
  const rawTargets = inspectShimPassthrough(text, shimPath);
  for (const raw of rawTargets) {
    const target = resolveAnchoredPath(raw, shimPath, platform);
    if (!target) continue;
    if (opts.rejectUnc && isUncPath(target)) continue;
    if (/\.asar(?:[\\/]|$)/i.test(target) || isShimScript(target)) continue;
    const realTarget = resolveCliRealpath(target, fileSystem);
    if (opts.rejectUnc && isUncPath(realTarget)) continue;
    if (/\.asar(?:[\\/]|$)/i.test(realTarget) || isShimScript(realTarget)) continue;
    if (!fileSystem.isFile(realTarget)) continue;
    if (/\.(?:exe|js|mjs|cjs)$/i.test(realTarget) || isNodeShebangEntry(realTarget, { fileSystem, rejectUnc: opts.rejectUnc })) {
      return realTarget;
    }
  }
  return undefined;
}

function resolvePs1SiblingFallback(
  realPath: string,
  rawTargets: string[],
  platform: NodeJS.Platform,
  fileSystem: CliResolveFileSystem,
): string | undefined {
  if (rawTargets.length === 0) return undefined;
  const ops = pathOpsFor(realPath, platform);
  const base = realPath.replace(/\.ps1$/i, '');
  const baseNorm = ops.normalize(base);
  const exeSibling = ops.normalize(`${base}.exe`);
  const cmdSibling = ops.normalize(`${base}.cmd`);
  const sameTarget = (a: string, b: string): boolean => (ops === win32 ? a.toLowerCase() === b.toLowerCase() : a === b);

  for (const raw of rawTargets) {
    const target = resolveAnchoredPath(raw, realPath, platform);
    if (!target) continue;
    if (sameTarget(target, exeSibling) && fileSystem.isFile(exeSibling)) return exeSibling;
    if (sameTarget(target, cmdSibling) && fileSystem.isFile(cmdSibling)) return cmdSibling;
    if (sameTarget(target, baseNorm)) {
      for (const extension of ['.exe', '.cmd']) {
        const sibling = ops.normalize(`${base}${extension}`);
        if (fileSystem.isFile(sibling)) return sibling;
      }
    }
  }
  return undefined;
}

function unwrappablePs1Spec(realPath: string, extraArgs: string[]): ResolvedCliEntry {
  return {
    command: 'powershell.exe',
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', realPath, ...extraArgs],
    label: `powershell ${realPath}`,
    shell: false,
    realPath,
    unwrapped: false,
  };
}

const windowsCmdMetaCharacters = /([()\][%!^"`<>&|;, *?])/g;
const windowsCmdShim = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i;

function escapeWindowsCmdCommand(value: string): string {
  return value.replace(windowsCmdMetaCharacters, '^$1');
}

function escapeWindowsCmdArgument(value: string, doubleEscapeMetaCharacters: boolean): string {
  let escaped = value.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  escaped = escaped.replace(/(?=(\\+?)?)\1$/, '$1$1');
  escaped = `"${escaped}"`.replace(windowsCmdMetaCharacters, '^$1');
  return doubleEscapeMetaCharacters ? escaped.replace(windowsCmdMetaCharacters, '^$1') : escaped;
}

export function prepareCliSpawnSpec<
  T extends { command: string; args: string[]; shell?: boolean; windowsCmdPassThrough?: boolean },
>(spec: T, platform: NodeJS.Platform = process.platform): T {
  if (platform !== 'win32' || !spec.shell) return spec;
  const commandPath = win32.normalize(spec.command);
  const doubleEscapeMetaCharacters = windowsCmdShim.test(commandPath) || spec.windowsCmdPassThrough === true;
  const command = [
    escapeWindowsCmdCommand(commandPath),
    ...spec.args.map((arg) => escapeWindowsCmdArgument(arg, doubleEscapeMetaCharacters)),
  ].join(' ');
  return { ...spec, command, args: [] };
}

export function resolveCliEntry(
  filePath: string,
  extraArgs: string[],
  opts: ResolveCliEntryOptions = {},
): ResolvedCliEntry | undefined {
  const fileSystem = opts.fileSystem ?? nodeFileSystem;
  if (opts.rejectUnc && isUncPath(filePath)) return undefined;
  let realPath = filePath;
  try {
    realPath = fileSystem.realpath(filePath);
  } catch {
    // Keep the original path for diagnostics when realpath is unavailable.
  }
  if (opts.rejectUnc && isUncPath(realPath)) return undefined;
  const buildJs = (target: string, unwrapped: boolean): ResolvedCliEntry | undefined => {
    const resolvedTarget = opts.strictShimUnwrap ? resolveCliRealpath(target, fileSystem) : target;
    if (opts.rejectUnc && isUncPath(resolvedTarget)) return undefined;
    if (opts.strictShimUnwrap && /\.asar(?:[\\/]|$)/i.test(resolvedTarget)) return undefined;
    const spec = opts.buildJsSpec
      ? opts.buildJsSpec(resolvedTarget, extraArgs)
      : {
          command: opts.nodeRuntime ?? process.execPath,
          args: [resolvedTarget, ...extraArgs],
          label: `node ${resolvedTarget}`,
          shell: false,
        };
    return spec ? { ...spec, realPath: resolvedTarget, unwrapped } : undefined;
  };
  if (
    isJsEntry(realPath) ||
    (opts.strictShimUnwrap &&
      !/\.asar(?:[\\/]|$)/i.test(realPath) &&
      isNodeShebangEntry(realPath, { fileSystem, rejectUnc: opts.rejectUnc }))
  ) {
    return buildJs(realPath, false);
  }
  if (isShimScript(realPath) || (opts.strictShimUnwrap && isShimScript(filePath))) {
    const platform = opts.platform ?? process.platform;
    const anchorPath = opts.strictShimUnwrap && isShimScript(filePath) ? filePath : realPath;
    const ops = pathOpsFor(anchorPath, platform);
    const shimText = readShimText(realPath, fileSystem);
    const hasCustomEnv = shimText !== undefined && hasCustomShimEnvironment(shimText);
    const passthroughTargets = shimText && !hasCustomEnv ? inspectShimPassthrough(shimText, anchorPath) : [];
    const target =
      (!hasCustomEnv && passthroughTargets.length > 0
        ? unwrapPackageShimFromTargets(passthroughTargets, anchorPath, platform, fileSystem, {
            strictSingleTarget: opts.strictShimUnwrap,
            rejectUnc: opts.rejectUnc,
            allowNodeShebang: opts.strictShimUnwrap,
          })
        : undefined) ?? (!hasCustomEnv ? opts.fallbackJsLookup?.(ops.dirname(anchorPath)) : undefined);
    if (target) {
      if (opts.rejectUnc && isUncPath(target)) return undefined;
      const targetRealPath = opts.strictShimUnwrap ? resolveCliRealpath(target, fileSystem) : target;
      if (opts.rejectUnc && isUncPath(targetRealPath)) return undefined;
      if (opts.strictShimUnwrap && /\.asar(?:[\\/]|$)/i.test(targetRealPath)) return undefined;
      if (
        isJsEntry(target) ||
        (opts.strictShimUnwrap && isNodeShebangEntry(targetRealPath, { fileSystem, rejectUnc: opts.rejectUnc }))
      ) {
        const jsSpec = buildJs(target, true);
        if (jsSpec) return jsSpec;
      }
      if (/\.exe$/i.test(target)) {
        return { command: target, args: extraArgs, label: target, shell: false, realPath: targetRealPath, unwrapped: true };
      }
    }
    if (/\.ps1$/i.test(realPath) && !hasCustomEnv && shimText !== undefined && !opts.strictShimUnwrap) {
      const sibling = resolvePs1SiblingFallback(realPath, passthroughTargets, platform, fileSystem);
      if (sibling) return resolveCliEntry(sibling, extraArgs, opts);
    }
    if (opts.unwrappedShimPolicy === 'reject') return undefined;
    if (/\.ps1$/i.test(realPath)) return unwrappablePs1Spec(realPath, extraArgs);
    return {
      command: realPath,
      args: extraArgs,
      label: realPath,
      shell: /\.(cmd|bat)$/i.test(realPath),
      ...(shimText?.includes('%*') ? { windowsCmdPassThrough: true } : {}),
      realPath,
      unwrapped: false,
    };
  }
  return { command: filePath, args: extraArgs, label: filePath, shell: false, realPath, unwrapped: false };
}
