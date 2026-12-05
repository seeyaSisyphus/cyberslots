/**
 * approvalGate — browser / computer 两套工具服务共用的审批闸口原语。
 *
 * 为什么集中：browser/policy.ts 与 computer/policy.ts 各持一份逐字相同的
 * `GRANT_MEMORY_MAX` / `GrantMemory` / `isAutoApproveMode`（复制粘贴后各自演化，
 * 已经出过一次「英文界面弹中文」的漂移）。这里是**纯状态**部分 ——
 * 授权记忆 Map、免审批档判定；审批弹窗的事件编组与预览构建仍留在各服务内
 * （两者的 preview / 工具分级本就不同，强行合并会得到一个满是分支的巨型函数）。
 */

import type { BrowserToolTier, ComputerToolTier, PermissionMode } from '@shared/types';

import { L } from '../i18n';

/** 审批记忆容量上限（超出 FIFO 淘汰，防膨胀）。 */
export const GRANT_MEMORY_MAX = 500;

/**
 * 「本会话允许」授权记忆：内存 Map（不持久化，stop 时清空、按会话前缀清键），
 * cap `GRANT_MEMORY_MAX` 条、超出 FIFO 淘汰。
 */
export class GrantMemory {
  private readonly granted = new Map<string, true>();

  has(key: string): boolean {
    return this.granted.has(key);
  }

  add(key: string): void {
    if (this.granted.has(key)) return;
    if (this.granted.size >= GRANT_MEMORY_MAX) {
      const oldest = this.granted.keys().next().value;
      if (oldest !== undefined) this.granted.delete(oldest);
    }
    this.granted.set(key, true);
  }

  clear(): void {
    this.granted.clear();
  }

  /** 按键前缀删除（会话回收：`${sessionId}|` 前缀的键全部失效）；返回清理条数。 */
  deletePrefix(prefix: string): number {
    let removed = 0;
    for (const key of this.granted.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.granted.delete(key);
      removed++;
    }
    return removed;
  }

  /** 单会话清理（等价 `deletePrefix(\`${sessionId}|\`)`）；返回清理条数。 */
  deleteSession(sessionId: string): number {
    return this.deletePrefix(`${sessionId}|`);
  }

  get size(): number {
    return this.granted.size;
  }
}

/** 免审批档判定：仅明确的免审批档（auto/yolo，与引擎适配器口径一致）且不在 plan
 *  期间通透；default 及 plan（只读意图）一律照旧审批。plan 已拆为独立开关（2026-08）。 */
export function isAutoApproveMode(mode: PermissionMode | undefined, planMode?: boolean): boolean {
  return planMode !== true && (mode === 'auto' || mode === 'yolo');
}

export type BrowserGateDecision = { decision: 'allow' } | { decision: 'approve'; reason: string };
export type ComputerGateDecision = BrowserGateDecision | { decision: 'deny'; reason: string };

export interface BrowserGateToolLike {
  name: string;
  tier: BrowserToolTier;
}

export interface ComputerGateToolLike {
  name: string;
  tier: ComputerToolTier;
}

export interface BrowserDecideGateHooks<TDef extends BrowserGateToolLike = BrowserGateToolLike> {
  requiresPerCallApproval(def: TDef, args: Record<string, unknown>, mode?: PermissionMode, planMode?: boolean): boolean;
  mockRouteGateReason(args: Record<string, unknown>): string;
  storageLabel(storageType: string): string;
  parseStorageType(raw: unknown): string;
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

/** 构造浏览器工具出口闸口函数（复用 approvalGate 免审批档与白名单口径，注入 browser 专属谓词）。 */
export function createBrowserDecideGate<TDef extends BrowserGateToolLike>(
  hooks: BrowserDecideGateHooks<TDef>,
): (
  def: TDef,
  args: Record<string, unknown>,
  navWhitelist: string[],
  mode?: PermissionMode,
  planMode?: boolean,
) => BrowserGateDecision {
  return (def, args, navWhitelist, mode, planMode) => {
    const autoMode = isAutoApproveMode(mode, planMode);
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
    if (def.tier === 'read' && !((def.name === 'take_screenshot' || def.name === 'visual_compare') && typeof args.filePath === 'string')) {
      return { decision: 'allow' };
    }

    if (def.tier === 'inspect') {
      const storageName = def.name === 'get_storage' ? hooks.storageLabel(hooks.parseStorageType(args.storageType)) : '';
      if (
        hooks.requiresPerCallApproval(def, args) ||
        (def.name === 'get_network' && (args.includeBody === true || typeof args.responseFilePath === 'string'))
      ) {
        return {
          decision: 'approve',
          reason:
            def.name === 'get_storage'
              ? L(`${storageName} 值读取必须经用户逐次审批`, `Reading ${storageName} values requires per-call user approval`)
              : def.name === 'memory_snapshot'
                ? L(
                    '完整 V8 堆快照导出（.heapsnapshot，含页面内存全部对象）必须经用户逐次审批',
                    'Full V8 heap snapshot export (.heapsnapshot, containing all objects in page memory) requires per-call user approval',
                  )
                : L(
                    '读取该域 network 响应正文需要用户审批（可按本会话该域授权）',
                    'Reading network response bodies for this domain requires user approval (can be granted per domain for this session)',
                  ),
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

    if (def.tier === 'navigate') {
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

    if (hooks.requiresPerCallApproval(def, args, mode, planMode)) {
      return {
        decision: 'approve',
        reason:
          def.name === 'mock_route'
            ? hooks.mockRouteGateReason(args)
            : L('写动作必须经用户审批', 'Write actions require user approval'),
      };
    }
    if (autoMode) return { decision: 'allow' };
    return {
      decision: 'approve',
      reason: L('写动作必须经用户审批', 'Write actions require user approval'),
    };
  };
}

/** 「本会话允许」统一授权记忆键（browser 与 computer 共用同一键格式真源）。 */
export function grantKey(sessionId: string, def: ComputerGateToolLike): string | undefined;
export function grantKey(
  sessionId: string,
  def: BrowserGateToolLike,
  args: Record<string, unknown>,
  contextHost?: string,
): string | undefined;
export function grantKey(
  sessionId: string,
  def: { name: string; tier: BrowserToolTier | ComputerToolTier },
  args?: Record<string, unknown>,
  contextHost?: string,
): string | undefined {
  if (args === undefined) {
    if (def.tier !== 'write') return undefined;
    return `${sessionId}|tool:${def.name}`;
  }
  if (def.name === 'mock_route') return undefined;
  if (def.tier === 'write') return `${sessionId}|tool:${def.name}`;
  if (def.tier === 'navigate') {
    const url = typeof args.url === 'string' ? args.url : '';
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host ? `${sessionId}|nav:${host}` : undefined;
    } catch {
      return undefined;
    }
  }
  if (def.tier === 'inspect') {
    if (def.name === 'get_storage' && args.values === true) return undefined;
    if (def.name === 'memory_snapshot' && args.mode === 'heap') return undefined;
    const host = (contextHost ?? '').trim().toLowerCase();
    if (!host) return undefined;
    if (def.name === 'get_network' && (args.includeBody === true || typeof args.responseFilePath === 'string')) {
      return `${sessionId}|inspect:get_network_body:${host}`;
    }
    return `${sessionId}|inspect:${def.name}:${host}`;
  }
  return undefined;
}
