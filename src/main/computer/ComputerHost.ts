/**
 * ComputerHost —— 托管桌面侧车子进程（Windows = DesktopSidecar.cs 编译产物；
 * Linux/X11 = DesktopSidecar.py 直跑 python3，零编译）。
 * 生命周期照 BrowserHost/OpencodeServerHost：懒启动单例（starting 去重）→
 * Windows 优先复用随包预编译 sidecar.exe（scripts/build-sidecar.mjs 产物，
 * sidecar.dist.json 记源码 sha1，匹配即拷贝免编译、全用户同哈希便于
 * 杀软误报提交）→ 缺失/不匹配回退 .NET Framework 4.x 自带 csc.exe 把
 * resources/computer-sidecar/DesktopSidecar.cs 运行时编译到
 * userData/computer-sidecar/sidecar.exe（源文件 mtime+大小指纹未变且
 * exe 存在则跳过）→ spawn → 就绪探测 → stop() 树杀。
 *
 * 协议：stdio JSON Lines（每行 {"id",method,params} → {"id",result|error}），
 * 两个平台的侧车讲同一套协议（方法名/参数/结果形状逐项对齐）。
 * 请求带超时（get_tree 5s、其余动作 3s）；进程崩溃自动标记 error 并拒绝全部
 * 挂起请求。另有连续超时看门狗：侧车被 OLE/SendKeys/UIA/AT-SPI 调用楔死
 * 时进程仍活着（此后所有请求全部超时且永不自愈），连续 N 次超时树杀侧车，
 * 走 exit 钩子既有重拉路径自愈。平台门禁：win32 / linux（X11 会话）可用，
 * 其余（含 Wayland 会话）ensure() 直接抛友好错误。Linux 依赖与降级口径见
 * DesktopSidecar.py 头注释（xdotool 必备；pyatspi/ImageMagick/xclip 缺失
 * 只降级对应方法）。
 */

import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { app } from 'electron';

import { killEngineTree } from '../engine/killTree';
import { L } from '../i18n';
import { log } from '../log/logger';
import {
  getManagedChildrenRegistryPath,
  initManagedChildrenRegistry,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../platform/processOwnership';
import { isolateLinuxChildProcess } from '../platform/linuxChildIsolation';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { assertSupportedComputerPlatform, hasX11Display, isWaylandSession } from './platform';

const execFileAsync = promisify(execFile);

const SCOPE = 'computer.host';
const SOURCE_FILE = 'DesktopSidecar.cs';
const LINUX_SOURCE_FILE = 'DesktopSidecar.py';
const DARWIN_SOURCE_FILE = 'DesktopSidecar.js';
const TREE_TIMEOUT_MS = 5_000;
const ACTION_TIMEOUT_MS = 3_000;
/** Linux X11 / macOS AX 档超时：系统高负载时 X / AX 往返会被拖过 Windows 档。
 *  只放宽判定阈值，看门狗（连续 3 次超时树杀）语义不变。 */
const LINUX_TREE_TIMEOUT_MS = 15_000;
const LINUX_ACTION_TIMEOUT_MS = 10_000;
const DARWIN_TREE_TIMEOUT_MS = 15_000;
const DARWIN_ACTION_TIMEOUT_MS = 10_000;
/** launch 可能要等目标进程创建窗口，单独放宽（实测慢盘/冷启动可超 3s）。 */
const LAUNCH_TIMEOUT_MS = 15_000;
const READY_TIMEOUT_MS = 30_000; // 含首次 csc 编译时间
const COMPILE_TIMEOUT_MS = 60_000;
/** 连续超时看门狗阈值：达到即判定 STA 线程楔死，树杀侧车走 exit 钩子自愈。 */
const WATCHDOG_TIMEOUT_LIMIT = 3;

/** 侧车启动计划：spawn 的命令与参数（平台分流纯决策，见 planLinuxSidecar）。 */
interface SidecarPlan {
  command: string;
  args: string[];
}

/** Linux 侧车预检依赖探测结果（python3 / xdotool 是否可执行）。 */
export interface LinuxDeps {
  python3: boolean;
  xdotool: boolean;
}

interface PendingRequest {
  method: string;
  owner: ChildProcess;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** 编译指纹：源文件 mtime+大小（变了才重编译）。 */
interface Fingerprint {
  mtimeMs: number;
  size: number;
}

export class ComputerHost {
  private child: ChildProcess | undefined;
  private starting: Promise<void> | undefined;
  private lifecycleGen = 0;
  private ready = false;
  private crashed = false;
  /** 连续请求超时计数（任一响应到达即清零）——看门狗判定输入。 */
  private consecutiveTimeouts = 0;
  private seq = 0;
  private readonly pending = new Map<number, PendingRequest>();
  /** 侧车意外退出/启动失败钩子（ComputerService 注入：状态归 error，下次调用自动重拉）。 */
  private exitHook: (() => void) | undefined;

  get running(): boolean {
    return !!this.child && this.ready && !this.crashed;
  }

  setExitHook(fn: () => void): void {
    this.exitHook = fn;
  }

  /** 懒启动 + 并发去重（ensure 语义同 BrowserHost.ensure）。 */
  ensure(): Promise<void> {
    if (this.starting) return this.starting;
    if (this.running) return Promise.resolve();
    const start = this.start();
    const tracked = start.finally(() => {
      if (this.starting === tracked) this.starting = undefined;
    });
    this.starting = tracked;
    return tracked;
  }

  private async start(): Promise<void> {
    const gen = ++this.lifecycleGen;
    const plan = await this.sidecarPlan();
    if (gen !== this.lifecycleGen) throw new Error(L('桌面侧车启动已取消', 'Desktop sidecar startup was canceled'));
    const child = spawn(plan.command, plan.args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.ready = false;
    this.crashed = false;
    this.consecutiveTimeouts = 0;
    if (child.pid && process.platform === 'darwin') {
      if (!getManagedChildrenRegistryPath()) initManagedChildrenRegistry(app.getPath('userData'));
      registerDarwinManagedChild({ pid: child.pid, pathHint: DARWIN_SOURCE_FILE, kind: 'computer-sidecar' });
    }
    if (child.pid) {
      void isolateLinuxChildProcess({ pid: child.pid, kind: 'sidecar', tag: 'computer' });
    }
    log.info(SCOPE, 'sidecar spawned', { exe: plan.command, pid: child.pid });

    let stderrTail = '';
    let childStdoutBuf = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      if (this.child !== child) return;
      stderrTail = (stderrTail + d).slice(-2000);
    });
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      if (this.child !== child) return;
      childStdoutBuf = this.onStdout(childStdoutBuf, d);
    });
    child.stdin!.on('error', (err) => {
      if (this.child !== child) return;
      log.warn(SCOPE, 'sidecar stdin failed', { pid: child.pid }, err);
      this.rejectAll(err instanceof Error ? err : new Error(String(err)), child);
    });
    child.once('exit', (code) => {
      if (child.pid) unregisterDarwinManagedChild(child.pid);
      const owned = this.child === child;
      if (!owned) {
        log.debug(SCOPE, 'sidecar stopped', { code, pid: child.pid });
        return;
      }
      this.child = undefined;
      this.ready = false;
      this.crashed = true;
      log.warn(SCOPE, 'sidecar exited', { code, pid: child.pid });
      this.rejectAll(
        new Error(
          L(
            `桌面侧车已退出（code=${code ?? '?'}）${stderrTail ? `：${stderrTail.slice(-300)}` : ''}`,
            `Desktop sidecar exited (code=${code ?? '?'})${stderrTail ? `: ${stderrTail.slice(-300)}` : ''}`,
          ),
        ),
      );
      this.exitHook?.();
    });
    child.once('error', (err) => {
      if (child.pid) unregisterDarwinManagedChild(child.pid);
      if (this.child !== child) return;
      log.error(SCOPE, 'sidecar spawn failed', { exe: plan.command }, err);
      this.child = undefined;
      this.ready = false;
      this.crashed = true;
      this.rejectAll(err, child);
      this.exitHook?.();
    });

    // 就绪探测：get_screen_size 是最轻的无副作用方法。
    try {
      await this.call('get_screen_size', {}, READY_TIMEOUT_MS);
    } catch (err) {
      if (this.child === child) {
        this.child = undefined;
        this.ready = false;
        this.crashed = true;
      }
      killEngineTree(child);
      log.error(SCOPE, 'sidecar not ready', { stderrTail: stderrTail.slice(-500) }, err);
      throw err;
    }
    if (gen !== this.lifecycleGen || this.child !== child) {
      killEngineTree(child);
      throw new Error(L('桌面侧车启动已取消', 'Desktop sidecar startup was canceled'));
    }
    this.ready = true;
    log.info(SCOPE, 'sidecar ready', { pid: child.pid });
  }

  /** 向侧车发请求（默认超时按方法+平台分档，见 defaultRequestTimeoutMs；可由调用方覆盖）。 */
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const child = this.child;
    if (!child || this.crashed) return Promise.reject(new Error(L('桌面侧车未运行', 'Desktop sidecar is not running')));
    const id = ++this.seq;
    const timeout = timeoutMs ?? defaultRequestTimeoutMs(method);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.consecutiveTimeouts += 1;
        reject(new Error(L(`侧车请求超时：${method}（${timeout}ms）`, `Sidecar request timed out: ${method} (${timeout}ms)`)));
        // 看门狗：连续超时 = STA 线程楔死（进程活着但永不响应）——树杀让 exit
        // 事件收尾（rejectAll 其余挂起 + exitHook → 下次 ensure 自动重拉）。
        if (this.consecutiveTimeouts >= WATCHDOG_TIMEOUT_LIMIT && this.child === child && !this.crashed) {
          log.warn(SCOPE, 'sidecar watchdog: consecutive timeouts, killing wedged sidecar', {
            timeouts: this.consecutiveTimeouts,
            pid: child.pid,
          });
          this.consecutiveTimeouts = 0;
          killEngineTree(child);
        }
      }, timeout);
      this.pending.set(id, { method, owner: child, resolve, reject, timer });
      const rejectWrite = (err: unknown): void => {
        if (err === null || err === undefined || this.pending.get(id)?.owner !== child) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      try {
        child.stdin!.write(JSON.stringify({ id, method, params }) + '\n', rejectWrite);
      } catch (err) {
        rejectWrite(err);
      }
    });
  }

  /** 关停侧车（幂等，树杀；已退出则同步摘除登记，否则交由 child.once('exit') 确认死亡后再摘除）。 */
  stop(): void {
    this.lifecycleGen += 1;
    this.starting = undefined;
    const child = this.child;
    this.child = undefined;
    this.ready = false;
    this.crashed = false;
    this.rejectAll(new Error(L('桌面侧车已停止', 'Desktop sidecar has stopped')));
    if (child) {
      log.info(SCOPE, 'stopping sidecar', { pid: child.pid });
      if (child.pid && (child.exitCode !== null || child.signalCode !== null)) {
        unregisterDarwinManagedChild(child.pid);
      }
      killEngineTree(child);
    }
  }

  // ------------------------------------------------------------ stdio 协议

  private onStdout(prevBuf: string, data: string): string {
    let buf = prevBuf + data;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg: { id?: unknown; result?: unknown; error?: unknown };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        log.warn(SCOPE, 'sidecar stdout parse error', { line: line.slice(0, 200) });
        continue;
      }
      const key = Number(msg.id);
      const req = this.pending.get(key);
      if (!req) continue;
      this.pending.delete(key);
      clearTimeout(req.timer);
      // 任一响应到达（含 error 应答）即证明线程未楔死，看门狗计数清零。
      this.consecutiveTimeouts = 0;
      if (msg.error !== undefined && msg.error !== null) {
        req.reject(new Error(String(msg.error)));
      } else {
        req.resolve(msg.result);
      }
    }
    return buf;
  }

  private rejectAll(err: Error, owner?: ChildProcess): void {
    for (const [id, req] of this.pending) {
      if (owner && req.owner !== owner) continue;
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
    if (!owner) this.pending.clear();
  }

  // ------------------------------------------------------------ 编译

  /** 平台分流：win32 走 csc 编译链路；linux 走 python3 直跑；darwin 走 JXA osascript。 */
  private async sidecarPlan(): Promise<SidecarPlan> {
    if (process.platform === 'win32') {
      return { command: await this.ensureCompiled(), args: [] };
    }
    if (process.platform === 'linux') {
      return planLinuxSidecar(process.env, probeLinuxDeps(), this.sourceDir());
    }
    if (process.platform === 'darwin') {
      return planDarwinSidecar(this.sourceDir());
    }
    assertSupportedComputerPlatform('sidecar');
    throw new Error('unreachable');
  }

  private runDir(): string {
    const dir = join(app.getPath('userData'), 'computer-sidecar');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 捆绑源码目录：dev 读仓库 resources/，打包后读 process.resourcesPath。 */
  private sourceDir(): string {
    const dev = join(app.getAppPath(), 'resources', 'computer-sidecar');
    if (existsSync(dev)) return dev;
    return join(process.resourcesPath, 'computer-sidecar');
  }

  /** exe 存在且源码指纹未变则跳过编译，否则定位 csc.exe 编译。 */
  private async ensureCompiled(): Promise<string> {
    const src = join(this.sourceDir(), SOURCE_FILE);
    if (!existsSync(src)) throw new Error(L(`桌面侧车源码缺失：${src}`, `Desktop sidecar source missing: ${src}`));
    const exe = join(this.runDir(), 'sidecar.exe');
    const stampFile = join(this.runDir(), 'sidecar.json');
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

    // 随包预编译 exe：源码 sha1 匹配则直接拷贝（免编译，且全用户同哈希，
    // 杀软云信誉/误报白名单可跨用户积累）；不匹配回退下方运行时 csc 编译。
    // 用内容哈希而非 mtime —— 安装器会刷新文件 mtime。
    const distExe = join(this.sourceDir(), 'sidecar.exe');
    const distStamp = join(this.sourceDir(), 'sidecar.dist.json');
    if (existsSync(distExe) && existsSync(distStamp)) {
      try {
        const { sha1 } = JSON.parse(readFileSync(distStamp, 'utf8')) as { sha1?: string };
        if (sha1 && sha1 === sha1File(src)) {
          copyFileSync(distExe, exe);
          writeJsonAtomicSync(stampFile, current);
          log.info(SCOPE, 'sidecar copied from bundled prebuilt', { exe });
          return exe;
        }
      } catch {
        /* 预编译副本不可用 → 回退编译 */
      }
    }

    const csc = locateCsc();
    const fwDir = dirname(csc);
    log.info(SCOPE, 'compiling sidecar', { csc, src });
    // 清单/图标嵌入（存在才加，防旧资源目录缺文件编译失败）——
    // 裸 PE 是杀软启发式误报的扣分项。参数与 scripts/build-sidecar.mjs 保持同步。
    const manifest = join(this.sourceDir(), 'sidecar.manifest');
    const icon = join(this.sourceDir(), '..', 'icon.ico');
    const args = [
      '/nologo',
      '/target:exe',
      '/optimize+',
      ...(existsSync(manifest) ? [`/win32manifest:${manifest}`] : []),
      ...(existsSync(icon) ? [`/win32icon:${icon}`] : []),
      `/out:${exe}`,
      `/r:${join(fwDir, 'WPF', 'UIAutomationClient.dll')}`,
      `/r:${join(fwDir, 'WPF', 'UIAutomationTypes.dll')}`,
      `/r:${join(fwDir, 'WPF', 'WindowsBase.dll')}`,
      '/r:System.Drawing.dll',
      '/r:System.Windows.Forms.dll',
      src,
    ];
    try {
      const { stdout, stderr } = await execFileAsync(csc, args, { timeout: COMPILE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
      const out = `${stdout}${stderr}`.trim();
      if (out) log.info(SCOPE, 'csc output', { out: out.slice(0, 1000) });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const detail = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || e.message || String(err);
      log.error(SCOPE, 'sidecar compile failed', { csc }, err);
      throw new Error(L(`桌面侧车编译失败：${detail.slice(0, 500)}`, `Failed to compile desktop sidecar: ${detail.slice(0, 500)}`));
    }
    writeJsonAtomicSync(stampFile, current);
    log.info(SCOPE, 'sidecar compiled', { exe });
    return exe;
  }
}

/** 文件内容 sha1（随包预编译指纹：安装器刷新 mtime，只能用内容哈希）。 */
function sha1File(p: string): string {
  return createHash('sha1').update(readFileSync(p)).digest('hex');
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
      '未找到 .NET Framework 4.x 编译器（csc.exe）—— computer use 依赖系统自带 .NET Framework，请确认 Windows 功能已启用。',
      '.NET Framework 4.x compiler (csc.exe) not found — computer use requires built-in .NET Framework; please ensure the Windows feature is enabled.',
    ),
  );
}

/**
 * Linux 侧车启动计划（纯函数，单测直打）：会话与依赖预检全部在这里收口，
 * 错误文案即可操作提示。Wayland 硬拒（全局注入/截屏被协议禁止，XDG Portal
 * 链路 v1 未实现）；DISPLAY 为空 = 无图形会话；python3 / xdotool 缺一即拒
 * （pyatspi / ImageMagick / xclip 缺失只降级对应方法，由侧车按方法报错）。
 */
export function planLinuxSidecar(
  env: { XDG_SESSION_TYPE?: string; DISPLAY?: string },
  deps: LinuxDeps,
  sourceDir: string,
): SidecarPlan {
  if (isWaylandSession(env)) {
    throw new Error(
      L(
        '当前为 Wayland 会话：Wayland 禁止全局键鼠注入与屏幕抓取，computer use 暂仅支持 X11 会话（可在登录界面选择 X11 会话后重试）。',
        'Current session is Wayland: Wayland blocks global input injection and screen capture. computer use currently only supports X11 sessions (switch to an X11 session at login and retry).',
      ),
    );
  }
  if (!hasX11Display(env)) {
    throw new Error(L('未检测到图形会话（DISPLAY 为空）—— computer use 需要 X11 桌面环境。', 'No graphical session detected (DISPLAY is empty) — computer use requires an X11 desktop environment.'));
  }
  if (!deps.python3) {
    throw new Error(L('缺少依赖 python3—— Linux 桌面侧车为 Python 脚本，请先安装（sudo apt install python3）。', 'Missing dependency python3 — Linux desktop sidecar requires Python (install via `sudo apt install python3`).'));
  }
  if (!deps.xdotool) {
    throw new Error(L('缺少依赖 xdotool—— Linux 桌面侧车的键鼠注入与窗口管理依赖它（sudo apt install xdotool）。', 'Missing dependency xdotool — Linux desktop sidecar uses it for input injection and window management (install via `sudo apt install xdotool`).'));
  }
  const script = join(sourceDir, LINUX_SOURCE_FILE);
  if (!existsSync(script)) {
    throw new Error(L(`桌面侧车脚本缺失：${script}`, `Desktop sidecar script missing: ${script}`));
  }
  return { command: 'python3', args: [script] };
}

/** macOS 侧车启动计划（纯函数）：检查系统 osascript 与随包 DesktopSidecar.js。 */
export function planDarwinSidecar(
  sourceDir: string,
  opts: { osascriptPath?: string; fileExists?: (path: string) => boolean } = {},
): SidecarPlan {
  const osascriptPath = opts.osascriptPath ?? '/usr/bin/osascript';
  const fileExists = opts.fileExists ?? existsSync;
  if (!fileExists(osascriptPath)) {
    throw new Error(L(`未找到 macOS osascript 解释器（${osascriptPath}），无法启动桌面侧车。`, `macOS osascript interpreter not found (${osascriptPath}); cannot start desktop sidecar.`));
  }
  const script = join(sourceDir, DARWIN_SOURCE_FILE);
  if (!fileExists(script)) {
    throw new Error(L(`桌面侧车脚本缺失：${script}`, `Desktop sidecar script missing: ${script}`));
  }
  return { command: osascriptPath, args: ['-l', 'JavaScript', script] };
}

/** 各侧车方法的默认请求超时（平台分档纯函数，单测直打）：launch 平台无关；
 *  linux / darwin 下动作与 get_tree 走放宽档。 */
export function defaultRequestTimeoutMs(method: string, platform: NodeJS.Platform = process.platform): number {
  if (method === 'launch') return LAUNCH_TIMEOUT_MS;
  if (platform === 'linux') return method === 'get_tree' ? LINUX_TREE_TIMEOUT_MS : LINUX_ACTION_TIMEOUT_MS;
  if (platform === 'darwin') return method === 'get_tree' ? DARWIN_TREE_TIMEOUT_MS : DARWIN_ACTION_TIMEOUT_MS;
  return method === 'get_tree' ? TREE_TIMEOUT_MS : ACTION_TIMEOUT_MS;
}

/** Linux 依赖探测（--version 试跑，超时/非零退出视为缺失）。 */
export function probeLinuxDeps(): LinuxDeps {
  return { python3: toolRunnable('python3'), xdotool: toolRunnable('xdotool') };
}

function toolRunnable(name: string): boolean {
  try {
    const r = spawnSync(name, ['--version'], { stdio: 'ignore', timeout: 5_000 });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}
