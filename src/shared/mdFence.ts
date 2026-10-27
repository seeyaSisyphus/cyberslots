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
/** 合法围栏 info string = 语言标识（```tsx / ```bash / 空）。
 *  只允许 ASCII 标识字符；任何含 CJK、冒号、花括号、引号、空白的「info」都
 *  不是语言名 —— 那是被粘上来的正文（小标题、说明句、工具调用回执）。
 *  空串合法（裸 ``` 开栏）。 */
const LANG_TAG_RE = /^[a-zA-Z0-9#+._-]{0,24}$/;

/**
 * 游离围栏修复：模型把围栏写到不该在的位置时的救正。两种实测形态：
 *
 * 形态 A —— 漏写**开栏**、只写了闭栏（2026-09-19 事故）：omp 回复画了张 ASCII
 * 示意图，模型把开栏丢了、闭栏留下 —— 那个 ``` 被 CommonMark 当成**开栏**，
 * 把其后整篇正文（小标题、表格、列表）全部吞进一个代码块。
 *
 * 形态 B —— 开栏**粘在正文/小标题前面**且全文无闭栏（2026-09-23 事故，用户
 * 截图「怎么正文都跑到代码块里了」）：12 个反引号紧贴 `### 一、…`，CommonMark
 * 把 `### 一、…` 整个当成 info string，其后 2183 字正文（6 标题 / 26 段 / 表格 /
 * 列表）解析成单个 code 节点。
 *
 * 两形态的落库文本都与引擎自身 session 文件逐字节一致，即**模型产出即如此**，
 * 不是适配层丢字。
 *
 * 判定（护栏对真实语料实测，命中全部为真事故、0 误伤）：
 *  ① 该围栏扫完仍是开栏状态（真闭栏/成对围栏不动）；
 *  ② **紧贴上文**：真开栏必自成一块（文首或前一行空行）；紧接非空行 = 形态 A
 *     的漏写签名（CommonMark 允许围栏打断段落，故此条单独用不安全，必须叠加 ③）；
 *  ②b **文首围栏的 info 不是语言标识** = 形态 B。文首没有上文可比（原先
 *     `openIdx <= 0` 直接放行，事故因此漏修），改用 info 判据：合法开栏的 info
 *     只能是语言名（```tsx / ```bash / 空），被粘上来的正文（CJK 句子、小标题、
 *     工具调用回执）不是。只对文首启用 —— 语料普查 435 条未修复的未闭合围栏里
 *     info 非语言标识的全部落在文首（16 条，仅 1 条带正文结构 = 形态 B 事故）；
 *     文中开栏的漏写签名已由 ② 覆盖，不重复放大判定面。
 *  ③ 其后确有正文结构（ATX 标题或表格分隔行）—— 代码块里成片出现这些的概率极低，
 *     缺了它宁可不动手（保守方向：漏修 = 维持现状，误修 = 可能吃掉真代码块）。
 *
 * 只摘掉围栏本身，行内其余内容与全部行号原样保留。纯函数、零平台依赖。
 *
 * ⚠️ 兼容契约：本函数是**旧口径**（仅未闭合围栏 + A/B 形态）的逐字节等价实现，
 * 既有 46 例依赖它。新渲染路径请用 `normalizeMarkdownForRender`（见文件下半段），
 * 它把本函数的 A/B 形态作为自身的一支，并额外覆盖「提前闭合成配平」的形态。
 */
export function repairStrayFence(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text;
  const lines = text.split('\n');
  let openChar = '';
  let openLen = 0;
  let openIdx = -1;
  let openCol = 0;
  let openInfo = '';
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
      openInfo = info;
    } else if (ch === openChar && fence.length >= openLen && info.trim() === '') {
      openChar = '';
      openLen = 0;
      openIdx = -1;
    }
  }
  if (!openChar) return text;
  // ② 真开栏自成一块：紧接非空上文即漏写签名。
  const gluedToPrev = openIdx > 0 && (lines[openIdx - 1] ?? '').trim() !== '';
  // ②b 文首围栏没有上文可比（原先 `openIdx <= 0` 直接放行，实测事故因此漏修）——
  //     改用「info string 到底是不是语言标识」判据：合法开栏的 info 只能是语言名
  //     （```tsx / ```bash / 空），不可能是被粘上来的正文。实测事故（2026-09-23
  //     桌面端截图）：12 个反引号粘着小标题（````````````### 一、…`），info 被当成
  //     语言标识 → 其后 2183 字正文（小标题/表格/列表）整篇吞进一个代码块。
  //     只对**文首**开栏启用：语料普查 435 条未被修复的未闭合围栏里，info 非语言
  //     标识的全部落在文首（16 条，且仅 1 条带正文结构 = 本事故）；文中开栏的漏写
  //     签名已由 ② 的紧贴上文覆盖，不在此重复放大判定面。
  const bogusInfo = openIdx === 0 && !LANG_TAG_RE.test(openInfo.trim());
  if (!gluedToPrev && !bogusInfo) return text;
  // ③ 尾部必须仍是正文。
  const tail = lines.slice(openIdx + 1);
  if (!tail.some((l) => ATX_HEADING_RE.test(l) || TABLE_SEP_RE.test(l))) return text;
  const line = lines[openIdx]!;
  const m = FENCE_LINE_RE.exec(line);
  const fence = m?.[1] ?? '';
  lines[openIdx] = line.slice(0, openCol) + line.slice(openCol + fence.length);
  return lines.join('\n');
}

/* ══════════════════════════════════════════════════════════════════════════
 * 判定层（2026-09-30 根治）：从「语法配平」翻转为「结果校验」
 *
 * 旧口径的致命缺陷（本机真实落库原文逐字节复核，会话 af0ab84c…／消息
 * 202deffe-…，97 行 / 3359 字符）：判据挂在「扫描结束仍未闭合」上 —— 该文本
 * 第 1 行开栏（``` 后粘着整句中文）被第 19 行的**内层**裸闭栏提前闭合，
 * 全文再无未闭合围栏 → 扫描判定「配平」→ 早退、一行不改。实测
 * `hasUnclosedFence(text) === false`、`repairStrayFence(text) === text`（UNCHANGED）。
 * 即：**配平 ≠ 意图正确**。旧判据只问「围栏长什么样、贴不贴上文」（事故签名），
 * 没有一条问「这个块里的内容是代码还是正文」—— 换一种包裹姿势即绕过。
 *
 * 新口径三段式：
 *   ① `analyzeFences` 一遍 O(n) 按 CommonMark 规则产出**全部**配对（含已配平块）
 *      与未配对围栏行 —— 不再以「是否未闭合」作为是否分析的前置；
 *   ② `looksLikeProseBlock`（内容判据，**主判据**）问「这个块里的内容是代码
 *      还是正文」；
 *   ③ 错位签名（动手的必要条件之一，二选一）：(a) 开栏 info 不是合法语言标识；
 *      (b) 开栏未自成一块（紧贴上一非空行）。**② ∧ ③ 同时成立才动手。**
 *
 * 只摘除可疑的那一行围栏本身（保留行内其余文本与全部行号），迭代到不动点
 * （上限 3 轮），每轮「自证后生效」：任一断言失败只回退该轮并记 rejection 事件。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 一条围栏行（开栏或闭栏）的结构化描述。 */
export interface FenceLine {
  /** 行号（0-based，`split('\n')` 口径）。 */
  index: number;
  /** 围栏字符：` 或 ~。 */
  char: string;
  /** 围栏长度（字符个数）。 */
  len: number;
  /** 围栏在行内的起始列（缩进之后）。 */
  col: number;
  /** info string 原文（闭栏通常为空串）。 */
  info: string;
}

/** 一对已配平围栏。 */
export interface FencePair {
  open: FenceLine;
  close: FenceLine;
}

/** `analyzeFences` 的完整结果。 */
export interface FenceAnalysis {
  /** **全部**配对，含已配平的真代码块。 */
  pairs: FencePair[];
  /** 未配对的开栏行（扫完仍未闭合者）。 */
  unpaired: FenceLine[];
  /**
   * 「会被渲染成代码块内容」的行号集合：已配平块的开闭栏之间 + 未配对开栏之后的全部行。
   * 单向不变量 post ⊆ pre 与自证断言①都读它。
   *
   * **惰性**（getter + 首次访问即缓存）：它是 O(总行数) 的 Set 构建，而绝大多数归一
   * 调用**从不进入自证**（无候选直接早退）。eager 化会让每条消息都白付这笔钱 ——
   * 实测 14 万字符长消息上占总耗时的大头。语义与 eager 版完全一致。
   */
  readonly codeLines: Set<number>;
  /** 语义同 `hasUnclosedFence`：存在未配对开栏。 */
  hasUnclosed: boolean;
}

/**
 * 全配对扫描：一遍 O(n) 扫出**全部**围栏配对（含已配平块）与未配对开栏。
 *
 * 与 `hasUnclosedFence` 共用同一套 CommonMark 规则（缩进 ≤3 空格、反引号 info 不得
 * 含反引号、闭栏同字符且长度 ≥ 开栏且后随仅空白），故 `hasUnclosed === unpaired.length > 0`
 * 与该函数恒等价（有单测钉死）。区别只在于**不早退**：配平与否不再决定「要不要分析」。
 */
export function analyzeFences(text: string, presetLines?: string[]): FenceAnalysis {
  const lines = presetLines ?? text.split('\n');
  const pairs: FencePair[] = [];
  const unpaired: FenceLine[] = [];
  let open: FenceLine | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = FENCE_LINE_RE.exec(line);
    const fence = m?.[1];
    if (!fence) continue;
    const ch = fence[0];
    if (!ch) continue;
    const info = m[2] ?? '';
    if (!open) {
      // 开栏：反引号围栏的 info string 不允许再出现反引号（否则非围栏）。
      if (ch === '`' && info.includes('`')) continue;
      open = { index: i, char: ch, len: fence.length, col: line.indexOf(fence), info };
    } else if (ch === open.char && fence.length >= open.len && info.trim() === '') {
      // 闭栏：同字符、长度不短于开栏、后随仅空白（兼容 CRLF 残留的 \r）。
      pairs.push({ open, close: { index: i, char: ch, len: fence.length, col: line.indexOf(fence), info } });
      open = null;
    }
  }
  if (open) unpaired.push(open);

  let codeLinesCache: Set<number> | null = null;
  return {
    pairs,
    unpaired,
    get codeLines(): Set<number> {
      if (codeLinesCache) return codeLinesCache;
      const set = new Set<number>();
      for (const p of pairs) for (let i = p.open.index + 1; i < p.close.index; i++) set.add(i);
      for (const u of unpaired) for (let i = u.index + 1; i < lines.length; i++) set.add(i);
      codeLinesCache = set;
      return set;
    },
    hasUnclosed: unpaired.length > 0,
  };
}

/* ────────────────────────── 内容判据（主判据） ────────────────────────── */

/** 正文自然语言标识：CJK 汉字 / 日文假名 / 韩文音节。代码行几乎不含这些字符，
 *  是本仓语料（中文产品）区分「正文」与「代码」最稳的一根标尺。 */
const NATURAL_LANG_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/** 代码味字符：出现即不当作自然语言标题/段落（中英标点不在此列）。 */
const CODE_CHARS_RE = /[{};=<>|&$\\]/;

/** 代码语境行：形似正文结构但实为代码/元数据，一律不计入「正文结构」。
 *  动机：`# 注释` 与 ATX 标题同形、diff 的 `+++`/`@@` 与水平线同形 —— 不排除
 *  会让「块里到底是不是正文」的判定被代码自身污染。 */
const CODE_CONTEXT_RES: RegExp[] = [
  /^\s*#!/, // shebang
  /^\s*(?:diff --git |index [0-9a-f]{7,}\.\.[0-9a-f]{7,} |@@ )/, // diff 头
  /^\s*[-+]{3} [ab]\//, // diff 文件头（+++ b/x.ts / --- a/x.ts）
  /^\s*---\s*$/, // YAML front matter 分隔线
];

function isCodeContextLine(line: string): boolean {
  return CODE_CONTEXT_RES.some((re) => re.test(line));
}

/** 以 `#` 行为注释而非标题的语言：这些语言里 `# xxx` 是注释，不是 ATX 标题。 */
const HASH_COMMENT_LANGS = new Set([
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'dash', 'ash',
  'python', 'python3', 'py', 'ruby', 'rb', 'perl', 'pl', 'r', 'julia', 'jl',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'properties', 'env', 'gitignore',
  'dockerfile', 'make', 'makefile', 'mk', 'cmake', 'nix', 'elixir', 'ex', 'exs',
  'coffee', 'tcl', 'awk', 'sed', 'ps1', 'powershell', 'pwsh', 'bat', 'cmd', 'reg',
]);

/** ATX 标题（带捕获）：≥2 个 `#`。
 *  为什么要求 ≥2：单个 `# ` 在 shell / Python / conf 里是注释，与正文标题同形；
 *  `##`+ 没有任何主流语言用作行首注释标记，是「这是 Markdown 标题」的强信号。
 *  方向性取舍：宁可漏修（单 `#` 的真标题不动），不可误修（把注释当标题而摘掉真代码围栏）。 */
const ATX_HEADING_CAP_RE = /^ {0,3}(#{2,6})[ \t]+(\S.*)$/;
const ORDERED_ITEM_RE = /^ {0,3}\d{1,3}[.)][ \t]+(\S.*)$/;
const BULLET_ITEM_RE = /^ {0,3}[-*+][ \t]+(\S.*)$/;

/** 该行是否像自然语言（而非代码）。CJK 直接命中；纯英文要求 ≥4 个词且无代码味字符。 */
function looksLikeNaturalLanguageLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (NATURAL_LANG_RE.test(t)) return true;
  if (CODE_CHARS_RE.test(t)) return false;
  if (!/^[A-Za-z]/.test(t)) return false;
  return t.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w)).length >= 4;
}

/** 列表项行 → 条目文字；非列表项返回 null。条目文字须像自然语言才算数。 */
function listItemText(line: string): string | null {
  const m = ORDERED_ITEM_RE.exec(line) ?? BULLET_ITEM_RE.exec(line);
  if (!m) return null;
  const text = m[1] ?? '';
  return looksLikeNaturalLanguageLine(text) ? text : null;
}

/** 正文结构信号（行号相对 body 的 0-based 下标）。 */
export interface ProseSignals {
  /** ATX 标题行（≥2 个 `#` 且标题文字是自然语言）。 */
  headingLines: number[];
  /** 表格分隔行（`|---|---|`）。 */
  tableLines: number[];
  /** 连续 ≥2 条编号/无序列表项（含缩进续行）所覆盖的行。 */
  listLines: number[];
  /** 连续 ≥2 行长自然语言段落所覆盖的行。 */
  paragraphLines: number[];
  /**
   * 供自证断言①复核的**纯结构行**：标题 / 表格分隔行 / 列表**标记行** / 长段落行。
   *
   * 刻意**不含**列表的缩进续行 —— 续行既可能是列表项正文，也可能是嵌在列表项里的
   * ```ts 代码块内容（本方案固化固件正是此形态：`2. …：` 之下缩进 3 空格起一个 ```ts
   * 块）。续行留在代码块里是**正确**渲染，把它算进断言①会让归一读自己的正确结果
   * 为失败、一律回退（实测踩坑）。断言①只问「本该在块外的结构行出来了没」。
   */
  structureLines: number[];
  /** 上述四类中命中的**类数**（0–4）。 */
  hits: number;
}

/**
 * 内容判据：把 body 按行扫描，产出正文结构信号。
 *
 * `lang` 为该块的围栏 info（第一段空白前的标识）；当它是 `#` 注释语言时，
 * `#` 行按注释处理而非标题。
 */
export function detectProseSignals(body: string, lang?: string): ProseSignals {
  const lines = body.split('\n');
  const langKey = (lang ?? '').trim().toLowerCase();
  const hashIsComment = HASH_COMMENT_LANGS.has(langKey);

  const headingLines: number[] = [];
  const tableLines: number[] = [];
  const listLines: number[] = [];
  const paragraphLines: number[] = [];

  // ① ATX 标题 / ② 表格分隔行
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || isCodeContextLine(line)) continue;
    if (!hashIsComment) {
      const m = ATX_HEADING_CAP_RE.exec(line);
      if (m && looksLikeNaturalLanguageLine(m[2] ?? '')) {
        headingLines.push(i);
        continue;
      }
    }
    if (TABLE_SEP_RE.test(line)) tableLines.push(i);
  }

  // ③ 连续 ≥2 条列表项（空行不断开松列表；≥2 空格缩进行视为上一条的续行）
  let run: number[] = [];
  const marks: number[] = [];
  const flushList = (): void => {
    if (run.length >= 2) {
      listLines.push(...run);
      marks.push(...run.filter((i) => listItemText(lines[i]!) !== null));
    }
    run = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    if (isCodeContextLine(line)) {
      flushList();
      continue;
    }
    if (listItemText(line) !== null) {
      run.push(i);
      continue;
    }
    if (/^ {2,}\S/.test(line) && run.length > 0) {
      run.push(i); // 缩进续行：归属上一条
      continue;
    }
    flushList();
  }
  flushList();

  // ④ 连续 ≥2 行长自然语言段落（空行断开；列表项与代码语境行不算）
  let para: number[] = [];
  const flushPara = (): void => {
    if (para.length >= 2) paragraphLines.push(...para);
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const t = line.trim();
    if (!t) {
      flushPara();
      continue;
    }
    const usable =
      t.length >= 20 &&
      !isCodeContextLine(line) &&
      listItemText(line) === null &&
      !/^ {2,}\S/.test(line) &&
      looksLikeNaturalLanguageLine(line);
    if (usable) para.push(i);
    else flushPara();
  }
  flushPara();

  const hits =
    (headingLines.length > 0 ? 1 : 0) +
    (tableLines.length > 0 ? 1 : 0) +
    (listLines.length > 0 ? 1 : 0) +
    (paragraphLines.length > 0 ? 1 : 0);

  const structureLines = [...new Set([...headingLines, ...tableLines, ...marks, ...paragraphLines])].sort(
    (a, b) => a - b,
  );

  return { headingLines, tableLines, listLines, paragraphLines, structureLines, hits };
}

/**
 * 动手阈值：命中的**类数** ≥ 2。
 *
 * 为什么不是「命中任意一类」：单类命中的假阳性面很大 —— 裸围栏里的 ASCII 示意图
 * 与线框稿本身就含成片中文（`│ 🐋 选手 A … │`），会被「长自然语言段落」判成正文；
 * 实测事故（本方案固化固件）则同时含 ATX 标题**与**有序列表两类。
 * 方向性取舍与旧口径一致：宁可漏修，不可误修。
 */
export const PROSE_MIN_HITS = 2;

/** 内容判据（主判据）：块内容是否呈**正文结构**。 */
export function looksLikeProseBlock(body: string, lang?: string): boolean {
  if (!body.trim()) return false;
  return detectProseSignals(body, lang).hits >= PROSE_MIN_HITS;
}

/** 「合法展示 markdown / 纯文本源码」的豁免语言集：这些语言的块**本就该**呈现正文
 *  结构（教程里的 ```markdown 示例），既不作错位签名、也不在兜底自检里降级。 */
export const PROSE_EXEMPT_LANGS = new Set(['markdown', 'md', 'text', 'txt', 'diff', 'mermaid', 'html']);

/**
 * 兜底自检判据（`MdCodeBlock` 消费）：已配平的代码块内容被判为正文、且语言不在
 * 豁免集时，降级为细边框文本段落（**只改外观、不改内容**）。
 *
 * 方向性取舍（写死，勿反转）：宁可「疑似正文的块少一层代码卡外观」，
 * 也不允许「正文被关进代码卡」。
 *
 * 裸围栏（lang 为空）此前一律不降级（ASCII 示意图 / 线框稿是裸围栏的合法展示形态）。
 * 2026-09-30 收窄为**只保护真正依赖等宽对齐的裸块**：模型把**验证摘要**（报告行
 * 集合：`测试：55 passed (8 files)` / `scope:check：0 越界`）包进裸围栏时，会渲染成
 * 标题为「代码」的代码卡（用户报障：会话 60dfb146 回合 15）。此类块由
 * `looksLikeReportBlock` 认定 —— 要求 ≥2 行报告行 ∧ 不含框线/块元素字符 ∧
 * 多空格对齐行 < 2，示意图与对齐日志因此**不受影响**（本机全语料实测：该判据在
 *  2160 个裸围栏上命中 22 个（去重 15 种），全部为报告/清单正文、0 个示意图；
 *  在 2312 个带合法语言标签的块上命中 0 个）。真实环境视觉实证：
 *  `node_modules/electron/dist/electron.exe scripts/_bare-report-probe.cjs`
 *  （离屏渲染报障消息原文 → 无 `.md-code-block`、`[data-md-prose-fallback]` 左竖线
 *  2px、三行摘要逐行保留）。
 *
 * 归一（渲染壳）已把「错位围栏」形态从源头摘除；这一层只兜「围栏用法本身合规、
 * 但内容不是代码」的漏网 —— 只换外观、内容逐字保留。
 */
export function shouldRenderCodeBlockAsProse(body: string, lang?: string): boolean {
  const key = (lang ?? '').trim().toLowerCase();
  if (PROSE_EXEMPT_LANGS.has(key)) return false;
  if (!key) return looksLikeReportBlock(body); // 裸围栏：仅报告行集合降级，示意图/对齐日志保持代码卡
  return looksLikeProseBlock(body, key);
}

/* ─────────── 代码块折叠高度（双端 MdCodeBlock 共用，2026-10-01 实测收口） ─────────── */

/**
 * 折叠态高度公式：`calc(N × 1lh + C)`。
 *
 * 为什么用 `1lh`：折叠态「可见 N 整行 + 第 N+1 行零露头」由 **pre 自身的行盒**
 * 决定（行盒高度 = pre 的 font-size × 行高，两端不同：桌面 pre 不带 font-size、
 * 行盒 25.5px；手机 pre font-size 12px、行盒 ≈21.36px）。任何把行高写死的 px
 * 公式（如旧 `threshold × 1.55 × 12.5 + 10`）都会与实际排版脱节 —— 实测阈值 20
 * 时只露约 15 行、第 16 行被拦腰切一半，按钮却按 20 行报「剩余 2 行」（2026-10-01
 * 用户报障）。`1lh` 由浏览器按 pre 真实行盒解析，双端同一公式、随字体度量自适应。
 *
 * 为什么加常量 C：`max-height` 的裁剪边 = padding box 下沿 − 横向滚动条占用
 * （`clientHeight` 口径）。要让「第 N 行完整、第 N+1 行零像素」，高度需补偿
 * padding-top + border-bottom + 滚动条一半的几何间隙。C 的窗口由真实环境探针
 * 实测（`scripts/_code-fold-probe.cjs` / `scripts/_code-fold-probe-mobile.cjs`，
 * Electron 离屏 dpr=1 + 真实构建 CSS + 四类 22 行块 × 双滚动条态）：
 *   - 桌面 C ∈ [9, 17]，手机 C ∈ [11, 15]（均为「恰 20 行 + 零露头」的实测窗口）；
 *   - 交集 [11, 15] 取中心 → **13**。
 * 改 C 前必须重跑双端探针（窗口随字号/内边距/滚动条宽度漂移）。
 */
export const CODE_COLLAPSE_EXTRA_PX = 13;

/** 折叠态 maxHeight 的 CSS 值（双端唯一实现，严禁各端内联第二份公式）。 */
export function codeCollapseMaxHeight(threshold: number): string {
  return `calc(${threshold} * 1lh + ${CODE_COLLAPSE_EXTRA_PX}px)`;
}

/* ─────────── 适用面：info 为空或非语言标识的已配平块（与审计不变量同口径） ─────────── */

/** 适用面判定（与 `scripts/md-corpus-audit.mjs` 的 `codeNodeInScope` **逐字同口径**）：
 *  围栏 info 为空（裸围栏）或不是合法语言标识（被粘上来的正文 / 工具回执）→ 在适用面内。
 *  带合法语言标签的块（```ts / ```bash / …）**不在**适用面内 —— 显式语言标签是模型意图，
 *  而 `#` 注释等会与正文结构同形，纳入会让真代码块永远违规（`--assert` 硬 0 不可达）。 */
export function isProseScopeInfo(infoRaw: string | undefined): boolean {
  const t = (infoRaw ?? '').trim();
  if (t === '') return true; // 裸围栏
  return !LANG_TAG_RE.test(t); // 非语言标识（粘上来的中文 / 回执）
}

/**
 * 「适用面内存在正文块」判据 —— 审计不变量 `scanTextForViolations` 的**同口径实现**
 * （本函数为唯一真源，脚本侧复用，杜绝第二份口径）。
 *
 * 语义：存在**已配平**的、info 在适用面内的代码块，其内容被判为正文结构 → true。
 * 即「这段文本存在『正文被关进代码块』的嫌疑」。
 *
 * ⚠️ 只判**已配平块**（不含未配对开栏）——未配对开栏在流式期间是常态，判它会逐帧翻转。
 * ⚠️ `lang` 传 **info 原文**（非 `langTokenOf`），与审计脚本 `detectProseSignals(n.body, n.lang)`
 *    逐字对齐：多 token info 且首 token 命中 `#` 注释语言时（如 ```` ```py 示例 ````），
 *    两者对 `#` 行的归类必须一致，否则本支自证与 `--assert` 计数会一红一绿（假绿/假红）。
 */
export function hasInScopeProseBlock(text: string): boolean {
  const lines = text.split('\n');
  const a = analyzeFences(text, lines);
  for (const p of a.pairs) {
    if (!isProseScopeInfo(p.open.info)) continue;
    const body = lines.slice(p.open.index + 1, p.close.index).join('\n');
    if (looksLikeProseBlock(body, p.open.info)) return true;
  }
  return false;
}

/* ─────────────── 报告行（裸围栏验证摘要 → 兜底降级的第 5 类信号） ─────────────── */

/** 报告行：形如 `标签：值` 的一行（标签无空白、≤24 字）。
 *  为什么单列一类信号：模型常把**验证摘要**包进裸围栏 ——
 *  `测试：55 passed (8 files)` / `typecheck：node / web / mobile 三组全部零错误` /
 *  `scope:check：0 越界`。这类行既够不到「长自然语言段落」（含冒号与英文术语，
 *  整行长度虽够但被段落判据的其它条件挡下时只剩 1 类命中），也不构成列表 ——
 *  实测该块在现有四类信号里只命中 1 类（长段落），够不到 `PROSE_MIN_HITS`。
 *  用户报障实证（会话 60dfb146「跨端性能监控设计」回合 15）：三行摘要被渲染成
 *  标题为「代码」的代码卡。 */
const REPORT_LABEL_RE = /^ {0,3}[^\s:：]{1,24}[:：][ \t]*\S/;

/** 报告行里出现即视为「代码/数据」而非自然语言正文的字符。
 *  合法摘要行（`测试：55 passed (8 files)` / `scope:check：0 越界`）不含它们 ——
 *  连字符 `-` 与斜杠 `/` 刻意**放行**（`scope:check`、`node / web / mobile` 都在
 *  合法摘要里出现），而 JSON/YAML/注释/路径清单（`"a": 1,` / `# 注释` / `x: [1,2]`）
 *  都会命中。 */
const REPORT_BAD_CHARS_RE = /["'`\[\]{}<>#=;$\\|&*]|\/\//;

/** 块级「等宽对齐依赖」守卫：命中即**绝不**降级为文本段落。
 *
 *  两类特征（本机全语料实测：`报告行 ≥ 2` 的裸围栏共 164 个，本守卫排除 138 个 ——
 *  其中 114 个含框线/块元素字符、24 个含 ≥2 行多空格对齐）：
 *  ① 框线 / 块元素字符（`│ ─ ┌ └ █ ░` …）—— ASCII 示意图、面板线框的合法展示形态；
 *  ② ≥2 行含连续 2+ 空格 —— 列对齐（日志时间线
 *     `14:36:14  cron task fired          任务1 ▶`、对照表）靠等宽字体维持，
 *     降级成比例字体会让列塌掉。
 *
 *  方向性取舍（写死，勿放宽）：宁可漏修（疑似报告行但含对齐特征 → 保持代码卡），
 *  不可误修（把示意图 / 对齐日志降级成散段）。 */
const MONO_GLYPH_RE = /[\u2500-\u259F\u2800-\u28FF]/;

export function isAlignmentDependent(body: string): boolean {
  if (MONO_GLYPH_RE.test(body)) return true;
  let multiSpace = 0;
  for (const line of body.split('\n')) if (/  +/.test(line) && ++multiSpace >= 2) return true;
  return false;
}

/** 报告行判定：形如 `标签：值` ∧ 行含 CJK（本仓语料的正文标尺）∧ 无代码味字符。
 *  刻意不要求「标签必须是中文」—— 语料里 `typecheck:node 零错误`（半角冒号 +
 *  英文标签 + 中文值）同样该算报告行，收紧会漏掉它。 */
function isReportLine(line: string): boolean {
  if (!REPORT_LABEL_RE.test(line)) return false;
  if (!NATURAL_LANG_RE.test(line)) return false;
  return !REPORT_BAD_CHARS_RE.test(line);
}

/** 块内容是否为「报告行集合」：≥2 行报告行 ∧ 不依赖等宽对齐。
 *
 *  ≥2 的理由：单行 `测试：55 passed (8 files)` 在真代码块里也能合法出现（注释、
 *  字符串常量），一行不足以支撑「这是报告不是代码」；而用户报障的形态恒为
 *  2–3 行摘要（`测试 / typecheck / scope:check`）。 */
export function looksLikeReportBlock(body: string): boolean {
  if (isAlignmentDependent(body)) return false;
  let n = 0;
  for (const line of body.split('\n')) if (isReportLine(line) && ++n >= 2) return true;
  return false;
}

/* ────────────────────────── 错位签名 + 修复动作 ────────────────────────── */

/** info string 的语言标识（第一段空白之前的部分，小写）。 */
function langTokenOf(infoTrimmed: string): string {
  return infoTrimmed.split(/\s+/)[0]?.toLowerCase() ?? '';
}

interface MisplacedPick {
  /** 待摘除围栏所在行号。 */
  line: number;
  /** 摘除字符数。 */
  removed: number;
  /** 判定路径（日志用，不含正文）。 */
  path: 'bogus-info' | 'glued-prev';
  /** 该轮判定出的正文结构行（绝对行号），供自证断言① 复核。 */
  structureLines: number[];
}

/**
 * 挑出**第一个**（最靠上的）错位围栏候选：内容判据 ∧ 错位签名同时成立。
 *
 * 例外集（写死）：info 是合法语言标识（```markdown / ```md / ```text / ```diff /
 * ```mermaid / ```html / ```ts / …）的块**一律不构成错位签名** —— 保护「合法展示
 * markdown 源码」的教程块，也保护一切带语言标签的真代码块。空 info（裸 ```）不算
 * 「有语言标签」，故仍可由「紧贴上一非空行」这一支触发（形态 A 的漏写开栏即此支）。
 *
 * ⚠️ **适用面收窄：本函数只对「已配平块」动手，绝不碰未配对开栏**（方案 §7.7 /
 * 约束 6 的硬性要求）。理由：未配对开栏在**流式期间是常态**（闭栏还没到达），对它做
 * 摘除会在逐帧增长中反复翻转 —— 这一帧判为「正文被吞」摘掉围栏，下一帧闭栏到达后
 * 同一行又该是代码块，视觉上闪烁且不可预测。未配对开栏的**存量**保守处理由旧口径
 * 支①（`repairStrayFence` 的 A/B 形态）承担，语义原样保留、不在此放大判定面。
 *
 * 取证（本机实测）：本次事故本体 `pairs=3 / unpaired=0` —— 它正是**已配平**块
 * （外层围栏被第 19 行内层裸闭栏提前配平），故收窄后修复能力零损失。
 *
 * 返回值把本轮已算出的中间产物（行数组 / 围栏分析）一并带出，供调用方复用 ——
 * 否则每轮要重复 split 与全配对扫描（长消息上是大头）。
 * ⚠️ `lines` 会被 `removeFenceChars` 就地改写，调用方取用后不得再复用。
 */
function pickMisplacedFence(
  text: string,
): { pick: MisplacedPick; before: FenceAnalysis; lines: string[] } | null {
  const lines = text.split('\n');
  const analysis = analyzeFences(text, lines);
  // 开栏 → 闭栏 的映射（原先是 `pairs.find(...)`，在围栏多的长消息上是 O(n²)）。
  const closeOf = new Map<FenceLine, FenceLine>();
  for (const p of analysis.pairs) closeOf.set(p.open, p.close);
  // 候选**只取已配平块的开栏**：未配对开栏（`analysis.unpaired`）刻意不在列 ——
  // 见上方「适用面收窄」段（流式常态，摘它会逐帧翻转）。旧口径支① 另行承担
  // 未配对开栏的存量 A/B 形态处理，两条路径互不重叠。
  const candidates: FenceLine[] = analysis.pairs.map((p) => p.open);

  for (const fence of candidates) {
    const infoTrimmed = fence.info.trim();
    const hasLangTag = infoTrimmed !== '' && LANG_TAG_RE.test(infoTrimmed);
    if (hasLangTag) continue; // 例外集：显式语言标签 → 绝不判为错位
    const bogusInfo = infoTrimmed !== '' && !LANG_TAG_RE.test(infoTrimmed);
    const gluedToPrev = fence.index > 0 && (lines[fence.index - 1] ?? '').trim() !== '';
    if (!bogusInfo && !gluedToPrev) continue; // 错位签名（动手的必要条件之一）

    const close = closeOf.get(fence);
    const bodyEnd = close ? close.index : lines.length;
    if (bodyEnd <= fence.index + 1) continue; // 空块无正文可言
    const body = lines.slice(fence.index + 1, bodyEnd).join('\n');
    if (!body.trim()) continue;

    const lang = langTokenOf(infoTrimmed);
    const signals = detectProseSignals(body, lang);
    if (signals.hits < PROSE_MIN_HITS) continue;

    return {
      pick: {
        line: fence.index,
        removed: fence.len,
        path: bogusInfo ? 'bogus-info' : 'glued-prev',
        structureLines: signals.structureLines.map((rel) => fence.index + 1 + rel),
      },
      before: analysis,
      lines,
    };
  }
  return null;
}

/** 只摘除指定行上的围栏本身，保留行内其余文本与全部行号。
 *  `presetLines` 为调用方已拆好的行数组（本函数会就地改一格再 join，故调用方
 *  传入后不应再复用该数组）。 */
function removeFenceChars(text: string, lineIndex: number, presetLines?: string[]): string {
  const lines = presetLines ?? text.split('\n');
  const line = lines[lineIndex];
  if (line === undefined) return text;
  const fence = FENCE_LINE_RE.exec(line)?.[1] ?? '';
  if (!fence) return text;
  const col = line.indexOf(fence);
  if (col < 0) return text;
  lines[lineIndex] = line.slice(0, col) + line.slice(col + fence.length);
  return lines.join('\n');
}

/**
 * 逐轮自证（**自证后生效**）：三断言全过才采纳本轮，任一失败即回退该轮。
 *
 *  ① 原先被吞的结构行已落到代码块之外；
 *  ② 不产生新的未闭合围栏；
 *  ③ 本轮「代码块内行集合」是修复前的子集（post ⊆ pre）——单方向不变量，
 *     杜绝「把原本渲染为正文的行变成代码块内容」。
 */
function verifyRound(after: string, beforeAnalysis: FenceAnalysis, pick: MisplacedPick): boolean {
  const afterAnalysis = analyzeFences(after);
  // ② 不产生新的未闭合围栏（原本就未闭合时不强求闭合，那是流式正常态）
  if (afterAnalysis.hasUnclosed && !beforeAnalysis.hasUnclosed) return false;
  // ③ post ⊆ pre
  for (const i of afterAnalysis.codeLines) if (!beforeAnalysis.codeLines.has(i)) return false;
  // ① 原先被吞的结构行已落到代码块之外
  for (const i of pick.structureLines) if (afterAnalysis.codeLines.has(i)) return false;
  return true;
}

/** 归一上限轮数：达上限仍不稳定即整体放弃归一、保留原文。 */
export const MD_FENCE_MAX_ROUNDS = 3;

/** 观测事件（scope `md.fence`）：**严禁携带正文**，只有计数与 hash。 */
export interface MdFenceEvent {
  action: 'normalize' | 'reject';
  round: number;
  /** 摘除数（reject 时为 0）。 */
  removed: number;
  /** 判定路径。 */
  path: string;
  /** 文本 hash（不可逆，复发时经 scripts/md-corpus-audit.mjs 全量重扫反查）。 */
  hash: string;
  /** 字符数。 */
  chars: number;
  sessionId?: string;
  messageId?: string;
}

/** 归一调用点的可选上下文（调用点已知时带上，便于复发定位）。 */
export interface MdFenceContext {
  sessionId?: string;
  messageId?: string;
}

let fenceObserver: ((e: MdFenceEvent) => void) | null = null;
const emittedEventKeys = new Set<string>();

/**
 * 安装观测回调（渲染壳在模块加载时调一次，避免在渲染路径上每次新建函数对象）。
 * 观测失败绝不反过来影响渲染。
 */
export function setMdFenceObserver(fn: ((e: MdFenceEvent) => void) | null): void {
  fenceObserver = fn;
  emittedEventKeys.clear();
}

/**
 * 打点（**惰性**）：只有真的要发事件时才构造事件对象。
 *
 * 为什么收 thunk 而不是直接收对象：事件里含文本 hash（O(n) 全量扫描）。若在调用点
 * 直接构造对象，**每次归一都要先算一遍 hash** —— 而绝大多数消息是无候选、直接早退的
 * （全语料 5.3 万条里归一实际改动仅 16 条）。惰性化把这一趟全量扫描从「每次渲染」
 * 降到「发生动作时」，且未装观测回调时连对象都不构造。
 */
function emitFenceEvent(build: () => MdFenceEvent): void {
  const observer = fenceObserver;
  if (!observer) return;
  let e: MdFenceEvent;
  try {
    e = build();
  } catch {
    return; /* 观测不得反过来影响渲染 */
  }
  const key = `${e.action}:${e.path}:${e.hash}:${e.removed}`;
  if (emittedEventKeys.has(key)) return; // 同一文本多站点重复渲染时只记一次
  if (emittedEventKeys.size > 512) emittedEventKeys.clear();
  emittedEventKeys.add(key);
  try {
    observer(e);
  } catch {
    /* 观测不得反过来影响渲染 */
  }
}

/** 文本 hash（cyrb53 变体，64 bit → 16 位十六进制）。不可逆，仅用于复发反查。 */
export function mdTextHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

/* ────────────────────────── 形态 C：工具调用回执围栏（call-echo） ────────────────────────── */

/** 工具调用回执围栏的 info 签名（形态 C，2026-09-30 实测事故；本机全语料普查 19 例）。
 *  模型把「想发起工具调用」的念头序列化成正文吐出 —— ` ``` ` 粘着
 *  `call:default_api:edit{…}` 这类回执行头。合法语言标识（LANG_TAG_RE）不可能含
 *  冒号 + 花括号，该签名与一切真代码块正交（普查 19 条全部为真事故形态、0 误伤）。
 *  刻意收窄为 `call:` + 标识符 + `{`：不扩大成「凡非语言标识的 info」—— 那类块由
 *  支② 的（错位签名 ∧ 内容判据）承担，不叠加到本分支。 */
const TOOL_CALL_ECHO_INFO_RE = /^call:[\w.:-]+\{/;

/** 粘尾闭栏签名（形态 C 实测）：回执 JSON 的收尾大括号与闭栏挤在同一行末尾
 *  （`…}``` `）。只认 `}` 紧贴围栏段到行尾 —— diff 行尾的裸围栏段没有 `}` 前缀，
 *  不会被误摘（实测 457 粘尾段列 1627 / 440 列 69，几何恒为 `}` + 围栏段 + 行尾）。 */
const GLUED_CLOSER_RE = /\}[ \t]*([`~]{3,})[ \t]*\r?$/;

/**
 * 形态 C 修复：工具调用回执围栏 → 摘除围栏标记、块体归位正文。
 *
 * 实测形态（会话 5f90ee34…，逐字节复核；缺陷 = 回执被渲染成标题为 `call` 的代码卡）：
 *   ① 配平 + 双写收尾：开栏粘回执行头、块体、末行粘尾闭栏 + 下一行独立闭栏（457 形态）；
 *   ② 未配平：只有开栏 + 末行粘尾闭栏（CommonMark 不认粘尾闭栏 → 归入 `unpaired`，440 形态）。
 * 两形态都摘：开栏（行首围栏段）与全部闭栏令牌（配对闭栏行 / 粘尾段；配对闭栏行紧邻
 * 的上一行若以粘尾段收尾、其后若紧跟独立裸围栏行，一并视为双写收尾摘除）。
 * 只摘围栏字符本身 —— 回执行头 `call:…{…}` 与块体逐字节保留、行号不变。
 *
 * 为什么这是「只摘围栏、不碰未配对开栏」红线的**显式例外**：未配对开栏在流式期间
 * 是常态（闭栏还没到达），对它动手会逐帧翻转；但回执行有**格式级指纹** —— info 命中
 * `call:` 签名（合法语言标识不可能长这样），且**必须存在收尾令牌**（配对闭栏或粘尾段）
 * 才动手。两个指纹在流式与终态上语义一致，签名串不可能属于真代码块，不会翻转。
 *
 * 安全护栏（写死，勿放宽）：
 *  · 开栏必须是 analyzeFences 口径的**行首围栏行**且 info 命中回执签名；
 *  · **无收尾令牌 → 不动手**（语料 17 条单行裸 dump：仅开栏、无块体，渲染为空块，
 *    无卡可修；流式中途也在此保护下自然等待闭栏到达）；
 *  · 摘除后重扫自证：post ⊆ pre（绝不把原本正文的行变成代码块内容），违反即整体回退；
 *  · 多回执行自上而下依次处理；导出结果幂等。
 */
export function stripToolCallEchoFences(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text;
  if (!text.includes('call:')) return text; // 回执 info 必含 `call:`，先于全扫描早退
  const lines = text.split('\n');
  const analysis = analyzeFences(text, lines);
  if (analysis.pairs.length === 0 && analysis.unpaired.length === 0) return text;
  const closeOf = new Map<FenceLine, FenceLine>();
  for (const p of analysis.pairs) closeOf.set(p.open, p.close);
  const opens = [...analysis.pairs.map((p) => p.open), ...analysis.unpaired]
    .filter((o) => TOOL_CALL_ECHO_INFO_RE.test(o.info.trim()))
    .sort((a, b) => a.index - b.index);
  if (opens.length === 0) return text;

  /** 待摘除令牌（line + 类型）。lead = 行首围栏段；glued = 行尾 `}``` ` 粘尾段。 */
  const edits: Array<{ line: number; kind: 'lead' | 'glued' }> = [];
  const seen = new Set<number>();
  const pushEdit = (line: number, kind: 'lead' | 'glued'): void => {
    const key = line * 2 + (kind === 'glued' ? 1 : 0);
    if (seen.has(key)) return;
    seen.add(key);
    edits.push({ line, kind });
  };

  for (const open of opens) {
    const closer = closeOf.get(open);
    let closerLine = -1;
    let closerGlued = false;
    if (closer) {
      closerLine = closer.index;
    } else {
      // 未配对：向后找第一条粘尾段（同字符、长度 ≥ 开栏）。找不到 → 不动手
      // （结构性论证：未配对 ⇒ 开栏之后不存在行首裸闭栏，故其后也不可能存在
      //  合法裸围栏块 —— 「后继无真代码块」在此分支成立）。
      for (let i = open.index + 1; i < lines.length; i++) {
        const m = GLUED_CLOSER_RE.exec(lines[i]!);
        const run = m?.[1];
        if (run && run[0] === open.char && run.length >= open.len) {
          closerLine = i;
          closerGlued = true;
          break;
        }
      }
      if (closerLine < 0) continue;
    }
    pushEdit(open.index, 'lead');
    if (closerGlued) {
      pushEdit(closerLine, 'glued');
    } else {
      pushEdit(closerLine, 'lead');
      // 双写收尾（457 形态）：独立闭栏行的上一行以粘尾段收尾。
      const prev = closerLine - 1;
      if (prev > open.index) {
        const m = GLUED_CLOSER_RE.exec(lines[prev]!);
        const run = m?.[1];
        if (run && run[0] === open.char && run.length >= open.len) pushEdit(prev, 'glued');
      }
      // 双写收尾（另一种次序）：独立闭栏行之后紧跟的独立裸围栏行（同字符、
      // 长度 ≥ 开栏、info 空）。post ⊆ pre 自证兜底，误摘会被整体回退。
      for (let n = closerLine + 1; n < lines.length; n++) {
        const m = FENCE_LINE_RE.exec(lines[n]!);
        const fence = m?.[1];
        if (!fence || fence[0] !== open.char || fence.length < open.len || (m?.[2] ?? '').trim() !== '') break;
        pushEdit(n, 'lead');
      }
    }
  }
  if (edits.length === 0) return text;

  // 应用令牌：逐段原地摘字符（行内其余内容逐字节保留；摘空的行自然成为空行）。
  for (const e of edits.sort((a, b) => a.line - b.line)) {
    const line = lines[e.line];
    if (line === undefined) continue;
    if (e.kind === 'lead') {
      const m = FENCE_LINE_RE.exec(line);
      const fence = m?.[1];
      if (!fence) continue;
      const col = line.indexOf(fence);
      lines[e.line] = line.slice(0, col) + line.slice(col + fence.length);
    } else {
      const m = GLUED_CLOSER_RE.exec(line);
      const run = m?.[1];
      if (!m || !run) continue;
      const col = line.length - m[0].length + m[0].indexOf(run);
      lines[e.line] = line.slice(0, col) + line.slice(col + run.length);
    }
  }
  const after = lines.join('\n');
  // 自证：post ⊆ pre —— 摘除不得把任何原本正文的行变成代码块内容。违反即整体回退。
  const afterAnalysis = analyzeFences(after);
  for (const i of afterAnalysis.codeLines) if (!analysis.codeLines.has(i)) return text;
  return after;
}

/** 行首回执行（可带开围栏前缀）：`call:` + 标识符 + `{` 起头。行首锚定把
 *  「正文里提到过 call:xxx{…}」的行内提及排除在签名外。 */
const TOOL_CALL_ECHO_START_LINE_RE = /^ {0,3}(?:`{3,}|~{3,})?call:[\w.:-]+\{/;
/** 末位回执 dump 整体形状：起于行首回执行、终于 `}`，可后随闭栏段/空白
 *  （`}``` ` 粘尾 + 独立闭栏行的双写收尾形态自然落入 `[\s`~]*`）。 */
const TOOL_CALL_ECHO_TAIL_RE = /^ {0,3}(?:`{3,}|~{3,})?call:[\w.:-]+\{[\s\S]*\}[\s`~]*$/;

/**
 * 回合文本（text.delta 原文拼接）**末尾**是否为「工具调用回执 dump」——
 * 引擎侧假正常收尾改判用（OmpAdapter.detectGenerationFailure 的第二判据），
 * **不进渲染路径**（渲染摘除走 stripToolCallEchoFences；两者共用同一 `call:`
 * 签名域，判据方向不同：那边摘围栏、这边只做布尔鉴别）。
 *
 * 背景（2026-09-30 运维事故，会话 5f90ee34…）：模型把「想发起工具调用」的念头
 * 序列化成正文吐出后，omp 把回合按 end_turn **正常收尾** —— 客户端眼里回合
 * 「成功」：无错误态、无重试，文档任务静默停摆，用户只看到一段 wire 格式文本
 * （手机端截图实证）。同一模型多数畸形调用带 `Generation failed with finish
 * reason:` 后缀（OmpAdapter 的 GENERATION_FAILED_RE 已覆盖），**无后缀形态此前
 * 无判据** —— 本条补上。
 *
 * 判据：trim 后从**最后一个**行首回执行起到文本末尾，必须是一个完整的回执
 * dump（起于 `call:标识符{`、终于 `}`，可后随闭栏段/空白与紧凑二次追加）；
 * 且该行不在「非回执围栏」的代码块内（模型把示例放进 ```txt 之类真代码块
 * 展示时不得鉴别为 dump）。
 *
 * 方向性取舍（写死，勿放宽）：
 *  · **只认末位** —— 中途 dump 后回合还继续产出了真实工具调用/正文（本机普查
 *    6 例，如 16e70a4a 回合 45）是模型把念头漏成文本后**自愈续跑**的噪声，不是
 *    停摆；对它们改判 = 把已完成的工作整段重做，属事故。故仅当回合以 dump
 *    收尾才鉴别。
 *  · **本机全库预验证**：4070 个含文本回合中恰好命中 2 例（5f90ee34 回合 6 与
 *    7709b2cd 回合 2），均为真停摆事故、0 误伤；方向性最坏代价也仅为一次
 *    「继续」自动重试（同 GENERATION_FAILED_RE 的既有容错口径，契约 36）。
 */
export function endsWithToolCallEcho(text: string): boolean {
  const t = text.trim();
  if (!t.includes('call:')) return false;
  const lines = t.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (TOOL_CALL_ECHO_START_LINE_RE.test(lines[i]!)) {
      start = i;
      break;
    }
  }
  if (start < 0) return false;
  const tail = lines.slice(start).join('\n');
  if (!TOOL_CALL_ECHO_TAIL_RE.test(tail)) return false;
  // 代码块守卫：起始行位于「非回执围栏」的已配平块内、或其后存在非回执未配对
  // 开栏 → 回执是被展示在真代码块里的内容（示例引用），不是 dump。回执行自身
  // 即围栏开栏（本事故两形态均如此）时不受守卫影响。
  const analysis = analyzeFences(t, lines);
  for (const p of analysis.pairs) {
    if (TOOL_CALL_ECHO_INFO_RE.test(p.open.info.trim())) continue;
    if (start > p.open.index && start < p.close.index) return false;
  }
  for (const u of analysis.unpaired) {
    if (TOOL_CALL_ECHO_INFO_RE.test(u.info.trim())) continue;
    if (start > u.index) return false;
  }
  return true;
}

/* ────────── 形态 D：错位外层围栏（bogus info 抢占内层闭栏 → 正文被吞） ────────── */

/**
 * 形态 D 修复：模型在**正文首句前**（或紧贴上一非空行处）多吐一个 ` ``` `，
 * 且该开栏的 info 是**粘上来的正文**（非语言标识）——它按 CommonMark 与**内层某个
 * 合法闭栏**错误配对，把中间整段正文吞进巨型代码块，内层后续围栏随之整体错位。
 *
 * 实测事故（2026-10-01 用户报障，会话 af0ab84c…／消息 7de407fc…，73 行 / 2422 字符）：
 *   第 0 行 ` ```您观察得非常敏锐…`（info = 整句中文）与第 21 行**合法闭栏**配对，
 *   吞掉 1–20 行正文；模型本意是两个 ASCII 线框图（21–27、43–49），全部错位。
 *   **正确修法 = 只摘第 0 行那 3 个反引号** → 内层围栏自动重配为 `21/27`、`43/49`，
 *   正文归位、示意图成为 5 行代码块。原文落库即如此（非适配层丢字）。
 *
 * 为什么既有三支修不动它（实测）：
 *  · 支① `repairStrayFence` 只认「末尾未配对围栏」——本形态末尾第 49 行确实未配对，
 *    于是它**摘错了对象**（摘第 49 行 = 第二个线框图的合法闭栏），正文块毫发无伤；
 *  · 支② 内容判据**正确选中**第 0 行（bogus info + 正文块），却被自证断言③
 *    `post ⊆ pre` 否决 —— 因为修好后两个示意图会从「正文」回到「代码」，
 *    `post` 新增 {22–26, 44–48} ∉ `pre`。**这是本形态的结构性必然**：
 *    正确修复本就是「让被误当正文的示意图回到代码块」，任何对原文的 post ⊆ pre
 *    表述都与它不兼容（前任会话因此把本消息列入审计白名单 `b0f99108cdb71802`）。
 *
 * 故本支自证**不取 post ⊆ pre**，改用与审计不变量同口径的三断言（见下）——
 * 对**真代码块**保护不破：真代码块不含正文结构 → `hasInScopeProseBlock` 为 false
 * → 本支恒早退（全语料实测零误伤）。
 *
 * 判据（全部必要条件，缺一不动手）：
 *  ① 存在已配平块，且**存在未配对开栏**（本形态签名：bogus 外层抢占闭栏 → 尾部残留
 *     未配对围栏；此前置使既有固件 202deffe（unpaired=0）不被本支触碰，仍走支②）；
 *  ② 候选 = 已配平块中 open 满足「info 非空 ∧ 非语言标识（bogus）∧（文首 ∨ 紧贴上一非空行）」；
 *  ③ 候选**恰好 1 个**（保守：多候选不动手）；
 *  ④ 候选**自身的对**内容为正文（收紧，防「bogus 真代码块 + 无关正文对」合谋）；
 *  ⑤ 摘除该行围栏字符后重扫三断言全过：`unpaired==0` ∧ 被摘行不在 `after.codeLines`
 *     ∧ `hasInScopeProseBlock(after)==false`。任一失败 → 返回原文（宁可漏修不可误修）。
 *
 * 必须在支① 之前：支① 先跑会摘第 49 行、破坏重配（本形态依赖「一个都不许先摘」）。
 *
 * ⚠️ 已知边界：
 *   ① after 态正文检查只覆盖**适用面内**（info 空/bogus）的块；若重配平把正文
 *      吞进**合法语言标签**的块则本支不可见（本事故重配平的对全是裸围栏，已覆盖）。
 *   ② ⑤d 只认「等宽对齐依赖」的块为合法还原对象：bogus-info 的**数据块**
 *      （如 ```` ```浏览器录制回执 ```` 包裹的 `## N Action:` 元数据行）若恰好满足全部判据
 *      （含尾部未配对围栏星座），会被连同其结构一起还原为正文 —— 与审计白名单里
 *      同类裸围栏数据块的处置方向一致（白名单条目均为裸围栏，本支碰不到；本机全语料
 *      实测 0 命中此星座）。宁可视作已知边界，不为此再加判据（内容与示意图不可分）。
 * 纯函数、零平台依赖。
 */
function stripMisplacedOuterFence(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text;
  const lines = text.split('\n');
  const before = analyzeFences(text, lines);
  if (before.pairs.length === 0) return text;
  // ① 本形态签名：尾部存在未配对围栏（否则交既有三支，本支不越界）。
  if (before.unpaired.length === 0) return text;
  // ② 候选：bogus info（非空且非语言标识）∧（文首 ∨ 紧贴上一非空行）。
  const candidates = before.pairs.filter((p) => {
    const info = p.open.info.trim();
    if (info === '' || LANG_TAG_RE.test(info)) return false;
    const atTop = p.open.index === 0;
    const glued = p.open.index > 0 && (lines[p.open.index - 1] ?? '').trim() !== '';
    return atTop || glued;
  });
  // ③ 候选唯一才动手。
  if (candidates.length !== 1) return text;
  const { open, close } = candidates[0]!;
  // ④ 候选自身的对必须是正文（否则可能是带 bogus info 的真代码块）。
  const body = lines.slice(open.index + 1, close.index).join('\n');
  if (!looksLikeProseBlock(body, open.info)) return text;
  // ⑤ 摘除后自证。
  const after = removeFenceChars(text, open.index);
  const afterAnalysis = analyzeFences(after);
  if (afterAnalysis.unpaired.length > 0) return text; // 内层未重新配对成功
  if (afterAnalysis.codeLines.has(open.index)) return text; // 摘完自己反倒成了代码块内容（防御性，恒真见注释）
  if (hasInScopeProseBlock(after)) return text; // 违规未归零
  // ⑤d 新进入代码块的行必须落在**等宽对齐依赖**的块内 —— 把「还原示意图」（意图内）
  //     与「顺带把薄正文吞进重配后的块」（意图外，如单行 `好的如下图所示：`）区分开。
  //     无此断言时，重配后的裸块若恰好不呈 ≥2 类正文信号（单行/短行），会静默吞正文
  //     （对抗评审构造的实证窗口；示意图恒含框线字符 → isAlignmentDependent 为真）。
  const afterLines = after.split('\n');
  for (const p of afterAnalysis.pairs) {
    const b = afterLines.slice(p.open.index + 1, p.close.index).join('\n');
    if (isAlignmentDependent(b)) continue;
    for (let i = p.open.index + 1; i < p.close.index; i++) {
      if (!before.codeLines.has(i)) return text; // 非对齐块内出现新行 → 可能吞正文，回退
    }
  }
  return after;
}

/**
 * 形态 E：**粘在正文行尾的开栏**（`Let's verify git status after commit:```cmd`）。
 *
 * 事故原文（2026-10-18 会话 `5a704743…`，omp + gemini-3.8-flash，手机端截图
 * 「历史对话的显示」）：模型把 16 处开栏粘在叙述行尾。CommonMark 不认这种
 * 开栏 —— 紧随其后的裸闭栏被当成**新开栏**，全文围栏配对整体错位一格，
 * 最终把「提交报告」整段吞进代码块（`analyzeFences` 显示 1095–1157 成一个块）。
 * `hasUnclosedFence=false`、`repairStrayFence=UNCHANGED`，既有四支全部够不着。
 *
 * 修法：把「非空白正文 + 3+ 反引号/波浪线 + 合法语言标识」的粘尾行拆成两行
 * （正文行 + 开栏行）。只插入换行，**不改任何字符内容、不动行内其余文本**。
 * 生效闸门：拆分后必须**确实多配平一对**且未制造新的未闭合围栏 —— 行内提及
 * （`use ```ts`，标记前有空白）与孤立示例保持原样。渲染期修复，不落库。
 */
const GLUED_OPENER_LINE_RE = /^(.*?)(`{3,}|~{3,})([A-Za-z0-9#+._-]{1,24})[ \t]*\r?$/;

/**
 * 形态 F：**未闭合的 ```reasoning 独白块**（模型把思考当正文写）。
 *
 * 事故原文（2026-10-22 会话 `14e2371a…`，omp + gemini-3.8-flash，手机端截图
 * 「看这个对话日志，还有问题」）：模型把「Let's inspect … / Let's search …」
 * 写成 ```reasoning 围栏正文，同回合 6 处、全部**未闭合**（消息库逐字节复核：
 * 开栏后没有闭栏行）。引擎已有 `thinking` 通道承载推理，正文里的 reasoning
 * 围栏是冗余污染，渲染成灰色代码卡后把用户的正式回答夹在中间。
 *
 * 修法：**只摘开栏行**，正文段落原样保留为普通文本。判据刻意收窄：
 *   ① info 必须精确为 `reasoning`（不扩展 thinking/think，那些是合法语言标识）；
 *   ② 该开栏必须是未配对者（已闭合的 reasoning 块可能是合法示例，不动）；
 *   ③ 开栏行前一行必须是空行或文首（行内提及 `用 ```reasoning` 不动）。
 * 渲染期修复，不落库、不改字符内容。
 */
function stripUnclosedReasoningFence(text: string): string {
  if (!text.includes('`')) return text;
  const analysis = analyzeFences(text);
  // 快速早退：没有未配对围栏时不可能有未闭合 reasoning。
  if (analysis.unpaired.length === 0) return text;
  const lines = text.split('\n');
  let changed = 0;
  for (const u of analysis.unpaired) {
    if (u.info.trim().toLowerCase() !== 'reasoning') continue;
    // 开栏前一行必须为空或文首（行内提及的 ` ```reasoning ` 不动）。
    if (u.index > 0 && (lines[u.index - 1] ?? '').trim() !== '') return text;
    const line = lines[u.index]!;
    const m = FENCE_LINE_RE.exec(line);
    if (!m) continue;
    // 开栏行只有「围栏 + info」时整行删除（不残留裸 `reasoning` 词）；
    // 行内还有其他内容时只摘围栏标记本身。
    const afterFence = line.slice(u.col + u.len);
    if (afterFence.trim() === u.info.trim()) {
      lines.splice(u.index, 1);
      // splice 后行号整体前移，但 unpaired 是按原文行号给的；本形态每消息至多一处
      // 未闭合 reasoning（实测 6 条消息各自只有一处），删完即退出循环。
      changed += 1;
      break;
    }
    lines[u.index] = line.slice(0, u.col) + line.slice(u.col + u.len);
    changed += 1;
  }
  if (changed === 0) return text;
  const after = lines.join('\n');
  // 自证：摘除后不得制造新的未闭合围栏（摘开栏只会减少未配对数）。
  const afterAnalysis = analyzeFences(after);
  if (afterAnalysis.unpaired.length > analysis.unpaired.length) return text;
  return after;
}

export function splitGluedFenceOpeners(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text;
  // 快速预筛：没有任何「正文 + 3+ 围栏 + 语言标识」行时零成本早退。
  if (!/^.*?(`{3,}|~{3,})[A-Za-z0-9#+._-]{1,24}[ \t]*\r?$/m.test(text)) return text;
  const before = analyzeFences(text);
  let current = text;
  let changed = 0;
  // 逐次拆分并重扫：粘尾开栏会让紧随的围栏配对整体错位，后续粘尾行可能因此
  // 落进「代码块内」而被误跳过；每拆一处就重算一次配对，才能逐个扶正。
  for (let round = 0; round < 64; round++) {
    const analysis = analyzeFences(current);
    const lines = current.split('\n');
    let found = -1;
    for (let i = 0; i < lines.length; i++) {
      if (analysis.codeLines.has(i)) continue;
      const line = lines[i]!;
      if (FENCE_LINE_RE.test(line)) continue;
      const m = GLUED_OPENER_LINE_RE.exec(line);
      if (!m) continue;
      const prefix = m[1] ?? '';
      // 标记前必须是紧贴的非空白正文（行内提及通常带空格）；info 必须是合法语言标识。
      if (!prefix || /\s$/.test(prefix)) continue;
      if (!LANG_TAG_RE.test(m[3]!)) continue;
      found = i;
      break;
    }
    if (found < 0) break;
    const line = lines[found]!;
    const cr = line.endsWith('\r') ? '\r' : '';
    const body = cr ? line.slice(0, -1) : line;
    const m = GLUED_OPENER_LINE_RE.exec(body)!;
    lines[found] = `${m[1]}${cr}\n${m[2]}${m[3]}${cr}`;
    current = lines.join('\n');
    changed += 1;
  }
  if (changed === 0) return text;
  const after = analyzeFences(current);
  // 只在「确实多配平一对」且未制造新未闭合围栏时生效：行内提及/孤立示例保持原文。
  if (after.pairs.length <= before.pairs.length) return text;
  if (after.unpaired.length > before.unpaired.length) return text;
  return current;
}

/**
 * 渲染输入归一（**唯一入口**，双端渲染壳消费）。
 *
 * 五支合流（顺序不可换）：
 *  - **支⓪⁰ 粘尾开栏（形态 E）**：`splitGluedFenceOpeners` —— 正文行尾粘着的
 *    ```` ```cmd ```` 先拆成独立开栏行；不先做这一步，后续 `analyzeFences`
 *    会把紧随的裸闭栏误当开栏，整段报告被吞进代码块（2026-10-18 手机端事故）。
 *  - **支⓪ 工具调用回执围栏（形态 C）**：`stripToolCallEchoFences` —— info 命中
 *    `call:<api>{` 签名且存在收尾令牌 → 摘围栏、块体归位正文。**必须排在支① 之前**：
 *    该形态的开栏常未配对/闭栏双写，旧口径对它要么不动手（bogusInfo 分支的 ③ 要求
 *    尾部有标题/表格，diff 回执形态没有），要么只摘一半。
 *  - **支⓪′ 错位外层围栏（形态 D）**：`stripMisplacedOuterFence` —— 文首/紧贴处
 *    bogus info 开栏抢占内层闭栏、尾部残留未配对围栏时，摘掉那一个错位开栏让内层重配。
 *    **必须排在支① 之前**：支① 会先摘掉尾部未配对围栏、破坏重配（形态 D 依赖「一个都不许先摘」）。
 *  - **支① 旧口径 A/B 形态**：直接复用 `repairStrayFence`，语义逐字节一致。
 *    这是语料已验证的存量行为（未配对开栏的「漏写开栏」与「粘附小标题」签名），
 *    不再逐轮自证 —— 换掉它就会让既有 46 例与旧实现输出不再逐字节相等。
 *  - **支② 内容判据 ∧ 错位签名**：在支①结果上迭代到不动点（上限
 *    `MD_FENCE_MAX_ROUNDS` 轮），覆盖「被内层裸闭栏提前配平」这一旧口径够不着的形态。
 *
 * 每轮「自证后生效」：自证失败 → 回退该轮（保留此前已通过的轮次）并记 rejection 事件；
 * 达上限仍有候选（未收敛）→ **整体放弃归一、保留原文**。
 *
 * 幂等：`normalize(normalize(x)) === normalize(x)` —— 收敛后四支都无候选，二次调用即恒等。
 *
 * 边界（契约）：只作用于**渲染输入**（不改落库、不进「复制回答」、不进导出、
 * 不进赛马 transcript() 交接）；只摘围栏行本身（不改行号、不动行内其余内容）；
 * 内容校验（支②）只作用于**已配平块**，绝不对未配对开栏做转义/删除之类会在
 * 流式期间逐帧翻转的处置 —— 唯一例外是支⓪ 的回执行（格式级签名 + 必须存在收尾
 * 令牌才动手，不构成本约束意义上的翻转）。
 */
export function normalizeMarkdownForRender(text: string, ctx?: MdFenceContext): string {
  if (!text.includes('`') && !text.includes('~')) return text;
  const base: MdFenceContext = ctx ?? {};
  // hash / chars 惰性求值：只在真要打点时算（多数消息无候选、直接早退）。
  const ev = (action: 'normalize' | 'reject', round: number, removed: number, path: string) => () => ({
    action,
    round,
    removed,
    path,
    hash: mdTextHash(text),
    chars: text.length,
    ...base,
  });

  // 支⓪⁰ 粘尾开栏（形态 E）：必须最先做 —— CommonMark 不认「正文```cmd」，
  // 不先拆开，紧随的裸闭栏会被当成新开栏，后续全部配对整体错位一格。
  const gluedFixed = splitGluedFenceOpeners(text);
  let changed = gluedFixed !== text;
  if (changed) emitFenceEvent(ev('normalize', 0, 0, 'glued-opener'));

  // 支⓪⁰′ 未闭合 reasoning 独白块（形态 F）：模型把思考写进正文，引擎已有
  // thinking 通道承载；未闭合的 ```reasoning 只摘开栏行，正文段落保留。
  const reasoningFixed = stripUnclosedReasoningFence(gluedFixed);
  if (reasoningFixed !== gluedFixed) {
    changed = true;
    emitFenceEvent(ev('normalize', 0, gluedFixed.length - reasoningFixed.length, 'reasoning-unclosed'));
  }

  // 支⓪ 工具调用回执围栏（形态 C）：info 命中 `call:<api>{` 签名 → 摘围栏、块体归位
  // 正文。必须在支① 之前 —— 该形态的闭栏常粘在块体末行尾部（双写），旧口径的
  // bogusInfo 分支要求「尾部有 ATX/表格」才动手，diff 回执形态两条都不满足。
  const stripped = stripToolCallEchoFences(reasoningFixed);
  if (stripped !== reasoningFixed) {
    changed = true;
    emitFenceEvent(ev('normalize', 0, reasoningFixed.length - stripped.length, 'call-echo'));
  }

  // 支⓪′ 错位外层围栏（形态 D）：必须在支① 之前 —— 支① 会先摘掉尾部未配对围栏、
  // 破坏内层重配（本形态依赖「一个都不许先摘」）。只摘那一个 bogus 开栏。
  const outerFixed = stripMisplacedOuterFence(stripped);
  if (outerFixed !== stripped) {
    changed = true;
    emitFenceEvent(ev('normalize', 0, stripped.length - outerFixed.length, 'outer-misplaced'));
  }

  // 支① 旧口径 A/B 形态：唯一真源仍是 repairStrayFence（不抄第二份判据）。
  const legacy = repairStrayFence(outerFixed);
  if (legacy !== outerFixed) {
    changed = true;
    emitFenceEvent(ev('normalize', 0, outerFixed.length - legacy.length, 'legacy-ab'));
  }

  // 支② 内容判据（主判据）∧ 错位签名：迭代到不动点，逐轮自证后生效。
  //
  // `pickMisplacedFence` 内部已跑过一次 `analyzeFences`，顺带把结果带出来复用 ——
  // 否则每轮要扫两遍（判据一遍 + 自证 pre 一遍），长消息上翻倍。
  let current = legacy;
  for (let round = 1; round <= MD_FENCE_MAX_ROUNDS; round++) {
    const found = pickMisplacedFence(current);
    if (!found) return current; // 已到不动点
    const pick = found.pick;
    const next = removeFenceChars(current, pick.line, found.lines);
    if (next === current || !verifyRound(next, found.before, pick)) {
      emitFenceEvent(ev('reject', round, 0, pick.path));
      return changed ? current : text;
    }
    current = next;
    changed = true;
    emitFenceEvent(ev('normalize', round, pick.removed, pick.path));
  }
  // 达上限仍不稳定（还有可动候选）→ 整体放弃归一、保留原文
  if (pickMisplacedFence(current)) {
    emitFenceEvent(ev('reject', MD_FENCE_MAX_ROUNDS + 1, 0, 'unstable'));
    return text;
  }
  return current;
}
