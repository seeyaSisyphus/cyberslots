/**
 * dismissedRails — 输入框上方行条「手动关闭」的**签名表**读写口径（双端唯一真源）。
 *
 * 行条（待办 / 变更 / 影子 git 判拒…）的关闭语义统一是「记住关闭那一刻的内容签名，
 * 内容真变化即自动重现」。签名表是 `{ 会话 id → 签名字符串 }`，各端按自己的
 * localStorage 键分域持久化（桌面 `cs.planDismissed` / `cs.changesDismissed` /
 * `cs.shadowRefusalDismissed`，手机端同键同域 —— 同一台机器上两端互不干扰）。
 *
 * 为什么把**解析/序列化**下沉到这里：两端各抄一份时校验规则会漂移（一处只收
 * `typeof v === 'string'`、另一处原样收下，脏值进内存后行为分叉），而这类「静默
 * 少一条 / 多一条关闭记忆」的偏差没有任何报错。storage 访问本身留在各端
 * （shared 不允许碰 DOM 全局，见 scripts/check-reuse.mjs 的 R2）。
 */

/** 解析 localStorage 里的签名表；非对象 / 脏值 / 非法 JSON 一律丢弃（不抛）。 */
export function parseDismissedSignatures(raw: string | null): Record<string, string | undefined> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string | undefined> = {};
  for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string') out[sessionId] = value;
  }
  return out;
}

/** 序列化签名表：只留字符串值（`undefined` 在 JSON 里本就消失，这里显式过滤，
 *  免得将来换成别的编码时把哨兵值写成 `null` 又变成一条「已关闭」记忆）。 */
export function serializeDismissedSignatures(value: Record<string, string | undefined>): string {
  const clean: Record<string, string> = {};
  for (const [sessionId, signature] of Object.entries(value)) {
    if (typeof signature === 'string') clean[sessionId] = signature;
  }
  return JSON.stringify(clean);
}
