/**
 * 在线费率表（LiteLLM / models.dev）的刷新状态。
 *
 * 为什么单独成模块而不是塞进 `types.ts`：`types.ts` 已顶满架构体量基线（零字节
 * 余量，见 `scripts/arch-budget-baseline.json`），新增一个「只服务费率刷新面板」的
 * 状态类型不该去推 god-file 的棘轮；这里与 `@shared/pricingCheck`、`@shared/offpeakWindow`
 * 同属「费率子域的共享契约」。
 *
 * 语义（契约 384 同一取向：外部数据源的降级态必须可见，不得静默算完就了事）：
 * 用量页里费用显示 `—` 有两种完全不同的原因 —— 「该模型上游还没有价」与
 * 「本机缓存还没更新到」。不给出口的话，用户唯一的办法是重启或手删缓存文件。
 */
export interface PricingRefreshStatus {
  /** 最近一次成功落盘时刻（ms）；0 = 从未成功（只有内置表生效）。 */
  updatedAt: number;
  /** 当前在线条目数（0 = 在线表为空/未拉到）。 */
  onlineCount: number;
  /** 是否正在刷新（启动后台刷新或手动刷新，单飞）。 */
  refreshing: boolean;
  /** 缓存是否属于当前代数且已加载（false = 旧代数/无缓存，下次启动会重取）。 */
  usable: boolean;
  /** 自动刷新节流窗口（ms）：UI 据此说明「N 天自动刷新」，不硬编码天数。 */
  refreshEveryMs: number;
  /** 最近一次失败摘要（已脱敏，仅错误类型/状态码/镜像 url 已剥）；成功后清空。 */
  lastError?: string;
}
