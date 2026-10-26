/**
 * ModelList — 双端模型选择共用的**列表渲染件**（手机端）。
 *
 * 由来：对话内「模型 & 思考深度」抽屉里的模型列表原本是 `SessionToolbar` 的内联 JSX，
 * 设置页的子代理角色选择器则走通用 `SelectSheet` 的平铺列表 —— 同一份「模型目录 +
 * provider 分组 + 当前项勾选」在两处各写一遍，样式与分组口径随之分叉（2026-10-17
 * 用户实测：子代理选择器没有 provider 分类）。本组件把**列表本身**收成单一实现：
 *
 *  · 分组 = 调用方给的 `group`（手机端统一口径：引擎权威 provider 优先，缺条目
 *    才回落 slug 的 `provider/` 前缀 —— 见 `modelSlugProvider`）；
 *  · 组头等宽小字（`font-mono`，与桌面/对话内一致），空 group 不渲染组头；
 *  · 当前项 = 强调色 + 右侧 ✓（**不是**整行底色：模型列表的选中态是「当前值」，
 *    与通用选择器的「高亮候选」语义不同）。
 *
 * 纯展示件：不做搜索、不做 haptics、不负责关闭抽屉 —— 那些属于外层（`SelectSheet`
 * 或对话内抽屉），保持本组件可被任意容器复用。
 */

export interface ModelListItem {
  /** 模型标识（选择回传值）。 */
  value: string;
  /** 展示名（调用方按引擎口径格式化；不在此处切分 provider）。 */
  label: string;
  /** provider 分组键；空串/缺省 = 不分组。 */
  group?: string;
  disabled?: boolean;
}

export interface ModelListProps {
  items: readonly ModelListItem[];
  /** 当前生效值（高亮 + ✓）。 */
  current?: string;
  onPick: (value: string) => void;
  className?: string;
}

/** 模型 id → provider 分组键。**优先引擎权威表**（`runtime.models.providers`）：
 *  kimi 的模型 id 可能是 config.toml 的用户别名键（`GLM 5.3` 这类无 `/` 前缀），
 *  按前缀分组会把同一 provider 拆成「无组头的中间块」；有表项时以它为准。
 *  缺省回落 `provider/model` 的第一个 `/` 之前；无斜杠的槽位（claude 别名、
 *  `inherit`）返回空串 = 不分组。 */
export function modelSlugProvider(value: string, providers?: Record<string, string>): string {
  const known = providers?.[value];
  if (known) return known;
  const slash = value.indexOf('/');
  return slash > 0 ? value.slice(0, slash) : '';
}

/** 按 group 归并，保持**首次出现顺序**（目录顺序即引擎顺序，不重排）。 */
export function groupModelItems(items: readonly ModelListItem[]): { group: string; items: ModelListItem[] }[] {
  const map = new Map<string, ModelListItem[]>();
  for (const item of items) {
    const group = item.group ?? '';
    const list = map.get(group) ?? [];
    list.push(item);
    map.set(group, list);
  }
  return Array.from(map.entries()).map(([group, list]) => ({ group, items: list }));
}

export function ModelList({ items, current, onPick, className = '' }: ModelListProps): JSX.Element {
  const groups = groupModelItems(items);
  return (
    <div className={`divide-y divide-line/40 ${className}`} data-model-list="">
      {groups.map((g) => (
        <div key={g.group || '__ungrouped__'} className="py-1.5">
          {g.group && (
            <div className="px-2 pb-1 pt-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink-faint">
              {g.group}
            </div>
          )}
          {g.items.map((m) => {
            const isCurrent = m.value === current;
            return (
              <button
                key={m.value}
                type="button"
                disabled={m.disabled}
                onClick={() => {
                  if (!m.disabled) onPick(m.value);
                }}
                className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-[12.5px] transition active:bg-bg-hover ${
                  isCurrent ? 'font-semibold text-accent' : 'text-ink'
                } ${m.disabled ? 'cursor-not-allowed opacity-40' : ''}`}
              >
                <span className="min-w-0 flex-1 truncate">{m.label}</span>
                {isCurrent && <span className="shrink-0 text-[11px] text-accent">✓</span>}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
