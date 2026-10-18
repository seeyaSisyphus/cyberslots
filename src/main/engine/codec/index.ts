/**
 * codec/index — 原生格式 codec 的**注册表**（`codecFor` 是唯一查询点）。
 *
 * 调用方（SessionManager.nativeHandover / injectPendingNativeHandover）只认
 * `NativeCodec` 接口，不认任何具体引擎：**注册表里没有的引擎 = 没有原生交接能力**，
 * 一律回落文本种子（行为完全不变）。刻意**不为** kimi/antigravity 写「占位
 * codec」—— 占位会让能力矩阵看起来已经覆盖，掩盖真实缺口（opencode 已是**真**
 * 协议级实现，不再是「占位」候选）。
 *
 * 注意：`codecFor` 只做**注册表查询**，不看可用性闸门（`codec.available()`）——
 * 闸门关掉时要留痕（compatAudit 的 rejected-method），那是调用方的职责（它才
 * 持有记账与日志设施）。
 */

import type { EngineId } from '@shared/types';

import { claudeNativeCodec } from './claudeCodec';
import { codexNativeCodec } from './codexCodec';
import { dshNativeCodec } from './dshCodec';
import { ompNativeCodec } from './ompCodec';
import { opencodeNativeCodec } from './opencodeCodec';
import type { NativeCodec } from './types';

export * from './types';

/** 已有原生格式 codec 的引擎。**只登记探针实证过的**（未实证的引擎登记进来
 *  等于让用户的历史在没有证据的情况下走一条新链路）。
 *
 *  两条实现路线都已在册：
 *   · **文件级**（claude / codex / omp / **omp-rpc** / dsh）：有 encode + materialize，fork 时就能合成产物；
 *   · **协议级**（opencode）：**只有 inject**。v2 走
 *     `POST /api/experimental/session/import`（交一份 `{info,messages}` 让服务端**建**会话，
 *     会话 id 由客户端给）；注入时机与 v1 相同 —— 适配器建好会话后灌
 *     （fork 时只落 `nativeHandoverPending` 标记 + 一份区间正确的预置回执）。
 *     格式面由 `.dev/ocv2-probe/probe-import.mjs` 探针实证（模型能复述导入的暗号）。
 *
 *  dsh 的格式面由 `.dev/probe-dsh-synth.mjs` 探针实证，并用真实 `~/.dsh/sessions/**`
 *  的只读采样复核（slug 规则与工具事件形状），另有一道可用性闸门
 *  （协议版本 ≥0.1.3-alpha.1 + dsh 可定位性，见 `dshCodec` 的 `available`）。
 *
 *  图片能力（`capability.images`）**逐引擎各自实证**，不互相推导（各引擎的图片载体
 *  形状毫无共性）：
 *   · claude / codex —— 真实 store 样本（base64 块）；
 *   · omp —— `.dev/probe-omp-image.mjs` 六臂 PASS（blob 实体 + 三键块）；
 *   · dsh —— `.dev/_img-accept-dsh.mjs`（内容寻址附件实体 + user/message 引用块）；
 *   · opencode —— v2 的 `Prompt.FileAttachment`（`data` base64 + `mime` + `source`）。
 *  声明 true 的引擎在回执/分割线上报**真张数**，没能内联的那部分照实计 `imagesSkipped`。
 */
/** omp-rpc 的 codec：**与 omp 同一实现**（同一二进制、同一会话文件格式 —— 只是
 *  另一条协议壳），仅把身份字段改成 `'omp-rpc'`（该字段被 compatAudit / 日志当
 *  归属名用，沿用 `'omp'` 会把 omp-rpc 的交接事件记到 omp 账上，属静默错误归属）。
 *  浅拷贝共享全部行为，不复制实现（红线 11）。 */
const ompRpcNativeCodec: NativeCodec = { ...ompNativeCodec, engine: 'omp-rpc' };

const REGISTRY: Partial<Record<EngineId, NativeCodec>> = {
  claude: claudeNativeCodec,
  codex: codexNativeCodec,
  dsh: dshNativeCodec,
  omp: ompNativeCodec,
  'omp-rpc': ompRpcNativeCodec,
  opencode: opencodeNativeCodec,
};

/** 该引擎的原生交接 codec；`undefined` = 不支持（调用方回落文本种子）。 */
export function codecFor(engine: EngineId): NativeCodec | undefined {
  return REGISTRY[engine];
}
