/**
 * ToolRow — 桌面流内核的「折叠行分派」：思考 → 同签名快照（`repeat > 1`）→ 工具。
 *
 * 主对话（`MessageList.CollapsedRow`）与子代理转录（`SubagentTranscript.RowLine`）
 * 原本各有一份逐字同构的分派；这里收成唯一实现，两端差异全部经三个插槽注入：
 * - `renderThinking`：主对话的思考块是**受控**展开（父级跨 active 边界持有开合态），
 *   转录是**非受控**（组件自持），差异留在调用点；
 * - `renderSnapshot`：`×N` 行的 `entries` 由本件过滤成纯工具条目后透传，
 *   `repeat` 原样给渲染方显示计数（转录侧还要先经 `asToolCall` 收口）；
 * - `renderTool`：shell → `ShellCard`、其余 → `ToolLine` 的选择留在调用点。
 *
 * 本件不 import 任何宿主组件、store、i18n（依赖方向由
 * `test/streamKernel.imports.test.ts` 守门，设计 §3.5）—— 内核只做分派，
 * 具体渲染件一律插槽。
 */
import type { ReactNode } from 'react';

import type { CollapsedRow } from '@shared/turnFold';

export function ToolRow<TThink extends { kind: string }, TTool extends { kind: string }>({
  row,
  renderThinking,
  renderSnapshot,
  renderTool,
}: {
  row: CollapsedRow<TThink | TTool>;
  renderThinking: (entry: TThink) => ReactNode;
  renderSnapshot: (runs: TTool[], repeat: number) => ReactNode;
  renderTool: (entry: TTool) => ReactNode;
}): ReactNode {
  const first = row.entries[0]!;
  // 先判思考、再判快照、最后落到工具 —— 与两端原实现的分派顺序逐字一致
  // （思考行不参与快照折叠，`collapseSnapshotRuns` 对 thinking 恒给 `repeat = 1`）。
  if (first.kind === 'thinking') return renderThinking(first as TThink);
  if (row.repeat > 1) {
    const runs = row.entries.filter((e): e is TTool => e.kind === 'tool_call');
    return renderSnapshot(runs, row.repeat);
  }
  return renderTool(first as TTool);
}
