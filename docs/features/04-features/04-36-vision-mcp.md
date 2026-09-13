# 4.36 视觉 MCP 精确属性处理（感知/测量分离）

> 视觉 MCP（Vision Bridge）完整技术语义见 `docs/vision-mcp.md`（含配置表 / 行为语义 / 性能设计 / 安全边界），本模块只记**精确属性处理**这一功能点。2026-08-13 建档：视觉 MCP 原有能力（自动转写 / 分块 / region 放大 / 历史图片转写 / 模型切换补注）已在此前落档于 `AGENTS.md` 与 `docs/vision-mcp.md`，本模块把「颜色 / 距离 / 对齐 / 布局」精确属性处理作为独立功能收口（此前用户问「这个按钮什么颜色」「两个元素间距多少」只能得到视觉模型的主观描述，不精确、不可操作）。

- **定位**：视觉 MCP 是给**纯文本模型**（如 deepseek 系列 `input:["text"]`）补眼睛的桥。用户问精确属性问题时，核心原则是**感知与测量分离**——图片里「是什么」（元素识别）交给视觉模型；「精确值」（颜色=像素值、距离/对齐=坐标差、布局=坐标树）交给主进程 deterministic 计算，绝不靠视觉模型自然语言「猜」。颜色做到像素级 100% 精确，距离/对齐做到 bbox 级近似（精度取决于视觉模型 grounding 能力）。

## 五个能力

1. **query-conditioned 问题感知转写**（`src/shared/visionQuery.ts`，纯函数）：检测用户文本里的视觉属性关键词（颜色/色值/rgb/hex、间距/距离/gap/px、对齐/居中/align、布局/layout、位置/坐标、尺寸/宽高/width/height，中英双语、大小写不敏感），命中时改写转写 prompt——前置「你是图片转写器，不是问答助手」角色声明 +「【量化转写指令】」块（按命中类别展开「给 HEX / 像素估算 / 对齐关系」等指令）+ 注入「【用户问题】原文」并紧跟「禁止回答/解释/建议」负向守卫 + 附原默认 prompt；未命中返回原样（零行为变化）。`transcribeForModel` 命中时经 `describeImagePath(path, {prompt})` 传入改写后的 prompt；**有改写 prompt 时不走 VisionService 指纹缓存**（不同问题需不同描述）。设置项 `settings.vision.queryConditioned` 默认开（设置页「视觉 MCP」→「问题感知转写」开关，i18n `visionQueryConditioned*`）。无关键词仍走缓存，零额外开销。
2. **`sample_color` 确定性颜色采样工具**（`src/main/vision/color.ts`，纯函数 + VisionService.sampleColor）：**读原始字节**（`nativeImage.toBitmap()`，不经 maybeCompress——JPEG q80 压缩会改像素值），像素级精确返回 HEX/RGB + 3×3 邻域均值（抗 JPEG 边缘/抗锯齿噪声）+ 区域主色/调色板（4-bit/通道直方图 16³=4096 桶，桶内平均还原，channels≥4 时跳过 alpha=0 透明像素）。**零 API 消耗、零幻觉**（不调视觉模型，不依赖 baseUrl/key）。坐标基于原始图片像素：`x,y` 像素坐标（越界 clamp 到最近合法像素并注明）/ `point` 相对百分比 / `region` 相对区域。**字节序关键**：Windows 下 `toBitmap()` 是 **BGRA**（`off+0=B, +1=G, +2=R`），与 `computer/screenDiff.ts` 的 sampleBitmap 约定一致——已用 Electron 构造纯红 PNG 实测 `[0,0,255,255]` 验证，红蓝不会颠倒。
3. **`measure` 几何测量工具**（`src/main/vision/measure.ts`，纯函数 + VisionService.measure）：视觉模型识别元素并输出 bbox（`{"elements":[{"label":"…","bbox":[x0,y0,x1,y1]}]}`，0-1000 归一化 OpenAI 惯例），**主进程**解析后确定性计算坐标/距离/对齐/尺寸——`parseBboxJson`（容错：剥离 markdown 围栏、定位首个 JSON 对象、接受 `[x0,y0,x1,y1]`/`[x,y,w,h]`/`{x,y,width,height}`/`{x,y,w,h}` 四种形态、0-1 系自动 ×1000、越界 clamp、非法元素丢弃）/ `bboxToPixels`（归一化→压缩图像素）/ `mapCompressedToOriginal`（等比投影回原始图像素，与 sample_color 同坐标系）/ `distance`（中心差 + 水平/垂直间隙 + 欧氏距离，重叠=null）/ `alignment`（center/left/right × middle/top/bottom + 偏移像素，tol 默认较大矩形宽 2%）/ `sizeOf`（宽高 + 占比）。**降级硬性**：视觉模型不给合法 bbox → `parseBboxJson` 返回 null → 返回「未含结构化坐标，已降级为纯描述」+ 原文截断 2000 字，**绝不猜坐标**、绝不抛错阻塞。measure 单请求整图不分块（bbox 需全局），压缩到 maxSide。
4. **`compare` 多图对比工具**（VisionService.compare + describeImages）：多张图放同一次视觉请求里对比差异（哪里不一样/配色一致/元素增减/文字变化），避免逐图描述后脑补。`messages[0].content = [text, ...N 个 image_url]`，每图独立 maybeCompress，prompt 强制「逐张编号对比」。**token 爆炸防护**：单次 ≤6 张，单张读失败跳过、剩余 <2 报错。从 `transcribeOnce` 抽出共享 `doFetch` 内核（OpenAI 兼容 + 重试 1 次 + 全局限流），单图/多图共用避免复制。
5. **视觉→桌面联动**：`measure` 的 `origin:"screen"` 参数——图片为**整屏截图**时（宽高比与主屏匹配，`imageToScreenScale` 容差 2%）额外输出每个元素的屏幕坐标（`mapCenterToScreen`，DPI `scaleFactor` 修正），供 `computer click(x,y)` 联动「看图找元素 → 点它」。仅主屏（`screen.getPrimaryDisplay()`）、仅整屏截图；不匹配降级提示改用 `computer tree`（元素 id）点击。**2026-08-17 space 契约**：computer 的 click/type/scroll 默认按「最近 computer screenshot 的坐标」自动映射回真实桌面，因此 `measure` 输出的桌面物理坐标必须传 `space:"screen"`——输出行已带该提示，`ComputerService` 按 `space` 决定是否映射。

## claude 别名解析（设计遗漏收口）

- **背景**：claude 会话的 `modelId` 存的是**别名槽位**（`sonnet`/`haiku`/`opus`/`fable`/`default`/`custom`），而非实际模型名——`~/.claude/settings.json` env 段的 `ANTHROPIC_DEFAULT_<SONNET|OPUS|HAIKU|FABLE>_MODEL` 把别名重定向到实际模型（如 `sonnet→deepseek-v4-pro`）。视觉 MCP 用 `deepseek-*` 名单匹配 `"sonnet"` 永远 MISS，导致 claude 里映射到纯文本 deepseek 的档位**收不到自动转写**（图片以原始 part 发给读不了的纯文本模型被丢弃）。属「视觉 MCP 模型匹配设计漏掉 claude 别名机制」的功能设计遗漏收口，非纯代码 bug（端到端实测复现：`claude sonnet → transcribed=false`）。
- **修复**：新增 `resolveClaudeActualModelId(alias)`（`src/main/engine/claude/resolveClaude.ts`）——`custom`→`ANTHROPIC_CUSTOM_MODEL_OPTION`、`default`→`ANTHROPIC_MODEL`、`sonnet/opus/haiku/fable`→`ANTHROPIC_DEFAULT_<KEY>_MODEL`、非别名/未配置原样返回。SessionManager 新增 `visionModelId(engine, modelId)` 辅助（claude 解析别名、其余原样），**7 处**视觉调用点统一改用它（prompt/steer/斜杠命令/技能 + 历史转写 buildHistoryImageNote/fork/forkToEngine/undoToMessage）。`matchVisionModel("deepseek-*")` 对 `deepseek-v4-pro[1M]` 等带 `[1M]` 后缀的 ID 同样命中（正则 `^deepseek-.*$`）。
- **后续优化（本对话后其他对话核对）**：`resolveClaudeActualModelId` 已被**复用于用量聚合**（`SessionManager.usageRows` 按引擎聚合时 claude 别名→实际模型名，`SessionManager.ts:1487`）；`readClaudeEnv` 增加 `settings.env mtime 缓存`（settings.json 未变时复用上次解析，避免 usageRows 按行调用重复读盘，`resolveClaude.ts` `claudeEnvCache`）。功能状态与本文档一致。

## 超时链收口 + 过程状态提示（2026-08-13 追加）

- **背景（日志实证）**：用户反馈「claude 配 `deepseek-*` 走识图一直报超时」，怀疑与 claude 实际模型名是 sonnet 别名有关。排查结论：**与别名无关**（`resolveClaudeActualModelId` 解析 sonnet→`deepseek-v4-pro[1M]` 命中 `deepseek-*`，本机实测 + 日志反证转写确实启动）。真实链条：慢视觉端点（minimax-m3 单块 8–19s）+ 大图分块 map-reduce（2–4 块 × 并发 2）整图实测 66–70s > 发送等待上限 45s → 当日 20+ 次 `deadline exceeded, degrading` → **降级 fallback 把原图照发**给纯文本 deepseek 后端 → claude 侧 `API Error: API returned an empty or malformed response (HTTP 200)`（降级后 1 秒即报）与 590s 长回合重试——用户看到的「超时」全是引擎对收不了图的后端的 API 重试/报错。属「降级语义把原图塞回给纯文本模型 + deadline 默认值小于完整重试链 + 转写过程零可见性」的功能设计遗漏收口（非纯代码 bug）。
- **① 降级语义（根因）**：`degradeOnDeadline`（`visionBridge.ts`）——超发送等待上限时 note：移除全部图片附件（非图片保留）+ 正文逐图附注 `【图片 N（文件名，转写超时）】…未附带该图片内容`；block：抛错阻止发送（此前 deadline 路径连 block 策略都绕过）。`VisionTranscribeResult.degraded` 标记。
- **② deadline 自适应**：`effectiveVisionDeadlineMs`（`shared/vision.ts`）= `max(deadlineMs, 2×timeoutMs)`——旧默认 45s < 「单次超时 30s + 重试 1 次」最坏 60s，重试必然被中途放弃（默认值自相矛盾）；默认 deadlineMs 45s→90s。截止线仍在引擎就绪后起算（不被 spawn 吃掉）。
- **③ steer 补 deadline**：codex / kimi-KAP 的 steer 路径此前直接 `await transcribeForModel` 无任何兜底（视觉端点卡死可挂数分钟），现与 prompt 同规（deadline + 降级 + 进度）。
- **④ omp 直发大小防护**：新增 `imageCap.ts` `readInlineImageCapped`（最长边 >2048 等比压缩 JPEG q80，与转写链路同规格；Electron 依赖隔离出 attachments.ts 保纯函数可测），omp ACP base64 内联换用——4K 截图原图 ~27MB base64 单帧 ndjson 有撑爆管道/body 上限风险。kimi-KAP 无需改（已有 `KAP_INLINE_BUDGET` 1MiB 预算 + 超限改 POST /files 上传，模型收到像素一致）。
- **⑤ 过程状态提示（用户知情）**：此前转写窗口（最长 45s+）消息流末尾只有一句 "Working…"，降级/失败完全无声。现主进程 `vision.progress` 事件（`EngineEvent` 新成员，瞬态不落盘；当条消息 + 历史补注两批合计，prompt/steer/命令/技能/goal 全链路）→ 渲染层 `chatStore.visionProgress` → MessageList `VisionIndicator`（BrandSpinner + shimmer「正在转写图片 done/total（视觉模型响应中，已用时 Ns）…」，1s 本地走秒；steer 期流仍活动也独立显示）；deadline 降级 / 部分失败落**会话内 system 公告**（`announceVisionOutcome`，用户气泡仍显示原图、不公告无从得知模型没收到图）。
- **⑥ 投递在途状态挂载（用户知情补齐，2026-08-13 二轮）**：用户实测——定时任务触发后「视图只多了一条提问，发送按钮不变、中间区无输出，等 20 多秒才有响应，还以为没触发 agent」。根因：cron/赛马/回退重放等**主进程来源的 prompt 没有渲染层 `sending` 标记**（那只是渲染层本地置位），收到消息到下发引擎之间隔着引擎启动 + 视觉转写，会话状态机全程 idle。新增 `session.dispatching` 引擎事件（`SessionManager.prompt` 包装器入口置位、任何出口清除，同会话并发路数用引用计数防互清；`prompt`→`promptInner` 拆分零侵入）→ `chatStore.dispatching` 独立记录（与 sending 同源语义、独立置位不互踩）→ 全量 busy 判定接入：侧栏 `RowIndicator` / 总控台 `SessionCard` 徽章 + 泳道归「进行中」/ MessageList 流尾指示 / ChatView 心跳 / Composer（发送走排队 + 占位「执行中」+ 空输入时按钮为**只读 BrandSpinner**——刻意不给中止钮：尚无回合可停，给停止键是纯误导）/ MessageItem 与 PlanDocPanel「按此计划实施」防重喂守卫 / SideChatPanel 发送闸 / SettingsView agy 切号门禁。Esc 中止快捷键**不**接入（投递期无可中断的回合）。用户来源发送（有 sending）行为不变。
- **验证**：`vision.test.ts`（默认值 ≥2× 超时断言 + effectiveVisionDeadlineMs 3 例）、`visionBridge.test.ts`（onProgress 首帧/递增 + degradeOnDeadline 5 例：note 剥图附注 / 纯图归 undefined / 无图透传 / block 抛错 / undefined 策略兜底）；全量 vitest 55 文件 625 例通过；typecheck 双配置通过（`settings.ts` `claudeContextWindow` 与 `preload/index.ts` fsRead 两处为同期其它 WIP 遗留错误，与本改动无关）。

## MCP 工具入参容错与失败可观测（2026-08-13 追加）

- **背景（日志实证）**：用户反馈「cyberslots-vision 的 view_image 怎么总 failed」。全量日志按引擎聚合：codex 会话 21/21 成功（全 deepseek 模型），**omp 会话 0/5 全败且 ms:0**（即时报错，未发网络请求）。omp 会话同期调用 browser/computer MCP 工具全部正常（同传输链路）——排除 MCP 传输/引擎接线问题，定位为**模型传来的路径解析即时报错**（glm-5.2 传相对路径/带引号/file:// 等形态时，旧代码按主进程自身 cwd 直读必败，打包后 cwd 与会话 cwd 无关）。
- **修复**：① `normalizeImagePath`（VisionService）——去首尾引号、`file://` URI 还原、**相对路径按会话 cwd 解析**（新增 `SessionManager.cwdOf` + `vision.setSessionCwdResolver` 接线，`view_image`/`sample_color`/`measure`/`compare` 四工具统一接入）；② `/call` 入口容忍 arguments 被双重编码为 JSON 字符串（能解则解）；③ 失败原因（摘要级）记入 `vision` scope warn 日志——**此前只记 tool/耗时**（日志缺口），无从排查；④ 模型侧错误文案带文件名 + 引导（绝对路径/相对路径解析规则/网页图片先下载），模型可自我纠正。
- **验证**：typecheck 通过；omp 真实会话回归待下次使用观察（失败原因现已入日志，可精确诊断）。

## 投递期中止与历史图片转写可控跳过（2026-08-16 追加）

- **背景（用户反馈）**：①「各个引擎，在视觉转写中点击输入框的『中止』按钮，没有中止视觉转写，还在进行」；②「对话历史里已经有很多图片，我这次提问只是希望转写本次提问里发的图片，现在还会把所有历史图片都转写完」。根因：视觉转写发生在 SessionManager 投递阶段（消息还没真正交给引擎），旧中止只调 adapter.cancel()，没有中断转写；转写完成后仍会继续 adapter.prompt。历史补注则与本轮图片**并行**全量转写，无法只保留本轮。
- **转写顺序（本次明确）**：**先转写本轮提问里的图片**，本轮全部完成后再开始“本条之前提问里的历史图片”。历史图片清单按会话消息从旧到新收集（同一条消息内按附件顺序）；转写请求并发执行、按原顺序落位，最终注入文本顺序仍是从前往后。
- **状态与交互**：`vision.progress` 事件拆出 `currentDone/currentTotal` 与 `historyDone/historyTotal` 两批进度。MessageList 的 `VisionIndicator` 分阶段显示：
  - 本轮转写中：`正在转写本次图片 x/y（视觉模型响应中，已用时 Ns）…`
  - 本轮完成、进入历史阶段：`本次图片已转写完成，正在转写本条之前提问里的历史图片 x/y（已用时 Ns）…`
  - 没有本轮图片、直接补历史：`正在转写本条之前提问里的历史图片 x/y…`
  - 全部完成等待发送：`图片已转写完成，正在发送…`
  - 「跳过历史转写」按钮**只在本轮图片全部完成后、历史阶段出现**；点击只中止本条之前提问里的历史图片转写，本轮已完成转写不受影响，prompt 照常发送。
- **投递期取消**：`SessionManager.prompt` / `steer` 在投递期间注册 AbortController，`cancel()` 先 abort 所有在途投递；引擎启动、斜杠路由、视觉转写、历史补注每个等待点都检查取消信号；已交引擎前取消直接返回，不再调用 adapter.prompt。若投递期被中止且无活跃回合，不再空跑 adapter.cancel()，避免 claude/opencode 等留下“空窗期取消”标记误伤下一次正常发送。
- **全链路 AbortSignal**：`visionBridge.transcribeForModel / transcribeHistoryImages` 透传 signal；`VisionService.doFetch` 用 `AbortSignal.any` 合并超时与用户取消，排队、建连、读流都能中断；`Limiter.run` 支持排队任务被 abort 时移出队列，不执行、不占并发槽。
- **历史转写独立取消**：新增 IPC `session:vision-skip-history`，渲染层按钮调用 `SessionManager.skipHistoryVision(sessionId)`；历史批使用独立 AbortController，与 prompt 总停止分离——点「跳过历史转写」只中止历史批，本轮转写与后续投递继续。
- **验证**：`typecheck:node` / `typecheck:web` / `npm run build` 通过；`visionBridge.test.ts` + `limiter.test.ts` 35 例通过（含 signal 中止、排队中止用例）。
## 验证与边界

- 单测：`color.test.ts`（BGRA 字节序读取 / rgbToHex 往返 / 主色 ratio / 调色板降序+封顶 / 越界 null）、`measure.test.ts`（parseBboxJson 四种形态+0-1 检测+围栏剥离 / distance 重叠 null / alignment 居中·左·阈值·none / compressedSize 镜像 / imageToScreenScale 匹配）、`visionQuery.test.ts`（中英文命中 / 多类去重 / 永不抛错 / buildConditionedPrompt 命中含量化指令 / 命中含只转写不解答角色约束与负向守卫）、`resolveClaude.test.ts`（别名→实际模型 / 非别名原样）、`visionBridge.test.ts`（query-conditioned 命中注入用户问题 / queryConditioned=false 不带 opts / 无关键词走缓存）。
- 端到端（`scripts/e2e-vision-probe.ts`，esbuild + electron）：真实 MiniMax 端点验证 codex/opencode/omp/claude 四引擎 deepseek 模型自动转写全部命中（`transcribed=true`）；修复前 claude 别名 MISS。
- 边界：`measure` 距离/对齐是 **bbox 级近似**（精度取决于视觉模型 grounding，通常 ±几像素）；超大图压缩后 bbox 精度下降（measure 单请求不分块）；桌面联动仅主屏、仅整屏截图；新工具（sample_color/measure/compare）与 view_image 一样是引擎级注入，opencode/antigravity 无注入面无法主动调用（自动转写仍生效）。

## 相关
- 技术文档：`docs/vision-mcp.md`（完整配置/语义/性能/安全）
- 设置 UI：`src/renderer/src/components/SettingsVision.tsx`（queryConditioned 开关）
- 代码：`src/main/vision/`（VisionService/color/measure/geometry/limiter）、`src/main/engine/visionBridge.ts`、`src/shared/visionQuery.ts`、`src/main/engine/claude/resolveClaude.ts`


## 直连 API 调用记账（视觉转写 / 标题生成进用量页 + 按模型聚合）

视觉转写（`VisionService.doFetch`：transcribe / measure / compare 三场景共用内核，单图/多图均经此调用户配置的视觉端点）走 OpenAI 兼容 `/chat/completions`，**每次成功返回都会顺手沉淀到 `usage-direct-ledger.json` 直连台账**（详见 §4.16「直连 API 调用记账 `usage-direct-ledger.json`」）——用量页总额 / 按模型聚合卡因此能含视觉模型调用次数与 token；缓存命中 / 401 / 端点失败 / 重试 attempt 失败不记账（无 usage 数据可取），记账失败仅 `log.warn('vision')` 不影响转写主链路。SSE 流式路径由 `readChatCompletionStream` 改返回 `{ text, usage? }`（`extractStreamUsage` 解析端点自发回报的 usage 帧，不主动加 `stream_options.include_usage`，与三方兼容端点对未知字段的容忍度达成妥协）。

## 目标模型名单收紧为「不选即不生效」与选择器滚动隔离（2026-09-04 追加）

- **背景与设计遗漏**：用户在视觉 MCP（Vision Bridge）设置页反馈两项交互与行为痛点：
  1. **模型白名单空名单语义反直觉**：「视觉mcp的模型选择器，不选就是没有，而非全部模型」。此前系统设计中，当某个引擎条目的模型名单（`target.models`）为空时，被默认设计为通配该引擎下的「全部模型」，且只要引擎在 targets 里即挂载 MCP 服务。这与用户的精准控制心智相悖——未勾选任何模型代表用户尚未完成该引擎的具体模型配置或暂未启用，却导致该引擎下所有模型的提问均被拦截转写并强制注入 MCP 工具。
  2. **浮层滚轮滚动意外收起**：「弹出的选择器有滚动条的话，一滑鼠标滚轮选择器就收起了」。模型选择器展开后，为了在用户滚动设置页时防止浮层悬空脱节，组件在 `window` 上以捕获阶段监听了 `scroll` 事件执行关闭。但当弹层内部选项较多出现垂直滚动条时，用户在列表内部滑动滚轮产生的 `scroll` 事件在捕获阶段同样被 window 截获，误将弹层内部滚动识别为背景页面滚动而瞬间收起弹层，且列表缺少触顶/触底边缘隔离。
- **改动与实现细节**：
  - **判定语义翻转为「不选即不生效」**（`src/shared/vision.ts`）：`isVisionTarget` 纯函数中针对 `!target.models.length` 的判定彻底翻转：由原先的 `return true` 改为 `return false`。只有当用户在目标引擎中显式勾选了至少一个模型时，且运行时模型 ID 命中白名单规则，才判定为有效目标并放行图片转写。
  - **MCP 工具挂载门禁同步收紧**（`src/main/engine/SessionManager.ts`）：在 `buildAdapter` 中组装引擎工具链时，针对视觉 MCP 的挂载判定由原先的仅检查引擎存在升级为同时校验 `t.models.length > 0`。空名单引擎既不自动转写，也不向该引擎注入 `cyberslots-vision` MCP 服务。
  - **类型定义与设置页文案多语言同步**（`src/shared/types.ts` / `src/renderer/src/components/SettingsVision.tsx` / `src/renderer/src/i18n/domains/settings.ts`）：
    - `VisionTarget.models` 类型注释同步明确：空数组 = 不生效（不选就是没有）；
    - 选择器触发按钮在未选择时由展示「全部模型」重构为展示「未选择（不生效）」（`visionModelsNone`，英文 `None (inactive)`）；
    - 下拉面板清空按钮文案由「清空（= 全部模型）」更新为「清空（= 不生效）」（`visionModelsClearAll`，英文 `Clear (= inactive)`）；
    - 引擎名单区域辅助提示文字同步调整为「不选 = 不生效」（`visionTargetsHint`）。
  - **选择器内部滚动捕获过滤与边缘穿透隔离**（`src/renderer/src/components/SettingsVision.tsx`）：
    - 弹层容器绑定 `popRef`，在 `window.addEventListener('scroll', close, true)` 监听回调中加入节点包含判定：`if (popRef.current?.contains(e.target as Node)) return;`，精确放行弹层内部的滚轮滚动；
    - 滚动列表容器加上 `overscroll-contain`，杜绝触顶/触底时的手势穿透与链式滚动。
- **验证结果**：
  - 单元测试 `src/shared/vision.test.ts` 更新空名单用例断言（15/15 PASS）；
  - 全量 `npm run typecheck`（Node + Web + hooks-guard）双配置零错误通过。
## 问题感知转写提示词注入守卫与角色防越界（2026-09-13 追加）

- **背景（用户反馈）**：用户在使用视觉 MCP（Vision Bridge）进行图片转写时反馈交互与模型输出越界痛点：「视觉转写的提示词，不是也会把用户提问发给模型吗，应该告诉模型只是转写图片，不要尝试解答用户的问题？我看有时候转写模型还在提供用户提问的解答」。
- **根因分析（功能设计遗漏收口）**：视觉 MCP 的问题感知转写（`query-conditioned`）机制检测到用户提问包含视觉属性（颜色、间距、布局等）关键词时，通过 `buildConditionedPrompt` 将用户提问原文以 `【用户问题】${userText}` 形式注入给视觉模型，以便提示模型重点捕捉哪些视觉属性。然而原设计存在提示词守卫的功能设计遗漏：未对视觉模型做严格的角色定义与负向约束，部分具备强推理倾向的通用多模态视觉模型接收到用户问题后，误将自身视作问答助手，在生成图片描述的过程中顺带尝试回答问题、提供方案建议甚至主观判断推论，打破了「纯图片描述转写器」的单一职责，导致注入给主模型的转写文本受到污染。
- **改动与实现细节**：
  - **前置强角色声明（`src/shared/visionQuery.ts`）**：在 `buildConditionedPrompt` 组装提示词的最首行置入绝对角色约束：`'你是图片转写器，不是问答助手：只客观转述图片中实际可见的内容，输出的是「图片描述」。'`，从首 token 起确立图片转写器的单一工具定位；
  - **紧跟负向守卫与边界声明（`src/shared/visionQuery.ts`）**：在 `【用户问题】${userText}` 行下方紧跟显式负向指令：`'（该问题只用于提示重点转写哪些视觉属性，禁止回答、解释或尝试解决它，禁止给建议、判断或结论）'`，明确将用户提问限定为「视觉属性提取偏好提示」，斩断模型的答题意图；
  - **全视觉链路排查审计**：对全应用视觉调用链路进行逐一审计排查（`historySeed.ts` 历史图片重播转写、MCP 工具 `view_image`、`measure`、`compare` 等），确认除 `buildConditionedPrompt` 这一处外，其余路径均不携带用户提问原文，无需修改；
  - **自动化回归测试（`src/shared/visionQuery.test.ts`）**：新增专项单测用例 `it('含「只转写不解答」角色约束（用户问题仅作上下文）')`，硬性断言角色声明和禁止回答文案存在；未命中关键词路径继续保持返回原样。
- **验证结果**：
  - 单元测试 `src/shared/visionQuery.test.ts` 新增断言全绿通过；
  - 纯函数改动无类型面与运行时代价，未改动任何业务依赖。

## 目标模型目录勾选多选器、精准匹配收敛与 Claude 实际模型映射统一（2026-09-13 追加）

- **背景与痛点**：
  1. **自由文本输入易错与通配符误命中**：视觉 MCP 设置中「引擎 / 模型名单」原为自由文本输入框（手动键入逗号分隔的 slug），不仅输入繁琐容易手滑拼错，且与底层各引擎真实的 model catalog 完全脱节；旧匹配器（`matchVisionModel`）支持 `*` 通配与子串包含匹配、并自动剥离 `provider/` 前缀，极易发生意外碰撞（例如配置 `gpt-5.1` 会被动命中 `gpt-5.1-codex`，`openai/gpt-4o` 与 `azure/gpt-4o` 相互串扰）。用户明确决策：无需兼容旧通配配置，模型名单直接从目录精确勾选。
  2. **Claude 第三方网关别名与实际模型名脱节**：Claude Code CLI 用户在 `~/.claude/settings.json` env 段配置 `ANTHROPIC_DEFAULT_<ALIAS>_MODEL`（或 `ANTHROPIC_MODEL`）将别名重定向到第三方实际模型（如 `sonnet -> deepseek-chat`）。此前设置页直接呈现原生别名（`sonnet`），用户无法识别真实模型名；且别名解析逻辑分散在 `resolveClaudeActualModelId`、`readModelLabels` 等多处，导致设置白名单与运行时判定脱节。
  3. **选择器弹层靠近视口底部遮挡截断**：模型勾选弹层靠近主窗口底部时向下弹出，超出窗口下边界导致部分模型选项被削平截断。
- **改动与实现细节**：
  - **模型目录勾选多选器（`VisionModelPicker`，`src/renderer/src/components/SettingsVision.tsx`）**：
    - 将自由文本输入框替换为动态目录勾选多选下拉弹层，复用各引擎 model catalog（`useRoleCatalogs`：codex 读取配置目录、kimi 读取 providers 别名、opencode/omp/dsh 异步加载目录、claude 读取映射后的实际模型）；
    - 支持实时搜索过滤、全选、清空（清空 = 未选择/不生效）、已选计数提示、加载态 BrandSpinner 与空目录提示；
    - 切换目标引擎时自动重置选项；目标行在 catalog 成功就绪后自动清理不在当前目录内的失效条目（空目录时保留不清理，防止因未就绪误删导致反转为全量）；
  - **运行时模型匹配严格精准化（`src/shared/vision.ts`）**：
    - `matchVisionModel` 彻底移除 `*` 通配符与子串包含匹配，直接执行 `m.toLowerCase() === p.toLowerCase()` 严格全等匹配，`provider/` 前缀同等参与比对；
    - 勾选什么模型就精确命中什么模型，消除子串模糊碰撞风险；更新 `src/shared/types.ts` 注释；
  - **Claude 别名到实际模型映射收敛至单一真源（`src/main/engine/claude/resolveClaude.ts`）**：
    - 抽离公共方法 `readClaudeAliasModelMap()` 作为 SSOT，统一解析 `~/.claude/settings.json` env，输出所有别名槽位到 `{ actualId, label? }` 的完整映射；
    - `buildClaudeSnapshot` 的 `modelLabels` 与新增的 `actualModels`（别名到实际下发模型 ID）均由该公共表统一派生，不再分散读取 env；
    - `resolveClaudeActualModelId` 改为该公共方法的薄封装，供 SessionManager 运行时精确匹配；
    - 视觉设置页（`SettingsVision.tsx`）针对 Claude 引擎自动使用 `actualModels` 映射解析出的真实模型 ID 展示与勾选（展示形态如 `deepseek-chat (sonnet)`），相同实际模型自动去重；
  - **弹层视口自适应翻转与动态限高（`src/renderer/src/components/SettingsVision.tsx`）**：
    - `VisionModelPicker` 测量按钮相对视口坐标：当下方可用高度不足 240px 且上方空间更充裕时，自动向上翻转展开（`bottom` 锚定）；
    - `maxHeight` 依据当前展开方向的实际可用空间动态 clamp（`min(380px, 70vh, 可用空间 - 16)`），内部启用滚动条；配合 `popRef` 滚轮捕获放行与 `overscroll-contain`，彻底消除边缘遮挡与滚动穿透。
- **验证结果**：
  - 单测 `src/shared/vision.test.ts`（覆盖全称匹配、通配符失效、前缀区分与前缀碰撞防护）、`src/main/engine/claude/resolveClaude.test.ts`（覆盖 `readClaudeAliasModelMap` 整表派生与对账）全量绿灯通过；
  - 全量 `npm run typecheck`（Node + Web + hooks-guard 189 文件）双配置零错误通过。

[← 返回总览](../index.md)
