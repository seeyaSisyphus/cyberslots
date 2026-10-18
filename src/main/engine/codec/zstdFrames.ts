/**
 * zstdFrames — zstd 帧压/解的**唯一后端接缝**（原生优先、依赖兜底）。
 *
 * 消费方（2026-10-16）：dsh 会话日志物理层（一串独立帧，格式事实见 `dshCodec` 文件头）；
 * codex 冷 rollout 读侧（`.jsonl.zst` 单帧，见 `engine/codex/CodexAdapter.ts`）。
 *
 * 为什么单独抽一层：dsh 的物理层是一串独立 zstd 帧（格式事实见 `dshCodec` 文件头），
 * 压缩/解压落在两个**同步**调用点上（`encode` / `materialize` 路径），而可用后端随
 * 运行时而变：
 *   · **原生**：Node ≥ 22.15 / 24 的 `node:zlib` 带 `zstdCompressSync` /
 *     `zstdDecompressSync` —— 内置，零第三方装载成本；
 *   · **兜底**：`zstd-codec` 0.1.5（wasm 以 base64 内嵌在单个 JS 文件里，打包成 asar
 *     后不存在「独立 `.wasm` 按路径加载不到」这类问题）；
 *   · **`none`**：两者都没有 —— 既产不出也校验不了帧 → 闸门不放行（`dshCodec` 的
 *     `available()` 据此回落文本种子，**不静默**）。
 *
 * ⚠ **今日生产运行时的实测事实（2026-10-02 Electron 44 升级后已翻面）**：
 *   · Electron 33（Node 20.18）**没有**内置 zstd → 打包后主进程走 **wasm 兜底**；
 *   · Electron 44（Node 24.21）**有**内置 zstd → 生产**实际走原生档**，一行都不再
 *     require 第三方。已在真机 Electron 44 运行时实测 `zstdBackend() === 'native'`
 *     （note = 「原生 node:zlib（Node 24.21.0 内置 …，零第三方装载）」），
 *     `CYBERSLOTS_ZSTD_BACKEND=wasm` 强制档亦实测往返一致（两条路都验过）。
 *     即：原生档从「预留」变成了「现役」，wasm 降为纯兜底。
 *
 * 探测**绝不加载 wasm**：原生可用时连 `createRequire` 都不建（`require.resolve` 只判
 * 可解析性、不执行模块；而它在原生档下根本不会被调到）。这条性质由
 * `zstdFrames.test.ts` 用 createRequire 计数逐条证明 —— 它正是本次改造的收益所在。
 */

import { createRequire } from 'node:module';
import * as zlib from 'node:zlib';

/** 可用的 zstd 后端。`none` = 两个都没有（无法产出/校验帧）。 */
export type ZstdBackend = 'native' | 'wasm' | 'none';

/** **强制后端**的环境变量（真机验收与排障用，不是生产默认路径 —— 生产恒走
 *  「原生优先、依赖兜底」的自动探测）。只认 `native` / `wasm`；给了别的值
 *  **拒绝猜**（视为无可用后端 → 闸门不放行 → 回落文本种子），见 `unavailableError()`。 */
export const ZSTD_BACKEND_ENV = 'CYBERSLOTS_ZSTD_BACKEND';

/**
 * `node:zlib` 的 zstd 面。@types/node 升级到 24 后**已自带**这两个方法的类型
 * （zlib.d.ts: zstdCompressSync/zstdDecompressSync → NonSharedBuffer），故这里不再
 * 需要手写声明；保留一个最小结构类型只是为了在 `typeof` 收窄处有个具名类型可读。
 */
interface NodeZstdHost {
  zstdCompressSync(data: Uint8Array): Uint8Array;
  zstdDecompressSync(data: Uint8Array): Uint8Array;
}

/**
 * 运行时可视图。**必须**走命名空间（或 default）导入再取属性，**不能**写成
 * `import { zstdCompressSync } from 'node:zlib'`：本模块的探测语义是「运行时有什么
 * 用什么」，具名导入把可用性判定提前到 import 阶段——在缺该导出的运行时上会直接
 * 抛 SyntaxError（模块都加载不了，谈不上回落 wasm）。这条约束与 @types/node 版本
 * 无关（类型有了不代表运行时有），故保留。
 */
const nativeZstd = zlib as unknown as Partial<NodeZstdHost>;

/** zstd-codec 的最小面（该包不发类型，且它**不在通用层** → 就地声明真正用到的两个方法）。 */
interface ZstdSimple {
  compress(data: Uint8Array, level?: number): Uint8Array;
}
/** 流式解压：**唯一能解 dsh 自己写的帧**的第三方入口（见 {@link zstdDecompressFrame}）。 */
interface ZstdStreaming {
  decompress(data: Uint8Array, sizeHint?: number): Uint8Array | null;
}
interface ZstdModule {
  ZstdCodec: {
    run(init: (zstd: { Simple: new () => ZstdSimple; Streaming: new () => ZstdStreaming }) => void): void;
  };
}

// ─────────────────────────────── 探测 ───────────────────────────────

/** 一次探测的全部结论（进程级缓存一次；探测本身**不加载任何东西**）。 */
interface ZstdProbe {
  backend: ZstdBackend;
  /** 生效的强制档（来自 {@link ZSTD_BACKEND_ENV}）。 */
  forced?: 'native' | 'wasm';
  /** 环境变量给了不认识的值（原样记下，供错误信息点名）。 */
  invalid?: string;
}

let probeCache: ZstdProbe | undefined;
let wasmResolvableCache: boolean | undefined;

/** 本运行时是否带内置 zstd（`node:zlib` 两个方法都在且是函数）。 */
function nativeAvailable(): boolean {
  return typeof nativeZstd.zstdCompressSync === 'function' && typeof nativeZstd.zstdDecompressSync === 'function';
}

/** 惰性 require：**只有真要碰第三方时才建它**（原生档下 `createRequire` 一次都不被调用）。 */
function zstdRequire(): NodeRequire {
  return createRequire(import.meta.url);
}

/**
 * 第三方模块是否**可解析**。用 `require.resolve` 而不是 `require`：前者只走解析、
 * **不执行**模块（`zstd-codec` 一执行就要解 base64 并初始化 728KB wasm，正是这里要
 * 避免付的成本）。代价是「能解析但装载会失败」要等到 `ensureZstdReady()` 才暴露 ——
 * 那正是它该暴露的地方（取用时抛可读错，调用方回落文本种子并记账）。
 */
function wasmAvailable(): boolean {
  if (wasmResolvableCache === undefined) {
    try {
      zstdRequire().resolve('zstd-codec');
      wasmResolvableCache = true;
    } catch {
      wasmResolvableCache = false;
    }
  }
  return wasmResolvableCache;
}

function detectProbe(): ZstdProbe {
  const raw = (process.env[ZSTD_BACKEND_ENV] ?? '').trim().toLowerCase();
  const forced = raw === 'native' || raw === 'wasm' ? raw : undefined;
  const invalid = raw && !forced ? raw : undefined;
  // 强制档只认**确实可用**的那一个：强制的后端不可用 = `none`，**绝不回落**到另一个
  //（验收要证明的正是「这条后端真的能跑」；静默换档 = 把验收变成假的）。非法值同理
  // —— 那是我方指令写错，猜一个后端继续跑只会掩盖它。
  if (forced === 'native') return { backend: nativeAvailable() ? 'native' : 'none', forced, invalid };
  if (forced === 'wasm') return { backend: wasmAvailable() ? 'wasm' : 'none', forced, invalid };
  if (invalid) return { backend: 'none', forced, invalid };
  const backend: ZstdBackend = nativeAvailable() ? 'native' : wasmAvailable() ? 'wasm' : 'none';
  return { backend, forced, invalid };
}

function probe(): ZstdProbe {
  probeCache ??= detectProbe();
  return probeCache;
}

/** 探测可用后端（结果进程级缓存；**不加载 wasm**）。 */
export function zstdBackend(): ZstdBackend {
  return probe().backend;
}

/**
 * 一句话说明本次实际走的是哪个后端（进交接回执/日志，见 `dshCodec` 的 `stats.extra`）。
 *
 * **理由必须与实情一致**：强制档下的 wasm 不是「本运行时没有内置 zstd」推出来的，故
 * 那种情形只说「被强制」，不复述自动探测的理由（否则 Node 24 上强制 wasm 会打出
 * 「本运行时无内置 zstd」这种假话 —— 排障时最误导的正是这种「看着合理」的错话）。
 */
export function zstdBackendNote(): string {
  const p = probe();
  if (p.invalid !== undefined) {
    return `zstd 后端=无（${ZSTD_BACKEND_ENV}="${p.invalid}" 不是 native|wasm → 拒绝猜后端，视为不可用）`;
  }
  switch (p.backend) {
    case 'native':
      return `zstd 后端=原生 node:zlib（Node ${process.versions.node} 内置 zstdCompressSync/zstdDecompressSync，零第三方装载）${p.forced ? `（由 ${ZSTD_BACKEND_ENV}=native 强制）` : ''}`;
    case 'wasm':
      return p.forced
        ? `zstd 后端=第三方 zstd-codec(wasm)（由 ${ZSTD_BACKEND_ENV}=wasm 强制）`
        : `zstd 后端=第三方 zstd-codec(wasm)（本运行时 Node ${process.versions.node} 无内置 zstd → 走随包发布的依赖：wasm base64 内嵌在 JS 里，asar 无独立 .wasm 路径问题）`;
    case 'none':
      return p.forced
        ? `zstd 后端=无（强制 ${ZSTD_BACKEND_ENV}=${p.forced} 但本运行时不可用 → 产不出也校验不了 zstd 帧，闸门不放行）`
        : `zstd 后端=无（原生与第三方都不可用 → 产不出也校验不了 zstd 帧，闸门不放行）`;
  }
}

// ─────────────────────────────── wasm 惰性装载 ───────────────────────────────

let wasmSimple: ZstdSimple | undefined;
let wasmStreaming: ZstdStreaming | undefined;
let wasmInitError: unknown;
let wasmReady: Promise<void> | undefined;

/**
 * 保证后端可用（**幂等、缓存 promise**）：
 *   · 原生档 → 立即完成（一行第三方都不碰）；
 *   · wasm 档 → 做一次 `ZstdCodec.run()`（emscripten 的异步初始化，回调里建实例）；
 *   · 无可用后端 → **reject** 可读错误（调用方回落文本种子并记账，不静默）。
 *
 * 生产不 await 它（`encode`/`materialize` 是同步契约）—— `dshCodec` 在模块导入期
 * 起一次装载、等到用时同步取。故 **wasm 档的装载时机与改造前一致**（模块导入后不久，
 * 不是首次 encode）：这是刻意的 —— 728KB 的冷启动留在进程启动期，而不是挪到用户
 * 按「切引擎」的那一刻。**原生档则整条路径都是零成本**（本次改造的收益所在）。
 */
export function ensureZstdReady(): Promise<void> {
  const backend = zstdBackend();
  if (backend === 'native') return Promise.resolve();
  if (backend === 'none') return Promise.reject(unavailableError());
  wasmReady ??= loadWasm();
  return wasmReady;
}

/**
 * 装载第三方 wasm（**失败不外抛**：模块导入期抛错会拖垮整个主进程启动）。失败记在
 * `wasmInitError` 里，由取用时的 {@link wasmUnavailableError} 抛出 → 调用方回落文本
 * 种子 + 记账（与「闸门不放行」同一条披露路径）。
 *
 * 回调里再套一层 try：`new Simple()/Streaming()` 若抛，promise 必须 resolve（否则
 * 等待方**永久挂起** —— 挂起比抛错难排查得多）。
 */
function loadWasm(): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const { ZstdCodec } = zstdRequire()('zstd-codec') as ZstdModule;
      ZstdCodec.run((zstd) => {
        try {
          wasmSimple = new zstd.Simple();
          wasmStreaming = new zstd.Streaming();
        } catch (err) {
          wasmInitError = err;
        }
        resolve();
      });
    } catch (err) {
      wasmInitError = err;
      resolve();
    }
  });
}

/** 后端层面不可用的可读错误（无可用后端 / 强制档落空 / 环境变量值非法）。 */
function unavailableError(): Error {
  const p = probe();
  if (p.invalid !== undefined) {
    return new Error(
      `${ZSTD_BACKEND_ENV} 只能是 native|wasm（收到 "${p.invalid}"）：不猜后端，本次交接回落文本种子`,
    );
  }
  if (p.forced) {
    const why =
      p.forced === 'native'
        ? `node:zlib 没有 zstdCompressSync/zstdDecompressSync（Node ${process.versions.node}）`
        : 'zstd-codec 无法解析（依赖缺失或未随包发布）';
    return new Error(`强制 zstd 后端 "${p.forced}" 不可用（${why}）：本次交接回落文本种子`);
  }
  return new Error(
    `没有可用的 zstd 后端：Node ${process.versions.node} 无内置 zstd，第三方 zstd-codec 也不可解析（依赖缺失或未随包发布）`,
  );
}

/** 取第三方实例；未就绪或装载失败一律抛可读错（调用方回落文本种子）。 */
function wasmUnavailableError(): Error {
  return new Error(
    wasmInitError
      ? `zstd-codec（wasm 兜底后端）装载失败: ${wasmInitError instanceof Error ? wasmInitError.message : String(wasmInitError)}`
      : 'zstd-codec（wasm 兜底后端）尚未完成初始化（wasm 异步装载未就绪）',
  );
}

// ─────────────────────────────── 同步压/解 ───────────────────────────────

/**
 * 压一帧 zstd（**独立可解**）。
 *
 * 两个后端的产物**不保证逐字节相同**（默认档位与帧头写法由各自实现决定；实测同一份
 * 输入也可能恰好相同，见 `zstdFrames.test.ts` 的互操作用例）—— 但都是合法 zstd 帧，
 * dsh 读侧按帧结构扫（`scanZstdFrames`）逐帧解，故**可以互换**。这点很重要：产物字节
 * 不是可断言的契约，「能被两边解开」才是 —— 排障时别拿字节比对当判据。
 * 两端都**不带 checksum 位**：探针实证 dsh 读侧接受（它从帧描述符读 checksum 位，
 * 未置位即不校验）。
 */
export function zstdCompressFrame(buf: Uint8Array): Buffer {
  const backend = zstdBackend();
  if (backend === 'none') throw unavailableError();
  if (backend === 'native') {
    const fn = nativeZstd.zstdCompressSync;
    // 探测说原生可用、取用时却没有：运行时不可能是动态变过的，故这只会是打包/装载
    // 出了岔子 —— 如实抛（调用方回落文本种子），不静默换后端。
    if (typeof fn !== 'function') throw unavailableError();
    return Buffer.from(fn(buf));
  }
  if (!wasmSimple) throw wasmUnavailableError();
  return Buffer.from(wasmSimple.compress(buf));
}

/**
 * 解一帧 zstd。**必须能吃「帧头未嵌内容长度」的流式帧** —— dsh 自己的写侧就是
 * 流式压缩（不嵌内容长度、带 checksum），而 resume 时我们要读回它写过的日志。
 *
 * 两条后端在这件事上的差异（实测，不是推断）：
 *   · 原生 `zstdDecompressSync`：可以。它走流式解压、输出缓冲动态增长（实测解出
 *     dsh 真实会话帧，见 `zstdFrames.test.ts` 的 fixture）。
 *   · 第三方**必须用 `Streaming.decompress`，不能用 `Simple.decompress`**：后者的实现
 *     是 `ZSTD_getFrameContentSize` + `ZSTD_decompress`，而 `getFrameContentSize` 对
 *     未嵌内容长度的帧返回 unknown → 它直接 `return null`（源码注释自称
 *     「use streaming-api, to support data without frameContentSize」，实现却没兑现）。
 *     这不是假设：dsh 自己的写侧就是流式压缩（不嵌内容长度、带 checksum），实测一部
 *     真实会话 33 帧里 12 帧 `Simple.decompress` 返回 null，而 `Streaming` 全解。
 *     差异只在**读**侧；写侧仍用 `Simple.compress`（嵌入内容长度，信息更多且引擎接受）。
 */
export function zstdDecompressFrame(buf: Uint8Array): Buffer {
  const backend = zstdBackend();
  if (backend === 'none') throw unavailableError();
  if (backend === 'native') {
    const fn = nativeZstd.zstdDecompressSync;
    if (typeof fn !== 'function') throw unavailableError();
    return Buffer.from(fn(buf));
  }
  if (!wasmStreaming) throw wasmUnavailableError();
  const plain = wasmStreaming.decompress(buf);
  // 解不出（半截帧 / 非法帧）→ 抛错，**绝不**返回空串让上游误以为「这帧就是空的」。
  if (plain === undefined || plain === null) {
    throw new Error('zstd frame decompressed to nothing (incomplete frame?)');
  }
  return Buffer.from(plain);
}
