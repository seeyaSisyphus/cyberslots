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
 * 裸围栏（lang 为空）一律不降级 —— ASCII 示意图 / 线框稿是裸围栏的合法展示形态，
 * 且事故形态的根治在渲染壳的归一（围栏已被摘除，根本不会走到这里）。
 */
export function shouldRenderCodeBlockAsProse(body: string, lang?: string): boolean {
  const key = (lang ?? '').trim().toLowerCase();
  if (!key) return false;
  if (PROSE_EXEMPT_LANGS.has(key)) return false;
  return looksLikeProseBlock(body, key);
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

/**
 * 渲染输入归一（**唯一入口**，双端渲染壳消费）。
 *
 * 两支合流（顺序不可换）：
 *  - **支① 旧口径 A/B 形态**：直接复用 `repairStrayFence`，语义逐字节一致。
 *    这是语料已验证的存量行为（未配对开栏的「漏写开栏」与「粘附小标题」签名），
 *    不再逐轮自证 —— 换掉它就会让既有 46 例与旧实现输出不再逐字节相等。
 *  - **支② 内容判据 ∧ 错位签名**：在支①结果上迭代到不动点（上限
 *    `MD_FENCE_MAX_ROUNDS` 轮），覆盖「被内层裸闭栏提前配平」这一旧口径够不着的形态。
 *
 * 每轮「自证后生效」：自证失败 → 回退该轮（保留此前已通过的轮次）并记 rejection 事件；
 * 达上限仍有候选（未收敛）→ **整体放弃归一、保留原文**。
 *
 * 幂等：`normalize(normalize(x)) === normalize(x)` —— 收敛后两支都无候选，二次调用即恒等。
 *
 * 边界（契约）：只作用于**渲染输入**（不改落库、不进「复制回答」、不进导出、
 * 不进赛马 transcript() 交接）；只摘围栏行本身（不改行号、不动行内其余内容）；
 * 新增的内容校验只作用于**已配平块**，绝不对未配对开栏做转义/删除之类会在
 * 流式期间逐帧翻转的处置。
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

  // 支① 旧口径 A/B 形态：唯一真源仍是 repairStrayFence（不抄第二份判据）。
  const legacy = repairStrayFence(text);
  let changed = legacy !== text;
  if (changed) emitFenceEvent(ev('normalize', 0, text.length - legacy.length, 'legacy-ab'));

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
