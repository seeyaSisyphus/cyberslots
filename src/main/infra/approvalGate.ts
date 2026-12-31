/**
 * approvalGate — browser / computer 两套工具服务共用的审批闸口原语（D17 严格零领域/零 electron 依赖）。
 *
 * 为什么集中：browser/policyGate.ts 与 computer/policy.ts 共用同一套 `GRANT_MEMORY_MAX` /
 * `GrantMemory` / `isAutoApproveMode` / `hostMatchesWhitelist` / `createBrowserDecideGate` /
 * `createBrowserGrantKey` 审批真源，避免跨服务演化漂移。
 */

import type { BrowserToolTier, ComputerToolTier, PermissionMode } from '@shared/types';

import { L } from '../i18n';
import { pathKeyOf, pathOps, stripExtendedPathPrefix } from '../util/pathFlavor';

/** 审批记忆容量上限（超出 FIFO 淘汰，防膨胀）。 */
export const GRANT_MEMORY_MAX = 500;

/**
 * 「本会话允许」授权记忆：内存 Map（不持久化，stop 时清空、按会话前缀清键），
 * cap `GRANT_MEMORY_MAX` 条、超出 FIFO 淘汰。
 */
export class GrantMemory {
  private readonly granted = new Map<string, true>();
  /** 置顶会话级全量键（如 `allow_session_all`），免受 FIFO 500 上限淘汰，随会话清理一并移除。 */
  private readonly pinned = new Set<string>();

  has(key: string): boolean {
    return this.pinned.has(key) || this.granted.has(key);
  }

  add(key: string): void {
    if (this.pinned.has(key) || this.granted.has(key)) return;
    if (this.granted.size >= GRANT_MEMORY_MAX) {
      const oldest = this.granted.keys().next().value;
      if (oldest !== undefined) this.granted.delete(oldest);
    }
    this.granted.set(key, true);
  }

  /** 写入不受 FIFO 上限淘汰的会话级键（仅限 `allow_session_all` 域级键）。 */
  addPinned(key: string): void {
    this.granted.delete(key);
    this.pinned.add(key);
  }

  clear(): void {
    this.granted.clear();
    this.pinned.clear();
  }

  delete(key: string): boolean {
    const a = this.granted.delete(key);
    const b = this.pinned.delete(key);
    return a || b;
  }

  /** 按键前缀删除（会话回收：`${sessionId}|` 前缀的键全部失效）；返回清理条数。 */
  deletePrefix(prefix: string): number {
    let removed = 0;
    for (const key of this.granted.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.granted.delete(key);
      removed++;
    }
    for (const key of this.pinned) {
      if (!key.startsWith(prefix)) continue;
      this.pinned.delete(key);
      removed++;
    }
    return removed;
  }

  /** 单会话清理（等价 `deletePrefix(\`${sessionId}|\`)`）；返回清理条数。 */
  deleteSession(sessionId: string): number {
    return this.deletePrefix(`${sessionId}|`);
  }

  get size(): number {
    return this.granted.size + this.pinned.size;
  }
}

/** 免审批档判定：仅明确的免审批档（auto/yolo，与引擎适配器口径一致）且不在 plan
 *  期间通透；default 及 plan（只读意图）一律照旧审批。plan 已拆为独立开关（2026-08）。 */
export function isAutoApproveMode(mode: PermissionMode | undefined, planMode?: boolean): boolean {
  return planMode !== true && (mode === 'auto' || mode === 'yolo');
}

export type BrowserGateDecision = { decision: 'allow' } | { decision: 'approve'; reason: string };
export type ComputerGateDecision = BrowserGateDecision | { decision: 'deny'; reason: string };

/** 落盘目标安全快照（纯结构类型，守 D17 不反向依赖 browser/*）。 */
export interface SaveTargetLike {
  canonicalRealPath: string;
  isolated: boolean;
  exists: boolean;
  rootKind?: 'workspace' | 'downloads' | 'isolated';
  targetDevIno?: string;
  parentDevIno?: string;
  ancestorPath?: string;
  ancestorDevIno?: string;
}

export interface BrowserGateToolLike {
  name: string;
  tier: BrowserToolTier;
}

export interface ComputerGateToolLike {
  name: string;
  tier: ComputerToolTier;
}

export interface BrowserDecideGateHooks<TDef extends BrowserGateToolLike = BrowserGateToolLike> {
  effectiveTier?(def: TDef, args: Record<string, unknown>): BrowserToolTier;
  requiresPerCallApproval(
    def: TDef,
    args: Record<string, unknown>,
    mode?: PermissionMode,
    planMode?: boolean,
    saveTarget?: SaveTargetLike,
  ): boolean;
  /** 首次/各模式均须审批但支持按精确源站受控「本会话允许」的动作（`downloads read` / `click(repeat>1)`）。 */
  requiresScopedApproval?(def: TDef, args: Record<string, unknown>): boolean;
  saveApprovalRequired?(def: TDef, args: Record<string, unknown>, saveTarget?: SaveTargetLike): boolean;
  perCallApprovalReason?(
    def: TDef,
    args: Record<string, unknown>,
    saveTarget?: SaveTargetLike,
  ): string | undefined;
  /** 特定导航参数的强制审批理由；返回 undefined 走通用域名白名单逻辑。 */
  navigateApprovalReason?(def: TDef, args: Record<string, unknown>): string | undefined;
  mockRouteGateReason(args: Record<string, unknown>): string;
  storageLabel(storageType: string): string;
  parseStorageType(raw: unknown): string;
}

export interface BrowserGrantKeyHooks<TDef extends BrowserGateToolLike = BrowserGateToolLike> {
  effectiveTier?(def: TDef, args: Record<string, unknown>): BrowserToolTier;
  requiresPerCallApproval(
    def: TDef,
    args: Record<string, unknown>,
    mode?: PermissionMode,
    planMode?: boolean,
    saveTarget?: SaveTargetLike,
  ): boolean;
  hasSavePathArg(def: TDef, args: Record<string, unknown>): boolean;
}

const STANDALONE_SAVE_FILE_TOOLS = new Set([
  'take_screenshot',
  'visual_compare',
  'screencast_start',
  'screencast_stop',
  'performance_stop_trace',
  'memory_snapshot',
]);

function standaloneHasSavePathArg(def: BrowserGateToolLike, args: Record<string, unknown>): boolean {
  if (STANDALONE_SAVE_FILE_TOOLS.has(def.name) && typeof args.filePath === 'string' && args.filePath.trim().length > 0) {
    return true;
  }
  if (def.name === 'get_network' && typeof args.responseFilePath === 'string' && args.responseFilePath.trim().length > 0) {
    return true;
  }
  if (
    def.name === 'evaluate_script' &&
    (args.saveToFile === true || (typeof args.saveToFile === 'string' && args.saveToFile.trim().length > 0))
  ) {
    return true;
  }
  return false;
}

function standaloneEffectiveTier(def: BrowserGateToolLike, args: Record<string, unknown>): BrowserToolTier {
  if (def.name === 'downloads' && args.action === 'read') return 'inspect';
  if (def.name === 'take_screenshot' && args.dismissOverlays === true) return 'write';
  return def.tier;
}

function isCertificateFingerprintCall(def: BrowserGateToolLike, args: Record<string, unknown>): boolean {
  return (
    (def.name === 'navigate_page' || def.name === 'new_page') &&
    typeof args.certificateFingerprint === 'string' &&
    args.certificateFingerprint.trim().length > 0
  );
}

/** 规范化自签 HTTPS 证书会话授权键：严格绑定 sessionId + exact https origin（含端口）+ 指纹。 */
export function certificateGrantKey(
  sessionId: string,
  rawUrl: unknown,
  rawFingerprint: unknown,
): string | undefined {
  if (!sessionId || typeof rawUrl !== 'string' || typeof rawFingerprint !== 'string') return undefined;
  // Base64 SHA-256 指纹（sha256/...）区分大小写，严禁 toLowerCase；仅对 origin 归一化小写。
  const fp = rawFingerprint.trim();
  if (!fp) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || !parsed.origin || parsed.origin === 'null') return undefined;
    return `${sessionId}|cert:${parsed.origin.toLowerCase()}|${fp}`;
  } catch {
    return undefined;
  }
}

/** 规范化落盘目标父目录键（复用 pathFlavor：POSIX 仅认 `/` 不折叠 `\`，Windows 折叠 `\` 与大小写）。 */
function parentDirKey(canonicalRealPath: string): string | undefined {
  const trimmed = canonicalRealPath.trim();
  if (!trimmed) return undefined;
  const normalized = stripExtendedPathPrefix(trimmed);
  const ops = pathOps(normalized);
  if (!ops.isAbsolute(normalized)) return undefined;
  const key = pathKeyOf(ops.dirname(normalized));
  return /^[a-z]:$/.test(key) ? `${key}/` : key;
}

function standaloneRequiresPerCallInYolo(
  def: BrowserGateToolLike,
  args: Record<string, unknown>,
  saveTarget?: SaveTargetLike,
): boolean {
  if (def.name === 'get_storage' && args.values === true) return true;
  if (def.name === 'memory_snapshot' && args.mode === 'heap') return true;
  if (standaloneHasSavePathArg(def, args)) {
    if (!saveTarget || saveTarget.exists) return true;
  }
  return false;
}

/** navigate / devtools 域名白名单匹配：`*.example.com` 匹配根域与其任意子域。 */
export function hostMatchesWhitelist(host: string, whitelist: string[]): boolean {
  const h = host.toLowerCase();
  for (const entry of whitelist) {
    const e = entry.toLowerCase();
    if (e.startsWith('*.')) {
      const suffix = e.slice(2);
      if (h === suffix || h.endsWith(`.${suffix}`)) return true;
    } else if (h === e) {
      return true;
    }
  }
  return false;
}

/** 电脑控制工具出口闸口（read 放行，锁屏 write 硬拒，其余 write 审批）。 */
export function decideGate(def: ComputerGateToolLike, locked: boolean): ComputerGateDecision {
  if (def.tier === 'read') return { decision: 'allow' };
  if (locked) {
    return {
      decision: 'deny',
      reason: L(
        '当前 Windows 会话处于锁屏状态，桌面写动作不可用（SendInput/UIA 在锁屏安全桌面下会被系统丢弃），已直接拒绝',
        'Current Windows session is locked; desktop write actions are unavailable (SendInput/UIA events are dropped on the lock screen) and were rejected',
      ),
    };
  }
  return {
    decision: 'approve',
    reason: L('桌面写动作必须经用户审批', 'Desktop write actions require user approval'),
  };
}

/** 构造浏览器工具出口闸口函数（6 参兼容既有 3/4/5 参调用；省略 saveTarget 时落盘恒 fail-closed）。 */
export function createBrowserDecideGate<TDef extends BrowserGateToolLike>(
  hooks: BrowserDecideGateHooks<TDef>,
): (
  def: TDef,
  args: Record<string, unknown>,
  navWhitelist: string[],
  mode?: PermissionMode,
  planMode?: boolean,
  saveTarget?: SaveTargetLike,
) => BrowserGateDecision {
  return (def, args, navWhitelist, mode, planMode, saveTarget) => {
    const autoMode = isAutoApproveMode(mode, planMode);
    const tier = hooks.effectiveTier ? hooks.effectiveTier(def, args) : def.tier;
    const hasSave = hooks.saveApprovalRequired
      ? hooks.saveApprovalRequired(def, args, saveTarget)
      : standaloneHasSavePathArg(def, args);

    // 1. 落盘分支必须先于 visual_compare / autoMode 早退（闭合 visual_compare + filePath 在 auto/yolo 旁路）。
    if (hasSave && tier !== 'inspect') {
      if (
        hooks.requiresPerCallApproval(def, args, mode, planMode, saveTarget) ||
        hooks.requiresScopedApproval?.(def, args) === true
      ) {
        return {
          decision: 'approve',
          reason:
            hooks.perCallApprovalReason?.(def, args, saveTarget) ??
            L(
              '保存文件到本地路径必须经用户逐次审批',
              'Saving a file to a local path requires per-call user approval',
            ),
        };
      }
      if (autoMode) return { decision: 'allow' };
      return {
        decision: 'approve',
        reason:
          hooks.perCallApprovalReason?.(def, args, saveTarget) ??
          L('保存文件需要用户审批', 'Saving a file requires user approval'),
      };
    }

    if (def.name === 'visual_compare') {
      if (autoMode) return { decision: 'allow' };
      return {
        decision: 'approve',
        reason: L(
          '读取工作区/下载目录中的本地基线图片并进行像素比较需要用户审批（auto/yolo 按权限档直通）',
          'Reading a local baseline image from the workspace or downloads directory for pixel comparison requires user approval (auto-approved in auto/yolo modes)',
        ),
      };
    }

    if (tier === 'read') {
      return { decision: 'allow' };
    }

    if (tier === 'inspect') {
      const storageName = def.name === 'get_storage' ? hooks.storageLabel(hooks.parseStorageType(args.storageType)) : '';
      const isNetworkBody =
        def.name === 'get_network' && (args.includeBody === true || typeof args.responseFilePath === 'string');
      const isScopedApproval = hooks.requiresScopedApproval?.(def, args) === true;
      if (
        hooks.requiresPerCallApproval(def, args, mode, planMode, saveTarget) ||
        isScopedApproval ||
        isNetworkBody
      ) {
        const customReason = hooks.perCallApprovalReason?.(def, args, saveTarget);
        return {
          decision: 'approve',
          reason:
            customReason ??
            (def.name === 'get_storage'
              ? L(`${storageName} 值读取必须经用户逐次审批`, `Reading ${storageName} values requires per-call user approval`)
              : def.name === 'memory_snapshot'
                ? L(
                    '完整 V8 堆快照导出（.heapsnapshot，含页面内存全部对象）必须经用户逐次审批',
                    'Full V8 heap snapshot export (.heapsnapshot, containing all objects in page memory) requires per-call user approval',
                  )
                : L(
                    '读取该域 network 响应正文需要用户审批（可按本会话该域授权）',
                    'Reading network response bodies for this domain requires user approval (can be granted per domain for this session)',
                  )),
        };
      }
      if (autoMode) return { decision: 'allow' };
      return {
        decision: 'approve',
        reason:
          def.name === 'code_coverage'
            ? L(
                `页面 JS/CSS 代码覆盖率采集${args.reload === true ? '（含 reload 页面）' : ''}需要用户审批`,
                `Collecting page JS/CSS code coverage${args.reload === true ? ' (including page reload)' : ''} requires user approval`,
              )
            : def.name === 'memory_snapshot'
              ? L('页面内存指标/采样采集需要用户审批', 'Collecting page memory metrics/sampling requires user approval')
              : def.name === 'get_storage'
                ? L(`读取 ${storageName} 键清单需要用户审批`, `Reading ${storageName} key list requires user approval`)
                : L('数据读取（console/network 摘要）需要用户审批', 'Reading data (console/network summary) requires user approval'),
      };
    }

    if (tier === 'navigate') {
      const customReason = hooks.navigateApprovalReason?.(def, args);
      if (customReason) return { decision: 'approve', reason: customReason };
      const url = typeof args.url === 'string' ? args.url : '';
      let host = '';
      try {
        host = new URL(url).hostname;
      } catch {
        /* 非法 URL 按白名单外处理 → 审批 */
      }
      if (host && hostMatchesWhitelist(host, navWhitelist)) return { decision: 'allow' };
      if (autoMode) return { decision: 'allow' };
      return {
        decision: 'approve',
        reason: host
          ? L(`导航目标 ${host} 不在域名白名单内`, `Navigation target ${host} is not in the domain allowlist`)
          : L(`导航地址非法：${url}`, `Invalid navigation URL: ${url}`),
      };
    }

    const writeNavReason = hooks.navigateApprovalReason?.(def, args);
    if (writeNavReason) {
      return { decision: 'approve', reason: writeNavReason };
    }
    if (
      hooks.requiresPerCallApproval(def, args, mode, planMode, saveTarget) ||
      hooks.requiresScopedApproval?.(def, args) === true
    ) {
      return {
        decision: 'approve',
        reason:
          hooks.perCallApprovalReason?.(def, args, saveTarget) ??
          (def.name === 'mock_route'
            ? hooks.mockRouteGateReason(args)
            : L('写动作必须经用户审批', 'Write actions require user approval')),
      };
    }
    if (autoMode) return { decision: 'allow' };
    return {
      decision: 'approve',
      reason: L('写动作必须经用户审批', 'Write actions require user approval'),
    };
  };
}

function computeBrowserGrantKey<TDef extends BrowserGateToolLike>(
  hooks: BrowserGrantKeyHooks<TDef>,
  sessionId: string,
  def: TDef,
  args: Record<string, unknown>,
  contextHost?: string,
  saveTarget?: SaveTargetLike,
): string | undefined {
  if (def.name === 'mock_route') return undefined;
  // 自签 HTTPS 证书指纹：严格按 (sessionId + exact origin + exact fingerprint) 归键，绝不复用 nav/tool 宽键或作用于隔离上下文。
  if (isCertificateFingerprintCall(def, args)) {
    if (def.name === 'new_page' && args.isolatedContext) return undefined;
    return certificateGrantKey(sessionId, args.url, args.certificateFingerprint);
  }
  // 全局安全不变量：任何在 yolo 档仍强制逐次审批的调用，绝对禁止归键（grantKey === undefined）。
  if (hooks.requiresPerCallApproval(def, args, 'yolo', false, saveTarget)) return undefined;
  // downloads(read) 与 click(repeat>1) 的按精确源站键仅由 scopedGrantResolver 基于真实下载源/页面源生成，
  // 防止通用 computeBrowserGrantKey 误用页签 host 或回落到宽键 tool:click（缺解析时 fail-closed 逐次审批）。
  if (def.name === 'downloads' && args.action === 'read') return undefined;
  if (def.name === 'click' && typeof args.repeat === 'number' && args.repeat > 1) return undefined;

  const tier = hooks.effectiveTier ? hooks.effectiveTier(def, args) : def.tier;

  if (hooks.hasSavePathArg(def, args)) {
    // 缺 saveTarget 或覆写既有文件一律禁止归键；新建文件按隔离目录 / 工作区父目录独立归键。
    if (!saveTarget || saveTarget.exists) return undefined;
    // visual_compare 携带工作区 baselinePath 时本身为逐次审批（无 filePath 时 grantKey===undefined），
    // 不得因附加 filePath 换取跨基线图的会话免审（auto/yolo 仍由 decideGate 直通）。
    if (
      def.name === 'visual_compare' &&
      typeof args.baselinePath === 'string' &&
      args.baselinePath.trim().length > 0
    ) {
      return undefined;
    }
    if (saveTarget.isolated) {
      if (def.name === 'get_network') {
        const host = (contextHost ?? '').trim().toLowerCase();
        return host ? `${sessionId}|inspect:get_network_body:${host}:isolated` : undefined;
      }
      // 动态提级写动作（如 take_screenshot(dismissOverlays=true)）必须与只读隔离保存键隔离，防止读授权绕过 DOM 写审批。
      if (tier !== def.tier) {
        return `${sessionId}|save:${def.name}:${tier}:isolated`;
      }
      return `${sessionId}|save:${def.name}:isolated`;
    }
    const dirKey = parentDirKey(saveTarget.canonicalRealPath);
    if (!dirKey) return undefined;
    if (def.name === 'get_network') {
      const host = (contextHost ?? '').trim().toLowerCase();
      return host ? `${sessionId}|inspect:get_network_body:${host}:dir:${dirKey}` : undefined;
    }
    if (tier !== def.tier) {
      return `${sessionId}|save:${def.name}:${tier}:dir:${dirKey}`;
    }
    return `${sessionId}|save:${def.name}:dir:${dirKey}`;
  }

  if (tier === 'write') return `${sessionId}|tool:${def.name}`;
  if (tier === 'navigate') {
    const url = typeof args.url === 'string' ? args.url : '';
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host ? `${sessionId}|nav:${host}` : undefined;
    } catch {
      return undefined;
    }
  }
  if (tier === 'inspect') {
    const host = (contextHost ?? '').trim().toLowerCase();
    if (!host) return undefined;
    if (def.name === 'get_network' && args.includeBody === true) {
      return `${sessionId}|inspect:get_network_body:${host}`;
    }
    return `${sessionId}|inspect:${def.name}:${host}`;
  }
  return undefined;
}

/** 构造绑定 ToolSpec 谓词的浏览器 grantKey 工厂（守 D17 反向注入）。 */
export function createBrowserGrantKey<TDef extends BrowserGateToolLike>(
  hooks: BrowserGrantKeyHooks<TDef>,
): (
  sessionId: string,
  def: TDef,
  args: Record<string, unknown>,
  contextHost?: string,
  saveTarget?: SaveTargetLike,
) => string | undefined {
  return (sessionId, def, args, contextHost, saveTarget) =>
    computeBrowserGrantKey(hooks, sessionId, def, args, contextHost, saveTarget);
}

const STANDALONE_BROWSER_GRANT_KEY = createBrowserGrantKey<BrowserGateToolLike>({
  effectiveTier: standaloneEffectiveTier,
  requiresPerCallApproval: (def, args, _mode, _planMode, saveTarget) =>
    standaloneRequiresPerCallInYolo(def, args, saveTarget),
  hasSavePathArg: standaloneHasSavePathArg,
});

/** 「本会话允许」统一授权记忆键（兼容 2 参 computer 与 4/5 参 browser 签名）。 */
export function grantKey(sessionId: string, def: ComputerGateToolLike): string | undefined;
export function grantKey(
  sessionId: string,
  def: BrowserGateToolLike,
  args: Record<string, unknown>,
  contextHost?: string,
  saveTarget?: SaveTargetLike,
): string | undefined;
export function grantKey(
  sessionId: string,
  def: { name: string; tier: BrowserToolTier | ComputerToolTier },
  args?: Record<string, unknown>,
  contextHost?: string,
  saveTarget?: SaveTargetLike,
): string | undefined {
  if (args === undefined) {
    if (def.tier !== 'write') return undefined;
    return `${sessionId}|tool:${def.name}`;
  }
  return STANDALONE_BROWSER_GRANT_KEY(
    sessionId,
    def as BrowserGateToolLike,
    args,
    contextHost,
    saveTarget,
  );
}
