/**
 * browser use 上下文与截取预算硬约束常量（纯零依赖叶子）：
 * 单独下沉以避免 screenshot / browserDomTools / frameTools / payloadSpill
 * 反向 value-import `policy.ts` 而与 TOOL_DEF / 验证器成环（check-deps D7）。
 */

export const BUDGET = {
  /** evaluate_script 返回值的字符上限（超出截断并标注）。 */
  evalResultMaxChars: 4000,
  /** 单条工具确认文本（navigate/click/fill/scroll 回执）的字符上限。 */
  confirmMaxChars: 200,
  /** 截图视口（受管页固定视口，兼作降分辨率手段）。 */
  viewport: { width: 1280, height: 800 },
  /** 截图 JPEG 质量（截图一律 jpeg，不进 png）。 */
  screenshotQuality: 50,
  /** 面板/卡片里的截图 data URL 字符上限（超出丢弃并记 warn）。 */
  screenshotDataUrlMaxChars: 600_000,
  /** snapshot 工具输出的默认字符上限（超限截断并附 page_info 提示）。 */
  snapshotMaxChars: 40_000,
  /** snapshot 可调 maxChars 的最小/最大合法范围。 */
  snapshotMaxCharsMin: 1_000,
  snapshotMaxCharsCeiling: 120_000,
  /** snapshot 内部保留给 find 检索的完整快照索引上限（即使输出被截断，find 仍可命中后续节点）。 */
  snapshotFullIndexMaxChars: 400_000,
  /** snapshot 单属性值字符上限（超出截断）。 */
  snapshotValueMaxChars: 100,
  /** find 工具返回的字符上限（匹配行 ±3 行上下文的总量）。 */
  findResultMaxChars: 4_000,
  /** extract_content（read 级正文抽取）返回的字符上限。 */
  extractMaxChars: 20_000,
  /** get_console/get_network 单工具默认条数。 */
  devtoolsDefaultLimit: 100,
  /** get_console 条数上限（对齐既有缓冲容量；get_network 上限为 1000）。 */
  devtoolsMaxLimit: 300,
  /** get_network(includeBody=true) 单条 body 返回字符上限。 */
  networkBodyMaxChars: 4_000,
  /** get_console_errors/get_network_errors 单条错误摘要字符上限。 */
  errorEntryMaxChars: 500,
  /** 大载荷落盘阈值：extract_content/get_console/get_network 输出超过该字符数时
   *  完整内容写文件、结果只回头部摘录+路径（明显高于各工具现有截断预算；
   *  未超阈值的行为不变，写文件失败时回落既有截断兜底）。 */
  payloadSpillMinChars: 60_000,
  /** 落盘模式下结果内联的头部摘录字符上限。 */
  payloadHeadMaxChars: 4_000,
} as const;
