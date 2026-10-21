/**
 * omp-rpc 的 **resume 目标解算**：把「引擎会话 id」翻译成「会话文件绝对路径」。
 *
 * 为什么需要这一层（不是多此一举）：
 *  · omp-rpc 的 engineSessionId 主锚是**会话文件绝对路径**（`--session <path>` 精确恢复
 *    实测成立，见 `OmpRpcAdapter.postSpawnHandshake`）；
 *  · 但**原生交接**（换引擎 fork）走的是 `codec` 产出的**引擎会话 id**（UUIDv7）——
 *    `SessionManager.nativeHandover` 先把历史合成为该引擎自己的会话文件（
 *    `<sessionsRoot>/<slug(cwd)>/<stamp>_<id>.jsonl`），再把 **id** 写进
 *    `meta.engineSessionId`；适配器只认路径、`buildOmpRpcArgs` 对不存在的路径不传
 *    `--session` → **会话新建、产物被搁置**。而此刻 contextSeed 已因 `nativeish` 被跳过
 *    → 历史静默丢失（红线 1/9）。故这里在进适配器前把 id 解回它**必然**落在的那个文件。
 *
 * 解算口径（与 `ompCodec.materializeOmpTranscript` 逐字同源，两处漂移即解错文件）：
 *  · 目录：`<sessionsRoot>/<ompSessionSlug(cwd, home, tmp)>`；
 *  · 文件名：`<ISO 时间戳>` + '_' + id + '.jsonl'，时间戳 = **id 前 48 bit**（UUIDv7），
 *    由 `uuidv7Timestamp` 反解 —— 不需要额外记时间。
 *
 * 诚实边界：存储布局未证实（`ompSessionStorage().verified === false`）时**不解**
 * （返回 undefined，回落文本种子），绝不往可能读不到的位置猜写/猜读。
 */

import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { ompSessionFileName, ompSessionSlug, uuidv7Timestamp } from '../codec/ompCodec';
import { ompSessionStorage } from '../ompShared/ompHome';

/**
 * 把 `resumeSessionId` 解析成适配器可用的**会话文件路径**：
 *  · 已是存在的文件路径（适配器自持的路径锚 / 上一轮 handshake 回填）→ 原样返回；
 *  · UUIDv7 形状的引擎会话 id（原生交接产物）→ 按同源口径解出文件路径；文件不存在
 *    或布局未证实时返回 undefined（不猜）；
 *  · 其余（非 v7 的裸 id 等）→ undefined（交给调用方/引擎自身解析，本层不臆断）。
 */
export function resolveOmpRpcResumeTarget(
  cwd: string,
  resumeSessionId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!resumeSessionId) return undefined;
  if (existsSync(resumeSessionId)) return resumeSessionId;
  const ms = uuidv7Timestamp(resumeSessionId);
  if (ms === undefined) return undefined;
  const storage = ompSessionStorage(env);
  if (!storage.verified) return undefined;
  const file = join(
    storage.sessionsRoot,
    ompSessionSlug(cwd, homedir(), tmpdir()),
    ompSessionFileName(resumeSessionId, ms),
  );
  return existsSync(file) ? file : undefined;
}

/**
 * 两次引擎会话引用是否指向**同一个**会话（「resume 是否真的降级了」的判据）。
 *
 * 为什么不能直接 `===`：本引擎的 resume 主锚是**会话文件路径**，而原生交接把
 * codec 合成的**引擎会话 id** 写进 `meta.engineSessionId`（见文件头）—— 适配器
 * 恢复成功后回报的是 `get_state().sessionFile`（路径），同一会话的两种表示。
 * 直接比较会把**成功**的恢复误判成「静默降级」：既弹出「未能恢复自己的会话
 * 记录」（用户看到的是一句无从下手的假警报），又把整份本地历史再序列化进
 * `contextSeed`，下一条 prompt 把历史**重播进已经恢复的会话** → 上下文翻倍
 * 甚至超窗（2026-10-17 实测：125k 字符种子叠在 838k 字符原生转录上）。
 *
 * 判据 = 相等，或「旧引用按同一布局解析出的文件路径 === 新引用」；解析不出
 *（文件已被删/布局未证实）即视为**不同会话**，照常走降级补种 —— 宁可多播一遍
 * 也不无声失忆。
 */
export function sameOmpRpcSessionRef(
  cwd: string,
  a: string,
  b: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (a === b) return true;
  const resolved = resolveOmpRpcResumeTarget(cwd, a, env);
  return resolved !== undefined && resolved === b;
}
