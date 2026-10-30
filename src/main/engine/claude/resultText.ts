/**
 * `tool_result.content` → 卡片正文（数据层归一；显示层再折叠）。
 *
 * ToolSearch（2.1.304 起自定义网关下默认开启）的结果是 tool_reference 块：
 * `{"type":"tool_reference","tool_name":"mcp__…"}`。只取工具名 —— 整块交给通用卡
 * 会渲染成 JSON，而工具定义正文不属于这里该展示的内容。
 */
export function extractResultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content as Array<Record<string, unknown>>) {
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'tool_reference') {
      const name = typeof item.tool_name === 'string' ? item.tool_name : typeof item.name === 'string' ? item.name : undefined;
      if (name) parts.push(name);
    }
  }
  return parts.length ? parts.join('\n') : undefined;
}
