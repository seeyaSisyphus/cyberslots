# 4.250 移动端归档搜索结果卡片左滑还原与右滑删除体系（2026-09-18）

## 业务背景与用户诉求

用户在移动端使用归档管理页面（`ArchivePage`）的搜索功能时，针对搜索抽屉（`SearchSheet`）内的搜索结果项提出交互扩展诉求：
> “归档页的搜索结果项能否左滑还原右滑删除？复用之前的逻辑？”

经排查与交互分析：
1. **归档主视图与搜索视图交互割裂**：常规已归档会话列表（`ArchivePage`）已具备成熟的触摸滑动手势能力（右滑还原、左滑删除，配以动作圆盘微动效与深滑贯穿触发）；而搜索抽屉（`SearchSheet` 在 `archivedOnly` 模式下）作为归档会话的深度检索视图，此前其渲染的会话聚合卡片仅支持点击直达会话，无法在搜索结果中就地进行还原或删除管理，用户必须退出搜索抽屉返回主列表重新定位操作，割裂了检索与整理的管理流；
2. **手势方向的用户心智映射**：用户明确提出在搜索结果中采用「左滑还原、右滑删除」手势，与常规归档列表的「右滑还原、左滑删除」形成清晰的分工；
3. **既有滑动删除提前折叠缺陷**：排查既有 `ArchivedCard` 时发现其删除手势（`executeDelete`）存在设计遗漏——在松手判定删除时立即执行了 `setCollapsed(true)`（行高 110ms 合拢），导致父级 `ConfirmDialog` 二次确认弹窗尚未确认前卡片就已被物理隐藏，若用户点击「取消」，卡片仍处于合拢隐藏状态无法再次交互。

本轮改造遵循黄金判据判定为**功能设计遗漏与多视图手势交互同构补齐**：将归档主列表的滑动卡片能力抽象为可复用组件插槽，在搜索结果项无缝接入左滑还原与右滑删除，并彻底修复删除二次确认的生命周期闭环。

---

## 核心设计与落地方案

### 1. `ArchivedCard` 滑动内核通用插槽化与方向映射（`mobile/src/pages/ArchivePage.tsx`）
确立归档卡片滑动内核的通用能力，避免复制代码与孤立重复实现：
- **`children` 插槽解耦**：`ArchivedCard` 允许传入自定义 `children`，当有外部内容时直接作为卡片正面（`.swipe-track`）内容渲染，无 `children` 时优雅回退至默认的项目名、引擎图标、标题及时间戳卡片正面，天然适配搜索结果的聚合卡片结构；
- **双向手势方向映射（`restoreDirection: 'left' | 'right'`）**：
  - 默认 `restoreDirection="right"`：常规归档列表保持「右滑（x > 0）露出还原、左滑（x < 0）露出删除」现有行为完全不变；
  - 搜索模式 `restoreDirection="left"`：由方向乘数 `const direction = restoreDirection === 'right' ? 1 : -1;` 贯穿整条手势管线：
    - 位移渲染：`track.style.transform = translateX(${x * direction}px)`；
    - 动作提示底衬（`.swipe-hint`）：左滑（`x < 0`，逻辑还原）时呈现金色渐变底与还原圆钮（`discLeft`），右滑（`x > 0`，逻辑删除）时呈现红色渐变底与删除圆钮（`discRight`）；
    - 深滑贯穿与速度判断（`COMMIT_DEEP`、`REVEAL_THRESHOLD`、`flickLeft/flickRight`）自适应镜像；
- **滑动互斥作用域隔离（`swipeKey`）**：
  搜索卡片声明 `swipeKey={archive-search:${session.id}}`，使搜索结果项的打开/收拢状态与后台仍挂载的归档主列表会话卡片的 `activeSwipeId` 相互隔离，杜绝跨视图展开态互相踩踏。

### 2. 修复删除二段确认与失败回滚契约（`ArchivePage.tsx`）
- **消除删除过早折叠缺陷**：
  重构 `executeDelete`：
  ```ts
  /** 删除只请求确认；取消时卡片必须仍然可用。 */
  const executeDelete = (): void => {
    if (busy || committingRef.current || collapsed) return;
    closeReveal();
    onDelete();
  };
  ```
  深滑或点击删除按钮时，仅收起滑动轨道露出层，就地唤起父页 `ConfirmDialog` 确认弹窗；严禁在确认前执行 `setCollapsed(true)`，用户若点击取消弹窗，卡片原位完整保留且可再次滑动交互；
- **还原失败即刻回滚机制**：
  ```ts
  timers.current.push(window.setTimeout(async () => {
    try {
      await onRestore();
    } finally {
      committingRef.current = false;
      setCollapsed(false);
      paint(0);
    }
  }, 340));
  ```
  当网络故障或服务端拒绝导致 `onRestore` 执行失败时，`finally` 保证原子复位 `collapsed=false` 与 `paint(0)`，杜绝因瞬态失败导致卡片永久消失；
- **手势防误触与穿透拦截**：
  卡片处于展开态或松手 320ms 内，点击卡片主体仅执行 `closeReveal()` 收起露出区，通过 `e.preventDefault(); e.stopPropagation();` 严格阻止穿透打开会话或跳转命中消息。

### 3. `SearchSheet` 渲染槽位与实时成员对账（`mobile/src/components/SearchSheet.tsx`）
- **外置会话渲染槽位（`renderSession`）**：
  ```tsx
  renderSession?: (session: SessionSummary, content: ReactNode) => ReactNode;
  ```
  `SearchSheet` 聚合卡片渲染时，若处于 `archivedOnly` 模式且传入了 `renderSession`，则将聚合内容作为子节点转交外层包装；普通全局搜索不传该属性，零 DOM 冗余零性能影响；
- **搜索结果与存活归档实时对账**：
  在 `SearchSheet` 的聚合 `useMemo` 中接入存活成员过滤：
  ```ts
  for (const hit of rawHits) {
    const sess = sessionMap.get(hit.sessionId);
    if (archivedOnly && !sess) continue;
    // ...
  }
  ```
  会话在搜索抽屉中还原或彻底删除后，`useRemoteStore` 的 `archivedSessions` 即时减记，搜索结果卡片同帧自动消失；分类计数（`all / titles / messages`）精确同步递减；若还原失败，归档列表回退刷新，搜索项自动复原，全程保真输入框既有关键词（`query`）与命中项高亮。

---

## 研发与设计契约强制固化（`AGENTS.md` 契约 196）

在根目录 `AGENTS.md` 沉淀第 196 条强制契约：
> **移动端归档搜索卡片左滑还原与右滑删除及实时对账契约（强制）**：移动端归档管理搜索（`SearchSheet` 在 `archivedOnly` 模式）会话聚合卡片必须支持滑动快捷操作，并与主列表形成清晰的方向分流（主列表「右滑还原 / 左滑删除」，搜索列表「左滑还原 / 右滑删除」`restoreDirection="left"`）；必须全量复用 `ArchivedCard` 滑动内核与父级 `handleRestore` / `setConfirmTarget` 确认链路，严禁直接调用底层删除 RPC 绕过二次确认；`swipeKey` 必须加挂 `archive-search:` 前缀实现互斥隔离；删除操作（含深滑贯穿）严格遵循二段确认安全网，严禁在确认前提前折叠合拢 DOM，取消确认后卡片必须原样保留且可继续操作，还原失败必须回滚位移与折叠；搜索结果与分类计数必须与实时 `archivedSessions` 存活成员严格对账，单项还原或删除后同帧移出并保持搜索词（`query`）稳定。

---

## 自动化测试与全量回归保障

1. **新增专属手势交互测试套件（`mobile/src/pages/ArchivePage.searchSwipe.test.tsx`）**：
   - `left deep swipe restores; failed restore leaves search card visible and reusable`：断言在搜索结果中向左深滑（`dx = -170px`）触发还原操作，调用 `restoreArchivedSession`；当还原返回 `false` 时卡片保持 `open` 展开态且原位保留，可再次发起滑动还原；
   - `right deep swipe requires confirmation, cancel retains card and confirmation calls delete`：断言在搜索结果中向右深滑（`dx = 170px`）不直接删除，而是唤起「永久删除该归档会话」二次确认弹窗；点击取消后卡片原样可用，再次右滑并点击删除确认按钮后精准调用 `deleteArchivedSession`；
   - `archive membership removes stale hits and rollback restores them without clearing query`：断言归档状态变更后，搜索结果项同帧动态对账移出，无结果时展现空态，输入框 `query` 稳定保真，store 回滚时卡片无损重现。
2. **全量回归验证**：
   - 运行 `npx vitest run src/pages/ArchivePage.test.tsx src/components/SearchSheet.test.tsx src/pages/ArchivePage.searchSwipe.test.tsx`：3 个测试文件共 21 项单元测试全量绿灯通过；
   - 运行 `npx tsc --noEmit -p tsconfig.json`（移动端 TypeScript 编译）：零警告零错误；
   - 运行根目录 `npm run typecheck`（Node + Web 双配置 + 518 个 hooks-guard 文件 + 909 个 check-reuse 文件）：全部零警告零错误通过。
