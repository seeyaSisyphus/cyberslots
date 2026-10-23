// 移动端 SubagentResultSection 只是 `@shared-ui/components/SubagentResultSectionView` 的薄 re-export
// （唯一真源在共享层）。公开名 `SubagentResultSummary` 仍留在宿主 `./SubagentTranscript`：两端公开名
// 未统一（桌面 SubagentSection / 移动 SubagentResultSummary），故注册表只登记共享导出名，不登记
// publicExports —— 端内适配器（useT 文案 + renderMarkdown 注入）就留在各自宿主的公开函数里。
export { SubagentResultSectionView } from '@shared-ui/components/SubagentResultSectionView';
