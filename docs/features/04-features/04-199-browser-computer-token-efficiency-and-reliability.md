# 4.199 浏览器与桌面控制 Token 效率与可靠性重构（Computer Use tree-first 感知 + screen 物理坐标默认 + 像素验证降级 · Browser Use 60k 大载荷落盘 + ≤600ms DOM 静默 settle + 快照降级链 + find 祖先路径 · 本地代理层历史图片迟滞剥离）

## 一、业务背景与痛点根因

在 CyberSlots 客户端的自动化执行体系中，`browser use`（受管 Chrome + CDP + 内置浏览器）与 `computer use`（Windows UI Automation 侧车 + SendInput + 截屏）为各引擎提供了强大的环境感知与操作能力。然而随着多回合、长链条自动化任务及大模型赛马（Model Racing）的深入使用，这两个模块暴露出严重的 **Token 膨胀（每步开销与历史累积双重失控）** 与 **执行脆弱性（中间态抓取与偶发硬超时）** 痛点：

### 1. Computer Use：强制截图死循环与坐标系倒错
- **步步截图导致视觉 Token 暴增**：原 `policy.ts` 中针对 `screenshot` 工具明确声明 `"Take one after every write action to verify its effect."`，并在 `click`/`type` 描述中要求 `"verify the effect with a screenshot afterwards"`。这强行将 AI 引导进「先截图 $\to$ 视觉识别坐标 $\to$ 执行点击 $\to$ 截图验证」的循环。每一步均产生高额视觉 Token（单张截图约 1,000~1,500 Token，且在纯文本模型下还需额外消耗视觉转写 API 与耗时）；
- **机器判定与模型视觉验证冗余**：系统底层此前已在 `screenDiff.ts` 中实现 32×32 网格像素差比对，每次写操作后已自动计算屏幕变化百分比。模型花费昂贵视觉 API 所做的工作，底层其实已以近乎零成本计算出 `[verify]` verdict；
- **坐标空间倒错强绑截图**：前台坐标默认空间为 `shot`（最新截图像素坐标），即便 UIA `tree` 已经返回了元素的屏幕真实物理包围盒（bbox），模型也往往必须先调用 `screenshot` 建立坐标系，破坏了树感知的独立性。

### 2. Browser Use：大载荷爆窗、过渡态抓取与超时暴毙
- **大载荷未治理易撑爆上下文**：`extract_content`、`get_console`、`get_network` 在长网页、SPA 应用或网络密集页面中，一次性输出经常达到数万乃至数十万字符，瞬间侵占上下文窗口；
- **缺乏静默稳定导致抓取过渡态**：在 `click`、`fill`、`navigate_page` 等写动作提交后，浏览器 DOM 和网络请求常需数十至数百毫秒完成渲染；原逻辑在动作完成后立即返回，模型紧接着拉取快照，极易抓到骨架屏、Loading 遮罩或半截 DOM，导致模型决策混乱并产生无意义的重试往返；
- **快照单一超时易致任务暴毙**：CDP 抓取快照在大型 DOM 或高负载时若超过 10s，直接抛出硬性错误中断任务，缺乏优雅降级路径；
- **Find 搜索缺少层级路径**：原 `find` 工具仅返回匹配文本的孤立行，模型难以快速建立元素在 DOM 树中的祖先归属与上下文位置。

### 3. 长任务历史截图累积：Token 呈 $O(n^2)$ 级爆炸
- CyberSlots 桌面端对四家底层引擎均采用引擎侧原生会话或增量投递机制，应用层每回合仅向引擎发送一条最新用户消息，**应用层并不重放历史**；
- 然而，多步任务产生的所有工具截图回执均在引擎内部上下文按回合无限累加。到了第 20 步、第 30 步，每一次与 Provider 交互的输入上下文均携带之前所有的历史大图，输入 Token 从线性增长蜕变为近似二次方 $O(n^2)$ 爆炸，长任务后半段决策质量严重下降（Context Rot）；
- 传统直接丢弃旧图的方式会频繁破坏 Provider 的前缀缓存（Prompt Cache / Prefill Cache），引发严重的缓存命中率下跌与反向费用暴增。

---

## 二、架构设计与落地细节

针对上述痛点，系统从 **Computer 工具层**、**Browser 工具层** 与 **本地代理服务层** 三个维度进行了深度重构与治理：

```mermaid
flowchart TD
    subgraph ComputerUse [Computer Use 优化]
        A[tree 感知] -->|返回真实物理像素| B[默认 screen 物理坐标点击]
        B --> C[写动作执行]
        C --> D[screenDiff 自动生成 [verify] verdict]
        D -->|verdict 变化显著| E[默认信任并继续, 零截图]
        D -->|verdict 几乎无变化 / 自绘抓空| F[升级兜底: screenshot 取帧]
    end

    subgraph BrowserUse [Browser Use 优化]
        G[写动作 click / fill / navigate] --> H[waitForDOMSilent ≤600ms 静默稳定]
        H --> I[snapshot 三级容错降级链]
        I -->|正常提取| J[实时无障碍快照]
        I -->|10s 超时| K[内存 stale 缓存快照]
        I -->|缓存缺失| L[结构态探针 url/title/readyState]
        M[extract/console/network] -->|>60k 字符| N[落盘 browser-payloads + 返 4k 头部]
        O[find 检索] --> P[输出 path: 祖先面包屑]
    end

    subgraph ProxyLayer [AI-Server 代理层图片迟滞剥离]
        Q[引擎多轮请求体] --> R{历史图片数 > KEEP + BATCH?}
        R -->|是: 积累满 4 张| S[剥离最早 4 张替换为固定占位文本]
        R -->|否: 迟滞窗口内| T[原样放行, 保护 Provider 前缀缓存]
    end
```

### 1. Computer Use：Tree-First 感知 + Screen 默认物理坐标 + 机器 Verdict 优先

- **Playbook 引导词翻转（`src/main/computer/policy.ts`）**：
  - 彻底推翻「每次写后截图验证」引导，`screenshot` 描述改为明确的感知兜底定义：
    `"Capture a JPEG screenshot of the primary display or a specific window by handle (read-only; rate-limited). Write-action results already carry a [verify] pixel-diff verdict — screenshot only when that verdict reports almost no change, or when tree is empty (Electron/canvas/custom-drawn UI), or when the task genuinely requires visual inspection. Do NOT screenshot after every action."`
  - `click`、`double_click`、`right_click`、`type` 等写动作描述全面更新，告知模型回执已携带 `[verify]` pixel-diff verdict，仅在提示几乎无变化时才需要截图；
  - `tree` 工具描述明确强调：`"x,y,w,h are real desktop screen pixels — pass them directly to click/scroll without taking a screenshot."`；
- **前台坐标空间默认改为 `screen`（`src/main/computer/ComputerService.ts`）**：
  - 重构 `pointerCoords` 解析逻辑：默认不进行图片比例缩放换算，模型传入的 `x`/`y` 默认即为真实桌面物理坐标（与 `tree` bbox 零阻抗对接）；
  - 模型若要基于最新截图像素点击，必须显式声明 `space: "shot"`；截图回执文案同步改为：`"后续 click/type/scroll 的 x/y 默认使用桌面物理坐标（tree bbox 直接可用）；若使用本图像素坐标请传 space:\"shot\"（自动换算回真实桌面）。"`；
  - 后台模式（`routeBgTarget`）走独立的 handle+窗口截图换算路由，不受此变更影响。

### 2. Browser Use：大载荷落盘 + 写操作 settle + 快照降级链 + find 祖先路径

- **大载荷自动落盘与防爆窗（`src/main/browser/BrowserService.ts` / `policy.ts`）**：
  - 在 `policy.ts` 中定义预算阈值：`payloadSpillMinChars: 60_000`（落盘阈值 60k 字符）与 `payloadHeadMaxChars: 4_000`（头部摘录 4k 字符）；
  - `extract_content`、`get_console`、`get_network` 结果文本超过 60k 字符时，自动调用 `spillPayload` 将完整内容写入 `userData/browser-payloads/<sessionId>/payload-<timestamp>-<rand>.txt`；
  - 返回给模型的文本仅保留前 4,000 字符头部预览 + 完整磁盘路径 + 分页翻阅指引；
  - 挂载 `prunePayloadDir`，每会话保留最近 20 份落盘文件，超出自动清理历史残卷。
- **写动作后 DOM 静默稳定等待（`waitForDOMSilent`）**：
  - 在 `click`、`fill`、`fill_form`、`navigate_page` 执行完毕后，统一执行 `waitForDOMSilent(page, 600)`；
  - 基于 MutationObserver 监听 DOM 树变化，当检测到连续 150ms 无 DOM 变更或达到 600ms 最大等待时间时安全退出；若环境无 `requestAnimationFrame`（如纯后台页），自动安全回退；
  - 彻底消除了点击后立即快照导致抓到半成品或过渡态画面的缺陷。
- **Snapshot 快照三级容错降级链（`safeSnapshot`）**：
  - 一级：在 10s 硬超时门限内尝试提取当前页面的实时无障碍树；
  - 二级：若抓取超时或抛错，优先提取内存中最近一份可用的历史快照，在首行标注 `[stale snapshot: live capture timed out, serving recent cached snapshot]` 放行；
  - 三级：若无历史缓存，安全降级为结构态探针，返回页面的 `url`、`title` 与 `readyState` 基础摘要，绝不因单次快照超时让整轮任务报错中断。
- **Find 祖先路径面包屑（`src/main/browser/snapshot.ts`）**：
  - 新增 `ancestorPath(node, maxDepth = 4)` 纯函数，向上回溯节点的父级与祖先；
  - `searchSnapshot` 在输出匹配结果簇时，在每个簇上方前置 `path: ancestor > ... > target` 面包屑行，为模型提供直观的层级归属。

### 3. 本地 AI-Server 代理层：历史图片 Cache-Aware 迟滞剥离

> ⚠️ **2026-09-14 状态更新**：该能力所依托的内置 ai-server 代理层（`resources/ai-server/`）已随「协议路由功能整体移除」删除，本节保留为历史设计记录，当前代码中不再存在该实现（详见 [04-12-engine-layer.md](04-12-engine-layer.md) 与 [../index.md](../index.md) 同日条目）。

- **切点分析与精准下沉**：
  - 应用层每轮只向引擎投递最新增量消息，不重放历史；真正的历史图片累积发生在「引擎内部会话历史 $\to$ LLM Provider API」链路中；
  - 因此将图片剥离能力下沉到本机的本地反向代理服务（`resources/ai-server/`），在 `codex-server.js` 与 `openai-server.js` 处理多轮请求体时单点接入。
- **迟滞批量剥离机制（`stripOldImages`）**：
  - 配置项（`resources/ai-server/config.js`）：`IMG_STRIP_KEEP`（默认保留最近 2 张）、`IMG_STRIP_BATCH`（默认每批迟滞 4 张）；
  - 触发门限：当请求体中的历史图片总数超过 `KEEP + BATCH`（即 $> 6$ 张）时，才触发批量剥离；
  - 原位替换：将最早的一批旧图片数据原位替换为固定占位文本 `[更早的截图已移除]`；
  - **前缀缓存保护（Cache-Aware）**：避免了「每多一张图就修改一次历史」导致的 Prompt Cache 轮轮失效；只有积攒够 4 张新图才会发生一次历史替换，单调且幂等，最大化利用 Provider 的前缀缓存。
- **覆盖范围**：
  - 覆盖通过代理转发的 Codex 路由与 Kimi 路由；直连远端或不经过该代理的引擎不经过该切点。

---

## 三、涉及文件与架构映射

| 文件路径 | 变更类型 | 责任范围与设计收口 |
|---|---|---|
| `src/main/computer/policy.ts` | 核心策略 | screenshot/click/type 描述重写为 [verify] 优先与兜底按需截图；tree 描述强调物理像素；默认空间改为 screen |
| `src/main/computer/ComputerService.ts` | 核心服务 | pointerCoords 翻转默认坐标为 screen 物理坐标；截图回执文案对齐；添加契约防护 |
| `src/main/computer/ComputerService.test.ts` | 单元测试 | 补充默认物理坐标透传、截图显式 shot 换算、后台 handle 换算 3 个契约单测（78/78 全绿） |
| `src/main/browser/policy.ts` | 核心策略 | 新增 payloadSpillMinChars / payloadHeadMaxChars 预算；更新 extract/console/network 与 find 描述 |
| `src/main/browser/snapshot.ts` | 快照纯函数 | 新增 ancestorPath 祖先路径回溯计算；searchSnapshot 增加 path: 面包屑输出 |
| `src/main/browser/snapshot.test.ts` | 单元测试 | 新增 ancestorPath 深度边界、单节点、多级父系等 4 个单测及断言更新（23/23 全绿） |
| `src/main/browser/BrowserService.ts` | 核心服务 | 大载荷自动落盘（spillPayloadResult/prunePayloadDir）；写后 ≤600ms settle；快照 10s 超时 $\to$ stale $\to$ 探针降级链 |
| `src/main/browser/BrowserService.test.ts` | 单元测试 | 补充大载荷落盘与滚动清理、写动作 settle 调用、快照降级链等 11 个专项单测 |
| `resources/ai-server/config.js` | 代理配置 | 声明 IMG_STRIP_KEEP（默认 2）与 IMG_STRIP_BATCH（默认 4）环境变量与默认值（2026-09-14 已随协议路由功能整体移除） |
| `resources/ai-server/codex-server.js` | 代理服务 | codex 路由单点接入 stripOldImagesFromInput 迟滞批量剥离（2026-09-14 已随协议路由功能整体移除） |
| `resources/ai-server/openai-server.js` | 代理服务 | kimi 路由单点接入 stripOldImagesFromMessages 迟滞批量剥离（2026-09-14 已随协议路由功能整体移除） |
| `scripts/probe-img-strip.mjs` | 验证探针 | 自包含双路由代理集成探针（12/12 测试项全绿）（2026-09-14 已随协议路由功能整体移除） |
| `AGENTS.md` | 研发规范 | 根目录规范沉淀：browser/computer token 工程、tree-first 与 screen 默认坐标、代理层历史图片迟滞剥离（2026-09-14 已随协议路由功能整体移除） |

---

## 四、验证结果与质量保障

1. **类型检查**：
   - 运行 `npm run typecheck`（node + web 双配置），全量零错误通过。
2. **工具层单元测试**：
   - `npx vitest run src/main/computer`：3 个测试套件（screenDiff、policy、ComputerService）共 78 个测试用例 100% 通过；
   - `npx vitest run src/main/browser`：所有浏览器测试套件共 152 个测试用例 100% 通过（包含本次新增的 15 个用例）。
3. **代理层历史图片剥离探针**：
   - 运行 `node scripts/probe-img-strip.mjs`，12 个场景全绿通过：
     - 单图片、未超阈值放行验证；
     - 刚好达到 threshold 临界点迟滞保持；
     - 超过 threshold 批量剔除并替换为固定占位符；
     - 剥离后幂等性校验；
     - keep 钳位与双代理路由协议保真。
4. **安全红线检查**：
   - 全链路无任何硬编码 API Key、Token、密码及真实 IP 地址，示例与探针均采用标准本地回环（`127.0.0.1`）与虚拟占位符。

---

> [← 返回功能索引](../index.md)
