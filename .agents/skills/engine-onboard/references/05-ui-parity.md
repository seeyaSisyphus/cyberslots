# 05 · 双端 UI 对齐（卡片字段要求 + 静默兜底点）

结论先行：**桌面是事件折叠机，手机是失效重拉镜像**。
- 桌面：`chatStore.applyEnvelope/foldMessage` 逐事件折叠。
- 手机：只收 `invalidateMessages` 后整页重拉；出口是 `src/main/remote/settingsProjection.ts`
  的 `toRemoteMessages` **白名单投影**。

> ★ **判据**：新引擎的某个字段能不能到手机，**只取决于 `toRemoteMessages` 有没有列它**，
> 与手机端组件无关。字段没进白名单 = 手机端静默看不到。

## 一、能力门控的三条通道

| 通道 | 机制 | 新引擎要做的事 |
|---|---|---|
| A 共享查表 | `Record<EngineId, …>`（编译期强制） | 补表（漏了编译不过） |
| B 会话能力快照 | 由 `adapter` 可选方法存在性运行期推导 | **什么都不用做** —— 不实现即自动隐藏 |
| C 硬编码 `engine === 'xxx'` | 散落的白名单兜底 | 需人工表态（见 §四） |

## 二、逐卡片对适配器的字段要求（摘要；字段缺失后果按此排查）

| 卡片 | 驱动事件 | 对适配器的关键要求 |
|---|---|---|
| 用户气泡 | `user.echo` | 带**稳定 messageId**（两端同 id 才幂等；缺了会退化成随机 UUID，手机镜像对不上） |
| 助手文本 | `text.delta` | 新工具卡开启即断开当前文本段；`tool.upsert` **不得**误收尾尾部文本（实测 kimi 高频 update 会把一条回复切成几十条碎消息） |
| 思考块 | `thinking.delta` | 带可选 `durationMs`（缺了不显耗时） |
| 工具卡 | `tool.upsert` | `toolCallId` 稳定 + `toolKind` 正确（卡型分派唯一键）+ `toolName`（动词表匹配）+ `locations`/`content.diff.path`（对象位文件名） |
| 编辑卡 | `tool.upsert` `toolKind='edit'` | `content.diff/patch/additions/deletions/changeKind`；**只有 locations 无 content 也是合法形态**（codex 如此） |
| 子代理卡 | `tool.upsert` | 见 `03-subagent.md` |
| 计划正文卡 | `plan.document` + `permission.request.planReview` | 无真实挂起提问时**不得带 `questionRequestId`**（否则手机端合成一张永不可答的幽灵审批卡） |
| 待办卡 | `plan.update` | `turnId` 必须与本回合一致（渲染层按 `turnId` 就地刷新）；会话级回填必须带 `sessionLevel:true` |
| 审批/提问卡 | `permission.request` | `options[].kind` 必须落进 `allow_once`/`allow_always`/`reject_*` 口径（手机的「跳过」按钮靠它识别）；`multiSelect`/`canBack`/`planReview` 按能力给 |
| goal 控件 | `goal.update` | `GoalInfo` 全字段；`complete` 快照重放不得重复公告 |
| 模型/思考档 | `models.update` / `thinking.update` | `available` 为空**不得覆盖已知列表**（手机下拉塌缩）；值域随模型变化的必须带 `model` 归属 |
| 用量环 | `usage.update` | `used`/`size`；手机端只投影 6 个 token 字段（费用不外发） |
| 错误卡 | `error` + `turn.retry.*` | `source` 决定重试分类；**手机的投影丢弃 retry 字段**（看不到自动重试态） |
| 压缩卡 | `tool.upsert` `toolKind='compact'` | 标题统一走 `@shared/compaction` 的格式化 |
| Workflow 卡 | `tool.upsert` `toolKind='workflow'` | ⚠️ **手机端完全没有**（投影未列 `workflow`）→ 新引擎若带新卡片字段，只改桌面 = 手机看不到 |
| 工具输出图片 | `content.images` | ⚠️ **手机端不可见**（投影未列 `images`） |

## 三、五处「同数据不同呈现」的双端不对称（改动前必读）

1. 桌面 `hasDetail` **不含** `taskPrompt`（只有任务书的卡不可展开）；手机含。
2. 桌面放大入口要求 `transcript.length > 0`；手机放宽到 `|| taskPrompt`。
3. 桌面**卡内**看不到「派发任务内容已截断」（只有全屏 modal 有）；手机内联就显示。
4. 手机独有「未记录派发任务」提示（桌面无此 key）。
5. 审批卡「跳过」的判定：手机靠 `isRejectOption` 字面量匹配（`跳过`/`Skip`/`__cancel__`/`__reject__`）
   —— **适配器给的 optionId/name 落不进这套口径就没有跳过按钮**。

## 四、按引擎硬编码的白名单（新引擎必须人工表态的点）

| 位置 | 判定 | 说明 |
|---|---|---|
| `Composer` / `mobile SessionPage` | `capabilities?.goal ?? engine === 'codex'` | 快照未到时的兜底（**启动前只有 codex 兜底 true**） |
| 同上 | `capabilities?.goalLiveEdit ?? engine === 'codex'` | 同上 |
| `mobile SessionPage` | `capabilities?.steer ?? true` | 缺省认为可 steer |
| `Composer` | `PLAN_MODE_SUPPORT[engine] !== false` | Plan 入口 |
| `Composer` | `MCP_TOOL_SUPPORT[engine]` | 浏览器/电脑控制菜单置灰 |
| `Composer`/`SettingsView` | i18n 键 `mcpToolUnsupportedHint` | 置灰文案 |
| `race/RoleTuneDialog`、`RaceFireSheet` | `engine === 'dsh' && role !== 'builder'` | dsh 仅 Builder 可选（只读沙箱下持久 shell 不可用） |
| `Composer` | `isAgy` | agy 禁 `default` 权限档；账号切换入口 |

**新引擎落在这些白名单外 = 走兜底分支**。要么显式加入，要么确认兜底可接受并写进矩阵。

## 五、i18n 与注册面

- 桌面：`src/renderer/src/i18n/domains/*`（14 个域；域内 `en` 必须覆盖 `zh` 的键，跨域重键会抛错）。
- 移动端：`mobile/src/i18n/{types,en,zh}.ts`（`MobileTranslations` 接口强制对齐）。
- 引擎名 / 图标 / 排序：**只改 `ENGINE_LABELS`（shared）与 `ENGINE_GLYPH_PATHS`（shared）**，
  两端各自的 `EngineIcon` 只做渲染壳。**不要再新增手写引擎名表**（移动端曾有 4 份，漂移出 5 条不一致）。

## 六、UI 侧验收清单

- [ ] 每条 `EngineEvent` 在桌面渲染出预期卡片（新建会话 + 发一轮 + 触发工具/审批/计划/子代理）
- [ ] 手机端能看到的字段与桌面一致（或已知不对称且有理由）
- [ ] `toRemoteMessages` 白名单是否需要为新字段扩容
- [ ] 引擎在选择器/设置页/侧栏可见（`DEFAULT_ENGINE_ORDER`）
- [ ] 设置页引擎子页的安装状态/配置卡/系统提示说明三处文案正确
- [ ] i18n 双端键齐；无空文案（`TrustDialog` 的动态拼 key 曾让两个引擎静默显示空）
