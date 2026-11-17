/**
 * zstdFrames 回归锚点 —— dsh zstd 帧后端接缝的**探测 / 惰性加载 / 两后端互操作 / 兜底**。
 *
 * 本文件是**唯一**直接触碰第三方 `zstd-codec` API 的测试文件：`dshCodec.test.ts` 里
 * 任何依赖第三方 API 的断言都已改为经 `zstdFrames` ——「`Simple.decompress` 解不了引擎
 * 的流式帧、第三方侧**必须**走 `Streaming.decompress`」这条承重事实属于**后端选择**的
 * 知识，随实现一起搬到这里，并附真实引擎帧 fixture 与出处。
 *
 * 全部用例都不碰真实 `~/.dsh`（dshHome 一律指到临时目录）。
 *
 * 探测结果的缓存在**模块实例**上 → 每个情形都必须 `vi.resetModules()` 后重新导入，
 * 因此本文件的每个用例都自己载入一份全新实例（见 `loadFresh`）。
 */

import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as realZlib from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

/** `node:zlib` 的 zstd 面（@types/node 是 20.x，尚无这两个方法 —— 与实现同一套就地声明）。 */
const zstdCompressSyncFn = Reflect.get(realZlib, 'zstdCompressSync') as ((d: Uint8Array) => Uint8Array) | undefined;
const zstdDecompressSyncFn = Reflect.get(realZlib, 'zstdDecompressSync') as ((d: Uint8Array) => Uint8Array) | undefined;

/** 直接用原生 zlib 压（互操作对照用；缺内置 zstd 时抛 —— 正是前置条件用例要说的那句话）。 */
function nativeCompress(d: Uint8Array): Buffer {
  if (typeof zstdCompressSyncFn !== 'function') throw new Error(`本测试需要内置 zstd（Node ≥ 22.15），当前 ${process.version}`);
  return Buffer.from(zstdCompressSyncFn(d));
}
function nativeDecompress(d: Uint8Array): Buffer {
  if (typeof zstdDecompressSyncFn !== 'function') throw new Error(`本测试需要内置 zstd（Node ≥ 22.15），当前 ${process.version}`);
  return Buffer.from(zstdDecompressSyncFn(d));
}

/** 强制后端的环境变量（与实现同源读取；这里写死字符串，防止实现改名后测试跟着改） */
const ENV = 'CYBERSLOTS_ZSTD_BACKEND';

// ── 对 `createRequire` 计数：这是「原生可用时**一行都不 require 第三方**」的唯一硬证据
//   （`createRequire` 绕开 vite 的模块图，`vi.mock('zstd-codec')` 根本拦不住它）。
//   工厂必须包一层真实实现 —— 互操作用例还要用真 require 去取第三方实例。
const spy = vi.hoisted(() => ({
  /** 每次 `require(id)` / `require.resolve(id)` 的 id（按序）。 */
  requireCalls: [] as string[],
  /** `createRequire(...)` 被调用几次（原生档下必须是 0）。 */
  createRequireCalls: 0,
  /** 让第三方**不可解析**（模拟「依赖缺失 / 未随包发布」）。 */
  failResolve: false,
  /** 让第三方**可解析但装载失败**（模拟打包遗漏了 wasm 内嵌文件这类情形）。 */
  failRequire: false,
}));

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (path: string) => {
      spy.createRequireCalls += 1;
      const real = actual.createRequire(path);
      const resolve: NodeRequire['resolve'] = Object.assign(
        (id: string, opts?: { paths?: string[] }) => {
          spy.requireCalls.push(`resolve:${id}`);
          if (spy.failResolve) throw new Error(`MODULE_NOT_FOUND (test stub): ${id}`);
          return real.resolve(id, opts);
        },
        { paths: (request: string) => real.resolve.paths(request) },
      );
      const wrapped: NodeRequire = Object.assign(
        (id: string) => {
          spy.requireCalls.push(id);
          if (spy.failRequire) throw new Error(`MODULE_NOT_FOUND (test stub): ${id}`);
          return real(id);
        },
        {
          resolve,
          cache: real.cache,
          extensions: real.extensions,
          main: real.main,
        },
      );
      return wrapped;
    },
  };
});

const tmpDirs: string[] = [];
let prevEnv: string | undefined;
beforeEach(() => {
  prevEnv = process.env[ENV];
  delete process.env[ENV];
  // 桩开关必须逐用例复位（它们是跨用例共享的）：漏一个，后面「该成功的」用例会
  // 拿着上一个用例的 failRequire/failResolve 莫名其妙地炸。
  spy.failResolve = false;
  spy.failRequire = false;
  spy.requireCalls.length = 0;
  vi.resetModules();
});
afterEach(() => {
  vi.doUnmock('node:zlib');
  vi.doUnmock('../dsh/resolveDsh');
  vi.resetModules();
  if (prevEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = prevEnv;
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * 载入一份**全新**的 `zstdFrames` 实例（模块级探测缓存是 per-instance 的）。
 *
 *   · `native`   —— `node:zlib` 带不带内置 zstd（false 时用桩替身：**显式**给出两个
 *                   `undefined` 键，vitest 的 mock 代理对「工厂里没定义的键」会直接抛错）；
 *   · `thirdParty` —— 第三方 `zstd-codec` 是否可解析；
 *   · `force`    —— 写进 {@link ENV} 的值（`undefined` = 不设，走自动探测）。
 */
async function loadFresh(opts: { native: boolean; thirdParty: boolean; force?: string }) {
  vi.resetModules();
  spy.requireCalls.length = 0;
  spy.createRequireCalls = 0;
  spy.failResolve = !opts.thirdParty;
  spy.failRequire = false;
  if (opts.native) vi.doUnmock('node:zlib');
  else vi.doMock('node:zlib', () => ({ zstdCompressSync: undefined, zstdDecompressSync: undefined }));
  if (opts.force === undefined) delete process.env[ENV];
  else process.env[ENV] = opts.force;
  return import('./zstdFrames');
}

/** 直接取第三方的两个实例（**只在本文件里用**：证伪「Simple 也行」与做互操作对照）。 */
async function thirdParty(): Promise<{
  simple: { compress(d: Uint8Array): Uint8Array; decompress(d: Uint8Array): Uint8Array | null };
  streaming: { compress(d: Uint8Array): Uint8Array; decompress(d: Uint8Array): Uint8Array | null };
}> {
  type Face = {
    Simple: new () => { compress(d: Uint8Array): Uint8Array; decompress(d: Uint8Array): Uint8Array | null };
    Streaming: new () => { compress(d: Uint8Array): Uint8Array; decompress(d: Uint8Array): Uint8Array | null };
  };
  const { ZstdCodec } = createRequire(import.meta.url)('zstd-codec') as {
    ZstdCodec: { run(init: (zstd: Face) => void): void };
  };
  const zstd = await new Promise<Face>((resolve) => ZstdCodec.run(resolve));
  return { simple: new zstd.Simple(), streaming: new zstd.Streaming() };
}

/**
 * 一段**引擎自己产出的真实帧**（只读抽取，未做任何改写）：
 *   · 来源：`~/.dsh/sessions/--D-ai-agent-cyberslots--/f83660c8-4fd6-46ae-b0b9-16b86b629e76/session.v3.jsonl.zstd`
 *     （本机真实会话，1,898,168 B / 1,424 帧），取其**第 10 帧**（0 基下标 9，92 B）；
 *   · dsh 版本：`0.1.6-alpha.1`（`apps/cli/package.json`）；
 *   · 该会话 **1,424/1,424 帧** 的 `Simple.decompress` 全返回 null，而 `Streaming` 全解
 *     —— 本 fixture 就是这条事实的一个可复现切片。
 */
const REAL_ENGINE_FRAME_B64 =
  'KLUv/QRYeQIAeyJ0eXBlIjoic3RlcC9zdGFydCIsInNlcSI6MjEsInRpbWUiOjE3ODk0MzcxNjYwMDksImRhdGEiOnsidHVybiI6MSwic3RlcCI6Mn19CkqaTJg=';
const REAL_ENGINE_FRAME_TEXT = '{"type":"step/start","seq":21,"time":1789437166009,"data":{"turn":1,"step":2}}\n';

// ─────────────────────────────── 探测 ───────────────────────────────

describe('zstdBackend：探测（原生优先、依赖兜底）与**惰性加载**', () => {
  it('★ 原生可用 → "native"，且第三方**一行都没被加载**（连 createRequire 都不建）', async () => {
    const zf = await loadFresh({ native: true, thirdParty: true });
    expect(zf.zstdBackend()).toBe('native');
    // 真压真解一趟（证明这条档位真能用，不是只报了个名字）。
    const text = '{"type":"user/message","seq":0}\n';
    const packed = zf.zstdCompressFrame(Buffer.from(text, 'utf8'));
    expect(packed.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))).toBe(true);
    expect(zf.zstdDecompressFrame(packed).toString('utf8')).toBe(text);
    // **本次改造的核心断言**：第三方没被 require、连 require 函数都没建。
    expect(spy.requireCalls).toEqual([]);
    expect(spy.createRequireCalls).toBe(0);
    expect(zf.zstdBackendNote()).toContain('原生');
    await expect(zf.ensureZstdReady()).resolves.toBeUndefined();
    expect(spy.createRequireCalls).toBe(0);
  });

  it('★ 无原生 + 第三方可解析 → "wasm"；探测阶段只 resolve，**不加载** wasm', async () => {
    const zf = await loadFresh({ native: false, thirdParty: true });
    expect(zf.zstdBackend()).toBe('wasm');
    // 探测用 resolve（只走解析），**没有** require —— 728KB wasm 不在探测期装载。
    expect(spy.requireCalls).toEqual(['resolve:zstd-codec']);
    // 装载之后同步 API 才可用。
    await zf.ensureZstdReady();
    expect(spy.requireCalls).toContain('zstd-codec');
    const text = '{"type":"turn/end"}\n';
    const packed = zf.zstdCompressFrame(Buffer.from(text, 'utf8'));
    expect(zf.zstdDecompressFrame(packed).toString('utf8')).toBe(text);
    expect(zf.zstdBackendNote()).toContain('zstd-codec');
  });

  it('★ 两者皆无 → "none"', async () => {
    const zf = await loadFresh({ native: false, thirdParty: false });
    expect(zf.zstdBackend()).toBe('none');
    expect(zf.zstdBackendNote()).toContain('无');
  });

  it('★ 强制档：native 强制时第三方一行不动；wasm 强制时**即使原生可用**也走 wasm', async () => {
    const nat = await loadFresh({ native: true, thirdParty: true, force: 'native' });
    expect(nat.zstdBackend()).toBe('native');
    expect(spy.requireCalls).toEqual([]);

    const wasm = await loadFresh({ native: true, thirdParty: true, force: 'wasm' });
    expect(wasm.zstdBackend()).toBe('wasm');
    expect(wasm.zstdBackendNote()).toContain(`${ENV}=wasm`);
    await wasm.ensureZstdReady();
    // 反证它**真的**走了 wasm 分支（不是嘴上说说）：第三方模块**确实被 require 了**
    // —— 原生档下这条路一次都不会发生（见上面那条断言）。
    //（注意不能拿「产物字节与原生不同」当判据：同一份输入下两边的默认档位与帧头写法
    //  可能一致，实测 200 字节可压负载逐字节相同。）
    expect(spy.requireCalls).toContain('zstd-codec');
    const text = 'x'.repeat(200);
    const forced = wasm.zstdCompressFrame(Buffer.from(text, 'utf8'));
    const native = await loadFresh({ native: true, thirdParty: true, force: 'native' });
    expect(native.zstdDecompressFrame(forced).toString('utf8')).toBe(text);
  });

  it('★ 强制档落空 = "none"（**绝不**静默换到另一个后端）', async () => {
    const zf = await loadFresh({ native: false, thirdParty: true, force: 'native' });
    expect(zf.zstdBackend()).toBe('none');
    await expect(zf.ensureZstdReady()).rejects.toThrow(/强制 zstd 后端 "native" 不可用/);
  });

  it('★ 环境变量值非法 → "none" + 可读错（不猜后端、不静默忽略）', async () => {
    const zf = await loadFresh({ native: true, thirdParty: true, force: 'gzip' });
    expect(zf.zstdBackend()).toBe('none');
    await expect(zf.ensureZstdReady()).rejects.toThrow(new RegExp(`${ENV} 只能是 native\\|wasm.*"gzip"`));
  });

  it('★ 第三方可解析但装载失败 → 取用时抛「装载失败」原文（不静默吞成空帧）', async () => {
    const zf = await loadFresh({ native: false, thirdParty: true, force: 'wasm' });
    expect(zf.zstdBackend()).toBe('wasm');
    spy.failRequire = true;
    // 装载失败**不 reject**（导入期/就绪信号的未处理拒绝会拖垮主进程启动）……
    await expect(zf.ensureZstdReady()).resolves.toBeUndefined();
    // ……而是取用时抛可读错（调用方据此回落文本种子并记账）。
    expect(() => zf.zstdCompressFrame(Buffer.from('x'))).toThrow(/zstd-codec（wasm 兜底后端）装载失败/);
    expect(() => zf.zstdDecompressFrame(Buffer.from('x'))).toThrow(/zstd-codec（wasm 兜底后端）装载失败/);
  });
});

// ─────────────────────────── 两后端互操作 ───────────────────────────

describe('互操作：同一份字节 A 后端压、B 后端解', () => {
  it('★ 前置条件：本测试进程的 node 必须带内置 zstd（否则原生档用例是假绿）', () => {
    expect(
      typeof zstdCompressSyncFn,
      `原生档用例要求内置 zstd（Node ≥ 22.15），当前 ${process.version} —— 换 node 重跑，别把跳过当通过`,
    ).toBe('function');
    expect(typeof zstdDecompressSyncFn).toBe('function');
  });

  it('★ 原生压 → 第三方 Streaming 解（两个方向各走一遍真实现）', async () => {
    const { streaming } = await thirdParty();
    const text = `{"type":"assistant/message","seq":3,"text":"${'内容'.repeat(50)}"}\n`;
    const nativeBytes = nativeCompress(Buffer.from(text, 'utf8'));
    expect(Buffer.from(streaming.decompress(nativeBytes)!).toString('utf8')).toBe(text);
  });

  it('★ 第三方压 → 经 zstdFrames 的**原生**档解；再经原生档压 → 第三方解（往返闭环）', async () => {
    const { simple, streaming } = await thirdParty();
    const text = `{"type":"tool/result","seq":9,"text":"${'输出'.repeat(80)}"}\n`;
    const wasmBytes = Buffer.from(simple.compress(Buffer.from(text, 'utf8')));
    const native = await loadFresh({ native: true, thirdParty: true });
    expect(native.zstdDecompressFrame(wasmBytes).toString('utf8')).toBe(text);
    // 反向：我们的原生档产出的帧，第三方 `Streaming` 解得开。
    const fromUs = native.zstdCompressFrame(Buffer.from(text, 'utf8'));
    expect(Buffer.from(streaming.decompress(fromUs)!).toString('utf8')).toBe(text);
    // 直接交给原生 zlib 也解得开 —— 证明产物是**合法 zstd 帧**，不依赖我们这层代码。
    expect(nativeDecompress(fromUs).toString('utf8')).toBe(text);
  });

  it('★ 经 zstdFrames 的 **wasm** 档压 → 原生档解（跨后端的往返，双方都是我们的实现）', async () => {
    const wasm = await loadFresh({ native: false, thirdParty: true, force: 'wasm' });
    await wasm.ensureZstdReady();
    const text = `{"type":"user/message","seq":1,"text":"${'暗号'.repeat(20)}"}\n`;
    const packed = wasm.zstdCompressFrame(Buffer.from(text, 'utf8'));
    const native = await loadFresh({ native: true, thirdParty: true });
    expect(native.zstdDecompressFrame(packed).toString('utf8')).toBe(text);
    expect(nativeDecompress(packed).toString('utf8')).toBe(text);
  });

  it('★ 真实引擎帧（无 contentSize + 带 checksum）**两后端都解得出原文**；`Simple` 解不了', async () => {
    const frame = Buffer.from(REAL_ENGINE_FRAME_B64, 'base64');
    // 帧头自检：descriptor bit5(singleSegment)=0、bit6-7(contentSizeFlag)=0 → 未嵌内容长度；
    // bit2 = checksum 置位（引擎写侧就是流式 + checksum，见 zstdFrames 的 zstdDecompressFrame 注释）。
    const descriptor = frame.readUInt8(4);
    expect(descriptor & 0x20).toBe(0);
    expect(descriptor >>> 6).toBe(0);
    expect((descriptor & 0x04) !== 0).toBe(true);

    const { simple } = await thirdParty();
    // 承重反证：第三方 `Simple` 在这类帧上直接返回 null（它用 getFrameContentSize 开道）
    // —— 这就是第三方侧**必须**用 `Streaming.decompress` 的理由，也是本 fixture 的出处。
    expect(simple.decompress(frame)).toBeNull();

    const native = await loadFresh({ native: true, thirdParty: true });
    expect(native.zstdDecompressFrame(frame).toString('utf8')).toBe(REAL_ENGINE_FRAME_TEXT);
    // 调用点契约（dshCodec 侧）：`decodeDshFrame` / `splitDshFrames` 对这类帧照解照切
    // —— 「无 contentSize 的引擎帧我们解得开」这条保证在**调用点**上同样成立。
    const dsh = await import('./dshCodec');
    expect(dsh.decodeDshFrame(frame)).toBe(REAL_ENGINE_FRAME_TEXT);
    expect(dsh.splitDshFrames(frame)).toHaveLength(1);

    const wasm = await loadFresh({ native: false, thirdParty: true, force: 'wasm' });
    await wasm.ensureZstdReady();
    expect(wasm.zstdDecompressFrame(frame).toString('utf8')).toBe(REAL_ENGINE_FRAME_TEXT);
  });

  it('★ 流式压缩的帧（同一性质的第二切片，测试时现生成）：两后端都解，Simple 返回 null', async () => {
    const { simple, streaming } = await thirdParty();
    const text = '{"type":"turn/end","seq":7,"time":1,"data":{"turn":1,"reason":{"kind":"completed"}}}\n';
    const frame = Buffer.from(streaming.compress(Buffer.from(text, 'utf8')));
    expect(simple.decompress(frame)).toBeNull();

    const native = await loadFresh({ native: true, thirdParty: true });
    expect(native.zstdDecompressFrame(frame).toString('utf8')).toBe(text);
    const wasm = await loadFresh({ native: false, thirdParty: true, force: 'wasm' });
    await wasm.ensureZstdReady();
    expect(wasm.zstdDecompressFrame(frame).toString('utf8')).toBe(text);
  });

  it('★ 原生档压出的整份会话日志，仍被 dsh 自己的**结构化切帧**逐帧扫全、逐帧解回原文', async () => {
    const zf = await loadFresh({ native: true, thirdParty: true });
    expect(zf.zstdBackend()).toBe('native');
    const dsh = await import('./dshCodec'); // 同一模块代际 → 用的是同一个 zstdFrames 实例
    const home = mkdtempSync(join(tmpdir(), 'zstd-frames-'));
    tmpDirs.push(home);
    const cwd = 'D:\\ai-agent\\cyberslots';
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '记住暗号 芒果-42', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: '收到', streaming: false, createdAt: 2 },
    ];
    // 注入 dshHome **必须同时**把进程 env `DSH_HOME` 指到同一处：codec 的
    // `assertDshHomeConsistent` 以 env 为「引擎那一边会读哪」的真值，不一致会拒绝
    // 走原生档（实体与会话分家 = 砖化，见 dshCodec 的闸门注释）。
    const prevDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    const { frames, stats } = dsh.encodeDshSessionLog(messages, {
      sessionId: randomUUID(),
      cwd,
      model: 'deepseek-official/deepseek-flash',
      now: 1_700_000_000_000,
      dshHome: home,
    });
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    const packed = Buffer.from(frames, 'base64');
    const scan = dsh.scanDshFrames(packed);
    expect(scan.tornStart).toBeUndefined();
    expect(scan.frames).toHaveLength(stats.extra?.frames as number);
    expect(scan.frames.reduce((n, f) => n + f.length, 0)).toBe(packed.length);
    const lines = dsh.decodeDshFrames(packed);
    expect(JSON.parse(lines[0]!).type).toBe('session');
    expect(lines.join('')).toContain('芒果-42');
  });
});

// ─────────────────────── 兜底：没有可用后端 ───────────────────────

describe('兜底：zstdBackend() === "none" 时不放行（可用性闸门）', () => {
  it('★ ensureZstdReady 抛可读错；dshNativeCodec.available() 为 false（对照：原生时为 true）', async () => {
    // 版本闸门做成**恒真**：否则 available() 的 false 会被「本机没探测到 dsh」掩盖，
    // 这条断言就成了假绿（它要证的正是「zstd 后端这一项自己能把闸门关掉」）。
    // 注意：本程序的原生交接有**两道**版本闸门（协议 + 存储格式），且 `capability.note`
    // 会经 `dshNativeHandoverRefusal` / `peekDshVersion` 读它们 —— 替身必须把这几个
    // 出口一并给出，否则 getter 一被求值就抛「no export defined on the mock」。
    vi.doMock('../dsh/resolveDsh', () => ({
      dshNativeHandoverAvailable: () => true,
      dshNativeHandoverRefusal: () => undefined,
      peekDshVersion: () => '0.1.7-rc.1',
      MIN_DSH_VERSION_FOR_NATIVE_HANDOVER: '0.1.5-alpha.1',
      dshHome: () => join(tmpdir(), 'no-such-dsh-home'),
    }));

    const none = await loadFresh({ native: false, thirdParty: false });
    expect(none.zstdBackend()).toBe('none');
    await expect(none.ensureZstdReady()).rejects.toThrow(/没有可用的 zstd 后端/);
    expect(() => none.zstdCompressFrame(Buffer.from('x'))).toThrow(/没有可用的 zstd 后端/);
    const codecNone = await import('./dshCodec');
    expect(codecNone.dshNativeCodec.available!()).toBe(false);
    // 闸门关掉时调用方只能看到 capability.note（log.warn 带它）—— 原因必须在里面，
    // 否则「为什么没走原生档」在日志里查无实据（encode 根本不会被执行）。
    expect(codecNone.dshNativeCodec.capability.note).toContain('zstd 后端=无');

    // 对照：同一条恒真的版本闸门，只把 zstd 后端换成原生 → 闸门放行。
    const native = await loadFresh({ native: true, thirdParty: false });
    expect(native.zstdBackend()).toBe('native');
    const codecNative = await import('./dshCodec');
    expect(codecNative.dshNativeCodec.available!()).toBe(true);
  });
});
