import { spawn, type ChildProcess } from 'node:child_process';
import { awaitEngineTreeExit, killEngineTree } from './killTree';

/**
 * 异步 CLI 探测 — 与 spawnSync 相同用途（跑 --version / auth status 等短命令），
 * 但不阻塞主进程事件循环。engineConfigs 快照由设置页打开/选择器展开等 IPC
 * 触发；同步版在缺 CLI / CLI 冷启动时会把整个 Electron 主进程占住 2~4s，
 * 表现为设置页打开后窗口无响应。所有 UI 侧快照探测应优先走这里。
 */

export interface SpawnProbeSpec {
  command: string;
  args: string[];
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface SpawnProbeResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

/** 流式探测选项（升级器长跑用：进度解析 + 停滞判定 + 可取消）。 */
export interface SpawnProbeProgressOptions {
  /** 硬超时：到点必杀（无论是否有进展）。 */
  timeoutMs: number;
  /** 停滞超时：连续这么久「既无输出、也无外部进展」才杀。
   *  大包下载可能十几分钟一个字节都不打印，此时靠 `onTick` 观察临时文件增长。 */
  stallTimeoutMs?: number;
  /** 每 1s 回调一次；返回 true = 观察到外部进展（如临时文件变大）。 */
  onTick?: () => boolean;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  /** 子进程刚 spawn 出来时回调（调用方持有 kill 句柄做用户取消）。 */
  onSpawn?: (child: ChildProcess, kill: () => void) => void;
}

export interface SpawnProbeProgressResult extends SpawnProbeResult {
  /** true = 因停滞被杀（区别于硬超时）。 */
  stalled: boolean;
}

export function spawnProbe(spec: SpawnProbeSpec, timeoutMs: number): Promise<SpawnProbeResult> {
  return runProbe(spec, { timeoutMs }).then(({ stalled: _stalled, ...rest }) => rest);
}

/**
 * 流式版本：累积输出（与 spawnProbe 同形）的同时，把 chunk 交给调用方解析阶段，
 * 并按「输出 / 外部进展」双判据做停滞超时。
 *
 * 为什么停滞超时是独立维度：omp 下载 214MB 期间**一行都不打印**，只看输出会把
 * 正常下载误杀；只看硬超时又会把「卡死的连接」拖到上限。两者必须分开。
 */
export function spawnProbeWithProgress(
  spec: SpawnProbeSpec,
  opts: SpawnProbeProgressOptions,
): Promise<SpawnProbeProgressResult> {
  return runProbe(spec, opts);
}

function runProbe(spec: SpawnProbeSpec, opts: SpawnProbeProgressOptions): Promise<SpawnProbeProgressResult> {
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      env: spec.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // POSIX：独立进程组，超时才能连同更新器再 spawn 的孙进程一起杀。
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let stalled = false;
    let killing = false;

    const finish = (patch: Partial<SpawnProbeProgressResult>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearInterval(tickTimer);
      resolve({ status: null, stdout, stderr, timedOut, stalled, ...patch });
    };

    const kill = (): void => {
      if (killing) return;
      killing = true;
      killEngineTree(child, { group: process.platform !== 'win32' });
      // 超时不能「发完 kill 就 resolve」：更新器可能仍在写 CLI 文件，调用方一释放
      // 锁就会重试/再起一个更新器。等进程真正退出（或 4s 硬上限）再结算。
      // 给 SIGKILL 留出余量（killEngineTree 的宽限是 3s）。
      void awaitEngineTreeExit(child, 4_000).then(async () => {
        // taskkill 可能被 EDR/权限拦掉（killTree 只看 spawn error、不看退出码）：
        // 再补一刀并确认 PID 真的消失，避免「以为杀了、其实还在写文件」。
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            /* 进程可能已经消失 */
          }
          await awaitEngineTreeExit(child, 2_000);
        }
        finish({ status: null });
      });
    };

    const hardTimer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    hardTimer.unref?.();

    // 停滞判据：最后一次「有输出或外部进展」的时间。下载期间没有输出是常态，
    // 所以 onTick 的文件增长观察必须参与续命。
    let lastActivity = Date.now();
    const stallMs = opts.stallTimeoutMs ?? 0;
    const tickTimer =
      stallMs > 0 || opts.onTick
        ? setInterval(() => {
            let active = false;
            try {
              active = opts.onTick?.() === true;
            } catch {
              active = false;
            }
            if (active) lastActivity = Date.now();
            if (stallMs > 0 && Date.now() - lastActivity >= stallMs && !killing) {
              stalled = true;
              timedOut = true;
              kill();
            }
          }, 1_000)
        : undefined;
    tickTimer?.unref?.();

    opts.onSpawn?.(child, () => {
      timedOut = false;
      kill();
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      lastActivity = Date.now();
      stdout += chunk;
      opts.onStdout?.(chunk);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      lastActivity = Date.now();
      stderr += chunk;
      opts.onStderr?.(chunk);
    });
    child.on('error', (err) => {
      finish({ error: err.message });
    });
    child.on('close', (code) => {
      finish({ status: code ?? null });
    });
  });
}
