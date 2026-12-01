/**
 * ToastRegistrar —— 保证 Windows 开始菜单存在带 AUMID 的 CyberSlots 快捷方式。
 *
 * Windows 的 toast 点击激活只会路由回「拥有该 toast AUMID」的应用；这条路由
 * 通过开始菜单里 AUMID 匹配的快捷方式解析。开发模式从未创建过开始菜单快捷
 * 方式，点 toast 什么都不发生 —— 本模块每次启动把 resources/notify-sidecar/
 * ToastRegistrar.cs 编译（源码指纹未变则跳过）并运行一次，幂等地把快捷方式
 * 写到位（已存在且 target/args/AUMID/图标一致则跳过，不碰磁盘）。非 win32 直接
 * 跳过。
 *
 * 图标必须用 .ico：Windows 的快捷方式/任务栏图标解析只认 .ico/exe/dll 里的
 * 图标资源，直接指 PNG 会被解析成空白占位（历史回归：任务栏图标变空白）。
 *
 * 只记摘要（ok/skipped/耗时/失败原因），不落快捷方式正文。
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { L } from '../i18n';

import { app } from 'electron';

import { log } from '../log/logger';
import { writeJsonAtomicSync } from '../util/atomicFile';

const execFileAsync = promisify(execFile);

const SCOPE = 'notification';
const SOURCE_FILE = 'ToastRegistrar.cs';
/** 与 electron-builder appId / index.ts setAppUserModelId 保持一致。 */
const AUMID = 'com.cyberslots.desktop';
const COMPILE_TIMEOUT_MS = 60_000;
const RUN_TIMEOUT_MS = 30_000;

/** 编译指纹：源文件 mtime+大小（变了才重编译）。 */
interface Fingerprint {
  mtimeMs: number;
  size: number;
}

/** 幂等地注册开始菜单快捷方式；失败只记日志不抛（不阻塞启动）。 */
export async function ensureToastShortcut(): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    const exe = await ensureCompiled();
    const started = Date.now();
    const { stdout, stderr } = await execFileAsync(exe, paramsForCurrentMode(), {
      timeout: RUN_TIMEOUT_MS,
      windowsHide: true,
    });
    const line = `${stdout}${stderr}`.trim();
    const parsed = parseResult(line);
    log.info(SCOPE, 'toast shortcut registered', {
      ok: parsed?.ok ?? false,
      skipped: parsed?.skipped ?? false,
      ms: Date.now() - started,
    });
    if (parsed && !parsed.ok) log.warn(SCOPE, 'toast shortcut register failed', { ok: false, error: parsed.error });
  } catch (err) {
    log.warn(SCOPE, 'toast shortcut register failed', undefined, err);
  }
}

/** 当前形态的五个侧车参数：<lnkPath> <targetPath> <targetArgs> <iconPath> <aumid>。 */
function paramsForCurrentMode(): string[] {
  const lnkPath = join(
    app.getPath('appData'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'CyberSlots.lnk',
  );
  const dev = !!process.env.ELECTRON_RENDERER_URL;
  const targetPath = dev ? join(dirname(process.execPath), 'electron.exe') : process.execPath;
  const targetArgs = dev ? app.getAppPath() : '';
  const iconPath = app.isPackaged
    ? join(process.resourcesPath, 'icon.ico')
    : join(app.getAppPath(), 'resources', 'icon.ico');
  return [lnkPath, targetPath, targetArgs, iconPath, AUMID];
}

/** 解析侧车单行 JSON 输出（容忍空/坏行）。 */
function parseResult(line: string): { ok: boolean; skipped: boolean; error?: string } | undefined {
  if (!line) return undefined;
  try {
    const r = JSON.parse(line) as { ok?: unknown; skipped?: unknown; error?: unknown };
    return {
      ok: r.ok === true,
      skipped: r.skipped === true,
      error: typeof r.error === 'string' ? r.error : undefined,
    };
  } catch {
    return undefined;
  }
}

/** 运行目录：userData/notify-sidecar。 */
function runDir(): string {
  const dir = join(app.getPath('userData'), 'notify-sidecar');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 捆绑源码目录：dev 读仓库 resources/，打包后读 process.resourcesPath。 */
function sourceDir(): string {
  const dev = join(app.getAppPath(), 'resources', 'notify-sidecar');
  if (existsSync(dev)) return dev;
  return join(process.resourcesPath, 'notify-sidecar');
}

/** exe 存在且源码指纹未变则跳过编译，否则定位 csc.exe 编译。 */
async function ensureCompiled(): Promise<string> {
  const src = join(sourceDir(), SOURCE_FILE);
  if (!existsSync(src)) {
    throw new Error(L(`toast 侧车源码缺失：${src}`, `Toast sidecar source missing: ${src}`));
  }
  const exe = join(runDir(), 'toast-registrar.exe');
  const stampFile = join(runDir(), 'toast-registrar.json');
  const s = statSync(src);
  const current: Fingerprint = { mtimeMs: s.mtimeMs, size: s.size };
  if (existsSync(exe) && existsSync(stampFile)) {
    try {
      const stamp = JSON.parse(readFileSync(stampFile, 'utf8')) as Fingerprint;
      if (stamp.mtimeMs === current.mtimeMs && stamp.size === current.size) return exe;
    } catch {
      /* 指纹损坏 → 重编译 */
    }
  }

  const csc = locateCsc();
  log.info(SCOPE, 'compiling toast sidecar', { csc, src });
  const args = ['/nologo', '/target:exe', '/optimize+', `/out:${exe}`, src];
  try {
    const { stdout, stderr } = await execFileAsync(csc, args, { timeout: COMPILE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    const out = `${stdout}${stderr}`.trim();
    if (out) log.info(SCOPE, 'csc output', { out: out.slice(0, 1000) });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || e.message || String(err);
    log.error(SCOPE, 'toast sidecar compile failed', { csc }, err);
    throw new Error(
      L(
        `toast 侧车编译失败：${detail.slice(0, 500)}`,
        `Toast sidecar compilation failed: ${detail.slice(0, 500)}`,
      ),
    );
  }
  writeJsonAtomicSync(stampFile, current);
  log.info(SCOPE, 'toast sidecar compiled', { exe });
  return exe;
}

/** 定位 .NET Framework 4.x 自带 csc.exe（Framework64 优先，32 位回退）。 */
function locateCsc(): string {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    L(
      '未找到 .NET Framework 4.x 编译器（csc.exe）—— toast 侧车依赖系统自带 .NET Framework，请确认 Windows 功能已启用。',
      '.NET Framework 4.x compiler (csc.exe) not found — toast sidecar requires built-in .NET Framework; ensure it is enabled in Windows Features.',
    ),
  );
}
