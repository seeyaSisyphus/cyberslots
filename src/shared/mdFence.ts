/**
 * mdFence — 模型产出 markdown 的「未闭合代码围栏」源级检测（纯函数）。
 *
 * 背景：CommonMark 里未闭合的 ``` 围栏会把其后所有内容（含后续正文段落）
 * 吞进同一个代码块直到文本末尾。触发场景：流式中闭栏未到达、回合被打断/
 * 引擎中途出错、模型漏写闭栏、代码内容里出现 ``` 把外层围栏提前闭合造成
 * 级联错配。后果：MdPre 统计到的「行数」是整个伪巨型块，远超
 * codeCollapseThreshold → 自动折叠成 4 行预览 —— 观感即「三四行的短代码
 * 也被折叠了，阈值时灵时不灵」（阈值判定本身没有错，错的是被统计的对象）。
 *
 * 修复：在渲染前对源文本做行级围栏扫描（规则对齐 CommonMark：缩进 ≤3
 * 空格才算围栏行、反引号围栏 info string 不允许再含反引号、闭栏须同字符
 * 且长度 ≥ 开栏、后随仅空白），把「源文本存在未闭合围栏」经 context 下发
 * 给 MdPre —— 此时该消息内的代码块一律禁用自动折叠：伪块的内容边界本就
 * 不可信，把它藏进 4 行预览只会放大错误；正常闭合的长代码不受影响。
 *
 * 已知边界：列表项容器缩进、blockquote 前缀（"> ```"）不做上下文分析，
 * 极端嵌套下可能误报「未闭合」—— 误报的方向是多显示不折叠，安全。
 *
 * 唯一真源：桌面 src/renderer/src/mdFence.tsx 与手机端 mobile/src/components/mdFence.tsx
 * 只保留 context / MdFenceScope 组件壳，纯函数一律从这里 import；
 * 本文件零平台依赖（无 react / DOM / node 内置）。
 */

/** 行首围栏行（含 info string）：0–3 空格缩进 + ≥3 个 ` 或 ~；尾部容忍
 *  空白与 CRLF 残留的 \r（split('\n') 后挂在行尾，而 JS 的 . 不匹配 \r）。 */
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)[ \t]*\r?$/;

/** 源文本扫描：扫完仍处于开栏状态 → 存在未闭合围栏。O(n)，流式增量可承受。 */
export function hasUnclosedFence(text: string): boolean {
  let openChar = '';
  let openLen = 0;
  for (const line of text.split('\n')) {
    const m = FENCE_LINE_RE.exec(line);
    const fence = m?.[1];
    if (!fence) continue;
    const ch = fence[0];
    if (!ch) continue;
    const info = m[2] ?? '';
    if (!openChar) {
      // 开栏：反引号围栏的 info string 不允许再出现反引号（否则非围栏）。
      if (ch === '`' && info.includes('`')) continue;
      openChar = ch;
      openLen = fence.length;
    } else if (ch === openChar && fence.length >= openLen && info.trim() === '') {
      // 闭栏：同字符、长度不短于开栏、后随仅空白（兼容 CRLF 残留的 \r）。
      openChar = '';
      openLen = 0;
    }
  }
  return openChar !== '';
}

/** 围栏碎片行：完整围栏行（≥3 同字符，允许 info string）。 */
const FENCE_ONLY_LINE_RE = /^(`{3,}|~{3,})/;
/** 不足围栏长度的纯刻度碎片行（1–2 个 ` / ~）。
 *  成因：模型把开栏拆在多个 delta 里吐出，适配层收尾只落了残片 —— 实测事故
 *  `~/.omp` 回合末尾单出一个 `` ` `` 文本段，渲染成悬浮小点挂在「Worked for」
 *  分隔线下（2026-09-19 手机端截图）。1–2 字符的纯刻度行没有可读内容，与
 *  3+ 围栏碎片同类；但不能放宽成 `(`+|~+)` 前缀匹配 —— 那会把 `` ``js ``
 *  这类非围栏行也吞掉，故单独一条「整行仅刻度且不足围栏长度」的精确判据。 */
const TICK_RUN_LINE_RE = /^[`~]{1,2}$/;

/** 判断文本是否只由 Markdown 围栏碎片组成。
 *  这类文本一般是引擎在工具调用之间吐出的裸 ``` / ~~~ 行，
 *  不是真实代码块，渲染出来只会变成空代码块/灰块，并会切断工具分组。 */
export function isFenceOnlyText(text: string): boolean {
  const nonEmpty = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every((line) => FENCE_ONLY_LINE_RE.test(line) || TICK_RUN_LINE_RE.test(line));
}

/** 引擎内部记账文本（整篇都是摘要器信封，没有对话正文）。
 *
 *  实测事故（2026-09-19）：omp 自动压缩（session 文件 `type=compaction` /
 *  `method=snapcompact`）把摘要器要求的 `<analysis>…</analysis><summary>…</summary>`
 *  信封**当普通 assistant 文本吐回会话** —— 8118 字符的「Let me chronologically
 *  analyze this conversation」原样落库成一条 `kind:'text'` 消息，用户看到的是
 *  自己助手在长篇复述内部记账。引擎自身 session 文件逐字节一致（`role:assistant`），
 *  即**引擎产出即如此**，不是适配层串台。
 *
 *  判据（宁可视而不见，绝不吞真正文）：去空白后必须**以 `<analysis>` 开头**且
 *  含 `</analysis>`，其后只能是空、或紧接 `<summary>` 起的信封下半段。
 *  末尾不要求 `</summary>` 闭合 —— 实测事故正是**截断**形态：该条文本止于
 *  `…- \`ThinkSplitter\` (streaming `，`<summary>` 未闭合、余下内容被引擎分到
 *  相邻 thinking 段；若强求闭合则真事故漏修。
 *  信封之外另有开场白（`先说明一下：\n<analysis>…`）或非 `<summary>` 续写
 *  （`<analysis>…</analysis>\n\n这是我的回答`）一律 → false，照常渲染；
 *  闭合的 `</summary>` 之后若仍有正文同样 → false（宁可多显示一段记账，
 *  也不吃掉助手真回答）。 */
export function isEngineBookkeepingText(text: string): boolean {
  const t = text.trim();
  const m = /^<analysis>[\s\S]*?<\/analysis>([\s\S]*)$/.exec(t);
  if (!m) return false;
  const rest = (m[1] ?? '').trim();
  if (!rest) return true;
  if (!rest.startsWith('<summary>')) return false;
  const close = rest.indexOf('</summary>');
  // 未闭合 = 截断信封（正是实测事故形态）；闭合则其后不得再跟正文。
  return close === -1 || rest.slice(close + '</summary>'.length).trim() === '';
}

/** 正文结构性行（判定「围栏后面到底是不是正文」）：ATX 标题 / 表格分隔行。 */
const ATX_HEADING_RE = /^ {0,3}#{1,6} \S/;
const TABLE_SEP_RE = /^\s*\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*$/;

/**
 * 游离围栏修复：模型漏写**开栏**、只写了闭栏时的救正。
 *
 * 背景（2026-09-19 实测事故）：omp 回复画了张 ASCII 示意图，模型把开栏丢了、
 * 闭栏留下 —— 于是那个 ``` 被 CommonMark 当成**开栏**，把其后整篇正文（小标题、
 * 表格、列表）全部吞进一个代码块。落库文本与引擎自身 session 文件逐字节一致
 * （`~/.omp/agent/sessions/*.jsonl`），即**模型产出即如此**，不是适配层丢字。
 *
 * 判定（三重护栏，对 2325 条真实未闭合围栏 + 7910 条 assistant 文本块实测：
 * 命中 3 条、全部为真事故、0 误伤）：
 *  ① 该围栏扫完仍是开栏状态（真闭栏/成对围栏不动）；
 *  ② **紧贴上文**：真开栏必自成一块（文首或前一行空行）；紧接非空行 = 漏写签名
 *     （CommonMark 允许围栏打断段落，故此条单独用不安全，必须叠加 ③）；
 *  ③ 其后确有正文结构（ATX 标题或表格分隔行）—— 代码块里成片出现这些的概率极低，
 *     缺了它宁可不动手（保守方向：漏修 = 维持现状，误修 = 可能吃掉真代码块）。
 *
 * 只摘掉围栏本身，行内其余内容与全部行号原样保留。纯函数、零平台依赖。
 */
export function repairStrayFence(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text;
  const lines = text.split('\n');
  let openChar = '';
  let openLen = 0;
  let openIdx = -1;
  let openCol = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_LINE_RE.exec(lines[i]!);
    const fence = m?.[1];
    if (!fence) continue;
    const ch = fence[0];
    if (!ch) continue;
    const info = m[2] ?? '';
    if (!openChar) {
      if (ch === '`' && info.includes('`')) continue;
      openChar = ch;
      openLen = fence.length;
      openIdx = i;
      openCol = lines[i]!.indexOf(fence);
    } else if (ch === openChar && fence.length >= openLen && info.trim() === '') {
      openChar = '';
      openLen = 0;
      openIdx = -1;
    }
  }
  if (!openChar || openIdx <= 0) return text;
  // ② 真开栏自成一块：紧接非空上文即漏写签名。
  if ((lines[openIdx - 1] ?? '').trim() === '') return text;
  // ③ 尾部必须仍是正文。
  const tail = lines.slice(openIdx + 1);
  if (!tail.some((l) => ATX_HEADING_RE.test(l) || TABLE_SEP_RE.test(l))) return text;
  const line = lines[openIdx]!;
  const m = FENCE_LINE_RE.exec(line);
  const fence = m?.[1] ?? '';
  lines[openIdx] = line.slice(0, openCol) + line.slice(openCol + fence.length);
  return lines.join('\n');
}
