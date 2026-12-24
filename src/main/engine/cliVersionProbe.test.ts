/**
 * cliVersionProbe 单测 —— 版本探测状态机的**唯一真源**回归锚点。
 *
 * 五家 `resolve*.ts` 此前各写一份（缓存 / 失败 TTL / 输入变化作废 / 同步异步两版），
 * 于是差异就长在缝里：omp/opencode 改了 CLI 路径不作废缓存；claude/omp/opencode 的
 * 异步去重**不带输入键**（并发问不同路径会串结果）；dsh 干脆没去重。本文件把这些
 * 语义逐条钉住 —— 用真 `node -e` 当被测 CLI（确定、无外部依赖），断言的「有没有
 * 重复探测」看 `resolve` 被调用几次（每次 spawn 必经它）。
 */
import { chmodSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const syncSpawnMocks = vi.hoisted(() => ({
  override: undefined as ((...args: unknown[]) => unknown) | undefined,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: (...args: unknown[]) =>
      syncSpawnMocks.override
        ? syncSpawnMocks.override(...args)
        : (actual.spawnSync as (...a: unknown[]) => unknown)(...args),
  };
});

import {
  binaryStatFingerprint,
  CLI_VERSION_FAIL_TTL_MS,
  createCliVersionProbe,
  invalidateFailedCliVersionProbes,
  setCliVersionProbeScheduler,
  statFileIdentity,
  type CliVersionSpawnSpec,
} from './cliVersionProbe';
import { createMetadataProbeScheduler } from '../infra/metadataProbeScheduler';

/** 造一个「打印固定 stdout 的 CLI」：真 spawn node，零外部依赖。 */
function fakeCli(stdout: string, opts?: { fail?: boolean }) {
  let resolveCalls = 0;
  const spec = {
    resolve: (): CliVersionSpawnSpec => {
      resolveCalls += 1;
      return {
        command: process.execPath,
        args: ['-e', opts?.fail ? 'process.exit(3)' : `process.stdout.write(${JSON.stringify(stdout)})`],
      };
    },
    timeoutMs: 10_000,
    parse: (out: string): string | undefined => out.trim().match(/(\d+\.\d+\.\d+)/)?.[1],
  };
  return { spec, calls: () => resolveCalls };
}

describe('cliVersionProbe 状态机', () => {
  it('异步路径可用 resolveAsync 避开同步命令解析（issue #47）', async () => {
    const resolve = vi.fn(() => {
      throw new Error('async probe must not use the synchronous resolver');
    });
    const probe = createCliVersionProbe<void>({
      resolve,
      resolveAsync: async () => ({
        command: process.execPath,
        args: ['-e', 'process.stdout.write("pi 1.11.0")'],
      }),
      timeoutMs: 10_000,
      parse: (out) => out.trim().match(/(\d+\.\d+\.\d+)/)?.[1],
      fingerprint: () => 'fixed',
    });
    await expect(probe.versionAsync(undefined)).resolves.toBe('1.11.0');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('成功结果缓存一次：第二次不再 spawn（同步 / 异步共用同一份缓存）', async () => {
    const { spec, calls } = fakeCli('omp/17.1.8\n');
    const probe = createCliVersionProbe<void>(spec);
    expect(probe.version(undefined)).toBe('17.1.8');
    expect(probe.version(undefined)).toBe('17.1.8');
    expect(calls()).toBe(1);
    // 异步路径吃同一份缓存（迁移前同步探测与快照探测各探一次）
    await expect(probe.versionAsync(undefined)).resolves.toBe('17.1.8');
    expect(calls()).toBe(1);
  });

  it('win32 shell 同步探测使用解析器传入的二次转义标记', () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    let command = '';
    let args: string[] = [];
    syncSpawnMocks.override = (cmd: unknown, spawnArgs: unknown) => {
      command = String(cmd);
      args = spawnArgs as string[];
      return { status: 0, stdout: 'dsh 1.2.3\n', stderr: '', signal: null };
    };
    try {
      const probe = createCliVersionProbe<void>({
        resolve: () => ({
          command: 'C:\\Program Files\\dsh\\dsh.cmd',
          args: ['--version'],
          shell: true,
          windowsCmdPassThrough: true,
        }),
        timeoutMs: 1_000,
        parse: (out) => (out.includes('1.2.3') ? '1.2.3' : undefined),
        fingerprint: () => 'fixed',
      });
      expect(probe.version(undefined)).toBe('1.2.3');
      expect(command).toBe('C:\\Program^ Files\\dsh\\dsh.cmd ^^^"--version^^^"');
      expect(args).toEqual([]);
    } finally {
      syncSpawnMocks.override = undefined;
      platformSpy.mockRestore();
    }
  });

  it('★ 失败 TTL：认不出 / 退出码非 0 → 按失败缓存，TTL 内不再探', () => {
    const a = fakeCli('garbage');
    const probeA = createCliVersionProbe<void>(a.spec);
    expect(probeA.version(undefined)).toBeUndefined();
    expect(probeA.version(undefined)).toBeUndefined();
    expect(a.calls()).toBe(1);

    const b = fakeCli('', { fail: true });
    const probeB = createCliVersionProbe<void>(b.spec);
    expect(probeB.version(undefined)).toBeUndefined();
    expect(b.calls()).toBe(1);
  });

  it('TTL 过后重新探测（应用先启动、CLI 后安装的场景）', () => {
    const { spec, calls } = fakeCli('garbage');
    const probe = createCliVersionProbe<void>({ ...spec, failTtlMs: 0 });
    expect(probe.version(undefined)).toBeUndefined();
    expect(probe.version(undefined)).toBeUndefined();
    expect(calls()).toBe(2);
    expect(CLI_VERSION_FAIL_TTL_MS).toBe(300_000); // 默认窗口仍是 5 分钟
  });

  it('★ 输入变化作废缓存（含失败态）：omp/opencode 此前漏的就是这条', () => {
    const { spec, calls } = fakeCli('1.2.3');
    const probe = createCliVersionProbe<string | undefined>({ ...spec, cacheKey: (p) => p?.trim() ?? '' });
    expect(probe.version('/a/cli')).toBe('1.2.3');
    expect(probe.version('/a/cli')).toBe('1.2.3');
    expect(calls()).toBe(1);
    // 换路径 → 重探
    expect(probe.version('/b/cli')).toBe('1.2.3');
    expect(calls()).toBe(2);
  });

  it('未声明 cacheKey：单一进程级缓存，输入不参与作废（保持既有语义）', () => {
    const { spec, calls } = fakeCli('1.2.3');
    const probe = createCliVersionProbe<string | undefined>(spec);
    expect(probe.version('/a/cli')).toBe('1.2.3');
    expect(probe.version('/b/cli')).toBe('1.2.3');
    expect(calls()).toBe(1);
  });

  it('readDirect 短路：命中即返回，不 spawn（dsh 源码树读 package.json）', () => {
    const { spec, calls } = fakeCli('9.9.9');
    const probe = createCliVersionProbe<void>({ ...spec, readDirect: () => '3.2.1' });
    expect(probe.version(undefined)).toBe('3.2.1');
    expect(calls()).toBe(0);
  });

  it('★ 异步并发同键去重：只 spawn 一次（同一次探测共享在途 Promise）', async () => {
    const { spec, calls } = fakeCli('5.0.1');
    const probe = createCliVersionProbe<void>(spec);
    const [a, b] = await Promise.all([probe.versionAsync(undefined), probe.versionAsync(undefined)]);
    expect([a, b]).toEqual(['5.0.1', '5.0.1']);
    expect(calls()).toBe(1);
  });

  it('★ 异步并发**不同键**各自独立：不把 A 的版本回给问 B 的调用方', async () => {
    let n = 0;
    const probe = createCliVersionProbe<string>({
      resolve: (arg) => {
        n += 1;
        // 入参决定打印哪个版本（模拟两个会话配了不同 CLI 路径）
        return { command: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(`${arg}.0.0`)})`] };
      },
      timeoutMs: 10_000,
      parse: (out) => out.trim(),
      cacheKey: (p) => p,
    });
    const [a, b] = await Promise.all([probe.versionAsync('1'), probe.versionAsync('2')]);
    expect(a).toBe('1.0.0');
    expect(b).toBe('2.0.0');
    expect(n).toBe(2);
  });

  it('进程 env 透传（claude 的 claudeSpawnEnv 走这条）：有值才建键，缺省继承', async () => {
    const probe = createCliVersionProbe<void>({
      resolve: () => ({
        command: process.execPath,
        args: ['-e', 'process.stdout.write(process.env.CY_PROBE_MARK ?? "none")'],
        env: { ...process.env, CY_PROBE_MARK: '7.7.7' },
      }),
      timeoutMs: 10_000,
      parse: (out) => out.trim(),
    });
    expect(probe.version(undefined)).toBe('7.7.7');
  });

  it('★ 交错键：先发的**慢**探测完成时键已换 → 结果只回调用方，不写进别人的缓存', async () => {
    const probe = createCliVersionProbe<string>({
      resolve: (arg) => ({
        command: process.execPath,
        args: [
          '-e',
          arg === 'slow'
            ? "setTimeout(() => process.stdout.write('9.9.9'), 150)"
            : "process.stdout.write('1.1.1')",
        ],
      }),
      timeoutMs: 10_000,
      parse: (out) => out.trim(),
      cacheKey: (p) => p,
    });
    const slow = probe.versionAsync('slow'); // 先发：慢
    const fast = probe.versionAsync('fast'); // 后发：快，且换了键
    expect(await fast).toBe('1.1.1');
    expect(await slow).toBe('9.9.9'); // 慢的那个照样拿到自己的结果（不串台）
    // 慢探测落定时当前键是 'fast'：它的 9.9.9 不得污染 fast 的缓存
    expect(await probe.versionAsync('fast')).toBe('1.1.1');
  });

  it('★ 交替键：两个键各自的在途探测互不顶替（单槽位实现会让同键重复调用再 spawn 一次）', async () => {
    let n = 0;
    const probe = createCliVersionProbe<string>({
      resolve: (arg) => {
        n += 1;
        const delay = arg === 'a' ? 150 : 30; // a 慢 b 快，制造「B 顶掉槽位」的时序
        return { command: process.execPath, args: ['-e', `setTimeout(() => process.stdout.write(${JSON.stringify(arg)}), ${delay})`] };
      },
      timeoutMs: 10_000,
      parse: (out) => out.trim(),
      cacheKey: (p) => p,
    });
    const a1 = probe.versionAsync('a'); // 慢
    const b1 = probe.versionAsync('b'); // 快，且换了键
    const a2 = probe.versionAsync('a'); // 同键重复：必须共享 a1 的在途探测
    expect(await b1).toBe('b');
    expect(await a1).toBe('a');
    expect(await a2).toBe('a');
    expect(n).toBe(2); // 恰好两个键各 spawn 一次（单槽位实现这里会是 3）
  });

  it('★ peek 只读已有结论、绝不 spawn（dsh 的 dshInstalledStatic 走这条语义）', () => {
    const { spec, calls } = fakeCli('1.4.0');
    const probe = createCliVersionProbe<void>(spec);
    expect(probe.peek()).toBeUndefined(); // 未探测 → undefined（不要证否）
    expect(calls()).toBe(0);
    expect(probe.version(undefined)).toBe('1.4.0');
    expect(probe.peek()).toBe('1.4.0');

    // 探测失败不回报（「没装」与「装了」是两回事）
    const bad = fakeCli('garbage');
    const probe2 = createCliVersionProbe<void>(bad.spec);
    probe2.version(undefined);
    expect(probe2.peek()).toBeUndefined();
    expect(bad.calls()).toBe(1);
  });

  it('reset 清缓存（测试 / 诊断口）', () => {
    const { spec, calls } = fakeCli('1.0.0');
    const probe = createCliVersionProbe<void>(spec);
    expect(probe.version(undefined)).toBe('1.0.0');
    probe.reset();
    expect(probe.version(undefined)).toBe('1.0.0');
    expect(calls()).toBe(2);
  });

  it('★ reset 后在途探测的迟到结果不得写回缓存（替换窗口的失败不能留 5 分钟）', async () => {
    let n = 0;
    const probe = createCliVersionProbe<void>({
      resolve: () => {
        n += 1;
        return n === 1
          ? { command: process.execPath, args: ['-e', "setTimeout(() => process.stdout.write(''), 150)"] }
          : { command: process.execPath, args: ['-e', "process.stdout.write('1.2.3')"] };
      },
      timeoutMs: 10_000,
      parse: (out) => out.trim() || undefined,
    });
    const pending = probe.versionAsync(undefined); // 慢探测：将解析为 undefined（失败）
    probe.reset();
    // 作废后新探测成功并缓存。
    expect(probe.version(undefined)).toBe('1.2.3');
    await pending;
    // 迟到的失败结果不得覆盖成功缓存。
    expect(probe.version(undefined)).toBe('1.2.3');
  });

  it('★ errorOf / lastError：失败留存根因（stderr），成功后清空，reset 也清空', () => {
    let stdout = '';
    let stderr = 'error: Bun runtime must be >= 1.4.4 (found v1.4.3). Please upgrade: bun upgrade\n';
    const probe = createCliVersionProbe<void>({
      resolve: () => ({
        command: process.execPath,
        args: [
          '-e',
          `process.stdout.write(${JSON.stringify(stdout)});process.stderr.write(${JSON.stringify(stderr)});`,
        ],
      }),
      timeoutMs: 10_000,
      parse: (out) => out.trim().match(/omp\/(\S+)/)?.[1],
      errorOf: ({ stderr: err }) => err.split(/\r?\n/).find((line) => line.trim())?.trim(),
    });

    expect(probe.version(undefined)).toBeUndefined();
    expect(probe.hasFailure()).toBe(true);
    expect(probe.lastError()).toContain('Bun runtime');
    // 失败态有 5 分钟 TTL，期间不重探 —— 只有显式 reset / 刷新才会再 spawn。
    expect(probe.version(undefined)).toBeUndefined();
    probe.reset();
    expect(probe.hasFailure()).toBe(false);
    expect(probe.lastError()).toBeUndefined();

    // 修好运行时后重探成功：失败原因必须清空，不能继续挂在界面上。
    stdout = 'omp/18.14.0\n';
    stderr = '';
    expect(probe.version(undefined)).toBe('18.14.0');
    expect(probe.hasFailure()).toBe(false);
    expect(probe.lastError()).toBeUndefined();
  });

  it('★ invalidateFailedCliVersionProbes 只清失败态，不重探成功缓存', () => {
    const good = fakeCli('1.2.3');
    const goodProbe = createCliVersionProbe<void>(good.spec);
    expect(goodProbe.version(undefined)).toBe('1.2.3');

    const bad = fakeCli('');
    const badProbe = createCliVersionProbe<void>({ ...bad.spec, errorOf: () => 'boom' });
    expect(badProbe.version(undefined)).toBeUndefined();
    expect(badProbe.lastError()).toBe('boom');

    invalidateFailedCliVersionProbes();
    // 成功结果是永久缓存：显式刷新不该为它再 spawn 一次。
    expect(goodProbe.version(undefined)).toBe('1.2.3');
    expect(good.calls()).toBe(1);
    // 失败项被作废 → 下次调用可重探（允许修好运行时后立即恢复）。
    expect(badProbe.hasFailure()).toBe(false);
  });

  it('★ 磁盘二进制或入口脚本替换（stat mtime/size 变化）自动作废成功/失败缓存', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-cli-fp-'));
    const entry = join(dir, 'cli-entry.js');
    try {
      writeFileSync(entry, "process.stdout.write('1.0.0\\n');\n", 'utf8');
      utimesSync(entry, 1_700_000_000, 1_700_000_000);
      let resolveCalls = 0;
      const probe = createCliVersionProbe<void>({
        resolve: () => {
          resolveCalls += 1;
          return { command: process.execPath, args: [entry, '--version'] };
        },
        timeoutMs: 10_000,
        parse: (out) => out.trim() || undefined,
      });

      expect(probe.version(undefined)).toBe('1.0.0');
      expect(probe.version(undefined)).toBe('1.0.0');
      await expect(probe.versionAsync(undefined)).resolves.toBe('1.0.0');
      expect(resolveCalls).toBe(1);

      // 模拟外部 `npm i -g` 原地覆写入口脚本（字节数与 mtime 均变化）
      const fpBefore = binaryStatFingerprint(process.execPath, undefined, [entry, '--version']);
      writeFileSync(entry, "process.stdout.write('2.1.0-upgraded\\n');\n", 'utf8');
      utimesSync(entry, 1_700_000_100, 1_700_000_100);
      const fpAfter = binaryStatFingerprint(process.execPath, undefined, [entry, '--version']);
      expect(fpAfter).not.toBe(fpBefore);

      // 无需显式 reset()，下次探测应立即发现新版本
      expect(probe.version(undefined)).toBe('2.1.0-upgraded');
      expect(resolveCalls).toBe(2);

      // 二进制从「不存在/坏掉」被用户手动安装到位时，也不应卡 5 分钟失败 TTL
      const binPath = join(dir, process.platform === 'win32' ? 'tool.cmd' : 'tool');
      let binResolveCalls = 0;
      const binProbe = createCliVersionProbe<void>({
        resolve: () => {
          binResolveCalls += 1;
          return { command: binPath, args: [], ...(process.platform === 'win32' ? { shell: true } : {}) };
        },
        timeoutMs: 10_000,
        parse: (out) => out.trim() || undefined,
      });
      expect(binProbe.version(undefined)).toBeUndefined();
      expect(binProbe.version(undefined)).toBeUndefined();
      expect(binResolveCalls).toBe(1);

      writeFileSync(
        binPath,
        process.platform === 'win32'
          ? `@echo off\r\n"${process.execPath}" -e "process.stdout.write('3.4.5\\n')"\r\n`
          : `#!/bin/sh\n"${process.execPath}" -e "process.stdout.write('3.4.5\\n')"\n`,
        'utf8',
      );
      if (process.platform !== 'win32') chmodSync(binPath, 0o755);
      await expect(binProbe.versionAsync(undefined)).resolves.toBe('3.4.5');
      expect(binResolveCalls).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('★ 共享 in-flight 探测：abortable waiter 取消不得误杀非 abortable waiter，且 sole abort 不写 300s 失败缓存', async () => {
    const slowProbe = createCliVersionProbe<void>({
      resolve: () => ({
        command: process.execPath,
        args: ['-e', "setTimeout(() => process.stdout.write('9.9.9\\n'), 180);"],
      }),
      timeoutMs: 10_000,
      parse: (out) => out.trim() || undefined,
    });

    // 1) sole abortable waiter 取消：返回 undefined 且不写入 300s 失败缓存
    const cSolo = new AbortController();
    const soloP = slowProbe.versionAsync(undefined, { signal: cSolo.signal, abortable: true });
    setTimeout(() => cSolo.abort(), 30);
    await expect(soloP).resolves.toBeUndefined();
    expect(slowProbe.hasFailure()).toBe(false);

    // 2) 共享 in-flight：先来 abortable waiter，再来不可取消 waiter（升级校验），前者取消不得杀掉后者
    const cMixed = new AbortController();
    const wAbortable = slowProbe.versionAsync(undefined, { signal: cMixed.signal, abortable: true });
    const wNonAbortable = slowProbe.versionAsync(undefined, { abortable: false });
    setTimeout(() => cMixed.abort(), 30);
    await expect(wAbortable).resolves.toBeUndefined();
    await expect(wNonAbortable).resolves.toBe('9.9.9');
    expect(slowProbe.peek()).toBe('9.9.9');
  });

  it('★ 接入 MetadataProbeScheduler 时 reset() 推进代际，升级后新探测绝不合流到升级前在途任务', async () => {
    const scheduler = createMetadataProbeScheduler();
    setCliVersionProbeScheduler(scheduler);
    let call = 0;
    try {
      const probe = createCliVersionProbe<void>({
        resolve: () => {
          call += 1;
          return call === 1
            ? { command: process.execPath, args: ['-e', "setTimeout(() => process.stdout.write('1.0.0\\n'), 200);"] }
            : { command: process.execPath, args: ['-e', "process.stdout.write('2.0.0\\n');"] };
        },
        timeoutMs: 10_000,
        parse: (out) => out.trim() || undefined,
      });
      const oldP = probe.versionAsync(undefined);
      probe.reset();
      const newP = probe.versionAsync(undefined);
      expect(await newP).toBe('2.0.0');
      expect(await oldP).toBe('1.0.0');
      expect(call).toBe(2);
      expect(probe.peek()).toBe('2.0.0');
    } finally {
      setCliVersionProbeScheduler(null);
    }
  });

  it('★ 异步超时标 wasInconclusive() 且不写 300s 失败缓存', async () => {
    const timeoutProbe = createCliVersionProbe<void>({
      resolve: () => ({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 2000)'],
      }),
      timeoutMs: 60,
      parse: (out) => out.trim() || undefined,
    });
    await expect(timeoutProbe.versionAsync(undefined)).resolves.toBeUndefined();
    expect(timeoutProbe.wasInconclusive()).toBe(true);
    expect(timeoutProbe.hasFailure()).toBe(false);
  });

  it('★ wasInconclusive 按 cacheKey 隔离且预取消 signal 同步记为 inconclusive', async () => {
    const probe = createCliVersionProbe<string>({
      cacheKey: (k) => k,
      resolve: (k) => ({
        command: process.execPath,
        args: ['-e', k === 'ok' ? 'console.log("1.2.3")' : 'setTimeout(() => {}, 5000)'],
      }),
      // Windows CI 上 node 冷启动可能 >60ms；放宽超时让成功分支稳定完成，慢探测用 5s 脚本保证超时。
      timeoutMs: 1500,
      parse: (out) => out.trim() || undefined,
    });
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(probe.versionAsync('pre-aborted', { signal: preAborted.signal })).resolves.toBeUndefined();
    expect(probe.wasInconclusive('pre-aborted')).toBe(true);

    await expect(probe.versionAsync('slow')).resolves.toBeUndefined();
    expect(probe.wasInconclusive('slow')).toBe(true);

    // 另一 key 成功不得清除 slow 的 inconclusive 标记
    await expect(probe.versionAsync('ok')).resolves.toBe('1.2.3');
    expect(probe.wasInconclusive('ok')).toBe(false);
    // 切换 cacheKey 后旧 probedKey ('slow') 标记随切 key 清理，未决集合仅保留显式未切换项
    expect(probe.wasInconclusive('slow')).toBe(false);
  });

  it('★ Arg = string | undefined 显式传 undefined 时按空键精确判定，不误命中旧自定义路径的 inconclusive', async () => {
    const probe = createCliVersionProbe<string | undefined>({
      cacheKey: (p) => p?.trim() ?? '',
      resolve: (p) => ({
        command: process.execPath,
        args: ['-e', p ? 'setTimeout(() => {}, 5000)' : 'console.log("")'],
      }),
      // 同上：给成功分支留足 Windows CI 的 node 启动时间，慢探测仍必超时。
      timeoutMs: 1500,
      parse: (out) => out.trim() || undefined,
    });
    // 1. 自定义路径探测超时 → 仅 '/custom/cli' 记为 inconclusive，显式传 undefined 仍为 false
    await expect(probe.versionAsync('/custom/cli')).resolves.toBeUndefined();
    expect(probe.wasInconclusive('/custom/cli')).toBe(true);
    expect(probe.wasInconclusive(undefined)).toBe(false);

    // 2. 切回自动探测（undefined）：清理旧 probedKey 并得出确定性未安装结论，不再残留 unknown
    await expect(probe.versionAsync(undefined)).resolves.toBeUndefined();
    expect(probe.wasInconclusive(undefined)).toBe(false);
    expect(probe.wasInconclusive('/custom/cli')).toBe(false);
    expect(probe.wasInconclusive()).toBe(false);
  });

  it('★ resolvedCacheKey 与入队键不一致时不污染旧键缓存（防止来源切换 TOCTOU 投毒）', async () => {
    let source: 'npm' | 'desktop' = 'npm';
    let resolveCalls = 0;
    const probe = createCliVersionProbe<void>({
      cacheKey: () => source,
      resolvedCacheKey: (_arg, spec) => (spec.args.join(' ').includes('desktop') ? 'desktop' : 'npm'),
      resolve: () => {
        resolveCalls += 1;
        return {
          command: process.execPath,
          args: ['-e', `process.stdout.write(${JSON.stringify(source === 'desktop' ? '9.0.0-desktop' : '1.0.0-npm')})`],
        };
      },
      resolveAsync: async () => {
        resolveCalls += 1;
        // 模拟入队时是 npm，等待微任务/调度器后真正执行解析时已切为 desktop
        await Promise.resolve();
        const current = source;
        return {
          command: process.execPath,
          args: ['-e', `process.stdout.write(${JSON.stringify(current === 'desktop' ? '9.0.0-desktop' : '1.0.0-npm')})`],
        };
      },
      timeoutMs: 10_000,
      parse: (out) => out.trim() || undefined,
      fingerprint: () => 'fixed',
    });

    const p = probe.versionAsync(undefined);
    // 切换发生在 resolveAsync 之前（调度器微任务窗口）
    source = 'desktop';
    await expect(p).resolves.toBe('9.0.0-desktop');
    expect(probe.peek()).toBeUndefined();
    expect(resolveCalls).toBe(1);

    // 之后切回 npm 重新探测：必须真正重探并返回 npm 版本
    source = 'npm';
    await expect(probe.versionAsync(undefined)).resolves.toBe('1.0.0-npm');
    expect(resolveCalls).toBe(2);
    expect(probe.peek()).toBe('1.0.0-npm');
  });

  it('★ version()（同步）resolvedCacheKey 不一致或抛错均不写入旧键失败缓存', () => {
    let source: 'npm' | 'desktop' = 'npm';
    let throwKey = false;
    let throwAfterResolve = false;
    let spawnCount = 0;
    syncSpawnMocks.override = () => {
      spawnCount += 1;
      if (throwAfterResolve) throw new Error('spawn-boom');
      return { status: 0, stdout: '8.0.0-desktop\n', stderr: '' };
    };
    try {
      const probe = createCliVersionProbe<void>({
        cacheKey: () => source,
        resolvedCacheKey: () => {
          if (throwKey) throw new Error('key-boom');
          return source === 'desktop' ? 'desktop' : 'npm';
        },
        resolve: () => {
          source = 'desktop';
          return { command: process.execPath, args: ['--version'] };
        },
        timeoutMs: 10_000,
        parse: (out) => out.trim() || undefined,
        fingerprint: () => 'fixed',
      });
      // 1) resolvedCacheKey 与入队键不一致：返回本次值，但不写入旧键缓存
      expect(probe.version(undefined)).toBe('8.0.0-desktop');
      expect(probe.peek()).toBeUndefined();
      expect(spawnCount).toBe(1);

      // 2) resolvedCacheKey 抛错：同样视为 mismatch，不写入旧键缓存
      source = 'npm';
      throwKey = true;
      expect(probe.version(undefined)).toBe('8.0.0-desktop');
      expect(probe.peek()).toBeUndefined();
      expect(spawnCount).toBe(2);

      // 3) resolvedCacheKey 不一致后 spawnSync 抛错：catch 不得写入 300s 失败缓存，恢复后必须重探
      source = 'npm';
      throwKey = false;
      throwAfterResolve = true;
      expect(probe.version(undefined)).toBeUndefined();
      expect(probe.peek()).toBeUndefined();

      source = 'npm';
      throwAfterResolve = false;
      expect(probe.version(undefined)).toBe('8.0.0-desktop');
      expect(spawnCount).toBe(4);
    } finally {
      syncSpawnMocks.override = undefined;
    }
  });

  it('★ binaryStatFingerprint 与 statFileIdentity 跳过 .asar 内部子路径，避免触发 Electron getOrCreateArchive 泄漏句柄', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-asar-fp-'));
    try {
      const exe = join(dir, 'exe');
      const innerEntry = join(dir, 'app.asar', 'dsh', 'cli.js');
      writeFileSync(exe, 'bin', 'utf8');
      expect(statFileIdentity(innerEntry)).toBeUndefined();
      const withoutArgs = binaryStatFingerprint(exe);
      const withAsarEntry = binaryStatFingerprint(exe, undefined, ['--expose-internals', innerEntry, '--version']);
      expect(withAsarEntry).toBe(withoutArgs);
      expect(withAsarEntry).not.toContain('|entry=');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ 同步 readDirect 下 cacheKey 抛错不写失败缓存；异步 A→B→A 错配立即驱逐 inFlight', async () => {
    let keyCalls = 0;
    let shouldThrowKey = false;
    const syncProbe = createCliVersionProbe<void>({
      cacheKey: () => {
        keyCalls += 1;
        if (shouldThrowKey && keyCalls % 2 === 0) throw new Error('key-boom');
        return 'stable';
      },
      readDirect: () => '2.0.0',
      resolve: () => ({ command: process.execPath, args: ['--version'] }),
      timeoutMs: 10_000,
      parse: (out) => out.trim() || undefined,
      fingerprint: () => 'fixed',
    });
    shouldThrowKey = true;
    expect(syncProbe.version(undefined)).toBe('2.0.0');
    expect(syncProbe.peek()).toBeUndefined();
    shouldThrowKey = false;
    expect(syncProbe.version(undefined)).toBe('2.0.0');
    expect(syncProbe.peek()).toBe('2.0.0');

    let source: 'A' | 'B' = 'A';
    let calls = 0;
    let releaseFirstResolve!: () => void;
    const firstResolveGate = new Promise<void>((r) => {
      releaseFirstResolve = r;
    });
    let markFirstMismatched!: () => void;
    const firstMismatched = new Promise<void>((r) => {
      markFirstMismatched = r;
    });
    const asyncProbe = createCliVersionProbe<void>({
      cacheKey: () => source,
      resolvedCacheKey: (_arg, spec) => {
        const k = spec.args.join(' ').includes('9.9.9') ? 'B' : 'A';
        if (k === 'B') markFirstMismatched();
        return k;
      },
      resolve: () => ({ command: process.execPath, args: ['-e', "process.stdout.write('1.1.1')"] }),
      resolveAsync: async () => {
        calls += 1;
        if (calls === 1) await firstResolveGate;
        const captured = source;
        return {
          command: process.execPath,
          args: [
            '-e',
            captured === 'B'
              ? "setTimeout(() => process.stdout.write('9.9.9'), 80)"
              : "process.stdout.write('1.1.1')",
          ],
        };
      },
      timeoutMs: 10_000,
      parse: (out) => out.trim() || undefined,
      fingerprint: () => 'fixed',
    });
    const p1 = asyncProbe.versionAsync(undefined);
    source = 'B';
    releaseFirstResolve();
    await firstMismatched;
    // 此时 p1 已按 B 解析完并因错配移出 inFlight；切回 A 后第二次请求必须重开 A 的探测而非误汇合 B
    source = 'A';
    const p2 = asyncProbe.versionAsync(undefined);
    expect(await p2).toBe('1.1.1');
    expect(await p1).toBe('9.9.9');
    expect(calls).toBe(2);

    // 挂接生产级 metadataProbeScheduler 后，A→B→A 错配驱逐同样不得被调度器同键误汇合
    setCliVersionProbeScheduler(createMetadataProbeScheduler());
    try {
      let schedSource: 'A' | 'B' = 'A';
      let schedCalls = 0;
      let releaseSchedFirst!: () => void;
      const schedFirstGate = new Promise<void>((r) => {
        releaseSchedFirst = r;
      });
      let markSchedMismatched!: () => void;
      const schedMismatched = new Promise<void>((r) => {
        markSchedMismatched = r;
      });
      const schedProbe = createCliVersionProbe<void>({
        cacheKey: () => schedSource,
        resolvedCacheKey: (_arg, spec) => {
          const k = spec.args.join(' ').includes('9.9.9') ? 'B' : 'A';
          if (k === 'B') markSchedMismatched();
          return k;
        },
        resolve: () => ({ command: process.execPath, args: ['-e', "process.stdout.write('1.1.1')"] }),
        resolveAsync: async () => {
          schedCalls += 1;
          if (schedCalls === 1) await schedFirstGate;
          const captured = schedSource;
          return {
            command: process.execPath,
            args: [
              '-e',
              captured === 'B'
                ? "setTimeout(() => process.stdout.write('9.9.9'), 80)"
                : "process.stdout.write('1.1.1')",
            ],
          };
        },
        timeoutMs: 10_000,
        parse: (out) => out.trim() || undefined,
        fingerprint: () => 'fixed',
      });
      const sp1 = schedProbe.versionAsync(undefined);
      schedSource = 'B';
      releaseSchedFirst();
      await schedMismatched;
      schedSource = 'A';
      const sp2 = schedProbe.versionAsync(undefined);
      expect(await sp2).toBe('1.1.1');
      expect(await sp1).toBe('9.9.9');
      expect(schedCalls).toBe(2);
    } finally {
      setCliVersionProbeScheduler(null);
    }
  });
});
