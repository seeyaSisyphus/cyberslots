# 五、关键实测结论（新对话必读的坑）

- kimi CLI 0.29.1 ACP：sessionCapabilities 仅 `{list, resume}`；`session/fork` 返回 -32601（SDK 有方法 ≠ agent 实现）；探针脚本 `scripts/probe-fork.mjs`
- kimi spawn 方式：PowerShell 执行策略拦 .ps1 shim，必须 `node <APPDATA>/npm/node_modules/@moonshot-ai/kimi-code/dist/main.mjs acp`（resolveKimi.ts 已封装；codex 同理 `@openai/codex/bin/codex.js`）
- 子进程用 `process.execPath + ELECTRON_RUN_AS_NODE=1`，dev/打包通用
- codex app-server 帧：ndjson、**无 `jsonrpc:"2.0"` 字段**；先 `initialize` 后必须发 `initialized` 通知
- codex wire_api 只剩 `responses`（chat 已删）→ 内置代理是必经之路；自定义 provider 无需登录（requiresOpenaiAuth=false）
- codex turnId 是字符串，客户端自增 int 做映射；turn/start 响应即返回，完成以 `turn/completed` 通知为准
- **Claude Code stream-json usage 实测（2026-08-12，本机 ccode 2.1.220）**：`result.usage` 是回合内多次 API 调用的**累计值**；`input_tokens` 仍不含 `cache_read_input_tokens` / `cache_creation_input_tokens`，统计侧必须把缓存加回 input 才是「总输入」。工具循环两调实测：第一次 `input=32347`，第二次 `input=166 + cache_read=32512`，`result.usage = {input:32513, cache_read:32512, output:286}`，累计关系成立
- MiniMax `<think>` 内联在 content：**omp / opencode 两个 adapter 接 ThinkSplitter 二次分流**（opencode server 对 text part 不拆 think 标签，2026-07-29 补齐；原第三个 kimi ACP 通道的 `KimiAdapter.ts` 已于 2026-09-20 整体删除，全仓仅剩 `KimiKapAdapter`）。**2026-09-18 加固（真实事故：omp/gemini-3.8-flash 会话 d3018d31 两段回答断在半句）**：纯字符串扫描会把正文里**引用**的标签（行内代码 `` `<think>` ``、代码块示例 `f('<think>')`）当真标签 —— 吞掉标签并把其后整段可见正文改判 thinking，且那段正文无 `</think>` 永不回切。现口径**不对称**（误判进 thinking = 正文被吞；误判成字面 = 多显示）：**开标签从紧** = 不在围栏代码块内 + 行首（前导 ≤3 空格/制表）；**闭标签从宽** = thinking 态即生效、不受围栏与位置约束（防「推理里未闭合围栏 + `</think>` + 正文」同源吞正文）；围栏闭栏要求「同字符 + 长度 ≥ 开栏 + 本行余下全空白、只容忍紧邻行尾的单个 `\r`」，开栏要求「反引号围栏 info 不含反引号 + 本行无内部裸 `\r`」（与 `mdFence.ts` 对齐到不在危险方向分叉；两个开栏否决项都用「先挂上、本行再见证据撤销」，不 hold 整行）。hold 住的尾部字符对状态机透明 ⇒ 任意分片与整体喂入等价；hold 面变大后 `OpencodeAdapter.releaseChild`（子代理自持 splitter 此前从不 flush）与 kimi ACP 通道异常路径补齐 flush（后者随该通道删除而消失）
- kimi coding plan 端点（api.kimi.com/coding）有 UA 白名单：ConfigWriter 自动注入 claude-cli UA
- zustand v5 selector 禁止内联 `?? []` / map / filter（返回新引用 → useSyncExternalStore 无限循环白屏）；用模块级 EMPTY_XXX 常量兜底
- kimi setSessionMode 不总回推 current_mode_update：store.setMode 已做乐观更新
- **kimi KAP 引擎内部压缩点不可配置出（2026-08-07，agent-core-v2 源码核实）**：kimi KAP 的 `fullCompactionService` 按「**实测上限**」而非标称窗口提前压缩——某次请求被服务端 context overflow 拒收（`CONTEXT_OVERFLOW` / 413）时 `observeContextOverflow` 把 `⌊失败时估算 tokens × 0.85⌋` 记为 `observedMaxContextTokensByModel`（`OVERFLOW_CONTEXT_SAFETY_RATIO=0.85`，**只降不升** `if observed>=current return`），此后压缩触发条件 = `used ≥ 上限×0.85` 或 `used + 50000 ≥ 上限`（reserved 预留），谁先到谁触发。实测 k3-256k 在 178.5k/262144≈**68%** 即被引擎自压（反推：228.5k = 0.85×268.8k 上限 − 50k 预留；两成因 = 引擎本地估算 vs 服务端实际计数偏高 + 双重折扣）。关键：应用层按上报窗口（max_context_tokens）=262144 的 90%=235.9k 判定**物理不可达**，回合边界必被引擎抢先（满窗降切因此前移 `usage.update` 事件驱动，见 §4.10 / 00-changelog 2026-08-07）。此学习值是**内存态**（agentState agent 作用域，`state.json` 无），开新会话即重置为标称窗口、重启 `kimi web` 全清；但长期会话再顶真实天花板会立刻重新学到——真正治本是降切阈值设 ≤60%（§4.10）。`config.toml [loop_control] compaction_trigger_ratio`（0.5–0.99）+ `reserved_context_size` 只能调触发点、改不掉 `min(标称, observed)` 学习逻辑。
- 主项目 package.json `type: "module"`：内嵌 CJS 资产（ai-server）需自带 `{"type":"commonjs"}` 的 package.json
- electron-builder 打包需 `signAndEditExecutable: false`，否则 winCodeSign 缓存解压 symlink 失败
- dev 时若 7777 被占用说明有旧 dev server 残留，杀掉 electron.exe 重启（旧实例会导致改动不生效的假象）
- **opencode 实测坑（2026-07-28，本机 CLI 1.17.18）**：
  - 回合结束唯一可靠信号 = SSE `session.idle`（POST message 的 HTTP 响应也会阻塞到完成但只作错误通道，错误顺序实测 session.error → idle）；`message.part.updated` 是**全量快照非增量**（按 partID 记已发长度自算 delta）；用户消息也推 part 事件（按 message role 过滤 echo）
  - `GET /config/providers` = 已连接可用集（handler 调 Provider.list，OpenAPI summary 字面误导）；zen 免费模型无凭据时以 public key 自动加载**免登录可用**；openchamber 选择器同源，`/provider` 全目录仅其 Add-provider 管理页用
  - `--port 0` ≠ 随机端口（优先抢 4096）；未设 OPENCODE_SERVER_PASSWORD 时 serve 无鉴权；permission 应答 legacy 端点 `POST /session/{id}/permissions/{permissionID}` body `{response: once|always|reject}`；事件 `permission.updated`（Permission 对象）/`permission.replied`
  - opencode server **无配置文件 watcher**：改 opencode.json 后运行中实例握旧快照，必须重启 serve 才生效（仅 PATCH /config API 会触发实例重建）
  - 思考档位 = 模型级 reasoning variants：自定义 provider 模型需在 opencode.json 模型条目加 `"reasoning": true` 才生成档位；且 id 含 kimi/minimax/qwen/glm 等关键词的模型被 transform 源码显式排除（MiniMax-M3 特判例外 [none,thinking]）
- **node-pty 实测坑**：本机无 VS 编译工具链，官方 node-pty 源码编译必败；`@lydell/node-pty` 预编译分支是 **N-API 二进制**（napi_register_module_v1），ABI 稳定，Electron 33 免 rebuild 直接加载（已验证 spawn ConPTY 正常）
- **omp 实测坑（2026-07-29，本机 omp/17.1.8，详见 docs/probe-omp-findings.md）**：
  - ACP 运行时面无 approval 精细控制：`set_mode` 只认 plan/default（yolo/auto/write → Internal error）；auto/yolo 靠 spawn flag（`--approval-mode write` / `--auto-approve`），创建时定、中途切需重开
  - thinking 档位动态：无模型仅 off/auto；带 `--model` 后扩展出目录 thinking[] 精细档；spawn **必须带 --model**（否则无默认模型，prompt 秒报 Internal error）
  - 探针陷阱：设 `PI_CODING_AGENT_DIR` 指向空目录会把 models.yml/凭据一起隔离 → prompt 必败；适配器不设此变量
  - prompt 响应带真实 usage（inputTokens/outputTokens/totalTokens/cachedReadTokens），优于 usage_update 快照
  - tool_call 事件形态与 kimi ACP 完全同源（kind/locations/rawInput/content 嵌套），KimiAdapter 映射直接兼容；omp 对 headless 子代理（task）强制 yolo，主会话审批不约束它们（plan 模式例外：task 子代理被强制只读工具集）
  - omp 迭代快（fork 项目单一维护者主导）：版本 pin 17.1.8，设置页越线显契约漂移警告，异常优先回退基线版本
- **Electron 文件拖放**：必须在 window 级 preventDefault dragover/drop（否则拖文件导航到 file:// 且子元素 drop 不稳定触发）；Windows 下 dragover 还需显式设 `dataTransfer.dropEffect='copy'`
- **Tailwind CSS 变量色**：`err: 'var(--err)'` 字符串定义不支持 `/30` 透明度修饰符（类静默不生成退白边框）；withAlpha 函数式定义只在纯数字透明度时生成静态 color-mix，普通类保持原样 var()（卷入 --tw-*-opacity 变量 calc 会让全部边框退白）

> [← 返回总览](index.md)
