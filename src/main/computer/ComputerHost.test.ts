/**
 * planLinuxSidecar 纯函数单测：Linux 侧车启动计划的平台/会话/依赖门禁。
 * 能红口径：删掉 Wayland 检查 → wayland 用例红；删掉依赖检查 → 缺依赖
 * 用例红；改 spawn 命令 → X11 正常路径用例红。
 * defaultRequestTimeoutMs 单测：超时按方法+平台分档。能红口径：退回单一 3s
 * 常量 → Linux 档用例红；launch 误挂平台档 → launch 平台无关用例红。
 */

import type { ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

const isolation = vi.hoisted(() => ({
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-computerhost-test-')) },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: isolation.isolate,
}));

import { log } from '../log/logger';
import { ComputerHost, defaultRequestTimeoutMs, planDarwinSidecar, planLinuxSidecar } from './ComputerHost';

const X11 = { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' } as const;
const DEPS_OK = { python3: true, xdotool: true } as const;
// 仓库内真实资源目录（含 DesktopSidecar.py）。
const REAL_DIR = join(__dirname, '..', '..', '..', 'resources', 'computer-sidecar');

describe('planLinuxSidecar', () => {
  it('X11 会话 + 依赖齐备 → python3 直跑 DesktopSidecar.py', () => {
    const plan = planLinuxSidecar(X11, DEPS_OK, REAL_DIR);
    expect(plan.command).toBe('python3');
    expect(plan.args).toEqual([join(REAL_DIR, 'DesktopSidecar.py')]);
  });

  it('Wayland 会话 → 拒绝并提示改用 X11', () => {
    expect(() => planLinuxSidecar({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }, DEPS_OK, REAL_DIR)).toThrow(/Wayland/);
  });

  it('DISPLAY 为空 → 拒绝（无图形会话）', () => {
    expect(() => planLinuxSidecar({ XDG_SESSION_TYPE: 'x11', DISPLAY: '' }, DEPS_OK, REAL_DIR)).toThrow(/DISPLAY/);
  });

  it('缺 python3 → 拒绝并给 apt 提示', () => {
    expect(() => planLinuxSidecar(X11, { python3: false, xdotool: true }, REAL_DIR)).toThrow(/python3/);
  });

  it('缺 xdotool → 拒绝并给 apt 提示', () => {
    expect(() => planLinuxSidecar(X11, { python3: true, xdotool: false }, REAL_DIR)).toThrow(/xdotool/);
  });

  it('脚本文件缺失 → 拒绝并点名路径', () => {
    const empty = mkdtempSync(join(tmpdir(), 'cyberslots-sidecar-missing-'));
    expect(() => planLinuxSidecar(X11, DEPS_OK, empty)).toThrow(/DesktopSidecar\.py/);
  });
});

describe('defaultRequestTimeoutMs', () => {
  it('Windows 档：动作 3s / get_tree 5s', () => {
    expect(defaultRequestTimeoutMs('click', 'win32')).toBe(3_000);
    expect(defaultRequestTimeoutMs('get_tree', 'win32')).toBe(5_000);
  });

  it('Linux 档放宽：动作 10s / get_tree 15s（X 往返高负载假红实测依据）', () => {
    expect(defaultRequestTimeoutMs('click', 'linux')).toBe(10_000);
    expect(defaultRequestTimeoutMs('double_click', 'linux')).toBe(10_000);
    expect(defaultRequestTimeoutMs('get_tree', 'linux')).toBe(15_000);
  });

  it('launch 平台无关（15s）', () => {
    expect(defaultRequestTimeoutMs('launch', 'win32')).toBe(15_000);
    expect(defaultRequestTimeoutMs('launch', 'linux')).toBe(15_000);
  });

  it('缺省 platform 取当前进程平台', () => {
    expect(defaultRequestTimeoutMs('click')).toBe(defaultRequestTimeoutMs('click', process.platform));
  });

  it('macOS 档放宽：动作 10s / get_tree 15s', () => {
    expect(defaultRequestTimeoutMs('click', 'darwin')).toBe(10_000);
    expect(defaultRequestTimeoutMs('get_tree', 'darwin')).toBe(15_000);
    expect(defaultRequestTimeoutMs('launch', 'darwin')).toBe(15_000);
  });
});

describe('planDarwinSidecar', () => {
  it('osascript 与 DesktopSidecar.js 齐备 → 返回 osascript -l JavaScript 计划', () => {
    const plan = planDarwinSidecar(REAL_DIR, { fileExists: () => true });
    expect(plan.command).toBe('/usr/bin/osascript');
    expect(plan.args).toEqual(['-l', 'JavaScript', join(REAL_DIR, 'DesktopSidecar.js')]);
  });

  it('缺少 osascript 或脚本缺失时抛可读错误', () => {
    expect(() => planDarwinSidecar(REAL_DIR, { fileExists: (p) => !p.includes('osascript') })).toThrow(/osascript/);
    expect(() => planDarwinSidecar(REAL_DIR, { fileExists: (p) => !p.includes('DesktopSidecar.js') })).toThrow(/DesktopSidecar\.js/);
  });
});

const MOCK_SIDECAR_SCRIPT = `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  for (;;) {
    const i = buf.indexOf('\\n');
    if (i < 0) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    process.stdout.write(JSON.stringify({ id: req.id, result: { w: 1920, h: 1080 } }) + '\\n');
  }
});
process.stdin.on('end', () => process.exit(1));
`;

function waitChildExit(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
}

describe('ComputerHost sidecar exit lifecycle', () => {
  it('正常 stop() 后子进程退出不记 sidecar exited 警告且不触发 exitHook', async () => {
    const spy = vi
      .spyOn(
        ComputerHost.prototype as unknown as {
          sidecarPlan: () => Promise<{ command: string; args: string[] }>;
        },
        'sidecarPlan',
      )
      .mockResolvedValue({ command: process.execPath, args: ['-e', MOCK_SIDECAR_SCRIPT] });
    const warn = log.warn as ReturnType<typeof vi.fn>;
    const debug = log.debug as ReturnType<typeof vi.fn>;
    warn.mockClear();
    debug.mockClear();
    const host = new ComputerHost();
    const exitHook = vi.fn();
    host.setExitHook(exitHook);
    try {
      await host.ensure();
      expect(host.running).toBe(true);
      const child = (host as unknown as { child: ChildProcess }).child;
      const exited = waitChildExit(child);

      host.stop();
      expect(host.running).toBe(false);
      await exited;

      expect(warn).not.toHaveBeenCalledWith('computer.host', 'sidecar exited', expect.anything());
      expect(exitHook).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith(
        'computer.host',
        'sidecar stopped',
        expect.objectContaining({ pid: child.pid }),
      );
    } finally {
      host.stop();
      spy.mockRestore();
    }
  });

  it('侧车意外退出时记 sidecar exited 警告、running 置 false 并触发 exitHook', async () => {
    const spy = vi
      .spyOn(
        ComputerHost.prototype as unknown as {
          sidecarPlan: () => Promise<{ command: string; args: string[] }>;
        },
        'sidecarPlan',
      )
      .mockResolvedValue({ command: process.execPath, args: ['-e', MOCK_SIDECAR_SCRIPT] });
    const warn = log.warn as ReturnType<typeof vi.fn>;
    warn.mockClear();
    const host = new ComputerHost();
    const exitHook = vi.fn();
    host.setExitHook(exitHook);
    try {
      await host.ensure();
      const child = (host as unknown as { child: ChildProcess }).child;
      const exited = waitChildExit(child);

      child.stdin!.end();
      await exited;

      expect(host.running).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        'computer.host',
        'sidecar exited',
        expect.objectContaining({ pid: child.pid }),
      );
      expect(exitHook).toHaveBeenCalledTimes(1);
    } finally {
      host.stop();
      spy.mockRestore();
    }
  });

  it('上次侧车残留的半行 stdout 碎片在重启后被清空，不污染新实例协议解析', async () => {
    const PARTIAL_THEN_CRASH_OR_OK = `
      const rl = require('readline').createInterface({ input: process.stdin });
      let count = 0;
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        count++;
        if (process.env.CS_EMIT_PARTIAL_AND_EXIT === '1') {
          if (count === 1) {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { width: 100, height: 100 } }) + '\\n');
            process.stdout.write('{"broken_partial_line":');
            setTimeout(() => process.exit(1), 10);
          }
          return;
        }
        process.stdout.write(JSON.stringify({ id: msg.id, result: { width: 1920, height: 1080 } }) + '\\n');
      });
    `;
    let round = 0;
    const spy = vi
      .spyOn(
        ComputerHost.prototype as unknown as {
          sidecarPlan: () => Promise<{ command: string; args: string[] }>;
        },
        'sidecarPlan',
      )
      .mockImplementation(async () => {
        round += 1;
        process.env.CS_EMIT_PARTIAL_AND_EXIT = round === 1 ? '1' : '0';
        return { command: process.execPath, args: ['-e', PARTIAL_THEN_CRASH_OR_OK] };
      });
    const host = new ComputerHost();
    try {
      await host.ensure();
      const firstChild = (host as unknown as { child: ChildProcess }).child;
      await waitChildExit(firstChild);
      expect(host.running).toBe(false);

      await host.ensure();
      const res = await host.call('get_screen_size', {});
      expect(res).toEqual({ width: 1920, height: 1080 });
    } finally {
      delete process.env.CS_EMIT_PARTIAL_AND_EXIT;
      host.stop();
      spy.mockRestore();
    }
  });

  it('旧侧车被 stop() 且新侧车启动后，旧实例迟到的半行 stdout 不得污染新实例缓冲', async () => {
    const ECHO_SCRIPT = `
      const rl = require('readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        const w = process.env.CS_ROUND === '1' ? 100 : 200;
        process.stdout.write(JSON.stringify({ id: msg.id, result: { width: w, height: w } }) + '\\n');
      });
    `;
    let round = 0;
    const planSpy = vi
      .spyOn(
        ComputerHost.prototype as unknown as {
          sidecarPlan: () => Promise<{ command: string; args: string[] }>;
        },
        'sidecarPlan',
      )
      .mockImplementation(async () => {
        round += 1;
        process.env.CS_ROUND = String(round);
        return { command: process.execPath, args: ['-e', ECHO_SCRIPT] };
      });

    const host = new ComputerHost();
    try {
      await host.ensure();
      const firstChild = (host as unknown as { child: ChildProcess }).child;
      host.stop();
      await host.ensure();
      // stop 之后旧子进程在 stdio 关闭前吐出残留半行，不能污染新实例的独立缓冲
      firstChild.stdout!.emit('data', '{"broken-stale-half-line');
      const res = await host.call('click', { x: 1, y: 2 });
      expect(res).toEqual({ width: 200, height: 200 });
    } finally {
      delete process.env.CS_ROUND;
      host.stop();
      planSpy.mockRestore();
    }
  });

  it('stop() 会取消仍在 sidecarPlan 等待中的启动，不在停止后复活侧车', async () => {
    let releasePlan!: (plan: { command: string; args: string[] }) => void;
    const planSpy = vi
      .spyOn(ComputerHost.prototype as unknown as { sidecarPlan: () => Promise<{ command: string; args: string[] }> }, 'sidecarPlan')
      .mockImplementation(() => new Promise((resolve) => { releasePlan = resolve; }));
    const host = new ComputerHost();
    try {
      const starting = host.ensure();
      host.stop();
      releasePlan({ command: process.execPath, args: ['-e', MOCK_SIDECAR_SCRIPT] });
      await expect(starting).rejects.toThrow(/启动已取消/);
      expect(host.running).toBe(false);
      expect((host as unknown as { child?: ChildProcess }).child).toBeUndefined();
      planSpy.mockResolvedValue({ command: process.execPath, args: ['-e', MOCK_SIDECAR_SCRIPT] });
      const restarted = host.ensure();
      expect(restarted).not.toBe(starting);
      await restarted;
      expect(host.running).toBe(true);
    } finally {
      host.stop();
      planSpy.mockRestore();
    }
  });

  it('stdin 异步写失败只拒绝当前请求，不逃逸成未捕获 EPIPE', async () => {
    const spy = vi
      .spyOn(ComputerHost.prototype as unknown as { sidecarPlan: () => Promise<{ command: string; args: string[] }> }, 'sidecarPlan')
      .mockResolvedValue({ command: process.execPath, args: ['-e', MOCK_SIDECAR_SCRIPT] });
    const host = new ComputerHost();
    try {
      isolation.isolate.mockClear();
      await host.ensure();
      const child = (host as unknown as { child: ChildProcess }).child;
      expect(isolation.isolate).toHaveBeenCalledWith({
        pid: child.pid,
        kind: 'sidecar',
        tag: 'computer',
      });
      child.stdin!.end();
      await expect(host.call('click', { x: 1, y: 2 }, 1_000)).rejects.toThrow();
    } finally {
      host.stop();
      spy.mockRestore();
    }
  });
});
