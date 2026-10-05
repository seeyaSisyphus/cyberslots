/**
 * cronTaskId — 自动任务 id 的**形态真源**（纯函数，双端与主进程共享）。
 *
 * 为什么需要：任务 id 会被拼进托管目录路径（`cron-attachments/<taskId>/`、
 * `remote-attachments/cron-upload/<taskId>/`），而它**来自客户端**（`cron.save`
 * 的 `p.id` 原样采用）。不校验就有两类真实危害：
 *
 *   1. **越界写/删**：`../x` 逃出托管根；而删除侧是 `rmSync(recursive)`，越界即灾难。
 *   2. **根坍缩**（更隐蔽）：`path.join` 会把 `'.'` / `'./'` / `'x/..'` 规范化成
 *      **托管根自身** —— 于是 `rmSync` 会连根删掉**全部任务**的附件。注意
 *      「是否在根内」这类判定（`isUnder` 的 `c === r` 分支）**恰好放行**根自身，
 *      所以单靠它拦不住这一类（2026-10-01 审核 M1）。
 *
 * 设计取舍：**sanitize 而非强校验 UUID**。存量 id 全是 `randomUUID()`，但
 * 未来/第三方形态不该被硬拒（拒绝会让「保存任务」失败，是更差的用户体验）；
 * 归一成「安全单段名」后，任何输入都落在根内的一个具名子目录里。
 *
 * **写入侧与中转目录的 id 策略（2026-10-02 修订，勿按旧描述理解）**：
 *   · 安全 id → 三处（`CronService.upsert` / `load` / rpcHandler 的中转目录）
 *     派生**同名**；
 *   · 脏 id → `upsert`/`load` **弃用并换新 UUID**（`safeCronTaskIdOrNull`），
 *     而 rpcHandler 的中转目录仍用 `sanitizeCronTaskId` 归一（它只是临时落盘，
 *     随后由 `materializeAttachments` 复制进任务的托管目录，不构成身份）。
 *   即：**只有安全 id 才保证同名**；脏 id 在写入侧根本不会成为任务身份。
 *
 * 注意：`attachments[].path` 里的目录名是历史值，**不做迁移** —— 读取侧用
 * `isSafeCronTaskId` 判形态即可；sanitize 是幂等的，故旧脏值在下次保存时
 * 自然收敛（`attachments` 会在 `materializeAttachments` 时按新 id 重物化）。
 */

/** 合法 id 字符集：字母/数字/下划线/短横（与 rpcHandler 既有的 safeTaskId 同源）。
 *  刻意不含 `.` 与路径分隔符 —— 前者是根坍缩的成因，后者是越界。
 *
 *  **两个独立正则**（不是冗余）：`String.replace` 必须带 `g` 才会全局替换，
 *  而带 `g` 的 regex 在 `.test()` 上会因 `lastIndex` 残留而交替返回真假。
 *  一个正则无法同时满足两处 —— 混用会静默出错（写侧只归一第一个非法字符、
 *  读侧判据时真时假）。 */
const UNSAFE_CHARS_G = /[^a-zA-Z0-9_-]/g;
const UNSAFE_CHARS = /[^a-zA-Z0-9_-]/;

/** 归一为安全的单段目录名；空/全非法输入回退 `'new'`。
 *
 *  `'new'` 是 rpcHandler 既有的兜底字面量（新建草稿期 taskId 为空），保持一致
 *  以免产生第二个「无 id」命名。 */
export function sanitizeCronTaskId(raw: string | undefined | null): string {
  const s = typeof raw === 'string' ? raw : '';
  return s.replace(UNSAFE_CHARS_G, '_') || 'new';
}

/** id 是否**已经是**安全形态（读取侧判据）。
 *
 *  与 `sanitizeCronTaskId` 的关系：`isSafe(x) === (sanitizeCronTaskId(x) === x)`，
 *  但**空串与 'new' 视为安全**（前者是「尚无 id」的合法瞬态，后者是兜底字面量）。
 *  读取侧用它决定「这个 id 能不能拼成路径」，写入侧用 sanitize 保证落库值安全。 */
/** 保留名：`attachDirFor` 用它作为非安全 id 的隔离命名空间父目录。若客户端
 *  真建一个 id 恰为此名的任务，其删除会 `rmSync` 掉整棵隔离目录（方向安全、
 *  概率极低，但属可避免的自伤）——故写入侧一律拒收该 id（换新 UUID）。 */
export const RESERVED_CRON_TASK_IDS: readonly string[] = ['_unsafe'];

export function isSafeCronTaskId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw === '') return true; // 尚无 id 的瞬态（attachDirFor 侧会被上游挡掉）
  if (raw === 'new') return true;
  if (RESERVED_CRON_TASK_IDS.includes(raw)) return false; // 与隔离命名空间撞名
  // 必须与 sanitize 的不动点一致：无非法字符、非空、且不等于 '.'/'..' 这类段。
  return !UNSAFE_CHARS.test(raw) && sanitizeCronTaskId(raw) === raw;
}

/** 写入侧策略：**安全则原样保留，不安全则换新**（返回 null 让调用方生成 UUID）。
 *
 *  为什么不是「sanitize 后落库」：`sanitize('.')` 与 `sanitize('_')` 都得 `'_'`，
 *  若恰好有任务的合法 id 就是 `'_'`，归一值会**撞名并覆盖那个任务**（`upsert`
 *  按 id findIndex 定位）。畸形 id 本就不该被信任 —— 换新 id 既杜绝碰撞，也
 *  杜绝根坍缩。返回 null 而非在此生成 UUID：UUID 生成留调用方，本模块保持纯函数。 */
export function safeCronTaskIdOrNull(raw: string | undefined | null): string | null {
  if (!raw) return null; // 空 → 调用方补 UUID
  return isSafeCronTaskId(raw) ? raw : null;
}
