/**
 * planLinuxSidecar 纯函数单测：Linux 侧车启动计划的平台/会话/依赖门禁。
 * 能红口径：删掉 Wayland 检查 → wayland 用例红；删掉依赖检查 → 缺依赖
 * 用例红；改 spawn 命令 → X11 正常路径用例红。
 * defaultRequestTimeoutMs 单测：超时按方法+平台分档。能红口径：退回单一 3s
 * 常量 → Linux 档用例红；launch 误挂平台档 → launch 平台无关用例红。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-computerhost-test-')) },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { defaultRequestTimeoutMs, planLinuxSidecar } from './ComputerHost';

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
});
