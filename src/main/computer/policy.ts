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
import { GrantMemory, GRANT_MEMORY_MAX, isAutoApproveMode } from '../infra/approvalGate';
import { truncate } from '@shared/text';

// 审批闸口原语与文本截断的实现已下沉（GrantMemory / GRANT_MEMORY_MAX /
// isAutoApproveMode → main/infra/approvalGate，truncate → @shared/text），
// 本文件保留同名 re-export，既有导入点（ComputerService）零改动。
export { GrantMemory, GRANT_MEMORY_MAX, isAutoApproveMode, truncate };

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
    description:
      'Window handle from list_windows / screenshot(handle). Background mode: required for coordinate actions; scoped to that window.',
  },
};

const TARGET_PROPS: Record<string, unknown> = {
  id: { type: 'number', description: 'Element id from tree (preferred over coordinates).' },
  x: {
    type: 'number',
    description:
      'X coordinate. space:"screen" (default): real desktop pixels, tree bbox values work directly. ' +
      'space:"shot" / background handle mode: pixel of the referenced image — must be within 0..(image width - 1), out-of-range coordinates error instead of clamping.',
  },
  y: {
    type: 'number',
    description:
      'Y coordinate. space:"screen" (default): real desktop pixels, tree bbox values work directly. ' +
      'space:"shot" / background handle mode: pixel of the referenced image — must be within 0..(image height - 1), out-of-range coordinates error instead of clamping.',
  },
  space: {
    type: 'string',
    enum: ['shot', 'screen'],
    description: "Coordinate space: 'screen' = real desktop pixels (default; tree bbox output, vision measure screen output); 'shot' = pixel coords of the latest screenshot this session (auto-scaled back to the desktop).",
  },
};

export const COMPUTER_TOOLS: ComputerToolDef[] = [
  {
    name: 'screenshot',
    tier: 'read',
    description:
      'Capture a compressed JPEG screenshot of the primary screen (scaled to <=1568px). ' +
      'Perception fallback, not the default: prefer tree for standard desktop apps (cheaper, no image tokens). ' +
      'Write-action results already carry a [verify] pixel-diff verdict — screenshot only when that verdict ' +
      'reports almost no change, when tree shows nothing (Electron/self-drawn UIs), or when the task itself ' +
      'needs visual perception. If computer tools are not in your toolset, do not suggest shell workarounds ' +
      'for desktop automation.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'tree',
    tier: 'read',
    description:
      'Enumerate interactive/informative UI elements of visible top-level windows via UI Automation. ' +
      'Returns pipe-delimited lines: id|windowTitle|controlType|name|x,y,w,h|metadata — x,y,w,h are real ' +
      'desktop pixels, pass them directly as x/y to click/scroll (no screenshot needed). ' +
      'Standard desktop apps: prefer this + element ids over coordinates. Electron apps expose no ' +
      'internals here — switch to screenshot + coordinates instead of retrying. ' +
      'Set includeShell to also cover taskbar/start-menu (XAML) elements.',
    inputSchema: {
      type: 'object',
      properties: {
        includeShell: { type: 'boolean', description: 'Also include taskbar/start-menu shell (XAML) elements.' },
      },
    },
  },
  {
    name: 'list_windows',
    tier: 'read',
    description:
      'List visible top-level windows (handle, pid, title, rect, minimized). ' +
      'Pair with activate to focus a target window before clicking/typing.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'activate',
    tier: 'write',
    description:
      'Bring a top-level window to the foreground by handle, pid, or title substring. ' +
      'Always activate the target window before write actions (click/type/hotkey) so keys ' +
      'and clicks do not land in the wrong window.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'number', description: 'Window handle from list_windows.' },
        pid: { type: 'number', description: 'Process id owning the target window.' },
        title: { type: 'string', description: 'Window title substring (case-insensitive).' },
      },
    },
  },
  {
    name: 'click',
    tier: 'write',
    description:
      'Left-click an element by id (UIA Invoke preferred, no focus steal) or at screen coordinates. ' +
      'Activate the target window first. The result carries a [verify] pixel-diff verdict; take a ' +
      'screenshot only if it reports almost no change and the action should have visibly changed something.',
    inputSchema: { type: 'object', properties: TARGET_PROPS },
  },
  {
    name: 'double_click',
    tier: 'write',
    description:
      'Double-click an element by id (center) or at screen coordinates. Activate the target window first; ' +
      'the result carries a [verify] pixel-diff verdict (screenshot only if it reports almost no change).',
    inputSchema: { type: 'object', properties: TARGET_PROPS },
  },
  {
    name: 'right_click',
    tier: 'write',
    description:
      'Right-click an element by id (center) or at screen coordinates. Activate the target window first; ' +
      'the result carries a [verify] pixel-diff verdict (screenshot only if it reports almost no change).',
    inputSchema: { type: 'object', properties: TARGET_PROPS },
  },
  {
    name: 'type',
    tier: 'write',
    description:
      'Type text into an element (by id: UIA ValuePattern.SetValue preferred, clipboard paste fallback), ' +
      'or at screen coordinates (click to focus, then paste), or with NO target to type into the currently ' +
      'focused element (e.g. right after hotkey ctrl+l focuses the address bar). ' +
      'Activate the target window first; the result carries a [verify] pixel-diff verdict (screenshot only ' +
      'if it reports almost no change).',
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
    description: 'Scroll the mouse wheel at screen coordinates. delta is raw wheel delta (multiples of 120; positive = up).',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate in real desktop pixels (same space rules as click).' },
        y: { type: 'number', description: 'Y coordinate in real desktop pixels (same space rules as click).' },
        space: {
          type: 'string',
          enum: ['shot', 'screen'],
          description: "Coordinate space: 'screen' = real desktop pixels (default); 'shot' = pixel coords of the latest screenshot this session (auto-scaled).",
        },
        delta: { type: 'number', description: 'Wheel delta (120 per notch; positive = up, negative = down).' },
      },
      required: ['x', 'y', 'delta'],
    },
  },
  {
    name: 'hotkey',
    tier: 'write',
    description:
      "Send a keyboard shortcut. Supports combos joined by '+', with modifiers " +
      "(ctrl/^, alt/%, shift/+, win/#) — e.g. 'win+r' (opens the Run dialog) or 'ctrl+shift+esc'. " +
      "Legacy SendKeys syntax also works ('^c' = Ctrl+C, '%{F4}' = Alt+F4, '{WIN}').",
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'string', description: "Key sequence, e.g. 'win+r', 'ctrl+shift+esc' or legacy '^s'." },
      },
      required: ['keys'],
    },
  },
  {
    name: 'wait',
    tier: 'read',
    description:
      'Wait for a short time before the next action. Use after launching an app or after a write action when the UI needs time to settle; avoid polling with repeated screenshots/tree calls.',
    inputSchema: {
      type: 'object',
      properties: { seconds: { type: 'number', description: 'Seconds to wait (default 1, max 15).' } },
    },
  },
  {
    name: 'wait_for_window',
    tier: 'read',
    description:
      'Wait until a visible top-level window matching title substring or pid appears. Polls the window list internally; returns as soon as matched or times out.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Window title substring (case-insensitive).' },
        pid: { type: 'number', description: 'Owning process id.' },
        timeoutMs: { type: 'number', description: 'Maximum wait in milliseconds (default 10000, max 20000).' },
      },
    },
  },
  {
    name: 'launch',
    tier: 'write',
    description:
      'Launch an application by full path or by name (resolved via PATH/registry), with optional args. ' +
      'Prefer this over navigating the Start menu. For Electron apps pass cdp:true to attach the ' +
      'browser toolset (DOM-level takeover via CDP).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Full path to the executable (either path or name is required).' },
        name: { type: 'string', description: 'Application name to resolve, e.g. "notepad" (either path or name is required).' },
        args: { type: 'array', items: { type: 'string' }, description: 'Command-line arguments.' },
        cdp: { type: 'boolean', description: 'Electron apps only: launch with a CDP debug port and attach the browser toolset.' },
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
    `坐标 (${x},${y}) 超出${kind}范围 ${img.w}x${img.h}（有效 0–${img.w - 1}，0–${img.h - 1}）；请核对后重试或重新截图`,
    BUDGET.confirmMaxChars,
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
          ' In background mode pass handle (from list_windows) to capture that single window via PrintWindow even when occluded (not when minimized); ' +
          'the receipt tells you the window size — use handle + this image pixel coords for coordinate actions.',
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
          'In background mode: prefer element id (UIA pattern cascade, most reliable). Coordinate actions require handle — ' +
          'first screenshot(handle), then pass x/y in that image pixels plus handle. Electron/Chromium targets often ignore posted input; ' +
          'prefer launch cdp:true or foreground mode.',
        inputSchema: { type: 'object', properties: { ...TARGET_PROPS, ...HANDLE_PROP } },
      };
    case 'type':
      return {
        ...t,
        description:
          'In background mode: prefer element id (UIA ValuePattern.SetValue). Coordinate actions require handle + screenshot(handle) image pixels; ' +
          'posted chars only append, never clear existing text. Electron/Chromium targets often ignore posted input.',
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
        description:
          t.description +
          ' In background mode: handle + window-image coords required (screenshot(handle) first); the wheel is posted to the deepest child at that point.',
        inputSchema: {
          ...t.inputSchema,
          properties: { ...schemaProps(t.inputSchema), ...HANDLE_PROP },
        },
      };
    case 'hotkey':
      return {
        ...t,
        description:
          t.description +
          " In background mode a target window is required: pass handle (or element id) — keys are posted to that window, never globally injected. Friendly syntax only.",
        inputSchema: {
          ...t.inputSchema,
          properties: {
            ...schemaProps(t.inputSchema),
            ...HANDLE_PROP,
            id: { type: 'number', description: "Element id from tree; posts keys to that element's window (background mode)." },
          },
        },
      };
    case 'activate':
      return {
        ...t,
        description:
          'Foreground mode: bring a window to front. Background mode: only restores a minimized window via SW_SHOWNOACTIVATE — ' +
          'never steals focus or changes z-order.',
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

/**
 * 动作出口闸口（纯判定，执行在 ComputerService）：
 * - read → 放行（截图/控件树只读，无副作用）；
 * - write → 必须审批；
 * - 锁屏（locked=true）→ write 直接拒绝并给明确报错（SendInput 在 Winlogon
 *   安全桌面下静默丢失，审批通过也执行不了）。
 */
export function decideGate(def: ComputerToolDef, locked: boolean): GateDecision {
  if (def.tier === 'read') return { decision: 'allow' };
  if (locked) {
    return { decision: 'deny', reason: '当前 Windows 会话处于锁屏状态，桌面写动作不可用（SendInput/UIA 在锁屏安全桌面下会被系统丢弃），已直接拒绝' };
  }
  return { decision: 'approve', reason: '桌面写动作必须经用户审批' };
}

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
    reason: `电脑控制正被会话 ${owner.sessionId.slice(0, 8)} 占用，约 ${minutes} 分钟后释放`,
  };
}

// ---------------------------------------------------------- 本会话允许（授权记忆键）

/**
 * 「本会话允许」授权记忆键：write 工具 `${sessionId}|tool:${def.name}`
 * （按工具粒度 —— 允许 click ≠ 允许 type）；read → undefined（本就不审批，
 * 无需记忆）。锁屏拒绝在 decideGate 层硬拒，不进本记忆。
 */
export function grantKey(sessionId: string, def: ComputerToolDef): string | undefined {
  if (def.tier !== 'write') return undefined;
  return `${sessionId}|tool:${def.name}`;
}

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
  return '(无目标)';
}

/** 动作的人类可读摘要 —— 输入文本只给长度，绝不携带内容。 */
export function summarizeArgs(tool: string, args: Record<string, unknown>): string {
  switch (tool) {
    case 'screenshot':
      return '截屏（jpeg q75 ≤1568px）';
    case 'tree':
      return '枚举桌面控件树（UIA）';
    case 'click':
      return `点击 ${targetOf(args)}`;
    case 'double_click':
      return `双击 ${targetOf(args)}`;
    case 'right_click':
      return `右键点击 ${targetOf(args)}`;
    case 'type': {
      const len = typeof args.text === 'string' ? args.text.length : 0;
      return `输入 ${targetOf(args)}（${len} 字符）`;
    }
    case 'scroll':
      return `滚动 (${typeof args.x === 'number' ? args.x : '?'},${typeof args.y === 'number' ? args.y : '?'}) delta ${typeof args.delta === 'number' ? args.delta : '?'}`;
    case 'hotkey':
      return `快捷键 ${typeof args.keys === 'string' ? args.keys : '(无按键)'}`;
    case 'list_windows':
      return '枚举顶层窗口列表';
    case 'activate': {
      const target =
        typeof args.handle === 'number'
          ? `handle ${args.handle}`
          : typeof args.pid === 'number'
            ? `pid ${args.pid}`
            : typeof args.title === 'string' && args.title
              ? `标题 ${truncate(args.title, 60)}`
              : '(无目标)';
      return `激活窗口 ${target}`;
    }
    case 'wait':
      return `等待 ${typeof args.seconds === 'number' ? args.seconds : 1}s`;
    case 'wait_for_window': {
      const target =
        typeof args.title === 'string' && args.title
          ? `标题 ${truncate(args.title, 60)}`
          : typeof args.pid === 'number'
            ? `pid ${args.pid}`
            : '(无目标)';
      return `等待窗口 ${target}`;
    }
    case 'launch': {
      const target =

        typeof args.path === 'string' && args.path.trim()
          ? args.path
          : typeof args.name === 'string' && args.name.trim()
            ? args.name
            : '(无目标)';
      return `启动应用 ${truncate(target, 120)}`;
    }
    default:
      return tool;
  }
}
