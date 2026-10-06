/**
 * worktree 合流错误文案的**展示层解构**（纯函数，双端共用同一真源）。
 *
 * 背景：主进程把行级冲突等失败消息拼成「一句话 + 换行 + 逐行文件清单」的
 * 多行文本（见 `WorktreeService.ffWithAutoStash` 的 throw）。渲染层若整段当
 * 纯文本塞进 <p>，HTML 会把换行折叠成空格——文件清单挤成一行、还会被
 * `break-all` 从单词中间截断（`st ash` / `inde x.ts`）。本模块把消息拆成
 * 「描述 / 文件清单」两段，供双端以与 precheck 清单一致的等宽逐行样式渲染。
 */

/** 剥 IPC/RPC 错误消息的机器码前缀（`WORKTREE_MERGE_FAILED: …` → code + 人类正文）。
 *  机器前缀进小字徽标、正文上卡（契约 309 双轨精神：机器码不直接怼给用户）。 */
export function stripCodePrefix(msg: string): { code: string | null; text: string } {
  const m = msg.match(/^([A-Z][A-Z0-9_]{3,}):\s*([\s\S]*)$/);
  return m ? { code: m[1]!, text: m[2]! } : { code: null, text: msg };
}

export interface WorktreeErrorBody {
  /** 描述段（可含多条换行，按原样渲染为段落）。 */
  text: string;
  /** 尾部文件清单（逐行一个；空数组 = 无清单）。 */
  files: string[];
}

/** 判定一行是否是「路径样」行：无空格、含 `/` 或 `\`，且不是以常见标点开头的散文。
 *  比「整段是否像路径」更稳——描述里含全角括号路径（`源目录（D:/x）`）不会误判。 */
function isPathLike(line: string): boolean {
  const s = line.trim();
  return s.length > 0 && !/\s/.test(s) && /[/\\]/.test(s);
}

/**
 * 把错误正文拆成「描述 + 文件清单」。约定：消息尾部**连续的**路径样行即清单
 * （`WorktreeService` 的 `files.join('\n')` 形态）；其余整体是描述。
 * 无清单时 files 为空、text 原样返回——调用方按纯段落渲染即可。
 */
export function parseWorktreeErrorBody(text: string): WorktreeErrorBody {
  const lines = text.split('\n');
  // 从尾部回溯连续路径样行
  let cut = lines.length;
  while (cut > 0 && isPathLike(lines[cut - 1]!)) cut--;
  const files = lines.slice(cut).map((l) => l.trim()).filter(Boolean);
  if (files.length === 0) return { text: text.trim(), files: [] };
  return { text: lines.slice(0, cut).join('\n').trim(), files };
}
