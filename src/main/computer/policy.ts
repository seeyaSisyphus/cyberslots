/**
 * computer use 工具策略层 —— 纯函数、无 electron/侧车依赖（vitest 直测）。
 *
 * 设计要点（与 browser 侧 policy.ts 对齐）：
 * - 工具原语：screenshot / tree / list_windows（read）+ click / double_click /
 *   right_click / type / scroll / hotkey / activate / launch（write）；
 * - 工具描述同时承担「使用守则」（playbook）：launch 优先于开始菜单导航、
 *   写动作前先 activate 目标窗口、标准桌面应用优先 tree+元素 id、Electron
 *   应用直接 screenshot+坐标、写动作结果自带像素 diff verdict（screenDiff.ts），
 *   截图降级为按需兜底（verdict 几乎无变化 / tree 抓空 / 任务本身要视觉）；
 * - 动作分级以 schema 元数据（tier 字段）声明，审批分级唯一依据；
 * - 锁屏判定由 decideGate 的 locked 入参承载（调用方注入 isLocked() 的当前值，
 *   保持本文件纯函数可测）：锁屏下 SendInput/UIA Invoke 在 Winlogon 安全桌面
 *   静默丢失，write 一律直接拒绝；
 * - 上下文预算硬约束集中在 BUDGET：截图 JPEG q75 + ≤1568px、树文本 40000
 *   字符上限、回执 200 字符截断；
 * - 摘要防泄漏：输入文本只记长度，绝不携带内容（日志/审批卡/历史共用）。
 */

import type { ComputerToolTier, ComputerUseMode } from '@shared/types';
import { L, mainLang } from '../i18n';
import { GrantMemory, GRANT_MEMORY_MAX, decideGate, grantKey, isAutoApproveMode } from '../infra/approvalGate';
import { truncate } from '@shared/text';

// 审批闸口原语与文本截断的实现已下沉（GrantMemory / GRANT_MEMORY_MAX /
// isAutoApproveMode / decideGate / grantKey → main/infra/approvalGate，truncate → @shared/text），
// 本文件保留同名 re-export，既有导入点（ComputerService）零改动。
export { GrantMemory, GRANT_MEMORY_MAX, decideGate, grantKey, isAutoApproveMode, truncate };

// ---------------------------------------------------------- 上下文预算

export const BUDGET = {
  /** 截图 JPEG 质量（截图一律 jpeg，不经侧车 —— Electron desktopCapturer）。 */
  screenshotQuality: 75,
  /** 截图最长边像素上限（等比缩放）。 */
  screenshotMaxDim: 1568,
  /** 面板/卡片里的截图 data URL 字符上限（超出先降档重编，仍超丢弃并记 warn）。 */
  screenshotDataUrlMaxChars: 600_000,
  /** get_tree 返回文本的字符上限（超出截断并标注）。 */
  treeMaxChars: 40_000,
  /** 单条工具回执文本的字符上限。 */
  confirmMaxChars: 200,
} as const;

// ---------------------------------------------------------- 工具清单

export interface ComputerToolDef {
  /** MCP 工具名。 */
  name: string;
  /** 动作分级元数据 —— 审批分级的唯一依据。 */
  tier: ComputerToolTier;
  description: string;
  /** JSON Schema（MCP inputSchema 原样下发）。 */
  inputSchema: Record<string, unknown>;
}

/** 后台模式（不抢焦点/不动鼠标）的窗口 handle 属性：坐标动作的目标窗口。 */
const HANDLE_PROP: Record<string, unknown> = {
  handle: {
    type: 'number',
    description: 'Window handle from list_windows (required for background coordinate actions).',
  },
};

const TARGET_PROPS: Record<string, unknown> = {
  id: { type: 'number', description: 'Element id from tree (preferred).' },
  x: {
    type: 'number',
    description: 'X coord ("screen" desktop: Win 96-DPI/Linux px/macOS pt, or 0..w-1 "shot" px).',
  },
  y: {
    type: 'number',
    description: 'Y coord ("screen" desktop: Win 96-DPI/Linux px/macOS pt, or 0..h-1 "shot" px).',
  },
  space: {
    type: 'string',
    enum: ['shot', 'screen'],
    description: "'screen' (default desktop coord) or 'shot' (latest screenshot px).",
  },
};

export const COMPUTER_TOOLS: ComputerToolDef[] = [
  {
    name: 'screenshot',
    tier: 'read',
    description:
      'Capture JPEG screenshot (<=1568px). Prefer tree+id for standard apps; use screenshot only when tree is empty (Electron/custom UI), visual check is needed, or [verify] pixel-diff shows no change.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'tree',
    tier: 'read',
    description:
      'Enumerate visible accessibility elements (UIA/AT-SPI/AX): id|windowTitle|controlType|name|x,y,w,h|metadata (desktop px). Prefer tree+id; Electron exposes no tree (use screenshot+coords).',
    inputSchema: {
      type: 'object',
      properties: {
        includeShell: { type: 'boolean', description: 'Include taskbar/Dock shell elements.' },
      },
    },
  },
  {
    name: 'list_windows',
    tier: 'read',
    description: 'List visible windows (handle, pid, title, rect, minimized).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'activate',
    tier: 'write',
    description:
      'Focus window by handle, pid, or title (for coords/hotkey/focused actions; skip when tree id works without focus).',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'number', description: 'Window handle from list_windows.' },
        pid: { type: 'number', description: 'Owning process id.' },
        title: { type: 'string', description: 'Window title substring.' },
      },
    },
  },
  {
    name: 'click',
    tier: 'write',
    description:
      'Left-click element by id (preferred, non-focus UIA/AX/AT-SPI) or coords after activate. Appends [verify] pixel-diff from 2nd write (1st records baseline).',
    inputSchema: { type: 'object', properties: TARGET_PROPS },
  },
  {
    name: 'double_click',
    tier: 'write',
    description:
      'Double-click element by id or coords after activate. Appends [verify] pixel-diff from 2nd write (1st records baseline).',
    inputSchema: { type: 'object', properties: TARGET_PROPS },
  },
  {
    name: 'right_click',
    tier: 'write',
    description:
      'Right-click element by id or coords after activate. Appends [verify] pixel-diff from 2nd write (1st records baseline).',
    inputSchema: { type: 'object', properties: TARGET_PROPS },
  },
  {
    name: 'type',
    tier: 'write',
    description:
      'Type into element by id (preferred, non-focus Value/AX), at coords, or focus after activate. Appends [verify] pixel-diff from 2nd write (1st records baseline).',
    inputSchema: {
      type: 'object',
      properties: {
        ...TARGET_PROPS,
        text: { type: 'string', description: 'Text to enter.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'scroll',
    tier: 'write',
    description: 'Scroll mouse wheel at coords (delta in multiples of 120; positive = up).',
    inputSchema: {
      type: 'object',
      properties: {
        x: TARGET_PROPS.x,
        y: TARGET_PROPS.y,
        space: TARGET_PROPS.space,
        delta: { type: 'number', description: 'Wheel delta (120/notch; +up, -down).' },
      },
      required: ['x', 'y', 'delta'],
    },
  },
  {
    name: 'hotkey',
    tier: 'write',
    description:
      "Send key combo ('ctrl+c', 'cmd+space', 'win+r'; ctrl/^, alt/%, shift/+, cmd/win/#; Win SendKeys '^c', '%{F4}').",
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'string', description: "Key combo ('ctrl+s', 'cmd+a', '^s')." },
      },
      required: ['keys'],
    },
  },
  {
    name: 'wait',
    tier: 'read',
    description: 'Wait briefly for UI to settle after launch or write action.',
    inputSchema: {
      type: 'object',
      properties: { seconds: { type: 'number', description: 'Seconds (default 1, max 15).' } },
    },
  },
  {
    name: 'wait_for_window',
    tier: 'read',
    description: 'Wait until window matching title substring or pid appears.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Window title substring.' },
        pid: { type: 'number', description: 'Owning process id.' },
        timeoutMs: { type: 'number', description: 'Max wait ms (default 10000, max 20000).' },
      },
    },
  },
  {
    name: 'launch',
    tier: 'write',
    description:
      'Launch app by path or name (prefer over Start menu / Spotlight). Pass cdp:true on Electron apps to attach browser tools.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Executable or .app bundle path.' },
        name: { type: 'string', description: 'App name (e.g. "notepad", "Safari").' },
        args: { type: 'array', items: { type: 'string' }, description: 'CLI arguments.' },
        cdp: { type: 'boolean', description: 'Electron only: launch with CDP debug port.' },
      },
    },
  },
];

export function toolDef(name: string): ComputerToolDef | undefined {
  return COMPUTER_TOOLS.find((t) => t.name === name);
}

// ---------------------------------------------------------- 图像坐标越界校验

/**
 * 图像坐标空间越界校验（见同类 `_point` 的 `0 <= x < clientWidth`）：
 * x/y 均为数值且 0<=x<w、0<=y<h（**严格小于** —— x=w 已出最后一列像素域）才
 * 合法；小数合法（侧车取整落点）；任一非数值 → undefined（无可校验坐标，交由
 * 各工具的必填参数校验收口）。默认 screen 空间（多屏负坐标/副屏超主屏宽）不经
 * 此函数 —— 那是合法坐标，禁止校验。返回 undefined = 通过；string = 错误文案
 * （confirmMaxChars 预算内，含有效范围与恢复提示）。
 */
export function checkImagePoint(
  pt: { x?: unknown; y?: unknown },
  img: { w: number; h: number },
  kind: string,
): string | undefined {
  const { x, y } = pt;
  if (typeof x !== 'number' || typeof y !== 'number') return undefined;
  if (x >= 0 && y >= 0 && x < img.w && y < img.h) return undefined;
  return truncate(
    L(
      `坐标 (${x},${y}) 超出${kind}范围 ${img.w}x${img.h}（有效 0–${img.w - 1}，0–${img.h - 1}）；请核对后重试或重新截图`,
      `Coordinates (${x},${y}) are outside ${kind} bounds ${img.w}x${img.h} (valid 0–${img.w - 1}, 0–${img.h - 1}); verify and retry or take a fresh screenshot`,
    ),
    BUDGET.confirmMaxChars,
    mainLang(),
  );
}

// ---------------------------------------------------------- 后台模式工具变体

/** inputSchema 的 properties 读取（schema 形状由本文件字面量保证；窄化取值）。 */
function schemaProps(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === 'object' && 'properties' in schema) {
    const p = (schema as { properties: unknown }).properties;
    if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
  }
  return {};
}

/**
 * 后台模式（不抢焦点/不动鼠标）的工具清单变体：工具名不变（13 原语照旧），
 * 只改 description / inputSchema —— 坐标动作要求 handle、引导优先元素 id。
 * 前台模式原样返回 COMPUTER_TOOLS（同一引用）。
 */
export function toolsForMode(mode: ComputerUseMode): ComputerToolDef[] {
  if (mode !== 'background') return COMPUTER_TOOLS;
  return COMPUTER_TOOLS.map((t) => bgVariant(t));
}

function bgVariant(t: ComputerToolDef): ComputerToolDef {
  switch (t.name) {
    case 'screenshot':
      return {
        ...t,
        description:
          t.description +
          ' Background: pass handle to capture that window (not minimized) and use handle + image coords.',
        inputSchema: {
          ...t.inputSchema,
          properties: { ...schemaProps(t.inputSchema), ...HANDLE_PROP },
        },
      };
    case 'click':
    case 'double_click':
    case 'right_click':
      return {
        ...t,
        description:
          'Bg: prefer id (UIA/AX/AT-SPI). Coords need handle + screenshot(handle) (Win/macOS; Linux id-only); Electron may ignore.',
        inputSchema: { type: 'object', properties: { ...TARGET_PROPS, ...HANDLE_PROP } },
      };
    case 'type':
      return {
        ...t,
        description:
          'Bg: prefer id (UIA/AX/AT-SPI). Coords need handle + screenshot(handle) (Win/macOS; Linux id-only); Electron may ignore.',
        inputSchema: {
          ...t.inputSchema,
          properties: {
            ...TARGET_PROPS,
            ...HANDLE_PROP,
            text: { type: 'string', description: 'Text to enter.' },
          },
          required: ['text'],
        },
      };
    case 'scroll':
      return {
        ...t,
        description: 'Scroll wheel (120/notch; +up). Bg: id or handle + screenshot(handle) coords (Win/macOS; Linux foreground).',
        inputSchema: {
          ...t.inputSchema,
          properties: { id: TARGET_PROPS.id, ...schemaProps(t.inputSchema), ...HANDLE_PROP },
          required: ['delta'],
        },
      };
    case 'hotkey':
      return {
        ...t,
        description:
          "Send key combo to handle or id ('ctrl+s', 'cmd+a', 'win+r', {WIN}; Win/macOS bg, Linux foreground).",
        inputSchema: {
          ...t.inputSchema,
          properties: {
            ...schemaProps(t.inputSchema),
            keys: { type: 'string', description: "Friendly combo ('ctrl+s', 'cmd+a', 'win+r') or {WIN}." },
            ...HANDLE_PROP,
            id: { type: 'number', description: 'Element id from tree (targets its window).' },
          },
        },
      };
    case 'launch':
      return {
        ...t,
        description: t.description + ' Bg: non-activating where OS permits (SW_SHOWNOACTIVATE / open -g).',
      };
    case 'activate':
      return {
        ...t,
        description:
          'Foreground: focus window. Background: restore minimized without focus (Win SW_SHOWNOACTIVATE / macOS AXMinimized) — never steals focus.',
      };
    default:
      return t;
  }
}

// ---------------------------------------------------------- 审批分级

export type GateDecision =
  | { decision: 'allow' }
  | { decision: 'approve'; reason: string }
  | { decision: 'deny'; reason: string };

// decideGate 实现已统一收口至 ../infra/approvalGate，上方 re-export 导出。

// ---------------------------------------------------------- 会话独占（write owner）

/** write 独占空闲 TTL：最后一次 owner 写动作后 10 分钟无活动自动释放。 */
export const OWNER_IDLE_TTL_MS = 10 * 60_000;

/** write 占用状态（ComputerService 内存态；此处仅声明纯函数入参形状）。 */
export interface OwnerState {
  sessionId: string;
  /** 最后一次 owner 写动作时间戳（ms）。 */
  lastActionAt: number;
}

/**
 * 会话独占闸口（write 专用，decideGate 判 approve 后、审批/直通前调用）：
 * - 无占用 / 占用者就是本会话 / 占用已超空闲 TTL → 放行（调用方随即获取/续租）；
 * - 占用属于其它会话且未过期 → 直接拒绝并给明确文案（占用会话标识 + 预计
 *   释放分钟数）。非 owner 的 write 连审批闸口都过不了 —— yolo/「本会话
 *   允许」记忆只对 owner 生效；锁屏硬拒在 decideGate 层先生效，不占占用位。
 */
export function decideOwner(
  owner: OwnerState | undefined,
  sessionId: string,
  now: number,
): { decision: 'allow' } | { decision: 'deny'; reason: string } {
  if (!owner || owner.sessionId === sessionId) return { decision: 'allow' };
  const remainingMs = owner.lastActionAt + OWNER_IDLE_TTL_MS - now;
  if (remainingMs <= 0) return { decision: 'allow' };
  const minutes = Math.ceil(remainingMs / 60_000);
  return {
    decision: 'deny',
    reason: L(
      `电脑控制正被会话 ${owner.sessionId.slice(0, 8)} 占用，约 ${minutes} 分钟后释放`,
      `Desktop control is currently held by session ${owner.sessionId.slice(0, 8)} and will be released in ~${minutes} min`,
    ),
  };
}

/**
 * 远程接管输入（remoteInput）独占与会话有效性联合裁决：
 * - 若已绑定 sessionInfoResolver 且会话已不存在，拒绝输入（防止在已销毁子会话名下续锁）；
 * - 若请求挂在已释放/超期独占权的 XAgent 子会话下（TOCTOU：回合刚结束释放 owner），
 *   回落至其宿主的 `hostSessionId` 记账，避免在已退出的子会话名下重新抓锁 10 分钟；
 * - 最终交由 `decideOwner` 判定是否被他人占用。
 */
export function decideRemoteInputOwner(
  owner: OwnerState | undefined,
  sessionId: string,
  sessionInfoResolver: ((sessionId: string) => { hostSessionId?: string } | undefined) | undefined,
  now: number,
): { decision: 'allow'; targetSessionId: string } | { decision: 'deny'; reason: string } {
  const info = sessionInfoResolver?.(sessionId);
  if (sessionInfoResolver && !info) {
    return {
      decision: 'deny',
      reason: L('会话已不存在，拒绝桌面控制', 'Session no longer exists; desktop control rejected'),
    };
  }
  const activeOwner = owner && owner.lastActionAt + OWNER_IDLE_TTL_MS > now ? owner : undefined;
  const targetSessionId =
    info?.hostSessionId && info.hostSessionId !== sessionId && activeOwner?.sessionId !== sessionId
      ? info.hostSessionId
      : sessionId;
  const ownership = decideOwner(owner, targetSessionId, now);
  if (ownership.decision === 'deny') return ownership;
  return { decision: 'allow', targetSessionId };
}

// ---------------------------------------------------------- 本会话允许（授权记忆键）
// grantKey 实现已统一收口至 ../infra/approvalGate，上方 re-export 导出。

/**
 * 「本会话允许全部电脑操作」域级授权记忆键：`${sessionId}|computer:write`。
 *
 * 与按工具粒度的 {@link grantKey} **并存**（默认仍是最小权限、只在用户显式
 * 选择「本会话允许」时放行单个工具）：用户在审批卡上显式点「本会话允许全部」
 * 才写这个键，之后本会话内全部 write 工具直通 —— 键不带工具名，因此也覆盖
 * 将来新增的写工具。按会话隔离（`${sessionId}|` 前缀，releaseSession / stop
 * 的 deleteSession 一并清），只在内存里、不持久化；锁屏硬拒在 decideGate 层
 * 先生效，不吃本记忆。
 */
export function writeAllGrantKey(sessionId: string): string {
  return `${sessionId}|computer:write`;
}

// ---------------------------------------------------------- 摘要（日志/审批卡共用）

/** 点击类动作目标：优先元素 id，其次坐标。 */
function targetOf(args: Record<string, unknown>): string {
  if (typeof args.id === 'number') return `#${args.id}`;
  if (typeof args.x === 'number' && typeof args.y === 'number') return `(${args.x},${args.y})`;
  return L('(无目标)', '(no target)');
}

/** 动作的人类可读摘要 —— 输入文本只给长度，绝不携带内容。 */
export function summarizeArgs(tool: string, args: Record<string, unknown>): string {
  const noTarget = L('(无目标)', '(no target)');
  switch (tool) {
    case 'screenshot':
      return L('截屏（jpeg q75 ≤1568px）', 'Screenshot (jpeg q75 ≤1568px)');
    case 'tree':
      return L('枚举桌面控件树（UIA）', 'Inspect desktop UI tree (UIA)');
    case 'click':
      return L(`点击 ${targetOf(args)}`, `Click ${targetOf(args)}`);
    case 'double_click':
      return L(`双击 ${targetOf(args)}`, `Double-click ${targetOf(args)}`);
    case 'right_click':
      return L(`右键点击 ${targetOf(args)}`, `Right-click ${targetOf(args)}`);
    case 'type': {
      const len = typeof args.text === 'string' ? args.text.length : 0;
      return L(`输入 ${targetOf(args)}（${len} 字符）`, `Type into ${targetOf(args)} (${len} chars)`);
    }
    case 'scroll':
      return L(
        `滚动 (${typeof args.x === 'number' ? args.x : '?'},${typeof args.y === 'number' ? args.y : '?'}) delta ${typeof args.delta === 'number' ? args.delta : '?'}`,
        `Scroll at (${typeof args.x === 'number' ? args.x : '?'},${typeof args.y === 'number' ? args.y : '?'}) delta ${typeof args.delta === 'number' ? args.delta : '?'}`,
      );
    case 'hotkey':
      return L(
        `快捷键 ${typeof args.keys === 'string' ? args.keys : '(无按键)'}`,
        `Hotkey ${typeof args.keys === 'string' ? args.keys : '(none)'}`,
      );
    case 'list_windows':
      return L('枚举顶层窗口列表', 'List top-level windows');
    case 'activate': {
      const target =
        typeof args.handle === 'number'
          ? `handle ${args.handle}`
          : typeof args.pid === 'number'
            ? `pid ${args.pid}`
            : typeof args.title === 'string' && args.title
              ? L(`标题 ${truncate(args.title, 60, mainLang())}`, `title ${truncate(args.title, 60, mainLang())}`)
              : noTarget;
      return L(`激活窗口 ${target}`, `Activate window ${target}`);
    }
    case 'wait':
      return L(`等待 ${typeof args.seconds === 'number' ? args.seconds : 1}s`, `Wait ${typeof args.seconds === 'number' ? args.seconds : 1}s`);
    case 'wait_for_window': {
      const target =
        typeof args.title === 'string' && args.title
          ? L(`标题 ${truncate(args.title, 60, mainLang())}`, `title ${truncate(args.title, 60, mainLang())}`)
          : typeof args.pid === 'number'
            ? `pid ${args.pid}`
            : noTarget;
      return L(`等待窗口 ${target}`, `Wait for window ${target}`);
    }
    case 'launch': {
      const target =
        typeof args.path === 'string' && args.path.trim()
          ? args.path
          : typeof args.name === 'string' && args.name.trim()
            ? args.name
            : noTarget;
      return L(`启动应用 ${truncate(target, 120, mainLang())}`, `Launch app ${truncate(target, 120, mainLang())}`);
    }
    default:
      return tool;
  }
}
