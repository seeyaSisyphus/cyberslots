/**
 * SubagentNameBadge — 子代理名徽标（dsh `subagent/catalog` v3 的 `name`）。
 *
 * 为什么单独成件：名字徽标是**纯展示叶子**，放进 `MessageItem.tsx` 的 TaskCard 会
 * 给这个已接近体量上限的宿主再加分支（arch-budget 棘轮，契约 452）。条件与样式
 * 收在这里，宿主只做一次无分支的组件挂载。
 *
 * 旧引擎 / 历史卡没有 name（`undefined`），或 legacy 批量卡（名字是 last-writer
 * 单成员值）→ 不渲染，卡面零变化。
 */
export function SubagentNameBadge({ name, legacy }: { name?: string; legacy?: boolean }): JSX.Element | null {
  if (legacy === true || !name) return null;
  return (
    <span
      className="max-w-[9rem] shrink-0 truncate rounded bg-bg-hover px-1 font-mono text-[10px] text-ink-faint"
      title={name}
    >
      {name}
    </span>
  );
}
