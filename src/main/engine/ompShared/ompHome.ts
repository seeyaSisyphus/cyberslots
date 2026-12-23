/**
 * ompHome — omp（oh-my-pi）**agent 目录 / 会话根目录**的单一实现。
 *
 * 为什么单独成文件（与 `codex/codexHome.ts` 同款理由）：codec 层
 * （`engine/codec/ompCodec.ts`）要算「合成会话该写到哪里」，而去 import
 * `engine/ompShared/resolveOmp` 会把 electron / 子进程探测整条链拖进一个本该**纯函数**
 * 的 codec 模块（其单测不 mock electron）。故下沉到这里：零 electron 依赖。
 *
 * 规则来源 = omp 18.1.18 源码 `packages/utils/src/dirs.ts` 的 `DirResolver`
 * 与 `packages/coding-agent/src/session/session-paths.ts` 的
 * `computeDefaultSessionDir`（本机 oh-my-pi 仓库实测复读，逐条对应）：
 *   1. agent 目录 = `PI_CODING_AGENT_DIR`（相对值按 `path.resolve` 解析）
 *      **仅在没有 profile 时生效** —— 源码里 `agentDirOverride` 在 profile 模式下被
 *      显式丢弃（`const agentDirOverride = profile ? undefined : options.agentDirOverride`）；
 *   2. profile 名取自 `OMP_PROFILE`（正典）→ 缺省回落 `PI_PROFILE`（旧名）；
 *      空串/空白/`"default"` = 默认档（= 没有 profile）；
 *   3. 有 profile 时 agent 目录 = `<home>/<PI_CONFIG_DIR||.omp>/profiles/<name>/agent`
 *      （**推导保留但该档一律 verified:false** —— 未真机实证，见下方 profile 分支）；
 *   4. 默认档 = `<home>/<PI_CONFIG_DIR||.omp>/agent`；
 *   5. **Linux/macOS 的 XDG 展平**：默认档下若 `$XDG_DATA_HOME/omp` 等目录**已存在**，
 *      会话根会改到该 XDG 根下的 `omp/sessions`（`~/.omp/agent/` 前缀被展平掉）。
 *      这一支我们的推导**不完整**（profile×XDG 的组合键规则见源码注释）→ 标为
 *      `verified: false`，由 codec 的可用性闸门收口（回落文本种子 + 记账，不猜）。
 *
 * **实证范围（探针 `.dev/probe-omp-synth.mjs`，五臂全 PASS）**：Windows 默认档
 * （`~/.omp/agent/sessions/<slug>/`）与 `PI_CODING_AGENT_DIR` 覆盖档两条都已实测；
 * profile 档按源码推导实现，**未做真机 resume 实证** → 该档一律 `verified: false`
 *（上方 profile 分支注释写了三条理由）。
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { harnessEnabled, harnessProfileDirOf } from '../../devHarness/isolationPolicy';

/** 会话存储布局（进日志/回执 extra，排障用：slug 规则与布局分支强相关）。 */
export type OmpStorageLayout = 'default' | 'agentDirOverride' | 'profile';

export interface OmpStorage {
  /** agent 目录（`<sessions>` 的父目录）。 */
  agentDir: string;
  /** 会话文件根 = `<agentDir>/sessions`（探针实测的布局）。 */
  sessionsRoot: string;
  layout: OmpStorageLayout;
  /**
   * 该位置是否**属于探针实证过的范围**。false = 本程序算出的路径不保证与引擎
   * 实际读写的位置一致（宁可回落文本种子也不往错的地方写 —— 写错位置会让引擎
   * resume 不到，用户看到的是「历史凭空丢了」）。
   */
  verified: boolean;
  /** `verified: false` 的原因（人话，进日志）。 */
  reason?: string;
}

/** profile 名归一化：`undefined`（默认档）/ 名字 / `null`（非法 —— omp 的
 *  `normalizeProfileName` 对非法名抛错，CLI 会直接拒绝启动；我们只能如实标记）。 */
function profileName(raw: string | undefined): string | undefined | null {
  const v = raw?.trim();
  if (!v || v === 'default') return undefined;
  // 与 omp 的 PROFILE_NAME_RE + Windows 保留名规则同口径的最小充分子集：非法名
  //（含路径分隔符 / 上跳 / 尾点）在 Windows 上会把会话写到意想不到的位置。
  if (v === '.' || v === '..' || v.endsWith('.') || /[\\/:*?"<>|]/.test(v)) return null;
  return v;
}

/** 配置根目录名（`PI_CONFIG_DIR` 优先，缺省 `.omp`；omp 源码 `getConfigDirName`）。 */
function configDirName(env: NodeJS.ProcessEnv): string {
  return env.PI_CONFIG_DIR?.trim() || '.omp';
}

/** 解析 omp 的会话存储位置（纯函数 + 一次 `existsSync`，见文件头第 5 条的 XDG 判定）。 */
export function ompSessionStorage(env: NodeJS.ProcessEnv = process.env): OmpStorage {
  const harnessProfile = harnessEnabled(env) ? harnessProfileDirOf(env) : '';
  if (harnessProfile) {
    const agentDir = join(harnessProfile, 'engine-homes', 'omp');
    return { agentDir, sessionsRoot: join(agentDir, 'sessions'), layout: 'agentDirOverride', verified: true };
  }
  const home = homedir();
  const base = join(home, configDirName(env));
  const agentDirEnv = env.PI_CODING_AGENT_DIR?.trim();
  const profile = profileName(env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE);
  if (profile === null) {
    // 非法 profile 名：omp CLI 自己会拒绝启动（无会话可 resume），但我们的目录
    // 推导同样不可信 → 收口成不可用。
    const agentDir = join(base, 'agent');
    return {
      agentDir,
      sessionsRoot: join(agentDir, 'sessions'),
      layout: 'profile',
      verified: false,
      reason: 'invalid OMP_PROFILE/PI_PROFILE (omp CLI would refuse to start)',
    };
  }
  if (profile) {
    // profile 档**一律 verified:false**（诚实优先，宁少不丢）：
    //   ① 本档路径是按源码推导的，**未做真机 resume 实证**（探针只覆盖了默认档与
    //      PI_CODING_AGENT_DIR 覆盖档 —— 见文件头「实证范围」）；
    //   ② 18.1.18 源码里 XDG 判定**含 profile**（`isDefault = agentDir ===
    //      defaultAgent`，而 defaultAgent 自带 profile）→ linux/darwin 上「命名
    //      profile + 已存在的 `$XDG_DATA_HOME/omp/profiles/<name>`」会让真实 sessions
    //      根落在**别处**。我们照推导写进去 = 引擎读不到 = **静默失忆**（用户看到的
    //      是「历史凭空丢了」）。
    // 闸门收口（verified:false）→ codec 的 available() 返回 false → 调用方回落文本
    // 种子并记账（有损但确定）。Windows 下上面的 XDG 组合键不生效（XDG 只判
    // linux/darwin），推导与源码一致，但**仍按未实证处理**：没有真机 resume 证据
    // 就不放行。
    const agentDir = join(base, 'profiles', profile, 'agent');
    return {
      agentDir,
      sessionsRoot: join(agentDir, 'sessions'),
      layout: 'profile',
      verified: false,
      reason: 'OMP_PROFILE layout not probed on a real machine (profile×XDG rules incomplete)',
    };
  }
  // XDG 展平：仅 linux/darwin，且对应根目录**已存在**时才改道（源码行为）。
  if (process.platform === 'linux' || process.platform === 'darwin') {
    for (const key of ['XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME'] as const) {
      const xdg = env[key]?.trim();
      if (xdg && existsSync(join(xdg, 'omp'))) {
        return {
          agentDir: join(xdg, 'omp'),
          sessionsRoot: join(xdg, 'omp', 'sessions'),
          layout: 'default',
          verified: false,
          reason: `XDG layout in effect (${key}/omp exists) — session root not probed`,
        };
      }
    }
  }
  if (agentDirEnv) {
    const agentDir = resolve(agentDirEnv);
    return { agentDir, sessionsRoot: join(agentDir, 'sessions'), layout: 'agentDirOverride', verified: true };
  }
  const agentDir = join(base, 'agent');
  return { agentDir, sessionsRoot: join(agentDir, 'sessions'), layout: 'default', verified: true };
}
