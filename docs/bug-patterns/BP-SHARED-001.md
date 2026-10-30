# BP-SHARED-001：按码元截断劈开 UTF-16 代理对，孤立代理项毒死 codex 整行

- **症状**：含 emoji 的长文本（错误体 / 批注引文 / 页面快照 / 网络响应体 / 赛马工件）经截断后，codex 会话整行解析失败 —— `JSON.stringify` 落成 `\ud83d` 裸转义，Rust `serde_json` 拒收孤立代理转义，直接毒死该行；同一路径落 UTF-8 时变 U+FFFD 实损（emoji 变问号）。表现是「一个表情把整条消息搞挂」，且只在含增补平面字符时偶发。
- **根因**：
  1. **JS 字符串长度按 UTF-16 码元计**：emoji / 增补平面字符占 **2 码元**，裸 `slice(0, max)` 的刀口可能落在代理对中间 → 劈出**孤立代理项**（半个代理对）。
  2. **JS 侧不报错**：`JSON.parse` 能忍孤立代理项，坏串一路流到序列化边界才炸 —— 故障点离根因十万八千里，极难回溯。
  3. **规则散落**：18 处裸 `slice(0, max)` 各自写死上限，没有共同真源，也没有共同回退规则。
  4. **外部字符串源同病**：C# 侧车 `Cap`（标题 80 / 元素名 120 / meta 值 80）用 `Substring` 同样按码元切，`MiniJson.WriteString` 逐字符写行时不识别代理对 —— 侧车自产的坏串主进程侧收口挡不住。
- **修复模式**：
  1. **单一真源**：`@shared/text` 收敛三个原语 —— `cutEnd`（终点前一位是高代理项则退一位）、`cutText`（无标记头侧安全切片）、`cutTail`（尾侧：起点落在低代理项则让一位，绝不以孤立低代理项开头）。`truncate` / `truncateOneLine` 迁至 `cutEnd`（「已截断 N 字符」按**回退后实长**计，不记名义上限）。
  2. **全仓迁移**：18 处裸 slice 刀口逐个换成 `cutText` / `cutTail`，**包括「只截一段」的中间切片点**（这些点不能追加「已截断」标记，但同样会劈代理对 —— 这是最容易漏的一类）。
  3. **外部源同批收口**：C# 侧车 `Cap` 在 `max-1` 处是高代理项时退一位；`MiniJson.WriteString` 成对写出完整代理对，**孤立代理项显式写成 `\uFFFD` 转义**，绝不把原始代理项写进行流。
- **错误示例**：
  ```ts
  // ❌ 刀口劈开代理对 → 孤立代理项
  const head = text.slice(0, 2000);
  const quoted = s.length > 80 ? s.slice(0, 80) + '…' : s;
  ```
  ```csharp
  // ❌ .NET 长度按码元计，Substring 同样会劈开代理对
  private static string Cap(string s, int max) => s.Length <= max ? s : s.Substring(0, max);
  ```
- **正确实现**：
  ```ts
  // ✅ 头侧：切点回退，绝不劈两半
  const head = cutText(text, 2000);
  // ✅ 尾侧：起点让位，绝不以孤立低代理项开头
  const tail = cutTail(text, 400);
  // ✅ 标注记回退后实长
  return `${text.slice(0, cutEnd(text, max))}…[已截断 ${text.length - cutEnd(text, max)} 字符]`;
  ```
  ```csharp
  // ✅ 侧车：封顶回退 + 成对写出
  if (max > 0 && char.IsHighSurrogate(s[max - 1])) return s.Substring(0, max - 1);
  // WriteString：完整代理对原样成对写出；孤立代理项写 \uFFFD 转义
  ```
- **回归锚点/守卫**：
  - 单测：`src/shared/text.test.ts`（10 例：头刀口回退 / 尾刀口让位 / 恰在代理对后完整保留 / 未超限原样）；五个调用点测试文件补 9 例边界用例，逐字断言回退后产物且 `\ud83d` / `\ude00` 不出现（errorDetail 2、selectionChips 2、subagentTranscript 2、planAnnotation 2、engineArtifacts 1）。
  - 规范：契约 456（`docs/agents/process.md`）—— 任何按字符数截断/切片的代码必须走 `@shared/text` 单一真源，外部字符串源（C# 侧车）同批收口。
- **复发提示**：本模式**不限于 `@shared/text` 的调用点** —— 新增任何「按上限截一段」的代码（预览摘录、日志截断、文件名截断、RPC 字段裁剪）都同样适用；判据是「刀口可能落在代理对中间」，与是否经过 `@shared/text` 无关。
- **相关模式**：契约 456（`docs/agents/process.md`）；来源 chrome-devtools-mcp `truncateText`（devtools-frontend `StringUtilities.truncateToCodeUnitLength`）。
