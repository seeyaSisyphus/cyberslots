/**
 * engineConfigs 版本探测的「作废后迟到结果」回归 —— 升级替换窗口的失败读数
 * 不能被 5 分钟失败 TTL 记住，否则升级结束后版本表仍显示「未安装」。
 *
 * 只读模块内部行为：mock 掉 npm 快路径与 spawn，用可控的 in-flight Promise
 * 复现「探测在途 → 升级收尾作废缓存 → 旧探测才失败落定」的时序。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spawnProbeStub = vi.hoisted(() => ({ fn: vi.fn(), command: 'kimi' }));
vi.mock('../engine/spawnProbe', () => ({
  spawnProbe: (...args: unknown[]) => spawnProbeStub.fn(...args),
}));

// 跳过 npm 全局包 package.json 快路径，强制走 --version 兜底（受控 spawn）。
vi.mock('../engine/npmGlobal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine/npmGlobal')>();
  return { ...actual, newestNpmPackage: () => undefined };
});

vi.mock('../engine/kimi/resolveKimi', () => ({
  resolveKimiCli: () => ({ command: spawnProbeStub.command, args: ['--version'], shell: false }),
  kimiSpawnEnv: () => undefined,
}));

import { invalidateEngineConfigVersionCache, parseCliSemver, readKimiConfigAsync } from './engineConfigs';

interface ProbeResult {
  status: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

let home: string;

beforeEach(() => {
  spawnProbeStub.fn.mockReset();
  spawnProbeStub.command = 'kimi';
  invalidateEngineConfigVersionCache();
  home = mkdtempSync(join(tmpdir(), 'cs-kimi-home-'));
  process.env.KIMI_CODE_HOME = home;
});

afterEach(() => {
  delete process.env.KIMI_CODE_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe('engineConfigs versionCache：作废后的在途写回', () => {
  it('作废后在途探测的迟到失败不得写回（否则升级后 5 分钟仍「未安装」）', async () => {
    let resolveProbe!: (v: ProbeResult) => void;
    spawnProbeStub.fn.mockImplementation(
      () =>
        new Promise<ProbeResult>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const pending = readKimiConfigAsync();
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalled());

    // 升级收尾：作废版本缓存（此时探测仍在途）。
    invalidateEngineConfigVersionCache();
    // 旧探测迟到落定：空 stdout = 失败读数。
    resolveProbe({ status: 0, stdout: '', stderr: '', timedOut: false });
    await pending;

    // 作废后的下一次读取必须重新探测，而不是吃 5 分钟失败缓存。
    spawnProbeStub.fn.mockResolvedValue({
      status: 0,
      stdout: 'kimi-code 2.3.0',
      stderr: '',
      timedOut: false,
    } satisfies ProbeResult);
    const snap = await readKimiConfigAsync();
    expect(snap.version).toBe('2.3.0');
    expect(spawnProbeStub.fn).toHaveBeenCalledTimes(2);
  });

  it('--version 兜底保留预发布与 build 元数据尾巴（不截断 -rc.1）', async () => {
    spawnProbeStub.fn.mockResolvedValue({
      status: 0,
      stdout: 'kimi-code 2.5.2-rc.1 (build 9)',
      stderr: '',
      timedOut: false,
    } satisfies ProbeResult);
    const snap = await readKimiConfigAsync();
    expect(snap.version).toBe('2.5.2-rc.1');
    expect(parseCliSemver('2.1.220-beta.2+meta.1 (Claude Code)')).toBe('2.1.220-beta.2+meta.1');
    expect(parseCliSemver('codex-cli v0.48.0-alpha.3')).toBe('0.48.0-alpha.3');
    // 结尾边界防前缀截断：四段版本必须保留完整串，黏连后缀返回 undefined。
    expect(parseCliSemver('2.5.2.1')).toBe('2.5.2.1');
    expect(parseCliSemver('kimi-code 2.5.2.1 (build 9)')).toBe('2.5.2.1');
    expect(parseCliSemver('2.5.2a')).toBeUndefined();
    expect(parseCliSemver('2.5.2_1')).toBeUndefined();
    expect(parseCliSemver('x2.5.2')).toBeUndefined();
    expect(parseCliSemver('2.5.2.foo')).toBeUndefined();
  });

  it('外部覆盖磁盘二进制（stat mtime/size 变化）自动作废 versionCache', async () => {
    const fakeBin = join(home, 'kimi-bin');
    writeFileSync(fakeBin, 'v1 binary content', 'utf8');
    utimesSync(fakeBin, 1_700_000_000, 1_700_000_000);
    spawnProbeStub.command = fakeBin;
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 0,
      stdout: 'kimi-code 2.5.2',
      stderr: '',
      timedOut: false,
    } satisfies ProbeResult);

    const s1 = await readKimiConfigAsync();
    const s2 = await readKimiConfigAsync();
    expect(s1.version).toBe('2.5.2');
    expect(s2.version).toBe('2.5.2');
    expect(spawnProbeStub.fn).toHaveBeenCalledTimes(1);

    writeFileSync(fakeBin, 'v2 binary content longer payload', 'utf8');
    utimesSync(fakeBin, 1_700_000_050, 1_700_000_050);
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 0,
      stdout: 'kimi-code 2.6.0',
      stderr: '',
      timedOut: false,
    } satisfies ProbeResult);

    const s3 = await readKimiConfigAsync();
    expect(s3.version).toBe('2.6.0');
    expect(spawnProbeStub.fn).toHaveBeenCalledTimes(2);
  });
});
