/**
 * shellCommand — 命令卡**展示标签**的唯一清洗实现（纯函数，无副作用）。
 *
 * 为什么落点在引擎适配器：`tool.upsert.title` 在本仓已是「显示标签」契约
 * （Claude 用 toolSubject 拼、KAP 拼「等待后台任务：X」），原始命令另有其位
 * （子代理过程流条目的 input、工具明细）。适配器里洗一次，两个平台、后台任务
 * 公告（取的是卡 title）、会话导出/搜索一次全覆盖；渲染层不必各自再洗一遍。
 *
 * 只剥两类**包装噪声**（都不携带用户信息）：
 *   1. shell 解释器包装：`"…\pwsh.exe" -NoProfile -Command '<脚本>'`。codex 几乎
 *      每条命令都套（实测 70%）、omp 部分套（16%）—— 行标签被同一段绝对路径前缀
 *      吃满截断宽度，行与行看上去一模一样，无法分辨；
 *   2. 引擎自加的 `cd <会话cwd>; ` 前缀（omp 的 exec 包装）—— 同样占满截断宽度。
 *      **只在路径与会话 cwd 相同时剥**：模型自己写的 `cd /tmp && …` 是有意的换
 *      目录，必须原样保留。
 *
 * 两个入口共用同一条剥壳流程，差别只在是否切首行：
 *   - `shellCommandLabel`（单行语义，用于子代理过程流行/明细行）：取脚本体首行；
 *   - `shellCommandTitle`（主时间线卡标题）：剥壳后**保留全部行** —— 标题是这条命令
 *     唯一的持久化展示位（展开区只有输出），切掉后续行等于丢内容；渲染层按单行截断，
 *     保留多行既让首行可见又不丢后文。
 * 未包装的命令原样返回（不切行），只做可能存在的 cd 前缀剥离。
 */

/** 首个 token 是否就是 shell 解释器（可带引号、绝对路径或裸名，可带 .exe）。 */
function isShellToken(token: string): boolean {
  const bare = token.replace(/^["']|["']$/g, '');
  return /(?:^|[\\/])(?:pwsh|powershell|cmd|bash|sh|zsh)(?:\.exe)?$/i.test(bare);
}

/** 解释器后面的开关 + 命令旗标（`-NoProfile -Command` / `-lc` / `/c` …）。 */
const SHELL_FLAG_RE = /^(?:(?:-NoProfile|-NoLogo|-NonInteractive|-Login|-l|-i)\s+)*(?:-CommandWithArgs|-Command|-c|\/c|-lc|-ic)\s+([\s\S]*)$/i;

/** 剥掉脚本体最外层的一对引号（内层引号原样保留）。
 *
 *  判定：首字符是引号，且**紧随其后第一个未被反斜杠转义的同类引号正是末字符** ——
 *  这才说明这一对引号包住了整段脚本。反例 `bash -c 'printf a' && printf 'b'`：首个
 *  引号在 `printf a` 后就闭合了，末引号是新开的，硬剥会得到半截引号
 *  `printf a' && printf 'b`（实测）。
 *  真机形态（omp / kimi）脚本里带 `\"` 转义的内层引号（`/C:\"theme-color\"`、
 *  `\"Registry::…\"`），转义的跳过、只看未转义的，因此照剥 ✓。 */
function unquoteScript(body: string): string {
  const quote = body[0];
  if (quote !== "'" && quote !== '"') return body;
  if (body[body.length - 1] !== quote) return body;
  const inner = body.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] !== quote) continue;
    // 转义判定按**连续反斜杠数**取奇偶：`\"` 是转义的引号，`\\"` 是「一个反斜杠 + 真
    // 引号」（反斜杠自身被转义）。只看前一个字符会把后者也当转义跳过，进而把不配对的
    // 引号剥掉（实测 `"a\\"b"` 被剥成 `a\\"b`）。
    let backslashes = 0;
    for (let k = i - 1; k >= 0 && inner[k] === '\\'; k--) backslashes++;
    if (backslashes % 2 === 1) continue;
    return body; // 第一个未转义引号不是末字符 → 这对引号不属于整段脚本
  }
  return inner.trim() || body;
}

/** 路径比较：剥引号、统一分隔符、去尾斜杠；含反斜杠或盘符时按 Windows 不区分大小写。 */
function samePath(a: string, b: string): boolean {
  // 分隔符归一：① 反斜杠统一成斜杠；② 折叠重复分隔符 —— 引擎上报的路径常带双反斜杠
  //（`D:\\ai-agent\\cyberslots`），不折叠就与 cwd 对不上、cd 前缀便剥不掉（实测 omp）；
  // ③ 但**保留开头的 `//`**：POSIX 下 `//srv/share` 与 `/srv/share` 是实现定义的两种
  // 路径（UNC 也长这样），折叠掉会把不等价的路径判等（审核实测 `cd //srv/share` 在
  // cwd `/srv/share` 下被误剥）。
  const norm = (s: string): string => {
    const unified = s.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
    const collapsed = unified.replace(/\/{2,}/g, '/');
    const keepDouble = unified.startsWith('//');
    return (keepDouble ? `/${collapsed}` : collapsed).replace(/\/+$/, '');
  };
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  const winish = /[\\:]/.test(a) || /[\\:]/.test(b);
  return winish && x.toLowerCase() === y.toLowerCase();
}

/** 剥掉开头的 `cd <会话cwd>;` / `cd <会话cwd> &&`（引擎包装，最多连剥三段；
 *  路径不等于 cwd 时原样返回 —— 那是模型自己的换目录，属于命令语义）。 */
function stripLeadingCd(body: string, cwd?: string): string {
  if (!cwd) return body;
  let out = body.trim();
  for (let i = 0; i < 3; i++) {
    // 允许开头残留一个引号（畸形引号的命令：整条命令的引号不成对、unquote 拒绝了，
    // 此时 `"cd …` 仍应能剥 —— 实测 omp 有这种引擎自身引号就残缺的样本）。
    const m = /^["']?cd\s+("[^"]+"|'[^']+'|[^;&|]+?)\s*(?:;|&&)\s*([\s\S]+)$/.exec(out);
    if (!m || !samePath(m[1]!, cwd)) break;
    out = m[2]!.trim();
  }
  return out || body;
}

/** 剥壳取脚本体：首 token 是 shell 解释器 + 命令旗标时返回脚本体（引号已剥一层），
 *  否则返回 undefined（未包装）。**整条命令**参与匹配 —— 多行脚本的闭合引号在后面
 *  的行上，先切行会留下半个引号。 */
function unwrapShell(raw: string): string | undefined {
  const head = /^("[^"]*"|'[^']*'|\S+)\s+([\s\S]+)$/.exec(raw);
  const flag = head && isShellToken(head[1]!) ? SHELL_FLAG_RE.exec(head[2]!) : null;
  return flag ? unquoteScript(flag[1]!.trim()) : undefined;
}

/**
 * 命令 → 卡面标签（**单行**语义）。包装形态返回脚本体首行；未包装命令原样返回
 * （只剥可能的 cd 前缀，不做首行截断）。
 */
export function shellCommandLabel(command: string, opts: { cwd?: string } = {}): string {
  const raw = command.trim();
  if (!raw) return raw;
  const body = unwrapShell(raw);
  if (body === undefined) return stripLeadingCd(raw, opts.cwd) || raw;
  const stripped = stripLeadingCd(body, opts.cwd);
  // 非空输入恒产出非空标签（剥壳/剥 cd 后为空时回退：先脚本体、再原串）——调用点无需
  // 各自加空标题兜底；`shellCommand.test.ts` 的不变量用例锁住这条。
  return stripped.split(/\r?\n/, 1)[0]?.trim() || body || raw;
}

/**
 * 命令 → 主时间线卡标题。与 label 同一条剥壳流程，但**不切首行**：多行脚本剥掉包装
 * 后保留全部行 —— 标题是这条命令唯一的持久化展示位（展开区只有输出），切掉后续行
 * 等于丢内容；而渲染层按单行截断（CSS truncate），保留多行既能让首行可见、又不丢
 * 后文（搜索/导出仍可命中）。
 * 未包装命令原样返回（不剥壳、不切行），只做可能的 cd 前缀剥离。
 */
export function shellCommandTitle(command: string, opts: { cwd?: string } = {}): string {
  const raw = command.trim();
  if (!raw) return raw;
  const body = unwrapShell(raw);
  return stripLeadingCd(body ?? raw, opts.cwd) || body || raw; // 同 label：非空输入恒非空
}
