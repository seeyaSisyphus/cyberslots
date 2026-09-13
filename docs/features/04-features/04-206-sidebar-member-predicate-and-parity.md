# 4.206 侧栏会话成员谓词与展示集同源收口（isSidebarMember 权威收归 · 隐藏会话不占位 · 工作区/项目移除守卫解卡 · 快捷键精准导航）

## 1. 业务背景与用户诉求

在 CyberSlots 桌面端的多引擎对话与多工作区组织架构中，主侧栏（Sidebar）是用户浏览、切换会话、组织工作区（Workspaces）与本地项目（Projects）的核心入口。在设计契约中，存在两类生命周期特殊的**隐藏会话**：
1. **赛马角色会话（`raceId`）**：赛马任务派生的各个参赛马娘会话，寄生于宿主对话内独立运行并通过赛马页面（🏇）查看，不在侧栏呈现；
2. **分支对话会话（`sidechat: true`）**：用户在右侧 SideChat 面板中临时开启的分支对话，只活在右侧浮动面板中，不在侧栏列表呈现。

用户在使用过程中发现两处严重影响操作流的异常阻断：
1. **工作区/项目无法从侧栏移除**：当某个工作区或项目中所有可见的普通会话都已归档或删除后，用户点击工作区/项目菜单中的「从侧栏移除」，菜单项却依然置灰禁用，并提示「组内还有 N 个对话，请先全部归档后再移除」；用户翻遍侧栏找不到任何活着的对话，工作区被永久卡死在侧栏；
2. **快捷键切换会话跳进幽灵对话**：用户使用快捷键 `Alt+↑` / `Alt+↓` 逐个浏览侧栏会话，或者使用 `Alt+1` ~ `Alt+9` 数字直达时，光标偶尔会跳进一个侧栏中完全不存在的空白/分支会话，主界面与侧栏高亮失联脱节。

---

## 2. 根因剖析与功能设计遗漏

经排查 `src/renderer/src/components/Sidebar.tsx` 与 `src/renderer/src/shortcuts.ts`，确认该缺陷属于**侧栏可见展示集与后台管理判定集之间口径不一致的功能设计遗漏**：

### 2.1 移除守卫与成员统计未过滤隐藏会话
在 `Sidebar.tsx` 的 `WorkspaceGroup` 与 `ProjectGroup` 中，计算「组内是否还有活动对话」（`hasSessions`）以判断能否移除时，原代码直接采用了全量会话过滤：
```ts
// 旧代码：只要 workspaceId 匹配且未归档即判为还有会话
const hasSessions = useChatStore((s) => s.sessions.some((x) => x.workspaceId === workspace.id && !x.archived));
```
虽然侧栏列表渲染通过 `sessions.filter(m => !m.raceId && !m.sidechat)` 过滤掉了赛马角色与 Sidechat，但移除守卫却并未过滤。若用户曾在该工作区下跑过赛马或开过 Sidechat 且未被归档，后台判据仍然认为「组内还有对话」，但前台用户根本看不见、也无法右键归档这些隐藏对话，形成了不可解的死锁。

### 2.2 快捷键导航序列脱轨
在 `shortcuts.ts` 中，`orderedSessionIds()` 函数用于计算侧栏可见顺序的会话 ID 列表。此前该函数直接调用了 `applyFilter(sessions, filter, ...)`，未前置剥离 `raceId` 与 `sidechat` 会话，导致不入侧栏的隐藏会话被一并编入了快捷键导航数组。用户按快捷键导航时，就会跳入侧栏里根本不存在的对话。

---

## 3. 核心落地细节

针对上述口径漂移，将「侧栏成员身份判定」抽离为唯一的权威源，并在全应用所有相关逻辑中统一消费：

### 3.1 抽象权威成员谓词 `isSidebarMember`（`Sidebar.tsx`）
在 `Sidebar.tsx` 顶层导出权威判定函数：
```ts
/** 侧栏成员谓词（唯一来源）：赛马角色会话（raceId）与 sidechat 临时分支永远不进
 *  侧栏 —— 赛马寄生于宿主对话（🏇 入口查看），sidechat 只活在右侧 SideChatPanel。
 *  分组管理（成员判定 / 批量归档 / 批量任务 / 移除守卫 / 空项目组常驻）必须与展示
 *  口径同源：这些会话用户既看不见也归档不了，若被算作组内成员，工作区/项目会被
 *  永久卡在「组内还有对话」而不能从侧栏移除。 */
export function isSidebarMember(meta: SessionMeta): boolean {
  return !meta.raceId && !meta.sidechat;
}
```

### 3.2 派生同源管理守卫谓词
进一步派生专用的工作区与项目成员守卫：
```ts
/** Workspace 组的「未归档侧栏成员」谓词：移除守卫与批量作用域同源。 */
export function isLiveWorkspaceMember(meta: SessionMeta, workspaceId: string): boolean {
  return isSidebarMember(meta) && !meta.archived && meta.workspaceId === workspaceId;
}

/** Project 组的「未归档侧栏成员」谓词：谓词与 groupSessions 项目分组同源。 */
export function isLiveProjectMember(meta: SessionMeta, cwd: string, wsIds: Set<string>): boolean {
  return isSidebarMember(meta) && !meta.archived && inProject(meta, cwd) && (!meta.workspaceId || !wsIds.has(meta.workspaceId));
}
```

### 3.3 全链路口径闭环收敛
1. **侧栏主视图渲染**：`sessions.filter(isSidebarMember)` 取代原分散的内联过滤；
2. **工作区组管理**：`WorkspaceGroup` 的 `hasSessions` 守卫、批量归档 `collect` 列表及批量定时任务全部统一替换为 `isLiveWorkspaceMember`；隐藏赛马角色和 Sidechat 不再阻断工作区移除；
3. **本地项目组管理**：`ProjectGroup` 的 `hasSessions` 守卫与批量归档全部替换为 `isLiveProjectMember`；
4. **空项目组常驻判定**：`groupSessions` 在推导是否保留空项目组时增加 `!isSidebarMember(s)` 校验，防止隐藏会话虚假撑起已归档的空项目组；
5. **快捷键导航序列**：`shortcuts.ts` 的 `orderedSessionIds` 同步统一先经 `sessions.filter(isSidebarMember)` 过滤，保证快捷键遍历的列表与侧栏视觉呈现 100% 吻合。

---

## 4. 关键改动文件清单

- `src/renderer/src/components/Sidebar.tsx`：导出 `isSidebarMember`、`isLiveWorkspaceMember`、`isLiveProjectMember` 权威谓词，重构主列表与各分组组件的过滤与移除守卫逻辑；
- `src/renderer/src/components/Sidebar.grouping.test.tsx`：补充针对 `isSidebarMember` 及其衍生谓词的完整单测（25/25 PASS）；
- `src/renderer/src/shortcuts.ts`：导航序列接入 `isSidebarMember` 守卫；
- `src/renderer/src/shortcuts.test.ts`：补充快捷键导航序列排除隐藏分支与赛马角色的回归测试（2/2 PASS）。

---

## 5. 验证结果

1. **自动化单测验证**：
   - 运行 `npx vitest run src/renderer/src/components/Sidebar.grouping.test.tsx src/renderer/src/shortcuts.test.ts`，共 27 项单测全量通过：
     - 普通会话验证为侧栏成员，Sidechat 与赛马角色精准识别为非侧栏成员；
     - 包含未归档 Sidechat 的工作区在可见会话全部归档后，`hasSessions` 准确翻转为 false，解开移除守卫；
     - `orderedSessionIds` 输出序列严格排除隐藏会话，数字直达与上/下切换不再跳入幽灵对话。
2. **手工交互测试**：
   - 在命名工作区内开启 Sidechat 分支和赛马任务，随后将宿主普通对话归档；
   - 打开工作区菜单，确认「从侧栏移除」按钮正常亮起可用，点击成功将其从侧栏移除，彻底根除永久卡死缺陷。
