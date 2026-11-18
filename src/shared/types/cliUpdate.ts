// ------------------------------------------------- 引擎 CLI 版本与升级

import type { EngineId } from '../types';

/** 引擎 CLI 相对「可升级」的状态。
 *  - `current` 已是最新；`ahead` 本机版本高于 registry latest（抢先/预发布通道，
 *    **绝不提示更新** —— 否则点完升级会得到「版本未变」的永久误报）；
 *  - `outdated` 落后且可升级；`not-installed` 未探到版本；
 *  - `delegated` 原生/PATH 安装且自带更新器没有 check-only 能力，或 check 失败/
 *    超时/不可解析 —— 不知道是否有新版，但用户可显式点击委托更新器检查并安装；
 *  - `unmanaged` 装在不归本程序管的位置（pnpm/nvm 等）或无法定位升级目标；
 *  - `unknown` 探测失败 / 离线（latest 拿不到）。
 *
 *  注：本功能**不纳入 dsh**（尚未发布稳定版 + 常以源码树形态运行，见
 *  `engineCliUpdate` 的 ENGINE_CLI_SPECS 注释），故无「源码运行」态。 */
export type EngineCliVersionState =
  | 'current'
  | 'ahead'
  | 'outdated'
  | 'delegated'
  | 'not-installed'
  | 'unmanaged'
  | 'unknown';

/** 安装渠道（决定「升级」是否可点，以及行内徽标文案）。 */
export type EngineCliChannel =
  | 'npm'
  | 'npm-bun'
  /** npm 包，但装在非 npm 全局根（pnpm global / nvm 等）。 */
  | 'npm-external'
  /** 经 PATH 解析到的裸命令名，锚不到具体安装。 */
  | 'path'
  | 'native'
  | 'unknown';

/** 单引擎 CLI 版本信息（设置页「引擎版本」Section 的一行）。 */
export interface EngineCliVersionInfo {
  engine: EngineId;
  /** 本机当前版本（来自 engineConfigs 快照；undefined = 未探到/未安装）。 */
  current?: string;
  /** 最新/目标版本：npm 形态来自 registry，原生/PATH 形态来自引擎自带更新器
   *  （离线/查询失败/更新器无 check 能力为 undefined）。 */
  latest?: string;
  state: EngineCliVersionState;
  channel: EngineCliChannel;
  /** 锚定到的 npm 包名（@scope/name）。 */
  package?: string;
  /** 锚定到的 npm prefix（node_modules 的父目录）—— 升级只动这一处。 */
  anchorRoot?: string;
  /** 触发锚定的那个绝对路径（展示用，让用户看清「升的是哪一份」）。 */
  anchorEntry?: string;
  /** 不可升级时的原因（i18n 文案，主进程已按当前语言生成）。 */
  reason?: string;
  /** 升级执行方式：npm 全局安装 / 引擎自带更新器（原生/PATH 安装）。 */
  updateMethod?: 'npm' | 'self';
  /** 将执行的升级命令（仅展示；执行时主进程重新解析）。 */
  updateCommand?: string;
  /** 该形态支持「可续传直连下载」（原生单 exe + 目标版本已知 + 官方 release
   *  提供 size/digest）。仅用于 UI 提示；真正走哪条通道由主进程按实测速度决定。 */
  resumable?: boolean;
  /** 目标版本是否在认证清单内（`@shared/engineCertification`）。
   *  undefined = 该引擎尚未建立认证体系，不展示认证标记。 */
  certified?: boolean;
}

/** 升级计划（确认弹窗展示用）。真正执行时主进程会重新解析一遍 ——
 *  **绝不信任渲染层回传的命令或包名**（防命令注入面扩大）。 */
export interface EngineCliUpdatePlan {
  engine: EngineId;
  /** 执行方式：npm 全局安装 / 引擎自带更新器。 */
  method: 'npm' | 'self';
  package?: string;
  from?: string;
  /** 目标版本；自带更新器没有 check 能力时为空（由更新器自行判断）。 */
  to?: string;
  /** npm `--prefix` 目标（= 锚定到的 npm 全局根）；self 形态为空。 */
  prefix?: string;
  /** 包根绝对路径（…/node_modules/<package>）；self 形态为空。 */
  packageRoot?: string;
  /** 将执行的命令（仅展示）。 */
  command: string;
  /** 目标版本是否已认证（false 时一键升级默认拒绝，需 `allowUncertified`）。 */
  certified?: boolean;
}

/** 引擎 CLI 升级的阶段（主 → 渲染的进度推送用）。 */
export type EngineCliUpdatePhase =
  | 'preparing'
  | 'stopping'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'done';

/**
 * 单次升级的实时进度。
 *
 * 字节/速度只在**能观测到**时出现：
 *   · 直连下载（`via: 'direct'`）—— 逐块精确；
 *   · 厂商自带更新器（`via: 'updater'`）—— 轮询它写盘的临时文件大小；
 *     omp 下载期间一行输出都没有，文件大小是唯一可信来源。
 * 观测不到时字段缺省，UI 走不确定态（不能编造百分比）。
 */
export interface EngineCliUpdateProgress {
  engine: EngineId;
  phase: EngineCliUpdatePhase;
  /** 下载通道：引擎自带更新器 / 本程序直连（可续传）。 */
  via?: 'updater' | 'direct';
  receivedBytes?: number;
  totalBytes?: number;
  bytesPerSec?: number;
  /** 预计剩余毫秒（速度样本不足时缺省）。 */
  etaMs?: number;
  /** 本次尝试开始时的续传起点（0 = 从零开始）。 */
  resumedFrom?: number;
  /** 本次升级开始时间（主进程用它标识代次；渲染层可据此忽略迟到的旧事件）。 */
  startedAt: number;
  updatedAt: number;
}

/** 引擎 CLI 升级结果（IPC 返回值）。
 *  `queued: true` = 该引擎当时有对话在跑，已**入队等空闲**（不是失败）。 */
export interface EngineCliUpdateResult {
  ok: boolean;
  engine: EngineId;
  from?: string;
  to?: string;
  /** 失败类别：busy 忙闸拒绝 / not-upgradable 位置不可升级 / not-outdated 已最新 /
   *  npm-failed npm 安装失败 / updater-failed 自带更新器失败 / updater-manual
   *  更新器要求手动升级 / version-unchanged 命令成功但版本未变（被别处遮蔽）/
   *  updater-timeout 更新器超时（含其自身硬上限）/ download-failed 直连下载失败 /
   *  cancelled 用户取消（已下载分片保留）。 */
  code?:
    | 'busy'
    | 'not-upgradable'
    | 'not-outdated'
    | 'npm-failed'
    | 'updater-failed'
    | 'updater-manual'
    | 'version-unchanged'
    | 'updater-timeout'
    | 'download-failed'
    | 'cancelled'
    | 'uncertified';
  /** 失败详情（npm/更新器输出末尾若干行，或主进程已本地化的原因）。 */
  message?: string;
  /** 已入队等空闲（引擎忙）。UI 显示「N 个对话结束后自动升级」并给取消入口。 */
  queued?: boolean;
  /** 入队时挡着的会话数。 */
  blockers?: number;
  /** 失败时仍可续传（分片已保留）：UI 给「继续下载」而不是只能重试。 */
  resumable?: boolean;
  /** 已落盘的续传字节数（失败时）。 */
  partialBytes?: number;
  /** 资产总字节数（失败时）。 */
  totalBytes?: number;
  /** 破坏性失败后已自动回滚到升级前的版本。 */
  rolledBack?: boolean;
  /** 自动回滚未能完成的原因（原失败 `code`/`message` 仍保留）。 */
  rollbackError?: string;
}

/** 「引擎版本」Section 的整表快照。 */
export interface EngineCliVersionsSnapshot {
  versions: EngineCliVersionInfo[];
  /** 正在升级中的引擎（并发保护 + 行内进度态）。 */
  updating: EngineId[];
  /** 排队等空闲的引擎（引擎忙，回合收尾后自动执行）。 */
  queued: EngineId[];
}
