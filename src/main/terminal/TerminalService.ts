/**
 * TerminalService — 面板内嵌终端的后端，基于 @lydell/node-pty 的真 PTY
 * （Windows ConPTY）。预编译 N-API 二进制，Electron 33 免 rebuild 直接加载。
 *
 * 每个会话对应一个常驻 PTY（Windows: PowerShell；其它: bash/zsh），
 * cwd = 会话工作目录；真 TTY 支持颜色 / 光标定位 / TUI(vim/htop) / resize。
 * stdin 收 renderer 键入，输出流回 renderer。按会话 id 复用（切会话保留
 * 终端）；cwd 变化或进程退出则重建；app 退出或会话删除时 kill。
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type { WebContents } from 'electron';
import * as pty from '@lydell/node-pty';
import type { IPty } from '@lydell/node-pty';

import { IPC } from '@shared/ipc';
import { log } from '../log/logger';
import { isolateLinuxChildProcess } from '../platform/linuxChildIsolation';
import { resolveShellProfile } from '../platform/shellProfile';

/** 每个会话保留的原始输出回放缓存上限（字符数）。
 *  renderer 重挂载（HMR / 切会话 / 刷新）时 xterm 缓冲清零，而后端 PTY 保活，
 *  新 xterm 只能靠回放重建滚动历史；容量对齐前端 scrollback=50000 行典型体量。 */
const REPLAY_CAP = 4_000_000;
const MAX_EXITED_REPLAYS = 64;

interface TermSession {
  proc: IPty;
  cwd: string;
  /** 原始 ANSI 输出流的截尾缓存，create 时原样返回给新 xterm 重放解析。 */
  replay: string;
  /** 所属会话 id（桌面 tab 由渲染层建档时带入；远程终端不入此字段 ——
   *  remote:<sessionId> key 自带归属）。手机端「只读查看桌面终端」按它分组。 */
  owner?: string;
}

/** 每个会话一个常驻 PTY 的后端服务（shell 策略见 `platform/shellProfile`）。 */
export class TerminalService {
  private readonly sessions = new Map<string, TermSession>();
  /** 进程自然退出后按 id 保留带退出摘要的最近输出（同 cwd 重建时接续显示历史；dispose/切 cwd/超上限清理）。 */
  private readonly exitedReplays = new Map<string, { cwd: string; replay: string }>();
  private target: WebContents | undefined;
  /** 远程终端 tap（RemoteService 注入）：所有 PTY 输出原样旁路一份，
   *  由订阅方按 key 前缀过滤（桌面 tab = uuid，远程 = remote:<sessionId>）。 */
  private remoteTap: ((id: string, data: string) => void) | undefined;

  attach(target: WebContents): void {
    this.target = target;
  }

  setRemoteTap(tap: ((id: string, data: string) => void) | undefined): void {
    this.remoteTap = tap;
  }

  /** 确保会话终端存在（幂等）；cwd 变化或进程已死则重建。
   *  返回回放缓存（原始输出截尾），供新挂载的 xterm 重建滚动历史。
   *  owner = 所属会话 id（仅桌面 tab 建档时传入；幂等命中时补登不覆盖）。 */
  create(id: string, cwd: string, owner?: string): string {
    const existing = this.sessions.get(id);
    if (existing && existing.cwd === cwd) {
      if (owner && !existing.owner) existing.owner = owner;
      return existing.replay;
    }
    if (existing) this.dispose(id);
    const prevExited = this.exitedReplays.get(id);
    const initialReplay = prevExited && prevExited.cwd === cwd ? prevExited.replay : '';

    const shell = resolveShellProfile();
    let proc: IPty;
    try {
      proc = pty.spawn(shell.command, shell.args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd:
        cwd && existsSync(cwd)
          ? cwd
          : process.env.USERPROFILE || (existsSync(homedir()) ? homedir() : process.cwd()),
        env: process.env as Record<string, string>,
      });
    } catch (err) {
      log.error('terminal', 'pty spawn failed', { id, cwd, command: shell.command }, err);
      throw err;
    }
    this.exitedReplays.delete(id);

    proc.onData((d) => {
      const s = this.sessions.get(id);
      if (s?.proc === proc) s.replay = (s.replay + d).slice(-REPLAY_CAP);
      this.emit(id, d);
    });
    proc.onExit(({ exitCode }) => {
      const banner = `\r\n\x1b[90m[shell exited: ${exitCode}]\x1b[0m\r\n`;
      const s = this.sessions.get(id);
      if (s?.proc === proc) {
        const finalReplay = (s.replay + banner).slice(-REPLAY_CAP);
        this.sessions.delete(id);
        this.exitedReplays.delete(id);
        this.exitedReplays.set(id, { cwd: s.cwd, replay: finalReplay });
        while (this.exitedReplays.size > MAX_EXITED_REPLAYS) {
          const oldest = this.exitedReplays.keys().next().value;
          if (oldest === undefined) break;
          this.exitedReplays.delete(oldest);
        }
      }
      this.emit(id, banner);
      log.info('terminal', 'shell exited', { id, exitCode });
    });

    this.sessions.set(id, { proc, cwd, replay: initialReplay, ...(owner ? { owner } : {}) });
    if (proc.pid) {
      void isolateLinuxChildProcess({ pid: proc.pid, kind: 'terminal', tag: 'terminal' });
    }
    log.info('terminal', 'shell created', { id, cwd, command: shell.command });
    return initialReplay;
  }

  /** PTY 是否存活（attach 校验/对账用）。 */
  has(id: string): boolean {
    return this.sessions.has(id);
  }

  /** 读回放缓存（attach 只读查看时重建手机端滚动历史）；不存在返回 undefined。 */
  replayOf(id: string): string | undefined {
    return this.sessions.get(id)?.replay;
  }

  /** 读归属会话 id（attach 归属校验用）；不存在/未登记返回 undefined。 */
  ownerOf(id: string): string | undefined {
    return this.sessions.get(id)?.owner;
  }

  /** 按归属会话列出桌面终端（手机端「只读查看」候选清单；远程终端无 owner 天然排除）。 */
  listByOwner(owner: string): { id: string; cwd: string }[] {
    const out: { id: string; cwd: string }[] = [];
    for (const [id, s] of this.sessions) {
      if (s.owner === owner) out.push({ id, cwd: s.cwd });
    }
    return out;
  }

  /** renderer 键入 → PTY。 */
  input(id: string, data: string): void {
    this.sessions.get(id)?.proc.write(data);
  }

  /** xterm fit → PTY resize（真 TTY 才能让 TUI 正确重排）。 */
  resize(id: string, cols: number, rows: number): void {
    const s = this.sessions.get(id);
    if (!s || cols < 1 || rows < 1) return;
    try {
      s.proc.resize(cols, rows);
    } catch {
      /* 进程可能已退出 — 忽略 */
    }
  }

  dispose(id: string): void {
    this.exitedReplays.delete(id);
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    try {
      s.proc.kill();
    } catch {
      /* already dead */
    }
  }

  /** 按谓词回收 PTY（远程对账：会话删除后回收 remote:<sessionId> 残留）。
   *  返回被回收的 key 列表（日志摘要用）。 */
  disposeWhere(pred: (id: string) => boolean): string[] {
    const removed: string[] = [];
    const seen = new Set<string>([...this.sessions.keys(), ...this.exitedReplays.keys()]);
    for (const id of seen) {
      if (!pred(id)) continue;
      this.dispose(id);
      removed.push(id);
    }
    return removed;
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) this.dispose(id);
    this.exitedReplays.clear();
  }

  private emit(id: string, data: string): void {
    if (this.target && !this.target.isDestroyed()) {
      this.target.send(IPC.terminalData, { id, data });
    }
    this.remoteTap?.(id, data);
  }
}
