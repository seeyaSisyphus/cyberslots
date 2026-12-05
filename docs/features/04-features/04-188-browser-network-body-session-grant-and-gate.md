# 4.188 浏览器网络请求数据访问审批会话级授权与独立归键（get_network includeBody 本会话允许 · 域级别精准授权与摘要档互不连带 · 保持 localStorage 存储 values 强制逐次审批安全红线）

> 2026-09-13 落地：针对浏览器数据采集工具层（`browser use` inspect 档）中网络请求正文访问（`get_network(includeBody=true)`）此前被一刀切强制逐次审批、缺乏「本会话允许」记忆选项导致多步调试反复弹窗打扰的问题，从**分级安全闸口、会话级授权记忆、独立隔离命名空间键、中英双语选项以及持久安全底线**多维度重构审批与记忆架构。

- **关联文档**：[04-29-browser-everyday.md](04-29-browser-everyday.md)（browser use 日常浏览器模式）、[04-40-builtin-browser-panel.md](04-40-builtin-browser-panel.md)（内置浏览器面板）、[00-changelog.md](../00-changelog.md) 与 [index.md](../index.md) 同日条目。
- **涉及核心文件**：
  - `src/main/browser/policy.ts`（分级闸口判定 `decideGate`、记忆键生成 `grantKey` 与 `inspect:get_network_body:host` 命名空间隔离）
  - `src/main/browser/BrowserService.ts`（`execute()` 针对 `networkBody` 的直通条件分流、审批选项中英文案 `L()`、强制逐次审批与会话记忆选项分流）
  - `src/shared/types.ts`（`BrowserActionPreview.dataAccess.includeBody` 注释与契约更新）
  - `src/main/browser/BrowserService.test.ts`（auto 模式与 default 模式下 `get_network(includeBody)` 审批卡选项、同域直通、摘要档互不连带与异域弹卡回归测试）
  - `src/main/browser/policy.test.ts`（`grantKey` 策略测试与命名空间隔离用例）

---

## 一、问题背景与根因分析（判据：功能设计遗漏与安全边界收口）

### 1. 业务痛点：多步网络抓包与数据观测反复弹卡打扰
在 AI Agent 执行网页交互与前端调试任务时，常常需要多次读取网络请求报文及其响应体（`get_network(includeBody=true)`），以分析 API 返回格式、定位请求失败原因或提取动态载荷。
在原设计中：
- `get_network(includeBody=true)` 与 `get_storage(values=true)`（读取全量 localStorage 键值明文）被整体绑定在 `forcedApproval` 强制逐次审批逻辑中；
- 审批卡片上被硬编码为仅下发「本次允许」与「拒绝」两个选项（`allow_once` 与 `reject_once`），完全不提供「本会话允许」（`allow_session`）；
- 这导致 Agent 每发起一次带正文的网络抓包，都会无条件弹窗中断用户，在需要连续观测 5~10 次请求的工作流中，交互体验被严重打断。

### 2. 根因剖析：安全等级与授权颗粒度设计粗暴混同
经架构审视，这属于典型的**功能设计遗漏与安全边界划分不当**：
1. **将“敏感动作”与“不可授权动作”混淆**：
   - `get_storage(values=true)` 包含当前站点的持久化存储（可能包含未脱敏的用户凭据与敏感状态），属于高危广谱读取，确实必须逐次严格确认；
   - 但 `get_network(includeBody=true)` 是针对当前会话正在交互的具体站点或 API 域名的实时报文获取。用户在已知 Agent 正在分析该站点的情况下，完全应该拥有向该站点授予「本会话内信任该域网络数据」的自主决定权；
2. **免审批直通机制与用户主动授权混同**：
   - 原系统此前曾出现两个极端：要么彻底一刀切强制逐次弹卡，要么在移除强制卡后被全局 `auto/yolo` 免审批档直接全放行；
   - 正确的安全设计应保持分层：**即使处于 auto/yolo 模式，首次访问网络正文也严禁静默直通，必须弹卡提示用户；但用户一旦在卡片上主动点击了「本会话允许」，系统应当予以记住并在该会话与该域名下安全放行**。

---

## 二、架构设计与落地细节

### 1. 分级安全闸口与直通条件分流（`policy.ts` & `BrowserService.ts`）
在主进程执行闸口 `BrowserService.execute()` 与策略核心 `policy.ts` 中，对 inspect 档数据访问实施精细化分层：
- **剥离强制无记忆集合**：将 `forcedApproval` 收敛为仅针对本地存储明文读取：
  ```ts
  const forcedApproval = def.name === "get_storage" && args.values === true;
  ```
- **细粒度放行守卫（区分普通 inspect 与 networkBody）**：
  在判定是否跳过审批弹窗时，将直通逻辑由原先宽泛的 `(autoMode || remembered)` 细化为两级：
  ```ts
  const networkBody = def.name === "get_network" && args.includeBody === true;
  // auto/yolo 免审批档仅对普通 inspect 生效；get_network(includeBody) 恒审批，
  // 但允许命中「本会话允许」会话记忆放行
  if (remembered || (!networkBody && autoMode)) {
    // 命中记忆或非敏感直通，跳过弹窗
    return await this.run(sessionId, def, args);
  }
  ```
  - **auto/yolo 模式**：普通控制台与网络摘要直通，但 `get_network(includeBody)` 首次必定弹卡；
  - **default 模式**：首次弹卡，用户选择「本会话允许」后，后续同域调用直接放行；
  - **敏感底线守卫**：密码输入（password）与支付字段、以及 `get_storage(values=true)` 不吃任何记忆与直通，坚守逐次审批红线。

### 2. 独立命名空间隔离归键（`grantKey`）
为了防止权限越界或模糊连带，`grantKey()` 为 `get_network(includeBody)` 开辟了独立的命名空间：
```ts
// 普通 get_network 摘要档归键
s1|inspect:get_network:<host>

// get_network(includeBody=true) 正文档独立归键
s1|inspect:get_network_body:<host>
```
- **互不连带原则**：允许读取某个域名的网络摘要（如 URL、状态码、耗时）**不等于**允许读取其完整报文正文；反之，允许该域读取网络正文也**不连带**其他 inspect 工具（如控制台日志或存储数据）；
- **主机域名严格绑定**：授权严格限定在当前页面的 `host`（如 `api.example.com`），同一会话内切换至不同主机域名的请求依然会触发新的审批，杜绝跨域权限泄漏。

### 3. 审批卡选项与双语国际化支持（`BrowserService.ts`）
在向渲染层派发 `permission.request` 审批时，重构选项状态机：
- **对于 `forcedApproval`（即 `get_storage(values=true)`）**：
  仅提供两项，杜绝会话记忆：
  - `allow`：本次允许（`allow_once`）
  - `reject`：拒绝（`reject_once`）
- **对于 `get_network(includeBody=true)` 及其他可记忆动作**：
  提供三项完整选项，其中「本会话允许」居中呈现：
  - `allow`：`L("本次允许", "Allow once")`（`allow_once`）
  - `allow_session`：
    - `get_network(includeBody)`：`L("本会话允许该域 network 正文", "Allow network bodies for this domain")`（`allow_always`；授权粒度一直是**按域**，旧文案「本会话允许所有 network」与实际授权范围不符，已于 2026-12-05 纠正，见 [4.372](04-372-builtin-browser-feedback-b01-b19-and-review-hardening.md)）
    - 其他动作：`L("本会话允许该域", "Allow this domain for session")`（`allow_always`）
  - `reject`：`L("拒绝", "Reject")`（`reject_once`）
通过主进程轻量双语助手 `L()` 确保中英文环境下审批按钮文案纯正。

### 4. 共享类型协议更新（`src/shared/types.ts`）
更新 `BrowserActionPreview` 中的 `dataAccess` 元数据定义，明确规范：
```ts
export interface BrowserActionPreview {
  // ...
  dataAccess?: {
    category: 'console' | 'network' | 'localStorage';
    title: string;
    url: string;
    count?: number;
    keys?: string[];
    /** true = get_storage(values=true)，恒审批且不提供「本会话允许」。 */
    values?: boolean;
    /** true = get_network(includeBody=true)：恒审批不吃直通档，但提供
     *  「本会话允许该域 network 正文」（session 记忆键 inspect:get_network_body:host，按域生效）。 */
    includeBody?: boolean;
  };
}
```

---

## 三、研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 的 `src/main/browser/` 规范段落中沉淀强制安全约束：

> **数据访问审批（inspect 档）分级闸口**：`get_network(includeBody=true)` 恒审批不吃 auto/yolo 全局免审批，但提供「本会话允许」（`allow_session`）按 `inspect:get_network_body:host` 单独精准归键授权，与网络摘要档及其他 inspect 互不连带；`get_storage(values=true)` 与密码/支付敏感输入作为安全底线保持 `forcedApproval` 逐次强制审批，绝不提供记忆。

---

## 四、验证与自动化测试

1. **审批行为专项单测（`src/main/browser/BrowserService.test.ts`）**：
   - `auto 模式验证`：断言 `get_console` 直通；`get_storage(values+keys)` 仍逐次弹卡；`get_network(includeBody)` 必须弹卡且携带选项 `allow_session`（文案「本会话允许该域 network 正文」，且同域复用、跨域仍弹）；
   - `default 模式验证`：用户选择 `allow_session` 后，同域后续 `get_network(includeBody)` 调用直接放行；不同域名仍弹出审批卡；且该授权不连带摘要档 `get_network`；
   - 包含的 20 个测试全部通过（20/20 PASS）。
2. **策略与归键逻辑单测（`src/main/browser/policy.test.ts`）**：
   - 验证 `grantKey` 对 `get_network(includeBody)` 生成 `inspect:get_network_body:${host}` 键；
   - 验证 `get_storage(values=true)` 依然返回 `undefined`（不可归键）；
   - 策略测试全部通过（37/37 PASS）。
3. **全模块测试回归**：
   - `src/main/browser/` 目录下全部 10 个测试文件（共 133 项用例）全绿通过：
     ```text
     ✓ src/main/browser/snapshot.test.ts (19 tests)
     ✓ src/main/browser/policy.test.ts (37 tests)
     ✓ src/main/browser/builtinCdpBridge.test.ts (9 tests)
     ✓ src/main/browser/BrowserServiceEveryday.test.ts (4 tests)
     ✓ src/main/browser/mcpServerScript.test.ts (1 test)
     ✓ src/main/browser/browserHostUtils.test.ts (5 tests)
     ✓ src/main/browser/BrowserServiceSessions.test.ts (6 tests)
     ✓ src/main/browser/BrowserServiceCdpApp.test.ts (8 tests)
     ✓ src/main/browser/BrowserServiceBuiltin.test.ts (24 tests)
     ✓ src/main/browser/BrowserService.test.ts (20 tests)
     ```
4. **静态类型检查**：
   - `npm run typecheck:node`：Node.js 配置检查通过，零错误；
   - `npm run typecheck:web`：Web 配置检查通过，零错误。
