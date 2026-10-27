/**
 * sidebarLayoutStore — 侧栏「布局态 / 可见性态」单一真源。
 *
 * 两类状态：
 *   1. **布局**：宽度 + 就地重命名请求（最终方案步骤 5）；
 *   2. **可见性**：一级 Pinned/Chats 折叠、二级组的「展开更多」分页上限、嵌套分支
 *      折叠集合。这些状态原先各自封在 `Sidebar` / `WorkspaceGroup` / `ArrangedRows`
 *      的组件本地 state 里，导致 `shortcuts.ts` 的 Alt+↑/↓ 序列（flattenVisibleSidebarIds）
 *      看不见它们 —— 折叠/分页遮住的会话仍会被导航命中。上收到本店后，渲染与导航
 *      读同一份真值，才真正实现「渲染树序同源」。
 *
 * 为什么独立成店而不是塞进 chatStore：chatStore 已 33 万字节 / 1190+ 分支，
 * `scripts/arch-budget-guard.mjs` 的体量棘轮对它逐字节记账（契约 452）；纯布局态
 * 与消息/会话领域无关，独立叶子 store 是契约 448 的正解，也让「拖拽逐帧只改内存、
 * 松手才落盘」这类高频写入不惊动会话树订阅者。
 *
 * 宽度契约（最终方案步骤 5）：
 *   · 默认 256px，钳制区间 [224, min(420, 窗口宽 - 520)]；
 *   · localStorage 键 `cs.sidebarWidth` 持久化，非法值回落默认；
 *   · 原生 WebContentsView bounds、浮层 airspace 锚点与 RightDock 放大宽度都订阅它。
 * 可见性态一律**纯内存**（与折叠前的本地 state 一致，不落盘）。
 */

import { create } from 'zustand';

const SIDEBAR_WIDTH_KEY = 'cs.sidebarWidth';
/** 侧栏宽度默认值（双击拖拽条复位目标）。 */
export const SIDEBAR_WIDTH_DEFAULT = 256;
/** 侧栏宽度钳制单一真源（拖拽 / 双击复位 / 持久化读取同源）：
 *  下限 224px；上限 min(420, 窗口宽 - 520) —— 给中间对话区留够保底宽度。 */
export const clampSidebarWidth = (w: number): number => {
  const max = Math.max(224, Math.min(420, window.innerWidth - 520));
  const n = Number.isFinite(w) ? w : SIDEBAR_WIDTH_DEFAULT;
  return Math.round(Math.max(224, Math.min(n, max)));
};

function readSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (!Number.isFinite(raw) || raw <= 0) return SIDEBAR_WIDTH_DEFAULT;
    return clampSidebarWidth(raw);
  } catch {
    return SIDEBAR_WIDTH_DEFAULT;
  }
}

interface SidebarLayoutState {
  /** 侧栏展开宽度（px，224~420 随窗口宽夹紧；localStorage 键 cs.sidebarWidth 持久化）。 */
  sidebarWidth: number;
  /** 设置侧栏宽度（persist=false 供拖拽逐帧跟手，松手时再落盘）。 */
  setSidebarWidth: (width: number, opts?: { persist?: boolean }) => void;
  /** 选中会话的 F2 / 右键「重命名」原位编辑请求（nonce 驱动 SessionRow 切换输入框）。 */
  sidebarRenameRequest: { sessionId: string; nonce: number } | null;
  requestSidebarRename: (sessionId: string) => void;
  /** 一级「置顶对话」折叠态（原 `Sidebar` 本地 state，上收后导航序列同源）。 */
  pinnedCollapsed: boolean;
  setPinnedCollapsed: (collapsed: boolean) => void;
  /** 一级「Chats」折叠态（同上）。 */
  chatsCollapsed: boolean;
  setChatsCollapsed: (collapsed: boolean) => void;
  /** 二级组「展开更多」分页上限（键见 groupLimitKey；缺省 = 默认 10 条）。 */
  groupVisibleLimits: Record<string, number>;
  setGroupVisibleLimit: (key: string, limit: number) => void;
  /** 嵌套分支折叠集合（父会话 id）：与 `ArrangedRows` 渲染完全同源。 */
  collapsedBranches: ReadonlySet<string>;
  toggleBranchCollapsed: (id: string) => void;
  expandBranches: (ids: readonly string[]) => void;
}

export const useSidebarLayoutStore = create<SidebarLayoutState>((set, get) => ({
  sidebarWidth: readSidebarWidth(),
  sidebarRenameRequest: null,
  pinnedCollapsed: false,
  chatsCollapsed: false,
  groupVisibleLimits: {},
  collapsedBranches: new Set<string>(),

  setSidebarWidth(width, opts) {
    const next = clampSidebarWidth(width);
    // 拖拽逐帧只改内存（persist:false），松手/双击时才写 localStorage —— 避免
    // 每帧同步 IO 抖动。持久化失败不影响本次运行内的宽度。
    if (opts?.persist !== false) {
      try {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next));
      } catch {
        /* 存储不可用时静默降级 */
      }
    }
    if (get().sidebarWidth !== next) set({ sidebarWidth: next });
  },

  requestSidebarRename(sessionId) {
    set((s) => ({ sidebarRenameRequest: { sessionId, nonce: (s.sidebarRenameRequest?.nonce ?? 0) + 1 } }));
  },

  setPinnedCollapsed(collapsed) {
    if (get().pinnedCollapsed !== collapsed) set({ pinnedCollapsed: collapsed });
  },

  setChatsCollapsed(collapsed) {
    if (get().chatsCollapsed !== collapsed) set({ chatsCollapsed: collapsed });
  },

  setGroupVisibleLimit(key, limit) {
    const next = Math.max(1, Math.round(limit));
    if (get().groupVisibleLimits[key] === next) return;
    set((s) => ({ groupVisibleLimits: { ...s.groupVisibleLimits, [key]: next } }));
  },

  toggleBranchCollapsed(id) {
    set((s) => {
      const next = new Set(s.collapsedBranches);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { collapsedBranches: next };
    });
  },

  expandBranches(ids) {
    set((s) => {
      if (!ids.some((id) => s.collapsedBranches.has(id))) return s;
      const next = new Set(s.collapsedBranches);
      for (const id of ids) next.delete(id);
      return { collapsedBranches: next };
    });
  },
}));
