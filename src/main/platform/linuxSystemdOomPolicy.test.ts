/**
 * linuxSystemdOomPolicy.test.ts —— Linux systemd 用户态 scope/service 防 OOM 连坐自愈回归锁。
 *
 * 可失败性自检清单（契约 203）：
 *  ① `parseLinuxSystemdUserUnit` 去掉 `app-` 或 `cyberslots` 白名单校验 → 其它应用/终端 scope 用例转红；
 *  ② `parseLinuxSystemdUserUnit` 漏掉多段随机后缀截断 → dashed UUID 拼出含随机串的目录名、用例转红；
 *  ③ `ensureLinuxSystemdOomPolicyWithDeps` 去掉托管标记检测 → 用户手写同名文件被覆盖、用例转红；
 *  ④ 去掉 `already-present` 快路径或 `already-effective` 判据 → 冗余调用 `systemctl`/落盘断言转红；
 *  ⑤ 去掉 `daemonReload` 或吞掉写盘异常判断 → 对应出口断言转红。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => '/tmp',
  },
}));

vi.mock('../log/logger', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  DEFAULT_CGROUP_RETRY_DELAYS_MS,
  OOM_POLICY_DROPIN_FILE,
  OOM_POLICY_MANAGED_MARKER,
  buildSystemdOomPolicyDropIn,
  ensureLinuxSystemdOomPolicyWithDeps,
  parseLinuxSystemdUserUnit,
  type EnsureLinuxSystemdOomPolicyDeps,
} from './linuxSystemdOomPolicy';
import { log } from '../log/logger';

describe('parseLinuxSystemdUserUnit', () => {
  it.each([
    [
      'XFCE / Thunar / GLib transient scope',
      '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-2868351.scope\n',
      {
        unitName: 'app-cyberslots-2868351.scope',
        kind: 'scope',
        section: 'Scope',
        dropInDirName: 'app-cyberslots-.scope.d',
      },
    ],
    [
      'GNOME Shell transient scope',
      '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-cyberslots-12345.scope\n',
      {
        unitName: 'app-gnome-cyberslots-12345.scope',
        kind: 'scope',
        section: 'Scope',
        dropInDirName: 'app-gnome-cyberslots-.scope.d',
      },
    ],
    [
      'reverse-DNS desktop ID scope',
      '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-com.cyberslots.desktop-999.scope',
      {
        unitName: 'app-gnome-com.cyberslots.desktop-999.scope',
        kind: 'scope',
        section: 'Scope',
        dropInDirName: 'app-gnome-com.cyberslots.desktop-.scope.d',
      },
    ],
    [
      'dashed UUID suffix collapses to stable prefix drop-in',
      '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-a1b2-c3d4.scope',
      {
        unitName: 'app-cyberslots-a1b2-c3d4.scope',
        kind: 'scope',
        section: 'Scope',
        dropInDirName: 'app-cyberslots-.scope.d',
      },
    ],
    [
      'systemd escaped dash in desktop ID',
      '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-com.cyberslots\\x2ddesktop-42.scope',
      {
        unitName: 'app-com.cyberslots\\x2ddesktop-42.scope',
        kind: 'scope',
        section: 'Scope',
        dropInDirName: 'app-com.cyberslots\\x2ddesktop-.scope.d',
      },
    ],
    [
      'exact scope without random suffix',
      '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-CyberSlots.scope',
      {
        unitName: 'app-CyberSlots.scope',
        kind: 'scope',
        section: 'Scope',
        dropInDirName: 'app-CyberSlots.scope.d',
      },
    ],
    [
      'KDE Plasma template service',
      '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots@a1b2c3d4.service',
      {
        unitName: 'app-cyberslots@a1b2c3d4.service',
        kind: 'service',
        section: 'Service',
        dropInDirName: 'app-cyberslots@.service.d',
      },
    ],
    [
      'cgroup v1 name=systemd fallback',
      '1:name=systemd:/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-77.scope\n',
      {
        unitName: 'app-cyberslots-77.scope',
        kind: 'scope',
        section: 'Scope',
        dropInDirName: 'app-cyberslots-.scope.d',
      },
    ],
    [
      'prefers cgroup v2 unified line over v1',
      [
        '1:name=systemd:/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-11.scope',
        '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-cyberslots-22.scope',
      ].join('\n'),
      {
        unitName: 'app-gnome-cyberslots-22.scope',
        kind: 'scope',
        section: 'Scope',
        dropInDirName: 'app-gnome-cyberslots-.scope.d',
      },
    ],
  ])('parses %s', (_label, cgroupText, expected) => {
    expect(parseLinuxSystemdUserUnit(cgroupText)).toEqual(expected);
  });

  it.each([
    ['other browser app', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-com.google.Chrome-123.scope'],
    ['terminal app', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.xfce.Terminal-123.scope'],
    ['vte terminal spawn scope', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/vte-spawn-1234.scope'],
    ['substring prefix collision', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-mycyberslots-123.scope'],
    ['substring suffix collision', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots2-123.scope'],
    ['generic app slice', '0::/user.slice/user-1000.slice/user@1000.service/app.slice'],
    ['system-level slice (not user@)', '0::/system.slice/app-cyberslots-123.scope'],
    ['non-template service', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots.service'],
    ['empty template instance', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots@.service'],
    ['path traversal attempt', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-..123.scope'],
    ['whitespace in unit name', '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-12 34.scope'],
    ['empty cgroup', ''],
  ])('rejects %s', (_label, cgroupText) => {
    expect(parseLinuxSystemdUserUnit(cgroupText)).toBeNull();
  });
});

describe('buildSystemdOomPolicyDropIn', () => {
  it('renders [Scope] and [Service] drop-ins with managed marker and OOMPolicy=continue', () => {
    const scopeDropIn = buildSystemdOomPolicyDropIn('Scope');
    expect(scopeDropIn).toContain(OOM_POLICY_MANAGED_MARKER);
    expect(scopeDropIn).toContain('[Scope]\nOOMPolicy=continue\n');

    const serviceDropIn = buildSystemdOomPolicyDropIn('Service');
    expect(serviceDropIn).toContain(OOM_POLICY_MANAGED_MARKER);
    expect(serviceDropIn).toContain('[Service]\nOOMPolicy=continue\n');
  });
});

describe('ensureLinuxSystemdOomPolicyWithDeps', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'cs-oom-policy-'));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function makeDeps(overrides: Partial<EnsureLinuxSystemdOomPolicyDeps> = {}) {
    const readCgroup = vi.fn(
      () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-2868351.scope\n',
    );
    const queryOomPolicy = vi.fn(async () => 'stop' as string | null);
    const daemonReload = vi.fn(async () => true);
    const delay = vi.fn(async () => {});
    const writeFileAtomic = vi.fn((filePath: string, content: string) => {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, content, 'utf8');
    });
    const readFile = vi.fn((filePath: string) => {
      try {
        return readFileSync(filePath, 'utf8');
      } catch {
        return null;
      }
    });
    const deps: EnsureLinuxSystemdOomPolicyDeps = {
      platform: 'linux',
      isPackaged: true,
      appDataDir: tempRoot,
      readCgroup,
      readFile,
      writeFileAtomic,
      queryOomPolicy,
      daemonReload,
      delay,
      ...overrides,
    };
    return { deps, readCgroup, readFile, writeFileAtomic, queryOomPolicy, daemonReload, delay };
  }

  beforeEach(() => {
    vi.mocked(log.info).mockClear();
    vi.mocked(log.warn).mockClear();
  });

  it('skips non-linux and unpackaged runs without touching cgroup, systemd, or delay', async () => {
    const win = makeDeps({ platform: 'win32' });
    expect(await ensureLinuxSystemdOomPolicyWithDeps(win.deps)).toEqual({
      status: 'skipped',
      reason: 'non-linux',
    });
    expect(win.readCgroup).not.toHaveBeenCalled();
    expect(win.delay).not.toHaveBeenCalled();

    const dev = makeDeps({ isPackaged: false });
    expect(await ensureLinuxSystemdOomPolicyWithDeps(dev.deps)).toEqual({
      status: 'skipped',
      reason: 'unpackaged',
    });
    expect(dev.readCgroup).not.toHaveBeenCalled();
    expect(dev.delay).not.toHaveBeenCalled();
  });

  it('retries bounded times when cgroup starts in launcher scope before Chromium moves it to CyberSlots scope', async () => {
    let calls = 0;
    const f = makeDeps({
      retryDelaysMs: [50, 150, 350],
      readCgroup: vi.fn(() => {
        calls += 1;
        if (calls < 3) {
          return '0::/user.slice/user-1000.slice/session-c2.scope\n';
        }
        return '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-3792.scope\n';
      }),
    });
    const expectedFile = join(tempRoot, 'systemd', 'user', 'app-cyberslots-.scope.d', OOM_POLICY_DROPIN_FILE);

    const result = await ensureLinuxSystemdOomPolicyWithDeps(f.deps);
    expect(result).toEqual({
      status: 'installed',
      unit: 'app-cyberslots-3792.scope',
      file: expectedFile,
      previousPolicy: 'stop',
      reloaded: true,
    });
    expect(f.delay).toHaveBeenCalledTimes(2);
    expect(f.delay).toHaveBeenNthCalledWith(1, 50);
    expect(f.delay).toHaveBeenNthCalledWith(2, 150);
    expect(f.daemonReload).toHaveBeenCalledOnce();
    expect(readFileSync(expectedFile, 'utf8')).toBe(buildSystemdOomPolicyDropIn('Scope'));
  });

  it('retries transient systemctl null on inherited stopping scope and recovers once moved', async () => {
    let cgroupReads = 0;
    const f = makeDeps({
      retryDelaysMs: [50, 150],
      readCgroup: vi.fn(() => {
        cgroupReads += 1;
        return cgroupReads === 1
          ? '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-100.scope\n'
          : '0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-cyberslots-200.scope\n';
      }),
      queryOomPolicy: vi.fn(async (unit) => (unit === 'app-cyberslots-100.scope' ? null : 'stop')),
    });

    const result = await ensureLinuxSystemdOomPolicyWithDeps(f.deps);
    expect(result).toMatchObject({
      status: 'installed',
      unit: 'app-cyberslots-200.scope',
      reloaded: true,
    });
    expect(f.delay).toHaveBeenCalledTimes(1);
  });

  it('skips and logs diagnostic reason after bounded retries when cgroup stays unreadable or non-CyberSlots', async () => {
    expect(DEFAULT_CGROUP_RETRY_DELAYS_MS.length).toBeGreaterThanOrEqual(3);

    const noCgroup = makeDeps({ readCgroup: vi.fn(() => null) });
    expect(await ensureLinuxSystemdOomPolicyWithDeps(noCgroup.deps)).toEqual({
      status: 'skipped',
      reason: 'no-cgroup',
    });
    expect(noCgroup.delay).toHaveBeenCalledTimes(DEFAULT_CGROUP_RETRY_DELAYS_MS.length);
    expect(log.info).toHaveBeenCalledWith(
      'app.startup',
      'linux systemd OOMPolicy skipped',
      expect.objectContaining({ reason: 'no-cgroup' }),
    );

    vi.mocked(log.info).mockClear();
    const other = makeDeps({
      readCgroup: vi.fn(() => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/vte-spawn-123.scope'),
    });
    expect(await ensureLinuxSystemdOomPolicyWithDeps(other.deps)).toEqual({
      status: 'skipped',
      reason: 'not-cyberslots-unit',
    });
    expect(other.queryOomPolicy).not.toHaveBeenCalled();
    expect(other.writeFileAtomic).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      'app.startup',
      'linux systemd OOMPolicy skipped',
      expect.objectContaining({ reason: 'not-cyberslots-unit', cgroupPath: expect.stringContaining('vte-spawn-123.scope') }),
    );
  });

  it('installs drop-in and reloads systemd once, then hits zero-subprocess idempotent fast path', async () => {
    const f = makeDeps();
    const expectedFile = join(tempRoot, 'systemd', 'user', 'app-cyberslots-.scope.d', OOM_POLICY_DROPIN_FILE);

    const first = await ensureLinuxSystemdOomPolicyWithDeps(f.deps);
    expect(first).toEqual({
      status: 'installed',
      unit: 'app-cyberslots-2868351.scope',
      file: expectedFile,
      previousPolicy: 'stop',
      reloaded: true,
    });
    expect(f.queryOomPolicy).toHaveBeenCalledWith('app-cyberslots-2868351.scope');
    expect(f.daemonReload).toHaveBeenCalledOnce();
    expect(readFileSync(expectedFile, 'utf8')).toBe(buildSystemdOomPolicyDropIn('Scope'));

    // 第二次启动：已落盘且内容完全一致 → 走快路径，不写盘也不拉起 systemctl。
    f.queryOomPolicy.mockClear();
    f.writeFileAtomic.mockClear();
    f.daemonReload.mockClear();

    const second = await ensureLinuxSystemdOomPolicyWithDeps(f.deps);
    expect(second).toEqual({
      status: 'unchanged',
      reason: 'already-present',
      unit: 'app-cyberslots-2868351.scope',
      file: expectedFile,
    });
    expect(f.queryOomPolicy).not.toHaveBeenCalled();
    expect(f.writeFileAtomic).not.toHaveBeenCalled();
    expect(f.daemonReload).not.toHaveBeenCalled();
    expect(f.delay).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      'app.startup',
      'linux systemd OOMPolicy already configured',
      expect.objectContaining({ reason: 'already-present', unit: 'app-cyberslots-2868351.scope' }),
    );
  });

  it('never overwrites a user-authored drop-in lacking the managed marker', async () => {
    const f = makeDeps();
    const expectedFile = join(tempRoot, 'systemd', 'user', 'app-cyberslots-.scope.d', OOM_POLICY_DROPIN_FILE);
    mkdirSync(dirname(expectedFile), { recursive: true });
    const userContent = '[Scope]\nOOMPolicy=stop\n';
    writeFileSync(expectedFile, userContent, 'utf8');

    const result = await ensureLinuxSystemdOomPolicyWithDeps(f.deps);
    expect(result).toEqual({
      status: 'skipped',
      reason: 'user-managed',
      unit: 'app-cyberslots-2868351.scope',
      file: expectedFile,
    });
    expect(readFileSync(expectedFile, 'utf8')).toBe(userContent);
    expect(f.queryOomPolicy).not.toHaveBeenCalled();
    expect(f.writeFileAtomic).not.toHaveBeenCalled();
  });

  it('refreshes an outdated managed drop-in when current policy is still not continue', async () => {
    const f = makeDeps();
    const expectedFile = join(tempRoot, 'systemd', 'user', 'app-cyberslots-.scope.d', OOM_POLICY_DROPIN_FILE);
    mkdirSync(dirname(expectedFile), { recursive: true });
    writeFileSync(expectedFile, `${OOM_POLICY_MANAGED_MARKER}\n[Scope]\nOOMPolicy=stop\n`, 'utf8');

    const result = await ensureLinuxSystemdOomPolicyWithDeps(f.deps);
    expect(result).toEqual({
      status: 'installed',
      unit: 'app-cyberslots-2868351.scope',
      file: expectedFile,
      previousPolicy: 'stop',
      reloaded: true,
    });
    expect(readFileSync(expectedFile, 'utf8')).toBe(buildSystemdOomPolicyDropIn('Scope'));
  });

  it('skips when systemctl is unavailable or when OOMPolicy=continue is already effective', async () => {
    const unavail = makeDeps({ queryOomPolicy: vi.fn(async () => null) });
    expect(await ensureLinuxSystemdOomPolicyWithDeps(unavail.deps)).toEqual({
      status: 'skipped',
      reason: 'systemctl-unavailable',
      unit: 'app-cyberslots-2868351.scope',
    });
    expect(unavail.writeFileAtomic).not.toHaveBeenCalled();
    expect(unavail.delay).toHaveBeenCalledTimes(DEFAULT_CGROUP_RETRY_DELAYS_MS.length);
    expect(log.warn).toHaveBeenCalledWith(
      'app.startup',
      'linux systemd OOMPolicy skipped: systemctl unavailable',
      expect.objectContaining({ unit: 'app-cyberslots-2868351.scope' }),
    );

    const effective = makeDeps({ queryOomPolicy: vi.fn(async () => 'continue') });
    expect(await ensureLinuxSystemdOomPolicyWithDeps(effective.deps)).toEqual({
      status: 'unchanged',
      reason: 'already-effective',
      unit: 'app-cyberslots-2868351.scope',
    });
    expect(effective.writeFileAtomic).not.toHaveBeenCalled();
    expect(effective.daemonReload).not.toHaveBeenCalled();
    expect(effective.delay).not.toHaveBeenCalled();
  });

  it('handles write failure and daemon-reload failure gracefully without throwing', async () => {
    const writeErr = makeDeps({
      writeFileAtomic: vi.fn(() => {
        throw new Error('EACCES');
      }),
    });
    const writeRes = await ensureLinuxSystemdOomPolicyWithDeps(writeErr.deps);
    expect(writeRes.status).toBe('failed');
    expect(writeErr.daemonReload).not.toHaveBeenCalled();

    const reloadFail = makeDeps({ daemonReload: vi.fn(async () => false) });
    const reloadRes = await ensureLinuxSystemdOomPolicyWithDeps(reloadFail.deps);
    expect(reloadRes).toMatchObject({
      status: 'installed',
      reloaded: false,
    });
  });
});
