/**
 * dshContinuation — 原生「继续生成」的资格预检与起跑（叶子件）。
 *
 * 协议事实（上游 `packages/api/session-controller/src/continuation.ts`）：
 *   · `session/projections` 的 `values.conversationContinuation` = 可续跑失败回合的
 *     `turn/end` seq（number）或 null；
 *   · 续跑 = `session/prompt` 带**空 content 数组**（source.kind='retry'）；
 *   · 引擎还要求会话空闲、无待消费输入，且失败码属于可续集合 —— 由服务端在 prompt
 *     准入时再校验；本端预检只做「投影值在场」，不复制业务规则。
 *
 * 适配器只注入连接/会话/在途判据/起跑函数，分支与协议知识收在这里（arch-budget）。
 */
import {
  SESSION_PROJECTIONS_ENDPOINT,
  dshRpc,
  isObj,
  sessionProjectionsArgs,
  type DshConnection,
} from './protocol';

/**
 * `session/projections` 回执 → 原生续跑资格（`conversationContinuation` 投影）。
 * 值 = 可续跑失败回合的 `turn/end` seq；`null` = 当前不可续跑；缺键 = 旧版引擎
 * 没有该投影（同样按不可续跑处理，绝不猜）。判据只看**数值在场** —— 服务端把
 * 「无可续跑回合」明确编码为 `null`，与「没有该投影」语义不同，但对本端都是
 * 「不能发空 prompt」。
 */
function isContinuableProjection(value: unknown): boolean {
  if (!isObj(value)) return false;
  const values = isObj(value.values) ? value.values : undefined;
  return values !== undefined && typeof values.conversationContinuation === 'number';
}

export interface DshContinuationDeps {
  /** 当前宿主连接（未就绪返回 undefined）。 */
  conn: () => DshConnection | undefined;
  sessionId: string;
  /** 当前是否已有在途回合（有则不叠第二个空 prompt）。 */
  turnRunning: () => boolean;
  /** 起跑一个空 content 回合（不 await 回合结束）。 */
  runTurn: (content: Array<Record<string, unknown>>) => Promise<void>;
  timeoutMs: number;
  /** 起跑失败（回合内已由适配器收尾；这里只留痕）。 */
  onError?: (err: unknown) => void;
}

/**
 * 预检续跑资格并起跑。
 * @returns true = 已受理并起跑；false = 当前不可续跑（未产生任何回合）。
 */
export async function requestDshContinuation(deps: DshContinuationDeps): Promise<boolean> {
  if (deps.turnRunning()) return false;
  const conn = deps.conn();
  if (!conn) return false;
  const probe = await dshRpc(
    conn,
    SESSION_PROJECTIONS_ENDPOINT,
    sessionProjectionsArgs(deps.sessionId),
    deps.timeoutMs,
  ).catch(() => undefined);
  if (!probe?.ok || !isContinuableProjection(probe.value)) return false;
  void deps.runTurn([]).catch((err) => deps.onError?.(err));
  return true;
}
