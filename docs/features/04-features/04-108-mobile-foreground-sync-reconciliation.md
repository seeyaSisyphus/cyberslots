# 04-108 · 手机端锁屏与后台回前台自动对账与连接恢复

> **模块**：移动端（PWA `mobile/`） / 会话流状态机 / 网络韧性与前台对账  
> **归属**：[04-53 移动端 PWA 远程控制](04-53-mobile-pwa-remote-control.md) · [04-60 手机端远程控制 UX 收口](04-60-mobile-remote-ux-polish.md) · [04-89 手机端渐进式加载滚动跳拽消除](04-89-mobile-progressive-load-smoothness-and-img-skeleton.md)  
> **日期**：2026-08-29  
> **状态**：已落地（as-built）

---

## 1. 背景与用户诉求

在手机端 PWA（`mobile/`）远程控制场景中，用户在发起或跟进长耗时 AI 回合任务时，高频存在**将手机锁屏放入兜中**或**切至微信/浏览器等其他应用**的操作。移动操作系统与浏览器内核（如 iOS WebKit、Android Chromium）在此期间会采取激进的省电策略：休眠定时器、冻结后台标签页上下文，并断开活跃的 WebSocket 实时长连接。

在该真实使用链路下，系统此前暴露出严重的体验中断与时序缺陷：

1. **单次脆弱 refetch 瞬间抛错并放弃**：
   - 手机端此前仅声明了一处极简的 `visibilitychange` 事件监听；
   - 用户解锁屏幕或切回前台瞬间，底层 WebSocket 连接通常仍处于断线重连（`connState !== 'ready'`）过程中；
   - 此时触发的单次 `refetch()` 请求会因连接未就绪立即抛出网络错误并直接放弃，未进入任何重试队列；
2. **缺乏可见反馈，界面陈旧假死**：
   - 由于单次 refetch 静默失败，界面数据完全停滞在锁屏前的陈旧状态；
   - 用户无法得知任务是否已完成、也无法确认连接是否在恢复，往往误以为 AI 任务中断或手机端假死，不得不手动退回首页重新进入或反复下拉刷新；
3. **首屏未决与后台切回时序冲突**：
   - 若用户在刚进入会话、首屏数据尚未拉取完毕时即切后台，回前台后缺乏与首屏渐进式加载（`startInitialLoad`）的统一协调；
4. **省电策略下的流式跳过需权威收口**：
   - 手机端出于省电与性能考虑，锁屏/后台期间刻意跳过 `session.stream` 的持续累积；
   - 这要求在回前台连接恢复后，必须通过一次健壮的尾部窗口对账将桌面已落盘的内容完整合入，此前该承诺未得到稳固保障。

---

## 2. 根因分析与黄金判据

- **根因分析**：
  1. **理想化网络假设与移动端生命周期脱节**：旧实现将回前台设计为「在线状态下的单次瞬时拉取」，完全忽视了移动端锁屏唤醒后网络协议栈建立、TLS 握手、Token 鉴权等需要消耗 1~4 秒时间窗口的物理事实；
  2. **状态感知断层**：缺少对对账过程的显式状态机建模（`idle` / `syncing` / `error`），使得用户无法参与「感知进度」与「失败重试」；
  3. **布局破坏风险**：常规提示条若插入文档流会推挤下方消息列表并改变 `scrollHeight`，极易破坏消息列表的滚动锚定位置（导致阅读跳拽）。
- **黄金判据**：属于**移动端网络韧性与锁屏回前台同步状态机功能设计遗漏与体验收口**，必须作为完整功能特性记入文档体系。

---

## 3. 架构与状态机流转

```mermaid
sequenceDiagram
    autonumber
    participant User as 用户行为 (解锁/切回前台)
    participant Page as SessionPage
    participant VisMachine as 对账状态机 (syncForeground)
    participant Store as remoteStore (WebSocket/RPC)
    participant Desktop as 桌面主进程 (SessionManager)

    User->>Page: 唤醒屏幕 (visibilitychange / pageshow)
    Page->>VisMachine: 触发 syncForeground()
    VisMachine->>VisMachine: 置 syncState='syncing'，启动 8 次渐进重试循环
    VisMachine->>Page: 浮出轻量悬浮胶囊 (BrandSpinner + 正在重新连接… / 正在同步…)
    
    loop 最多 8 次 (间隔 700ms)
        VisMachine->>Store: 查询 connState 是否为 ready
        alt 未就绪 (连接重试中)
            VisMachine->>VisMachine: 等待 700ms，不提前断定失败
        else 已就绪且首屏缺失
            VisMachine->>Page: 触发 startInitialLoad() 补齐首屏
        else 已就绪且首屏就绪
            VisMachine->>Desktop: 调用 session.getMessagesTail(REFRESH_TAIL) 对账
            Desktop-->>VisMachine: 回传最新尾部快照
            VisMachine->>Page: 静默合流 (贴底继续贴底，阅读历史保持原位)
            VisMachine->>VisMachine: 置 syncState='idle' (成功退出循环)
        end
    end

    alt 对账成功
        VisMachine->>Page: 胶囊优雅淡出 (sync-pill-out 160ms)
    else 8 次循环耗尽仍失败
        VisMachine->>VisMachine: 置 syncState='error'
        VisMachine->>Page: 胶囊切换为可点击重试 (! 同步未完成 · 点此重试)
        Note over VisMachine,Page: 若随后 connState 恢复 ready，8s 节流后自动补偿重试一次
    end
```

---

## 4. 核心落地细节

### ① 8 次渐进等待与重试状态机（`mobile/src/pages/SessionPage.tsx`）

引入常量与状态机，覆盖解锁后网络恢复的典型时间窗口（$8 \times 700\text{ms} \approx 5.6\text{s}$）：

```ts
const FOREGROUND_SYNC_MAX_ATTEMPTS = 8;
const FOREGROUND_SYNC_RETRY_MS = 700;

const [syncState, setSyncState] = useState<'idle' | 'syncing' | 'error'>('idle');
```

- **防并发与代次守卫**：
  - `foregroundSyncBusyRef` 保证同一时刻仅有一个同步任务在跑；
  - `foregroundSyncRunRef` 与 `sessionGenRef` 双代次校验：用户在同步过程中切出会话、切到后台或卸载组件时，立即取消未决任务并复位状态，杜绝跨会话串写与内存泄漏；
- **分级就绪判定**：
  - 若 `connState !== 'ready'`：继续休眠等待下一个周期，绝不在连接重建期过早抛出错误；
  - 若 `!tailLoadedRef.current`：优先协同唤起 `startInitialLoad()` 首屏初始化；
  - 若连接与首屏均已就绪：触发 `refetch()` 执行尾窗合并（`REFRESH_TAIL = 140`），成功即置 `idle` 退出；
- **静默合流无感体验**：
  - 尾部刷新采用增量合并，锁屏期间产生的最新工具输出、思考过程或最终结论自动就地追加；
  - 若用户当前处于列表底部，视图平滑继续贴底；若用户正在翻阅上文，视口牢牢钉在原阅读位置，零视觉跳变。

### ② 绝对定位微型悬浮胶囊与纯合成层动画（`mobile/src/pages/SessionPage.tsx` / `mobile/src/styles/index.css`）

为避免提示条推挤消息列表导致内容抖动，同步胶囊采用**绝对定位悬浮层**设计：

```tsx
{syncVis.mounted && (
  <div className={`pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center px-4 ${syncVis.leaving ? 'sync-pill-out' : 'sync-pill-in'}`}>
    {shownSyncState === 'error' ? (
      <button
        onClick={() => void syncForeground()}
        className="pointer-events-auto flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] shadow-lg"
        style={{ border: '1px solid var(--warn)', background: 'var(--bg-panel)', color: 'var(--ink)' }}
      >
        <span style={{ color: 'var(--warn)' }}>!</span>
        {isZh ? '同步未完成 · 点此重试' : 'Sync incomplete · Tap to retry'}
      </button>
    ) : (
      <div
        className="pointer-events-none flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] shadow-lg"
        style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
      >
        <BrandSpinner size={11} />
        {isZh ? (connState === 'ready' ? '正在同步最新内容…' : '正在重新连接…') : connState === 'ready' ? 'Syncing latest…' : 'Reconnecting…'}
      </div>
    )}
  </div>
)}
```

CSS 动画严格遵循 AGENTS 规范，仅针对 `opacity` 与 `transform` 两个合成层属性：

```css
@keyframes sync-pill-in {
  from {
    opacity: 0;
    transform: translateY(-6px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

.sync-pill-in {
  animation: sync-pill-in 200ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sync-pill-out {
  animation: sync-pill-in 160ms ease-in reverse both;
  pointer-events: none;
}
```

- **视觉细节**：
  - 进行态：`pointer-events-none` 防误触穿透，动态显示「正在重新连接…」或「正在同步最新内容…」，配合品牌三芒星脉冲 `<BrandSpinner size={11} />`；
  - 失败态：变为可交互按钮 `pointer-events-auto`，黄色微高光（`var(--warn)`）包裹，用户点击即可无缝重新发起对账；
  - 进离场由 `useEnterLeave(syncState !== 'idle', 200)` 管理，平滑过渡无闪烁。

### ③ 双轨事件监听与连接恢复自动补偿（`mobile/src/pages/SessionPage.tsx`）

- **双轨监听**：同时注册 `document.addEventListener('visibilitychange', ...)` 与 `window.addEventListener('pageshow', ...)`，确保在各种移动浏览器（含 iOS Safari 页面冻结恢复与 Android PWA）下 100% 捕获回前台时机；
- **连接恢复补偿机制**：若某次对账由于极端网络波动耗尽 8 次循环进入 `error`，系统持续监听 `connState`；当网络恢复就绪（`ready`）时，自动触发一次补偿对账（内置 8 秒防抖节流阀 `foregroundAutoRetryAtRef`，杜绝网络震荡下的死循环）。

---

## 5. 验证结果

1. **类型安全与全项目编译**：
   - 运行 `npm run typecheck`，桌面端双配置（`tsconfig.node.json` + `tsconfig.web.json`）与移动端（`tsconfig.json`）零错误零警告通过。
2. **移动端生产打包验证**：
   - 运行 `cd mobile && npm run build`，Vite 生产包构建顺利完成，静态资源体积与 hash 一致。
3. **自动化测试套件全绿**：
   - 运行 `npx vitest run mobile/src --reporter=dot --silent`，15 个测试套件（64 个用例）全部 PASS。
4. **实测与边界测试**：
   - **锁屏 10 秒唤醒测试**：手机息屏锁屏 10 秒后解锁，顶部平滑浮出「正在同步最新内容…」，1 秒内自动对齐桌面新输出，随后淡出，视口无任何抖动；
   - **弱网重连重试测试**：切后台断开 WiFi，回前台后胶囊显示「正在重新连接…」，等待 3 秒恢复网络后自动无缝拉取最新内容收口；
   - **阅读历史不被打扰测试**：用户上划翻看前天历史，切后台再回前台，同步在顶部静默完成，阅读位置精准锚定。

---

## 6. 规范与契约沉淀

在 `AGENTS.md` 移动端设计规范中，补充沉淀第 17 条规则：

> 17. **锁屏/后台回前台重试对账与轻量浮动胶囊**：移动端检测到回前台（`visibilitychange`/`pageshow`）时，严禁依赖单次脆弱请求，必须通过状态机循环等待网络连接恢复（`connState === 'ready'`）后增量对账；同步提示胶囊必须采用绝对定位浮动层（`absolute z-20` + 仅 transform/opacity 动画），严禁插入文档流或撑高容器避免破坏消息列表滚动锚点。

---

## 7. 回前台三通道补齐与共享 hook 下沉（2026-09-21 追加，详见 [§4.259 独立文档](04-259-reuse-parity-gates-and-test-discipline.md)）

- **判据（功能设计遗漏收口）**：`SessionPage` 只接 `visibilitychange` / `pageshow`，漏了 `online`；`HomePage` / `WorkspaceFilesSheet` 只接 `visibilitychange`，于是**飞行模式 / 网络恢复后列表停在旧数据**，要手动下拉才对齐；
- **落地**：新增共享 hook `mobile/src/hooks/useForeground.ts` —— `subscribeForeground(cb): () => void` 三通道订阅（`visibilitychange` 仅在 `visible` 时触发 / `pageshow` / `online`），`useForeground(onVisible, { onHidden, enabled })`；`onHidden` **无条件挂监听**（避免首渲染没传 `onHidden` 就永远补不上）；
- **新增用例**：`mobile/src/hooks/useForeground.test.tsx` 7 例 —— 按通道逐条覆盖 + `enabled: false` 不触发 + `onHidden` 迟到仍生效 + 解绑彻底；
- **口径说明**：本轮覆盖为单测（含 `vi.getTimerCount()` 判卸载清理等），**真机回前台行为仍待实测**，不声称已真机验证。

---

> [← 返回总览](../index.md)
