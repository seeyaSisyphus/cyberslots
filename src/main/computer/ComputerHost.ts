/**
 * ComputerHost —— 托管 Windows 桌面侧车（DesktopSidecar.cs 编译产物）子进程。
 * 生命周期照 BrowserHost/OpencodeServerHost：懒启动单例（starting 去重）→
 * 优先复用随包预编译的 sidecar.exe（scripts/build-sidecar.mjs 产物，
 * sidecar.dist.json 记源码 sha1，匹配即拷贝免编译、全用户同哈希便于
 * 杀软误报提交）→ 缺失/不匹配回退 .NET Framework 4.x 自带 csc.exe 把
 * resources/computer-sidecar/DesktopSidecar.cs 运行时编译到
 * userData/computer-sidecar/sidecar.exe（源文件 mtime+大小指纹未变且
 * exe 存在则跳过）→ spawn → 就绪探测 → stop() 树杀。
 *
 * 协议：stdio JSON Lines（每行 {"id",method,params} → {"id",result|error}），
 * 请求带超时（get_tree 5s、其余动作 3s）；进程崩溃自动标记 error 并拒绝全部
 * 挂起请求。另有连续超时看门狗：侧车单 STA 线程被 OLE/SendKeys/UIA 调用楔死
 * 时进程仍活着（此后所有请求全部超时且永不自愈），连续 N 次超时树杀侧车，
 * 走 exit 钩子既有重拉路径自愈。Windows-only：非 win32 ensure() 直接抛友好错误。
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { app } from 'electron';

import { killEngineTree } from '../engine/killTree';
import { log } from '../log/logger';
import { writeJsonAtomicSync } from '../util/atomicFile';

const execFileAsync = promisify(execFile);

const SCOPE = 'computer.host';
const SOURCE_FILE = 'DesktopSidecar.cs';
const TREE_TIMEOUT_MS = 5_000;
const ACTION_TIMEOUT_MS = 3_000;
/** launch 可能要等目标进程创建窗口，单独放宽（实测慢盘/冷启动可超 3s）。 */
const LAUNCH_TIMEOUT_MS = 15_000;
const READY_TIMEOUT_MS = 30_000; // 含首次 csc 编译时间
const COMPILE_TIMEOUT_MS = 60_000;
/** 连续超时看门狗阈值：达到即判定 STA 线程楔死，树杀侧车走 exit 钩子自愈。 */
const WATCHDOG_TIMEOUT_LIMIT = 3;

interface PendingRequest {
  method: string;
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
  private crashed = false;
  /** 连续请求超时计数（任一响应到达即清零）——看门狗判定输入。 */
  private consecutiveTimeouts = 0;
  private seq = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private stdoutBuf = '';
  /** 侧车意外退出/启动失败钩子（ComputerService 注入：状态归 error，下次调用自动重拉）。 */
  private exitHook: (() => void) | undefined;

  get running(): boolean {
    return !!this.child && !this.crashed;
  }

  setExitHook(fn: () => void): void {
    this.exitHook = fn;
  }

  /** 懒启动 + 并发去重（ensure 语义同 BrowserHost.ensure）。 */
  ensure(): Promise<void> {
    if (this.running) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async start(): Promise<void> {
    if (process.platform !== 'win32') {
      throw new Error(`computer use 目前仅支持 Windows（当前平台 ${process.platform}），无法启动桌面侧车。`);
    }
    const exe = await this.ensureCompiled();
    const child = spawn(exe, [], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.crashed = false;
    this.consecutiveTimeouts = 0;
    log.info(SCOPE, 'sidecar spawned', { exe, pid: child.pid });

    let stderrTail = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      stderrTail = (stderrTail + d).slice(-2000);
    });
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => this.onStdout(d));
    child.once('exit', (code) => {
      log.warn(SCOPE, 'sidecar exited', { code, pid: child.pid });
      if (this.child === child) {
        this.child = undefined;
        this.crashed = true;
      }
      this.rejectAll(new Error(`桌面侧车已退出（code=${code ?? '?'}）${stderrTail ? `：${stderrTail.slice(-300)}` : ''}`));
      this.exitHook?.();
    });
    child.once('error', (err) => {
      log.error(SCOPE, 'sidecar spawn failed', { exe }, err);
      if (this.child === child) {
        this.child = undefined;
        this.crashed = true;
      }
      this.rejectAll(err);
      this.exitHook?.();
    });

    // 就绪探测：get_screen_size 是最轻的无副作用方法。
    try {
      await this.call('get_screen_size', {}, READY_TIMEOUT_MS);
    } catch (err) {
      if (this.child === child) {
        this.child = undefined;
        this.crashed = true;
      }
      killEngineTree(child);
      log.error(SCOPE, 'sidecar not ready', { stderrTail: stderrTail.slice(-500) }, err);
      throw err;
    }
    log.info(SCOPE, 'sidecar ready', { pid: child.pid });
  }

  /** 向侧车发请求（get_tree 5s、动作 3s 超时，可由调用方覆盖）。 */
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const child = this.child;
    if (!child || this.crashed) return Promise.reject(new Error('桌面侧车未运行'));
    const id = ++this.seq;
    const timeout = timeoutMs ?? (method === 'get_tree' ? TREE_TIMEOUT_MS : method === 'launch' ? LAUNCH_TIMEOUT_MS : ACTION_TIMEOUT_MS);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.consecutiveTimeouts += 1;
        reject(new Error(`侧车请求超时：${method}（${timeout}ms）`));
        // 看门狗：连续超时 = STA 线程楔死（进程活着但永不响应）——树杀让 exit
        // 事件收尾（rejectAll 其余挂起 + exitHook → 下次 ensure 自动重拉）。
        if (this.consecutiveTimeouts >= WATCHDOG_TIMEOUT_LIMIT && this.child && !this.crashed) {
          log.warn(SCOPE, 'sidecar watchdog: consecutive timeouts, killing wedged sidecar', {
            timeouts: this.consecutiveTimeouts,
            pid: this.child.pid,
          });
          this.consecutiveTimeouts = 0;
          killEngineTree(this.child);
        }
      }, timeout);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        child.stdin!.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 关停侧车（幂等，树杀）。 */
  stop(): void {
    const child = this.child;
    this.child = undefined;
    this.crashed = false;
    this.rejectAll(new Error('桌面侧车已停止'));
    if (child) {
      log.info(SCOPE, 'stopping sidecar', { pid: child.pid });
      killEngineTree(child);
    }
  }

  // ------------------------------------------------------------ stdio 协议

  private onStdout(data: string): void {
    this.stdoutBuf += data;
    let idx: number;
    while ((idx = this.stdoutBuf.indexOf('\n')) >= 0) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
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
  }

  private rejectAll(err: Error): void {
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  // ------------------------------------------------------------ 编译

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
    if (!existsSync(src)) throw new Error(`桌面侧车源码缺失：${src}`);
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
      throw new Error(`桌面侧车编译失败：${detail.slice(0, 500)}`);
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
  throw new Error('未找到 .NET Framework 4.x 编译器（csc.exe）—— computer use 依赖系统自带 .NET Framework，请确认 Windows 功能已启用。');
}
