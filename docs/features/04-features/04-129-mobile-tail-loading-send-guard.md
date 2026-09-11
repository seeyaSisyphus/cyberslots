# 4.129 移动端会话首屏加载期发送与排队禁用守卫

> 模块：`mobile/src/pages/`（`SessionPage.tsx`）· `mobile/src/components/`（`SideChatOverlay.tsx`）· `mobile/src/store/`（`remoteStore.ts`）· 单元测试与端到端状态机  
> 状态：已交付 · 生产实装  
> 类别：功能设计遗漏补齐 · 移动端状态机收口 · 异常数据韧性防御

---

## 1. 背景与用户痛点

用户在手机端（`mobile/` PWA / 手机浏览器）切换会话或新进入会话时，系统在后台通过 `session.getMessagesTail` 异步拉取首屏消息窗口（`tailLoaded` 初始为 `false`，界面处于加载等待态）。在此期间，底部的输入框已处于可交互状态：

1. **发送按钮过早激活**：用户在首屏未拉取完成前键入文本，发送按钮只依据 `input.trim() || sttActive || images.length > 0` 计算禁用状态，导致发送按钮被意外激活（由 `opacity: 0.3` 变为完全不透明 `opacity: 1` 且取消 `disabled`）；
2. **在途抢跑造成严重竞态与乱序**：用户一旦点击发送或敲击键盘 Enter，`send()` 立即向服务端发出请求，导致新消息在首屏历史消息尚未落盘/上屏前就地派发，造成在途流式更新与首屏数据回包产生严重冲突、视口钉底混乱以及消息列表跳动错位；
3. **在途排队入口存在同类漏洞**：会话处于运行态（`inFlight`）但切入新会话首屏未完成拉取时，排队按钮同样缺乏 `tailLoaded` 门禁，用户可能在数据真空期错误入队；
4. **全屏放大与分支对话盲区**：全屏输入框抽屉（`ExpandedInputSheet`）与分支副会话（`SideChatOverlay`）同样缺少首屏拉取完成的必要拦截门控。

---

## 2. 根因分析与黄金判据

- **黄金判据**：属于**功能设计遗漏与移动端状态机体验收口**。
- **根因分析**：
  此前移动端 Composer 按钮状态机（见 §4.62 / §4.70）与键盘发送逻辑，仅围绕「当前输入框是否有文字/图片/语音」以及「会话是否处于 busy/turnBusy/inFlight」进行二元或四态判断；系统设计时漏掉了**「会话首屏历史消息必须已成功上屏（tailLoaded === true）才具备合法的消息派发上下文」**这一关键前置状态约束。当网络存在几百毫秒延迟或拉取大首屏时，输入框早于历史消息就绪，导致用户能够在未决状态下抢发消息。

---

## 3. 核心设计与全链路收口方案

### 3.1 底栏发送与在途排队按钮禁用与半透明契约（`SessionPage.tsx`）

在普通发送按钮与在途排队按钮上全量接入 `tailLoaded` 门控：
- **普通发送按钮**：
  ```tsx
  disabled={!tailLoaded || (!input.trim() && !sttActive && images.length === 0)}
  style={{
    background: 'var(--accent)',
    opacity: (!tailLoaded || (!input.trim() && !sttActive && images.length === 0)) ? 0.3 : 1,
  }}
  className="... disabled:opacity-30 disabled:pointer-events-none"
  ```
- **在途排队按钮（`queueBusy`）**：
  在 `inFlight` 状态下，即使输入框已有内容，在 `!tailLoaded` 时同样保持：
  ```tsx
  disabled={!tailLoaded}
  style={{ background: 'var(--accent)', opacity: !tailLoaded ? 0.3 : 1 }}
  className="... disabled:opacity-30 disabled:pointer-events-none"
  ```
- **交互契约**：首屏加载期间，按钮恒定呈现浅金色半透明（`opacity: 0.3`）且禁止指针点击（`pointer-events: none`）；首屏加载完毕（`tailLoaded` 翻转为 `true`）后，用户已键入的内容保持完好无损，按钮平滑恢复为可点击高亮态。

### 3.2 发送执行全链路硬拦截（`SessionPage.tsx`）

不仅在 UI 层禁用按钮，在全部派发入口增加双重代码级防御守卫：
1. **`send()` 核心派发函数**：
   在函数入口第一行执行前置阻断：
   ```ts
   if (!tailLoaded || !tailLoadedRef.current || (!text && images.length === 0) || !session || sending || enqueuing) return;
   ```
   杜绝任何在途异步调用或非正常触发绕过 UI 限制；
2. **键盘 Enter 拦截**：
   在 `textarea` 的 `onKeyDown` 监听中：
   ```ts
   if (e.key === 'Enter' && !e.shiftKey) {
     e.preventDefault();
     if (!tailLoaded) return;
     void send();
   }
   ```
   杜绝用户敲击回车抢发消息。

### 3.3 全屏放大输入框同构门禁（`ExpandedInputSheet`）

全屏放大输入弹层通过 props 显式透传 `tailLoaded`：
- 组件参数声明：`tailLoaded?: boolean`（默认 `true`）；
- 内部 `canSend` 判定接入门禁：
  ```ts
  const canSend = Boolean(tailLoaded && (value.trim() || sttActive || hasImages));
  ```
- 内部发送动作回调阻断：
  ```tsx
  onSend={() => {
    if (!tailLoaded) return;
    setShowExpandedInput(false);
    void send();
  }}
  ```

### 3.4 分支副会话全链路门控对齐（`SideChatOverlay.tsx`）

分支副会话（SideChat）保持完全一致的防并发机制：
1. 发送按钮禁用态与样式：`disabled={!tailLoaded || (!input.trim() && !sttActive && images.length === 0)}`，未就绪时设置 `opacity: 0.3` 与 `disabled:pointer-events-none`；
2. 发送函数入口阻断：`if (!tailLoaded || (!text && images.length === 0) || busy) return;`；
3. 键盘 Enter 事件拦截：`if (!tailLoaded) return;`。

### 3.5 首屏消息拉取韧性与防御性解包（`remoteStore.ts` / `SessionPage.tsx`）

为避免因服务端返回空结构或异常包引发前端渲染中断进而导致 `tailLoaded` 永久卡死，对数据解包层实施加固：
1. **`remoteStore.ts`（`loadTailWindow`）**：
   ```ts
   const items = Array.isArray(res?.items) ? res.items : [];
   const total = typeof res?.total === 'number' ? res.total : items.length;
   return { total, items };
   ```
2. **`SessionPage.tsx`**：
   ```ts
   let items = Array.isArray(r?.items) ? r.items : [];
   let totalNow = typeof r?.total === 'number' ? r.total : items.length;
   ```
   确保即使遭遇空回包或异常断连，前端首屏状态机亦能平稳收敛。

---

## 4. 研发规范沉淀

在 `AGENTS.md`「移动端无硬线/无生硬嵌套框一体化规范（强制）」中沉淀第 50 条：
> **50. 移动端会话首屏加载期发送与排队禁用守卫（强制）**：移动端切入会话在首屏消息拉取完成前（`!tailLoaded`），输入框虽可键入文字但底栏发送与在途排队按钮必须恒定保持禁用（`disabled={!tailLoaded}` + 半透明 `opacity: 0.3` + `disabled:pointer-events-none`）；全屏放大输入框（`ExpandedInputSheet`）与分支对话（`SideChatOverlay`）同构增加 `tailLoaded` 门控；`send()` 函数与键盘 Enter 发送必须前置 `if (!tailLoaded) return` 硬拦截，杜绝首屏未就绪时抢发消息造成在途乱序与视口竞态冲突。

---

## 5. 关键改动文件清单

| 文件路径 | 改动说明 |
| :--- | :--- |
| `mobile/src/pages/SessionPage.tsx` | 普通发送与排队按钮增加 `!tailLoaded` 禁用与半透明；`send()` 与 Enter 增加 `tailLoaded` 拦截；`ExpandedInputSheet` 透传 `tailLoaded`；首屏数据防御性解包 |
| `mobile/src/components/SideChatOverlay.tsx` | 发送按钮增加 `!tailLoaded` 禁用；`send()` 与 Enter 增加 `tailLoaded` 阻断 |
| `mobile/src/store/remoteStore.ts` | `loadTailWindow` 增加 `items` 数组与 `total` 数字防御性校验兜底 |
| `mobile/src/pages/SessionPage.loadingSend.test.tsx` | 新增首屏加载期间输入框发送与排队按钮状态机及点击/回车拦截专项测试（2/2 PASS） |

---

## 6. 验证与测试

1. **专项单元与集成测试（`SessionPage.loadingSend.test.tsx`）**：
   - 用例 1：首屏加载挂起中（`tailLoaded === false`），用户输入文字后，断言发送按钮 `disabled: true`、`opacity: 0.3`，模拟点击与键盘 Enter 触发 0 次 `session.send`；当首屏加载完成后，按钮恢复 `disabled: false`、`opacity: 1`，点击正常发起发送（PASS）；
   - 用例 2：会话处于运行态（`inFlight`）且首屏未完成拉取时，输入文字后排队按钮保持禁用态，点击不触发 `session.enqueue`（PASS）；
2. **移动端全量套件回归**：
   - 运行 `node ./node_modules/vitest/vitest.mjs run mobile`，覆盖的全部 90+ 测试套件、380+ 单元测试 100% 通过；
3. **静态类型检查与 Hook 守卫**：
   - `tsc (node)`：0 错误；
   - `tsc (web)` + `hooks-guard.mjs`：214 个文件全部通过；
   - `tsc (mobile)`：0 错误。

---

> [← 返回功能索引](../index.md)
