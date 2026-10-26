/**
 * layerStore — 浮层作用域的唯一纯 TS 状态源（契约 445 / B+ 方案）。
 *
 * 这里只放「无 React 也能测」的事实：
 * - 两个持久 scope root（window / column）的 DOM 登记；
 * - 每个 scope 独立的单调 seq（只在 open 上升沿分配）；
 * - 已挂载 surface 的登记（供 anyOverlayOpen / topmost 排序）；
 * - scope 解析与 legacy 回退判定；
 * - z class → 优先级。
 *
 * LayerRoot/LayerSurface 只负责把 React 生命周期接到这些函数上。
 * 不依赖 React、不依赖 zustand，root 用 HTMLElement | null。
 */

export type LayerScope = 'column' | 'window';

export interface LayerRoots {
  readonly column: HTMLElement | null;
  readonly window: HTMLElement | null;
}

export interface LayerSurfaceEntry {
  readonly id: string;
  readonly scope: LayerScope;
  readonly priority: number;
  readonly seq: number;
  readonly active: boolean;
  readonly source: string;
}

export interface LayerPlacement {
  readonly scope: LayerScope;
  readonly root: HTMLElement | null;
  /** true 表示目标 scope 没有可用 root，必须走旧 host / 就地 fixed 路径。 */
  readonly legacy: boolean;
}

export interface RegisterLayerSurfaceInput {
  scope: LayerScope;
  priority: number;
  seq: number;
  active: boolean;
  source?: string;
}

let roots: LayerRoots = { column: null, window: null };
const rootListeners = new Set<() => void>();

const seqByScope: Record<LayerScope, number> = { column: 0, window: 0 };

let surfaceCounter = 0;
const surfaces = new Map<string, LayerSurfaceEntry>();

function publishRoots(next: LayerRoots): void {
  roots = next;
  for (const listener of rootListeners) listener();
}

export function subscribeRoots(listener: () => void): () => void {
  rootListeners.add(listener);
  return () => rootListeners.delete(listener);
}

/** useSyncExternalStore 的快照：root 变化时才换新对象。 */
export function getRootsSnapshot(): LayerRoots {
  return roots;
}

export function getRoot(scope: LayerScope): HTMLElement | null {
  return roots[scope];
}

/** 登记 scope root；同一元素重复登记是 no-op。 */
export function setRoot(scope: LayerScope, el: HTMLElement): void {
  if (roots[scope] === el) return;
  publishRoots({ ...roots, [scope]: el });
}

/**
 * 按元素身份清理：只有当前登记的仍是这个 el 时才清空。
 * StrictMode 双跑 / 旧 root 的迟到 cleanup 都不会误删新 root。
 */
export function clearRoot(scope: LayerScope, el: HTMLElement): void {
  if (roots[scope] !== el) return;
  publishRoots({ ...roots, [scope]: null });
}

/** 每个 scope 独立单调递增；1 起，测试 reset 后重新从 1 开始。 */
export function nextLayerSeq(scope: LayerScope): number {
  seqByScope[scope] += 1;
  return seqByScope[scope];
}

/**
 * 解析目标 scope（架构五条规则的前四条；第五条由 placement 的 legacy 表达）：
 * ① mode=window → window；
 * ② 父级 window → window（父 W 提升）；
 * ③ 父级 column → column；
 * ④ 无父级：fallbackScope=window → window，否则按 legacy column；
 * ⑤ 目标 scope 无 root → legacy（root=null）。
 */
export function resolveLayerScope(
  mode: LayerScope,
  parent: LayerScope | null,
  rootsInput: LayerRoots,
  fallbackScope?: LayerScope,
): LayerScope {
  return resolveLayerPlacement(mode, parent, rootsInput, fallbackScope).scope;
}

/**
 * scope + root 的完整解析。`legacy` 只描述落点，不改变 scope 语义：
 * - window legacy → body fixed；
 * - column legacy → overlayHostStore.el 或就地 fixed。
 *
 * 无父级且没有 fallback=window 时，即使页面上恰有 column root，也按架构规则
 * ④ 走 legacy column（独立渲染的旧 ColumnOverlay 不跨树 portal）。
 */
export function resolveLayerPlacement(
  mode: LayerScope,
  parent: LayerScope | null,
  rootsInput: LayerRoots,
  fallbackScope?: LayerScope,
): LayerPlacement {
  let scope: LayerScope;
  let legacyByRule = false;

  if (mode === 'window') {
    scope = 'window';
  } else if (parent === 'window') {
    scope = 'window';
  } else if (parent === 'column') {
    scope = 'column';
  } else if (fallbackScope === 'window') {
    scope = 'window';
  } else {
    scope = 'column';
    legacyByRule = true;
  }

  const root = legacyByRule ? null : rootsInput[scope];
  return { scope, root, legacy: root === null };
}

/** z-40 → 40、z-50 → 50、z-[60] → 60；未知/缺省按 40。 */
export function zPriorityOf(z: string | undefined): number {
  if (!z) return 40;
  const match = /^z-(?:\[(\d+)\]|(\d+))$/.exec(z.trim());
  if (!match) return 40;
  const value = Number(match[1] ?? match[2]);
  return Number.isFinite(value) ? value : 40;
}

export function registerSurface(input: RegisterLayerSurfaceInput): string {
  const id = `layer-surface-${++surfaceCounter}`;
  surfaces.set(id, {
    id,
    scope: input.scope,
    priority: input.priority,
    seq: input.seq,
    active: input.active,
    source: input.source ?? 'overlay',
  });
  return id;
}

export function updateSurface(
  id: string,
  patch: Partial<Pick<LayerSurfaceEntry, 'scope' | 'priority' | 'seq' | 'active' | 'source'>>,
): void {
  const current = surfaces.get(id);
  if (!current) return;
  surfaces.set(id, { ...current, ...patch });
}

export function unregisterSurface(id: string): void {
  surfaces.delete(id);
}

export function getSurfaces(): readonly LayerSurfaceEntry[] {
  return [...surfaces.values()];
}

/** W 优先于 C，其次 priority 高优先，最后 seq 大优先。 */
export function compareLayerOrder(a: LayerSurfaceEntry, b: LayerSurfaceEntry): number {
  const scopeRank = (scope: LayerScope): number => (scope === 'window' ? 2 : 1);
  return (
    scopeRank(a.scope) - scopeRank(b.scope) ||
    a.priority - b.priority ||
    a.seq - b.seq ||
    a.id.localeCompare(b.id)
  );
}

export function topmostSurface(): LayerSurfaceEntry | null {
  const active = [...surfaces.values()].filter((surface) => surface.active);
  if (active.length === 0) return null;
  active.sort(compareLayerOrder);
  return active[active.length - 1] ?? null;
}

/** 供 Ctrl+F 等全局快捷键使用：任一已挂载且 active 的 surface 都算打开。 */
export function anyOverlayOpen(): boolean {
  for (const surface of surfaces.values()) {
    if (surface.active) return true;
  }
  return false;
}

/** 仅测试 / HMR 用。生产组件通过 effect cleanup 注销。 */
export function reset(): void {
  seqByScope.column = 0;
  seqByScope.window = 0;
  surfaceCounter = 0;
  surfaces.clear();
  publishRoots({ column: null, window: null });
}
