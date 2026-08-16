/**
 * browser use 工具策略层 —— 纯函数、无 electron/playwright 依赖（vitest 直测）。
 *
 * 设计要点（对应方案 Phase 1/2 + 性能/省 token 升级）：
 * - 工具原语 schema 对齐 chrome-devtools-mcp / playwright-mcp（navigate_page /
 *   snapshot / find / click / fill / fill_form / scroll_page / take_screenshot /
 *   evaluate_script / list_pages）；
 * - 动作分级以本文件的 schema 元数据（tier 字段）声明，不在事件流上做
 *   toolName 字符串匹配；
 * - 上下文预算硬约束集中在 BUDGET 常量：eval 结果截断、截图压缩参数、
 *   确认文本长度上限、snapshot 40000 字符硬上限、find 结果上限；
 *   页面正文只经 snapshot（压缩可访问性树，属性白名单 + 单值截断 +
 *   password value 剥离）有限下发，find 引导大页面免整份回灌。
 */

import type { BrowserToolTier, PermissionMode } from '@shared/types';

// ---------------------------------------------------------- 上下文预算

export const BUDGET = {
  /** evaluate_script 返回值的字符上限（超出截断并标注）。 */
  evalResultMaxChars: 4000,
  /** 单条工具确认文本（navigate/click/fill/scroll 回执）的字符上限。 */
  confirmMaxChars: 200,
  /** 截图视口（受管页固定视口，兼作降分辨率手段）。 */
  viewport: { width: 1280, height: 800 },
  /** 截图 JPEG 质量（截图一律 jpeg，不进 png）。 */
  screenshotQuality: 50,
  /** 面板/卡片里的截图 data URL 字符上限（超出丢弃并记 warn）。 */
  screenshotDataUrlMaxChars: 600_000,
  /** snapshot 工具输出的字符硬上限（超限截断并附 page_info 提示）。 */
  snapshotMaxChars: 40_000,
  /** snapshot 单属性值字符上限（超出截断）。 */
  snapshotValueMaxChars: 100,
  /** find 工具返回的字符上限（匹配行 ±3 行上下文的总量）。 */
  findResultMaxChars: 4_000,
  /** extract_content（read 级正文抽取）返回的字符上限。 */
  extractMaxChars: 20_000,
} as const;

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[已截断 ${text.length - max} 字符]`;
}

// ---------------------------------------------------------- 工具清单

export interface BrowserToolDef {
  /** MCP 工具名（chrome-devtools-mcp 风格）。 */
  name: string;
  /** 动作分级元数据 —— 审批分级的唯一依据。 */
  tier: BrowserToolTier;
  description: string;
  /** JSON Schema（MCP inputSchema 原样下发）。 */
  inputSchema: Record<string, unknown>;
}

/** includeSnapshot 可选参数（动作类工具共用：默认 false，不回灌快照）。 */
const INCLUDE_SNAPSHOT_PROP = {
  type: 'boolean',
  description: 'Append a fresh accessibility snapshot of the page to the result (default false).',
} as const;

/** uid 可选参数（click/fill/fill_form 共用：snapshot 分配的元素编号，优先于 selector）。 */
const UID_PROP = {
  type: 'number',
  description: 'uid of the element from the latest snapshot; takes precedence over selector. Fails with a re-snapshot hint when stale.',
} as const;

export const BROWSER_TOOLS: BrowserToolDef[] = [
  {
    name: 'navigate_page',
    tier: 'navigate',
    description: 'Navigate the managed browser tab to a URL.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Absolute URL to navigate to.' } },
      required: ['url'],
    },
  },
  {
    name: 'snapshot',
    tier: 'read',
    description:
      'Capture a compressed accessibility-tree snapshot of the current page: indented lines of `uid=N role "name" attr=...`. ' +
      'uids stay stable across snapshots and can be passed to click/fill/fill_form. Large pages are truncated at 40000 chars — ' +
      'scroll and re-snapshot, use find on the latest snapshot, or pass target (uid) to snapshot a subtree only.',
    inputSchema: {
      type: 'object',
      properties: {
        depth: { type: 'number', description: 'Max rendered tree depth (indent levels).' },
        target: { type: 'number', description: 'uid of a subtree root; snapshot only that subtree.' },
        interestingOnly: { type: 'boolean', description: 'Omit non-informative container nodes (default true).' },
      },
    },
  },
  {
    name: 'extract_content',
    tier: 'read',
    description:
      'Extract visible text content of the current page or a CSS selector subtree as plain text. ' +
      'Use for reading long articles/tables without requiring evaluate_script approval. Truncated at 20000 chars.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS selector; default extracts the whole body text.' },
        maxChars: { type: 'number', description: 'Maximum characters to return (default 20000).' },
      },
    },
  },
  {
    name: 'find',
    tier: 'read',
    description:
      'Search the latest snapshot text by case-insensitive substring or regex and return only matching lines with ±3 lines of context. ' +
      'PREFER this over fetching a fresh full snapshot when locating something on a large page. Requires a prior snapshot call.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or regex pattern to search for.' },
        regex: { type: 'boolean', description: 'Treat query as a regular expression (default false).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'click',
    tier: 'write',
    description: 'Click an element located by uid (from snapshot, preferred) or CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        uid: UID_PROP,
        selector: { type: 'string', description: 'CSS selector of the element to click.' },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
    },
  },
  {
    name: 'fill',
    tier: 'write',
    description: 'Type text into an input/textarea located by uid (from snapshot, preferred) or CSS selector (replaces existing value).',
    inputSchema: {
      type: 'object',
      properties: {
        uid: UID_PROP,
        selector: { type: 'string', description: 'CSS selector of the input element.' },
        value: { type: 'string', description: 'Text to enter.' },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ['value'],
    },
  },
  {
    name: 'fill_form',
    tier: 'write',
    description:
      'Fill multiple form fields in a single call (each field: uid or selector + value). ' +
      'PREFER this over multiple separate fill calls when several fields must be filled.',
    inputSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          description: 'Fields to fill, in order.',
          items: {
            type: 'object',
            properties: {
              uid: UID_PROP,
              selector: { type: 'string', description: 'CSS selector of the input element.' },
              value: { type: 'string', description: 'Text to enter.' },
            },
            required: ['value'],
          },
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ['fields'],
    },
  },
  {
    name: 'scroll_page',
    tier: 'write',
    description: 'Scroll the page in a direction by a pixel amount.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number', description: 'Pixels to scroll (default 600).' },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ['direction'],
    },
  },
  {
    name: 'go_back',
    tier: 'write',
    description: 'Navigate back in the current page history.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'go_forward',
    tier: 'write',
    description: 'Navigate forward in the current page history.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'reload',
    tier: 'write',
    description: 'Reload the current page (waits for DOM content loaded).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'new_page',
    tier: 'write',
    description: 'Open a new managed-browser tab and make it the active page of this session. Optional url: load after creation.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Optional absolute http(s) URL to load in the new tab.' } },
    },
  },
  {
    name: 'close_page',
    tier: 'write',
    description: 'Close a page by index from list_pages. The last open page cannot be closed.',
    inputSchema: {
      type: 'object',
      properties: { index: { type: 'number', description: 'Page index from list_pages (0-based).' } },
      required: ['index'],
    },
  },
  {
    name: 'wait_for',
    tier: 'read',
    description:
      'Wait until the given text or CSS selector is visible on the current page. Use after clicks/navigation instead of repeatedly taking snapshots. ' +
      'Either text or selector is required. Timeout defaults to 10000ms.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Case-sensitive substring to wait for in the page text.' },
        selector: { type: 'string', description: 'CSS selector to wait for (visible state).' },
        timeoutMs: { type: 'number', description: 'Maximum wait in milliseconds (default 10000).' },
      },
    },
  },
  {
    name: 'click_at',
    tier: 'write',
    description:
      'Click at page coordinates (CSS pixels, the coordinate space of take_screenshot). ' +
      'PREFER uid from snapshot when available; use this for visual grounding or canvas/custom-drawn UI.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate. Default space: latest screenshot pixels (auto-scaled back to CSS viewport).' },
        y: { type: 'number', description: 'Y coordinate. Default space: latest screenshot pixels (auto-scaled back to CSS viewport).' },
        space: {
          type: 'string',
          enum: ['shot', 'css'],
          description: "Coordinate space: 'shot' = latest screenshot pixels (default, auto-scaled); 'css' = page CSS/viewport pixels.",
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'hover',
    tier: 'read',
    description:
      'Hover the mouse over an element (uid/selector) or page coordinates without clicking. ' +
      'Use to reveal menus/tooltips before snapshot or click.',
    inputSchema: {
      type: 'object',
      properties: {
        uid: UID_PROP,
        selector: { type: 'string', description: 'CSS selector of the element to hover.' },
        x: { type: 'number', description: 'X coordinate (same shot/css space rules as click_at).' },
        y: { type: 'number', description: 'Y coordinate (same shot/css space rules as click_at).' },
        space: {
          type: 'string',
          enum: ['shot', 'css'],
          description: "Coordinate space: 'shot' = latest screenshot pixels (default, auto-scaled); 'css' = page CSS/viewport pixels.",
        },
      },
    },
  },
  {
    name: 'upload_file',
    tier: 'write',
    description: 'Upload a local file into a file input located by CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the file input.' },
        path: { type: 'string', description: 'Absolute local path of the file to upload.' },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ['selector', 'path'],
    },
  },
  {
    name: 'press_key',
    tier: 'write',
    description: 'Press a key or key combination (e.g. Enter, Tab, Control+A, F5, ArrowDown).',
    inputSchema: {
      type: 'object',
      properties: { keys: { type: 'string', description: 'Key or combination to press.' } },
      required: ['keys'],
    },
  },
  {
    name: 'scroll_to_text',
    tier: 'write',
    description: 'Scroll the first element containing the given text into view.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to scroll to.' },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ['text'],
    },
  },
  {
    name: 'take_screenshot',
    tier: 'read',
    description: 'Capture a compressed JPEG screenshot of the current page (viewport-sized).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'evaluate_script',
    tier: 'write',
    description: 'Evaluate a JavaScript expression in the page and return its (truncated) result.',
    inputSchema: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'JavaScript expression to evaluate.' },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ['script'],
    },
  },
  {
    name: 'list_pages',
    tier: 'read',
    description:
      'List pages of this session (index, url, title, active, origin): managed browser tabs (origin="browser") ' +
      'plus CDP-attached desktop app windows (origin="app", with app label).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'select_page',
    tier: 'read',
    description:
      'Select a page by index from list_pages as the target of subsequent tools. ' +
      'Adopted existing pages are never closed on session release; pages created by this session are closed.',
    inputSchema: {
      type: 'object',
      properties: { index: { type: 'number', description: 'Page index from list_pages (0-based).' } },
      required: ['index'],
    },
  },
];

export function toolDef(name: string): BrowserToolDef | undefined {
  return BROWSER_TOOLS.find((t) => t.name === name);
}

// ---------------------------------------------------------- 参数预校验

/**
 * 工具参数预校验（在 Chrome 启动前调用）：参数非法直接返回错误消息，
 * undefined 表示通过。集中所有"参数缺失/非法应直接拒绝、不应触发 Chrome
 * 启动"的校验，避免 agent 探测性调用（如空 URL 的 navigate_page）拉起
 * 空白 Chrome 后无后续动作。
 *
 * 设计取舍：只校验"参数缺失/类型非法"等硬错误；语义级校验（如 uid 是否
 * 有效、URL 是否在白名单）依赖页面状态或属审批分级，仍走 decideGate /
 * run() 内的运行时校验。run() 内的对应校验保留作防御性双保险。
 */
export function validateArgs(def: BrowserToolDef, args: Record<string, unknown>): string | undefined {
  switch (def.name) {
    case 'navigate_page': {
      const url = typeof args.url === 'string' ? args.url : '';
      if (!url) return 'navigate_page 需要 url 参数';
      if (!/^https?:\/\//i.test(url)) return '仅允许 http(s) 导航（file:/javascript: 等被禁止）';
      return undefined;
    }
    case 'find': {
      const query = typeof args.query === 'string' ? args.query : '';
      if (!query) return 'find 需要 query 参数';
      return undefined;
    }
    case 'extract_content':
      return undefined;
    case 'click': {
      const hasUid = typeof args.uid === 'number';
      const hasSelector = typeof args.selector === 'string' && args.selector.length > 0;
      if (!hasUid && !hasSelector) return 'click 需要 uid 或 selector 参数';
      return undefined;
    }
    case 'fill': {
      const hasUid = typeof args.uid === 'number';
      const hasSelector = typeof args.selector === 'string' && args.selector.length > 0;
      if (!hasUid && !hasSelector) return 'fill 需要 uid 或 selector 参数';
      return undefined;
    }
    case 'fill_form': {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      if (!fields.length) return 'fill_form 需要非空 fields 数组';
      return undefined;
    }
    case 'select_page':
    case 'close_page': {
      const index = args.index;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        return def.name + ' 需要非负整数 index 参数（来自 list_pages）';
      }
      return undefined;
    }
    case 'new_page': {
      const url = typeof args.url === 'string' ? args.url : '';
      if (url && !/^https?:\/\//i.test(url)) return 'new_page 的 url 仅允许 http(s)';
      return undefined;
    }
    case 'wait_for': {
      const hasText = typeof args.text === 'string' && args.text.length > 0;
      const hasSelector = typeof args.selector === 'string' && args.selector.length > 0;
      if (!hasText && !hasSelector) return 'wait_for 需要 text 或 selector 参数';
      return undefined;
    }
    case 'click_at': {
      if (typeof args.x !== 'number' || !Number.isFinite(args.x) || typeof args.y !== 'number' || !Number.isFinite(args.y)) {
        return 'click_at 需要有效的 x/y 坐标';
      }
      return undefined;
    }
    case 'hover': {
      const hasUid = typeof args.uid === 'number';
      const hasSelector = typeof args.selector === 'string' && args.selector.length > 0;
      const hasCoord = typeof args.x === 'number' && typeof args.y === 'number';
      if (!hasUid && !hasSelector && !hasCoord) return 'hover 需要 uid、selector 或 x/y 之一';
      return undefined;
    }
    case 'press_key':
    case 'scroll_to_text':
    case 'upload_file': {
      if (def.name === 'upload_file') {
        if (typeof args.selector !== 'string' || !args.selector) return 'upload_file 需要 selector 参数';
        if (typeof args.path !== 'string' || !args.path) return 'upload_file 需要 path 参数';
        return undefined;
      }
      const key = def.name === 'press_key' ? 'keys' : 'text';
      if (typeof args[key] !== 'string' || !String(args[key]).length) return def.name + ' 需要 ' + key + ' 参数';
      return undefined;
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------- 域名白名单

/** navigate 白名单匹配：条目为小写主机名；`*.example.com` 匹配 example.com
 *  本身及其任意子域。 */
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

// ---------------------------------------------------------- 审批分级

export type GateDecision = { decision: 'allow' } | { decision: 'approve'; reason: string };

/**
 * 动作出口闸口（纯判定，执行在 BrowserService）：
 * - read → 放行（只读动作在各 PermissionMode 下均无副作用）；
 * - navigate → 目标主机在白名单内放行，否则强制审批（导航改变页面状态
 *   且有钓鱼风险，不算只读）；
 * - write → 必须审批。
 */
export function decideGate(def: BrowserToolDef, args: Record<string, unknown>, navWhitelist: string[]): GateDecision {
  if (def.tier === 'read') return { decision: 'allow' };
  if (def.tier === 'navigate') {
    const url = typeof args.url === 'string' ? args.url : '';
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      /* 非法 URL 按白名单外处理 → 审批 */
    }
    if (host && hostMatchesWhitelist(host, navWhitelist)) return { decision: 'allow' };
    return { decision: 'approve', reason: host ? `导航目标 ${host} 不在域名白名单内` : `导航地址非法：${url}` };
  }
  return { decision: 'approve', reason: '写动作必须经用户审批' };
}

// ---------------------------------------------------------- 本会话允许（审批记忆）与免审批档

/** 审批记忆容量上限（超出 FIFO 淘汰，防膨胀）。 */
export const GRANT_MEMORY_MAX = 500;

/**
 * 「本会话允许」授权记忆键（粒度决定放行范围）：
 * - write 工具：`${sessionId}|tool:${def.name}`（按工具粒度 —— 允许 click ≠
 *   允许 evaluate_script）；
 * - navigate 白名单外：`${sessionId}|nav:${host}`（URL 取小写主机名；非法 URL
 *   不可归键，永远逐次审批）；
 * - read → undefined（本就不审批，无需记忆）。
 */
export function grantKey(sessionId: string, def: BrowserToolDef, args: Record<string, unknown>): string | undefined {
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
  return undefined;
}

/** 免审批档判定：仅明确的免审批档（auto/yolo，与引擎适配器口径一致）且不在 plan
 *  期间通透；default 及 plan（只读意图）一律照旧审批。plan 已拆为独立开关（2026-08）。 */
export function isAutoApproveMode(mode: PermissionMode | undefined, planMode?: boolean): boolean {
  return planMode !== true && (mode === 'auto' || mode === 'yolo');
}

/** 「本会话允许」授权记忆：内存 Map（不持久化，stop 时清空、releaseSession
 *  按 `${sessionId}|` 前缀清键），cap GRANT_MEMORY_MAX 条、超出 FIFO 淘汰。 */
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

  get size(): number {
    return this.granted.size;
  }
}

// ---------------------------------------------------------- 敏感字段

const SENSITIVE_RE = /pass(word)?|pwd|cvv|cvc|cc[-_]|credit|card|pay(ment)?|alipay|wechat|银行|支付|密码/i;

/** type 目标是否 password/支付类字段（审批卡片高亮警示用）。
 *  输入为目标元素的属性快照（type/name/id/autocomplete/aria-label/placeholder）。 */
export function isSensitiveTarget(attrs: Record<string, string | null | undefined>): boolean {
  if ((attrs.type ?? '').toLowerCase() === 'password') return true;
  return ['name', 'id', 'autocomplete', 'aria-label', 'placeholder'].some((k) => SENSITIVE_RE.test(attrs[k] ?? ''));
}

// ---------------------------------------------------------- 摘要（日志/审批卡共用）

/** 动作的人类可读摘要 —— 输入文本只给长度，绝不携带内容（日志与审批卡
 *  共用同一摘要，天然满足「正文不落盘」。 */
export function summarizeArgs(tool: string, args: Record<string, unknown>): string {
  const target = formatTarget(args);
  switch (tool) {
    case 'navigate_page':
      return `导航 → ${typeof args.url === 'string' ? args.url : '(无效 URL)'}`;
    case 'snapshot': {
      const bits: string[] = [];
      if (typeof args.depth === 'number') bits.push(`depth=${args.depth}`);
      if (typeof args.target === 'number') bits.push(`target=uid${args.target}`);
      if (args.interestingOnly === false) bits.push('全量');
      return `快照${bits.length ? `（${bits.join(' ')}）` : ''}`;
    }
    case 'find': {
      const len = typeof args.query === 'string' ? args.query.length : 0;
      return `查找${args.regex === true ? '正则' : '文本'}（${len} 字符）`;
    }
    case 'extract_content':
      return typeof args.selector === 'string' && args.selector
        ? `抽取正文（selector ${truncate(args.selector, 120)}）`
        : '抽取页面正文';
    case 'click':
      return `点击 ${target}`;
    case 'fill': {
      const len = typeof args.value === 'string' ? args.value.length : 0;
      return `输入 ${target}（${len} 字符）`;
    }
    case 'fill_form': {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      const targets = fields
        .slice(0, 3)
        .map((f) => formatTarget((f ?? {}) as Record<string, unknown>))
        .join(', ');
      const more = fields.length > 3 ? ` 等` : '';
      return `批量填写 ${fields.length} 个字段（${targets}${more}）`;
    }
    case 'scroll_page':
      return `滚动 ${String(args.direction ?? 'down')} ${typeof args.amount === 'number' ? args.amount : 600}px`;
    case 'go_back':
      return '后退';
    case 'go_forward':
      return '前进';
    case 'reload':
      return '刷新页面';
    case 'new_page':
      return typeof args.url === 'string' && args.url ? `新建标签页并导航 ${args.url}` : '新建标签页';
    case 'close_page':
      return `关闭标签页 index=${typeof args.index === 'number' ? args.index : '(无效)'}`;
    case 'wait_for': {
      const target = typeof args.selector === 'string' && args.selector ? args.selector : typeof args.text === 'string' ? `文本（${args.text.length} 字符）` : '(无目标)';
      return `等待 ${target} 可见`;
    }
    case 'click_at':
      return `坐标点击 (${typeof args.x === 'number' ? args.x : '?'},${typeof args.y === 'number' ? args.y : '?'})`;
    case 'hover':
      return `悬停 ${target}`;
    case 'press_key':
      return `按键 ${typeof args.keys === 'string' ? args.keys : '(无按键)'}`;
    case 'upload_file':
      return `上传文件 ${typeof args.path === 'string' ? args.path : '(无路径)'} → ${formatTarget(args)}`;
    case 'scroll_to_text': {
      const len = typeof args.text === 'string' ? args.text.length : 0;
      return `滚动到文本（${len} 字符）`;
    }
    case 'take_screenshot':
      return '截图（jpeg 压缩）';
    case 'evaluate_script': {
      const len = typeof args.script === 'string' ? args.script.length : 0;
      return `执行脚本（${len} 字符）`;
    }
    case 'list_pages':
      return '列出标签页';
    case 'select_page':
      return `切换标签页 index=${typeof args.index === 'number' ? args.index : '(无效)'}`;
    default:
      return tool;
  }
}

/** 动作目标摘要：uid 或 selector（uid 优先，与执行语义一致）。 */
function formatTarget(args: Record<string, unknown>): string {
  if (typeof args.uid === 'number') return `uid=${args.uid}`;
  if (typeof args.selector === 'string' && args.selector) return args.selector;
  return '(无目标)';
}
