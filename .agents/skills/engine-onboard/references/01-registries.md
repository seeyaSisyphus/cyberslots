# 01 · 待登记面清单（新引擎必须逐面表态）

单一真源：`test/engineParity.matrix.ts`（矩阵）与 `test/engineParity.guard.ts`（核对器）。
本册只解释**为什么有这些面**、**漏了会怎样**、**哪些有编译期强制**。

## 强制力分层（先看这个，决定你会不会被编译器兜住）

| 层级 | 形态 | 漏了会怎样 |
|---|---|---|
| **编译期强制** | `Record<EngineId, X>`（非 Partial） | `npm run typecheck` 直接红 —— **免费且最强** |
| **运行期门禁** | 矩阵格子 + `test/engineParity.test.ts` | `npm test` 红，报告指出「还差哪几面」 |
| **无保护** | 手写数组 / `Set` / `Partial` | 静默漏配 → 引擎落到别家的语义上 |

**新引擎接入时，能改成 `Record<EngineId, X>` / `satisfies Record<EngineId, X>` 的声明点一律改**
（把「记得填」变成「不填编译不过」）。这比补测试更根本。

## 声明式收敛主入口（优先进 Manifest / Plugin，禁止散落硬编码）

- `src/shared/engines/<id>.manifest.ts`（`ENGINE_MANIFESTS`，仅允许 `import type`，受 R2 纯净性守卫）—— 引擎显示名、层级、权限/模型/思考深度策略、斜杠策略、子代理语法、能力文案键的**单一声明契约**。
- `src/main/engine/plugins/<id>.plugin.ts`（`ENGINE_PLUGINS`）—— 主进程适配器构造、CLI 更新规格、effort provider、trust 驱动、原生压缩/文件级 fork 处理器。
- UI 与共享路由消费 `ENGINE_MANIFESTS`（`check-engine-literals` 守卫 UI 字面量归零，`npm run engine:onboard:inventory` 守卫 `Record<EngineId>` 注册面不扩张）。

## 编译期已强制的面

- `ENGINE_MANIFESTS` / `ENGINE_PLUGINS` / `ENGINE_CAPABILITIES` —— 漏增引擎即 `npm run typecheck` 编译报错。
- `ENGINE_LABELS`（`src/shared/types.ts`，由 manifest 投影）—— 显示名单一真源，**双端共用**。
- `MCP_TOOL_SUPPORT` / `PLAN_MODE_SUPPORT` / `EngineConfigsSnapshot` / `engineAvailability` / `ENGINE_HINT_KEYS` —— 与 `buildAdapter` 的 `logDegraded` 分支保持同步。
## 靠门禁兜住的面（漏了不报错，是**静默兜底**的高发区）

### 注册层
| 面 | 漏了会怎样 |
|---|---|
| `DEFAULT_ENGINE_ORDER`（`EngineIcon.tsx`） | ★ **引擎从整个 UI 消失**（`useEngineOrder` 把不在名单里的当脏值剔除）——全仓唯一「整个不见了」的点 |
| `ENGINE_IDS`（`main/config/settings.ts`） | 该引擎的默认配置存不进 settings |
| `SUBAGENT_CAPABILITIES` | 设置页无「子代理模型」入口，`setSubagentModels` 永不下发 |
| `BUILTIN_SUBAGENT_ROLES` / `BUILTIN_ROLE_INHERIT_PATTERN` | 读不到出厂角色 / inherit 别名语义落空 |
| `CWD_BOUND_SESSION_ENGINES` | ★ 服务端「会话 id ↔ cwd 焊死」的引擎漏登记 → 换目录后 resume 必败、会话永久卡死 |
| `CONTEXT_SEED_SYSTEM_PROMPT_ENGINES` | ★ 有真 system 注入面的误入 → 双份重复注入；无注入面的漏入 → 系统提示词静默丢失 |
| `NATIVE_SLASH_ENGINES` | 引擎自解析斜杠却漏登记 → 斜杠被客户端当普通文本展开 |
| `ENGINE_GLYPH_PATHS` | 图标渲染空白（引擎专用描边/多 path 分支不进表） |
| `ENGINE_PSEUDO_WS_KEYS` | 「伪工作区」提示缺项（有原生多根的引擎不需要） |
| `McpEngineId` / `MCP_ENGINE_IDS` | 扩展注册表条目不会投影到该引擎 |
| `OVERRIDE_ENGINES`（文档附件覆盖开关） | 无法被单独覆盖原生/提取策略 |
| `buildAdapter` 分发 | ★ 抛「未知引擎」，引擎完全不可用 |
| 移动端引擎名 | 见 `ENGINE_LABELS`：**不要新增手写拷贝** |

### 兜底层（`switch` / if 链的缺省分支 —— 新引擎会**静默落到别家语义**）
| 面 | 缺省落到哪 | 用户可见后果 |
|---|---|---|
| `chatStore.contextWindowForModel` | codex 目录 | ★ ContextRing 占比全错且无报错 |
| `Composer` 思考档链 | codex 语义 | ★ 档位名与档数全错 |
| `@shared/engineModelCatalog` `enumerateEngineModelOptions`/`engineModelDefault` | **opencode**（具名常量 `OPENCODE_ENGINE`；末尾 `return []` 兜底） | 选单出现别家模型 |
| `SettingEffectToast` | codex 权限文案 | 误导用户 |
| `SettingsSubagents` 模型源 | omp 目录 | 列出别家模型 |
| `SettingsView` 系统提示说明 | 「有真注入面」 | 文案说谎 |
| `race.readOnlyMode` | plan 沙箱组 | 无 Plan 面的引擎误配权限 |
| `@shared/engineModelCatalog.engineDefaultEfforts` | `[]` | 手机端档位选择器隐藏 |
| `SessionManager.engineEffortsFor` | `undefined` | 手机端档位值域无法回填 |
| `planDoc.planStreamsAsText` | （已改为显式表） | 普通回复被提升成「计划卡」 |
| `TrustDialog.TRUST_CONSEQUENCE_KEY` | （已改为显式表） | 信任弹窗后果文案为空 |

> **走默认分支也可能是正确的**（例：qoder 的静态档位表就落到 `return []`，矩阵登记为 waived）。
> 门禁要求的不是「必须具名」，而是**必须表态**：要么具名，要么写 `waived` 说明
> 「走默认即预期」——**沉默不算表态**。

## 格子怎么填

```ts
{ kind: 'registered' }                                    // 已显式登记（必须被源码提到）
{ kind: 'waived', reason: '…机制级理由 ≥16 字…' }          // 刻意缺席（必须写清机制）
{ kind: 'legacy', fixTask: '…' }                          // 存量借款（门禁只警告；新引擎禁用）
```

`waived` 的理由要**机制级**（「某引擎 CLI 不暴露 agent 定义面」），不是「不支持」「待定」这类占位语
（门禁会判 `WEAK_REASON`）。
