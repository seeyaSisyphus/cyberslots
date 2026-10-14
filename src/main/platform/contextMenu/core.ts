/**
 * contextMenu/core.ts —— 系统右键菜单「通过 CyberSlots 打开」的**平台中立内核**。
 *
 * 设计意图（高内聚低耦合）：
 *  - 本文件只定义「一个右键菜单后端要满足什么契约」与「后端注册表」，**不认识**
 *    Windows 注册表、不认 Thunar/KDE 的配置文件格式、也不认识 Electron。
 *    新增一个文件管理器/桌面环境 = 新增一个 backend 文件并注册，内核与门面零改动。
 *  - 各后端的差异全部收敛在自己的 `probeStatus / enable / disable` 里，门面只做
 *    「按当前环境选一个后端 → 转发 + 投影成 IPC 状态」。
 *  - `probeStatus` 是唯一的**纯/可注入**状态真源：门面负责补上启动目标与平台信息，
 *    后端只回答「我这一份注册物在不在、指向哪」，便于用假 home 目录做单测。
 */

import { log } from '../../log/logger';

/** 后端状态描述（由后端自己回答，不含启动目标/平台等门面补充信息）。 */
export interface ContextMenuBackendStatus {
  /** 本后端在当前环境是否可用（如 KDE 后端在 GNOME 会话里就不该出现）。 */
  supported: boolean;
  /** 注册物是否存在（确定未启用时 false；查询失败时给偏好回退值 + queryFailed）。 */
  enabled: boolean;
  /** 注册物里绑定的启动路径与当前运行路径是否失配（便携版换目录/AppImage 升级）。 */
  pathMismatch: boolean;
  /** 注册物里已绑定的命令原文（失配时供 UI 展示与自愈对账）。 */
  registeredPath?: string;
  /** 查询本身失败（注册表被安全软件拦截 / 配置文件不可读 / XML 损坏）：
   *  enabled 只是偏好回退值，状态未知 —— 消费端严禁谎报为「关」（契约 301）。 */
  queryFailed?: boolean;
  /** 该平台/环境有集成落点，但**当前不允许写**（开发模式不污染用户配置）：
   *  消费端据此禁用开关并提示「打包版可用」，而不是点亮后写失败。 */
  readOnly?: boolean;
  /**
   * 本后端「当前应当指向的可执行文件」。
   *
   * 由后端自己回答而不是门面统一算：Windows 后端在开发态会刻意改指**已构建的发布版**
   * （不是 `process.execPath`），门面若仍用统一的 `launchCommandFor` 就会与
   * `registeredPath` 自相矛盾（2026-10-14 评审指出）。
   */
  currentPath?: string;
}

/** 注册/注销结果（失败必须带回原因，供 UI 如实回显）。 */
export interface ContextMenuResult {
  success: boolean;
  error?: string;
}

/**
 * 一个右键菜单后端（驱动）。
 *
 * `enable` 必须幂等（重复调用不产生重复条目）；`disable` 必须能干净摘除自己写入的
 * 条目且**不触碰用户手写的其它条目**（用户配置是共享真源，见各后端注释）。
 */
export interface ContextMenuBackend {
  /** 稳定后端 id（IPC 状态回传与日志归类用，不随语言变）。 */
  id: string;
  /** 日志 scope（按后端分片，便于按文件管理器排查）。 */
  scope: string;
  /** 是否原生支持当前平台（Linux 后端恒 true，由支持性判定负责环境分流）。 */
  supported: () => boolean;
  /** 后端本地化显示名（设置页「已接入 XXX」用），随语言参数变化。 */
  displayName: (lang: string) => string;
  /** 查询本后端注册态（纯读，绝不写盘）。 */
  probeStatus: (preferredEnabled: boolean, lang: string) => Promise<ContextMenuBackendStatus>;
  /** 幂等注册。 */
  enable: (lang: string) => Promise<ContextMenuResult>;
  /** 幂等注销（只摘自己写的条目）。 */
  disable: () => Promise<ContextMenuResult>;
}

/**
 * 开发模式是否允许把右键菜单写进**真实**用户配置（默认禁止）。
 *
 * 为什么默认禁止：dev 用的 userData 是沙箱目录，但用户配置不是 —— 顺手开一次开关就把
 * 条目写进真实的 `~/.config/Thunar/uca.xml`，属于「开发调试污染用户环境」。
 * 为什么留这个逃生口：右键菜单**只能在真实文件管理器里验收**（假 home 里能证明格式对，
 * 证明不了 Thunar 会显示它）。留一个显式环境变量，真机探针/人工验收就不必改代码。
 */
export function devUserConfigWriteAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CS_CTXMENU_ALLOW_DEV_WRITE === '1';
}

/**
 * 菜单文本（中英随应用语言）。放在内核而不是各后端：这是**产品文案**，不是平台知识；
 * 放一处才不会出现「Windows 写『通过 CyberSlots 打开』、Linux 写成别的」的分叉。
 */
export function defaultContextMenuLabel(lang: string): string {
  return lang === 'en' ? 'Open with CyberSlots' : '通过 CyberSlots 打开';
}

/** 后端注册表（插入顺序 = 文件管理器探测优先级）。 */
const BACKENDS: ContextMenuBackend[] = [];

/** 注册一个后端（模块副作用调用；重复 id 覆盖旧项，避免热重载双份）。 */
export function registerContextMenuBackend(backend: ContextMenuBackend): void {
  const dup = BACKENDS.findIndex((b) => b.id === backend.id);
  if (dup >= 0) BACKENDS[dup] = backend;
  else BACKENDS.push(backend);
}

/** 当前已注册的后端（按注册顺序）。 */
export function registeredContextMenuBackends(): readonly ContextMenuBackend[] {
  return BACKENDS;
}

/** 清空注册表（仅测试用；生产装配是一次性的）。 */
export function clearContextMenuBackends(): void {
  BACKENDS.length = 0;
}

/** 按 id 取后端。 */
export function getContextMenuBackend(id: string): ContextMenuBackend | undefined {
  return BACKENDS.find((b) => b.id === id);
}

/**
 * 在候选中选出「当前生效」的后端：先按桌面环境提示匹配，再回落到注册物已存在的后端。
 *
 * 三段式（顺序即优先级，且**先精确后兜底**）：
 *   1. `XDG_CURRENT_DESKTOP` 里的条目按候选顺序精确命中 → 直接用（用户的桌面环境说了算）；
 *   2. 没有提示 / 提示不匹配（如 SSH、容器、自启场景下该变量为空）→ 选「注册物已存在」
 *      的后端：用户上一次开过哪个，就继续认哪个，开关不会突然指向另一份文件；
 *   3. 都没有 → 候选里的第一个（首次开启时写入该环境最可能生效的那一份）。
 *
 * 判定用 `probeStatus` 而不是「文件是否存在」的旁路探测：状态的唯一真源在后端内部，
 * 门面不越权去猜路径（避免两处判据分叉）。探测本身是纯读，代价可控。
 */
export async function pickContextMenuBackend(
  candidates: readonly ContextMenuBackend[],
  desktopEnv: string | undefined,
  lang: string,
): Promise<ContextMenuBackend | null> {
  if (candidates.length === 0) return null;
  // 只有一个候选时**不探测**（Windows 常态：注册表后端是唯一候选）：
  //  pick 的职责是「多选一」，没有可选性就没有探测的必要 —— 更关键的是，探测会**消耗**
  //  一次真实副作用（Windows 上是 `reg.exe` 查询、Linux 上是读配置文件），而调用方
  //  （`ensureContextMenuRegistration` / `getContextMenuStatus`）随后还会再探测一次。
  //  契约 301 的 `contextMenu.reg.test.ts` 用「逐次出队」的 reg 结果锁定了查询次数
  //  （如「退出码 1 时只查 1 次」），多出来的那次会静默打乱整条出队序列 —— 而该用例只在
  //  Windows CI 跑，Linux 上坏了也看不见（2026-10-12 自审发现）。
  if (candidates.length === 1) return candidates[0]!;
  const tokens = (desktopEnv ?? '')
    .split(':')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length > 0) {
    for (const backend of candidates) {
      const names = backendNames(backend);
      if (tokens.some((token) => names.some((name) => token === name || token.startsWith(name)))) {
        log.debug(backend.scope, 'context menu backend picked by desktop env', {
          desktopEnv,
          backend: backend.id,
        });
        return backend;
      }
    }
  }
  for (const backend of candidates) {
    try {
      const status = await backend.probeStatus(false, lang);
      if (status.enabled || status.queryFailed) {
        log.debug(backend.scope, 'context menu backend picked by existing registration', {
          backend: backend.id,
        });
        return backend;
      }
    } catch (err) {
      log.warn(backend.scope, 'context menu backend probe failed during pick', { backend: backend.id }, err);
    }
  }
  return candidates[0] ?? null;
}

/**
 * 后端能认领的桌面环境标识（重载点：`displayName` 之外的「我是谁」）。
 *
 * 放在内核而不是各后端里，是为了让「桌面环境 → 后端」的映射集中在一处可读可审；
 * 新增桌面环境只需在这里加一个别名，不必改任何后端实现。
 */
export function backendNames(backend: ContextMenuBackend): readonly string[] {
  return BACKEND_DESKTOP_ALIASES[backend.id] ?? [];
}

/** 后端 id → `XDG_CURRENT_DESKTOP` 可识别别名（均为小写，按需前缀匹配）。 */
const BACKEND_DESKTOP_ALIASES: Record<string, readonly string[]> = {
  'linux-thunar': ['xfce', 'thunar'],
  'linux-kde': ['kde', 'plasma'],
  'linux-nemo': ['cinnamon', 'x-cinnamon', 'nemo'],
  'linux-desktop-action': ['gnome', 'ubuntu', 'unity', 'pantheon', 'budgie'],
};
