/**
 * contextMenu.ts —— 系统右键菜单「通过 CyberSlots 打开」的**跨平台门面**。
 *
 * 架构（高内聚低耦合）：
 *   ┌─────────────────────────── 本文件（门面） ───────────────────────────┐
 *   │  只做三件事：① 按平台装配后端 → ② 选一个当前生效的后端 → ③ 把结果投影 │
 *   │  成 IPC 状态（补启动目标/平台/后端显示名）。不认识注册表，也不认识    │
 *   │  Thunar/KDE 的配置文件格式。                                          │
 *   └───────────────┬──────────────────────────────────────────────────────┘
 *                   │  ContextMenuBackend（统一契约，见 contextMenu/core.ts）
 *       ┌───────────┴────────────┬───────────────┬───────────────┐
 *   backend-win32.ts        backends/thunar.ts  backends/kde.ts  backends/nemo.ts
 *   （HKCU 注册表）          （uca.xml）         （servicemenu）  （nemo_action）
 *                                   └──── backends/desktopAction.ts ────┘
 *                                       （.desktop 的 [Desktop Action]）
 *
 * 新增一个桌面环境 = 新增一个 backend 文件并在 `backends/linux.ts` 注册一行：
 * 本文件、`core.ts`、IPC 契约都不需要改。
 *
 * 历史：Windows 注册表实现原先就在本文件里（契约 301），现已原样搬进
 * `backend-win32.ts`，行为逐字未变；本文件保留同名导出以维持 IPC/启动自愈入口稳定。
 */

import { log } from '../log/logger';
import type { ContextMenuStatus } from '../../shared/types';
import {
  clearContextMenuBackends,
  defaultContextMenuLabel,
  getContextMenuBackend,
  pickContextMenuBackend,
  registerContextMenuBackend,
  registeredContextMenuBackends,
  type ContextMenuBackend,
} from './contextMenu/core';
import { createWin32Backend } from './contextMenu/backend-win32';
import { createDarwinFinderBackend } from './contextMenu/backends/darwin';
import {
  __resetLinuxBackendRegistration,
  registerLinuxContextMenuBackends,
} from './contextMenu/backends/linux';
import { currentContextMenuEnv, launchCommandFor } from './contextMenu/env';
import type { ContextMenuEnv } from './contextMenu/env';

const SCOPE = 'platform.contextMenu';

/** 后端装配是否已完成（进程内幂等）。 */
let assembled = false;
/** 仅测试：环境覆写（让跨平台门面单测可在非 Linux 宿主验证 Linux 映射）。 */
let testEnvOverride: Partial<ContextMenuEnv> | undefined;

function resolvedContextMenuEnv(): ContextMenuEnv {
  return testEnvOverride ? { ...currentContextMenuEnv(), ...testEnvOverride } : currentContextMenuEnv();
}

/** 无集成面平台的固定状态（`supported: false`，UI 显示「本平台不支持」）。 */
function unsupportedStatus(currentPath: string, env: ContextMenuEnv): ContextMenuStatus {
  return {
    supported: false,
    enabled: false,
    pathMismatch: false,
    currentPath,
    platform: env.platform ?? (env.isLinux ? 'linux' : process.platform),
  };
}

/**
 * 装配当前平台的后端（幂等）。
 *
 * win32：注册表后端；darwin：Finder Quick Action；linux：文件管理器后端；
 * 其它平台：不装任何后端 → 门面统一回 `supported: false`。
 */
export function assembleContextMenuBackends(env?: ContextMenuEnv): void {
  if (assembled) return;
  assembled = true;
  const platform = env?.platform ?? (env?.isLinux ? 'linux' : process.platform);
  if (platform === 'win32') {
    registerContextMenuBackend(createWin32Backend());
    return;
  }
  if (platform === 'darwin') {
    registerContextMenuBackend(createDarwinFinderBackend(env ?? currentContextMenuEnv()));
    return;
  }
  if (platform === 'linux') {
    registerLinuxContextMenuBackends(env ?? currentContextMenuEnv());
  }
}

/** 当前生效的后端（可能为 null：平台无集成面）。 */
export async function activeContextMenuBackend(lang: string): Promise<ContextMenuBackend | null> {
  const env = resolvedContextMenuEnv();
  assembleContextMenuBackends(env);
  const candidates = registeredContextMenuBackends().filter((b) => b.supported());
  if (candidates.length === 0) return null;
  return pickContextMenuBackend(candidates, env.desktopEnv, lang);
}

/** 把后端状态投影成跨端 IPC 状态（补上启动目标/平台/后端显示名）。 */
function project(
  backend: ContextMenuBackend | null,
  status: {
    supported: boolean;
    enabled: boolean;
    pathMismatch: boolean;
    registeredPath?: string;
    queryFailed?: boolean;
    readOnly?: boolean;
    /** 后端自报的当前启动目标（缺省时门面退回 `launchCommandFor` 的结果）。 */
    currentPath?: string;
  },
  env: ContextMenuEnv,
  lang: string,
): ContextMenuStatus {
  const command = launchCommandFor(env);
  return {
    supported: status.supported,
    enabled: status.enabled,
    pathMismatch: status.pathMismatch,
    ...(status.registeredPath ? { registeredPath: status.registeredPath } : {}),
    // 后端的自报优先：Windows 后端在开发态改指发布版产物（见 ContextMenuBackendStatus.currentPath），
    // 用统一的 launchCommandFor 会与 registeredPath 矛盾。
    currentPath: status.currentPath ?? command?.execPath ?? env.execPath,
    ...(status.queryFailed ? { queryFailed: true } : {}),
    ...(status.readOnly ? { readOnly: true } : {}),
    platform: env.platform ?? (env.isLinux ? 'linux' : process.platform),
    ...(backend ? { backendId: backend.id, backendLabel: backend.displayName(lang) } : {}),
  };
}

/**
 * 查询当前系统右键菜单注册状态。
 *
 * `preferredEnabled` 仅在状态未知（查询失败）时作 enabled 的回退展示值并带
 * `queryFailed` —— 契约 301：严禁把未知态谎报成「关」。
 */
export async function getContextMenuStatus(
  preferredEnabled?: boolean,
  lang = 'zh',
): Promise<ContextMenuStatus> {
  const env = resolvedContextMenuEnv();
  const backend = await activeContextMenuBackend(lang);
  if (!backend) {
    return unsupportedStatus(launchCommandFor(env)?.execPath ?? env.execPath, env);
  }
  try {
    const status = await backend.probeStatus(preferredEnabled === true, lang);
    return project(backend, status, env, lang);
  } catch (err) {
    log.error(backend.scope, 'context menu status probe crashed', { backend: backend.id }, err);
    return {
      ...project(backend, { supported: true, enabled: preferredEnabled === true, pathMismatch: false }, env, lang),
      queryFailed: true,
    };
  }
}

/** 注册系统右键菜单（按当前生效后端）。 */
export async function enableContextMenu(
  label?: string,
  lang = 'zh',
): Promise<{ success: boolean; error?: string }> {
  const env = resolvedContextMenuEnv();
  const backend = await activeContextMenuBackend(lang);
  if (!backend) {
    return { success: false, error: `Platform not supported: ${env.platform ?? process.platform}` };
  }
  void label; // 文案由内核统一给（`defaultContextMenuLabel`），保留参数仅为兼容旧调用点。
  const res = await backend.enable(lang);
  if (res.success) {
    log.info(backend.scope, 'context menu enabled', { backend: backend.id, execPath: env.execPath });
  }
  return res;
}

/** 注销系统右键菜单（按当前生效后端）。 */
export async function disableContextMenu(lang = 'zh'): Promise<{ success: boolean; error?: string }> {
  const env = resolvedContextMenuEnv();
  const backend = await activeContextMenuBackend(lang);
  if (!backend) {
    return { success: false, error: `Platform not supported: ${env.platform ?? process.platform}` };
  }
  const res = await backend.disable();
  if (res.success) {
    log.info(backend.scope, 'context menu disabled', { backend: backend.id });
  }
  return res;
}

/** 右键菜单显示文案（随应用语言，中英文）——跨平台统一文案真源。 */
export function contextMenuLabel(lang: string): string {
  return defaultContextMenuLabel(lang);
}

/**
 * 启动自愈：偏好开启，但注册物被清理/换机丢失/路径漂移（或参数被写改）时静默重注册对齐。
 *
 * 与平台无关的编排（原 Windows 专属逻辑，现对 Linux 后端同样生效）：
 *  - 查询失败（状态未知）→ 不动注册物（避免把用户刚关掉的又打开）；
 *  - 已注册且路径/参数对齐 → 不重写（幂等，否则每次启动都改用户的文件/注册表）；
 *  - dev（未打包）由各后端自己决定是否落地（桌面动作后端拒绝污染用户菜单）。
 */
export async function ensureContextMenuRegistration(
  preferredEnabled: boolean,
  lang: string,
): Promise<void> {
  if (!preferredEnabled) return;
  try {
    const env = resolvedContextMenuEnv();
    const backend = await activeContextMenuBackend(lang);
    if (!backend) return;
    const status = await backend.probeStatus(true, lang);
    if (status.queryFailed || (status.enabled && !status.pathMismatch)) return;
    // readOnly（dev 不写用户配置）必须连自愈一起挡住：否则「开关禁用 + 提示打包版可用」
    // 与「启动期悄悄写文件」并存，同一份偏好在两处得到相反兑现 —— 状态与行为必须同源。
    if (status.readOnly) return;
    const res = await backend.enable(lang);
    if (res.success) {
      log.info(backend.scope, 'context menu self-healed on startup', {
        backend: backend.id,
        wasEnabled: status.enabled,
        pathMismatch: status.pathMismatch,
        execPath: env.execPath,
      });
    } else {
      log.warn(backend.scope, 'context menu self-heal failed', {
        backend: backend.id,
        error: res.error,
      });
    }
  } catch (err) {
    log.error(SCOPE, 'context menu self-heal crashed', undefined, err);
  }
}

/** 仅测试：解析后端 id（断言门面按桌面环境选中了正确的后端）。 */
export function contextMenuBackendById(id: string): ContextMenuBackend | undefined {
  return getContextMenuBackend(id);
}

export function __setContextMenuEnvForTest(override?: Partial<ContextMenuEnv>): void {
  testEnvOverride = override;
}

/**
 * 仅测试：重置装配与注册表，让每个用例能在自己的假 home / 桌面环境下重新装配。
 *
 * 生产路径**绝不能**调用：装配是进程内一次性幂等（避免热重载双份后端）。
 */
export function __resetContextMenuAssemblyForTest(): void {
  assembled = false;
  __resetLinuxBackendRegistration();
  clearContextMenuBackends();
}
