# 4.369 双端未读金点判定单一真源与折叠尾段未读透出（手机端位置组 / 桌面侧栏）

## 背景与用户诉求

用户附手机端首页截图提问：「CyberSlots 也没有未读，为何折叠后右侧有小黄点」——`cyberslots` 位置组折叠态右侧亮着品牌金未读点，展开后组内卡片却一个未读点都没有；随后要求「处理好」。同轮排查发现桌面侧栏存在同一类口径分叉，且两端都缺一块能力：**被默认展示上限截断（前 7 棵）的第 8 条及之后的未读会话，折叠组头与「展开更多」按钮都没有任何未读提示**。

## 根因与定性

**属功能设计遗漏（同一交互多入口只规划了一条 + 折叠尾段未规划未读可见性），不是纯代码 bug。**

- **同一枚未读金点被四处各写一份判据**：手机端卡片（`SessionCard`）写了「非忙 / 非 `awaiting` / 非后台挂起 / 非赛马等待决策」四道压制；手机端折叠组头（`PositionGroupHeader`）只判 `s.unread && s.updatedAt > locallyRead`；桌面侧栏行（`RowIndicator`）只判裸 `meta.unread`；桌面折叠摘要（`CollapsedSummary`）只判 `sessions.some(m => m.unread)`。四处口径互不一致，主进程在开始新一轮回合时又不会清 `meta.unread`（重启恢复还会按 `meta.unread || wasActive` 置真），于是「运行中残留 `unread`」这条路径在卡片侧被压住、在组头侧照常点亮 —— 用户看到的就是「展开没有、折叠有」。
- **折叠态与分页尾段没规划「未读在哪里」**：组内条目超出 `GROUP_VISIBLE_DEFAULT = 7` 棵后，第 8 条起的未读会话既不参与任何可见信号，也未把未读状态透出到「展开更多（剩余）」按钮上，用户必须逐档点开才能发现。

## 判据单一真源（`src/shared/sessionActivity.ts`）

新增 `isSessionUnreadVisible(session, activity?, locallyReadAt?)`（+ `UnreadDisplayInput` 类型），放行条件四条同时成立：

1. 本体 `unread === true`；
2. 未被本机已读账覆盖（`locallyReadAt >= session.updatedAt` 即视为已读，桌面侧不传该参）；
3. 本体处于可收口空闲态（`status === 'idle' | 'closed'`）且未被打断；
4. 若传入综合活跃快照，则要求 `activity.displayPhase === 'idle'` —— 运行中 / 后台在跑 / 投递在途 / 赛马在跑或待决 / 启动中 / 报错 / 待处理残留的 `unread` 一律不亮。

该符号已登记进 `scripts/check-reuse.mjs` 的 `REPEAT_DENYLIST`（R1），端内再写一份同名判据即被门禁拦红。

## 落地细节

### 移动端（`mobile/src/`）

- **卡片（`components/SessionCard.tsx`）** —— `showUnread` 由四道手写压制改为直接调共享谓词，删除本地 `awaitingInput` 变量；语义与视觉零变化（卡片侧原本就压得最严）。
- **折叠组头（`components/PositionGroupHeader.tsx`）** —— `statusSignal` 的未读分支改调共享谓词；同时给「警示点」补了无活跃快照时的回落（按 `s.status` / `s.interrupted`），保证组头不会因快照缺失把 `awaiting` / `error` / 打断会话漏判成普通未读。
- **分页尾段未读透出（`components/SessionListRows.tsx`）** —— `hiddenCount > 0` 时按「已展示根树 id 集合」标记被隐藏的整棵树，用同一谓词扫描其中是否有可见未读；命中即在「展开剩余 N 条 / 展开 N 条（剩余 M 条）」胶囊左侧补一枚 `bg-accent` 金点，展开到全部可见（`hiddenCount === 0`）后自然消退。未读不冒泡到父会话行，继续遵守契约 183。

### 桌面端（`src/renderer/src/components/sidebar/`）

- **行指示器（`SessionRow.tsx`）** —— `RowIndicatorPresenter` 的 `default` 分支改为 `isSessionUnreadVisible(meta, activity)`，与手机端卡片、折叠组头同口径（桌面无本机已读账，`locallyReadAt` 缺省）。
- **折叠摘要（`SidebarGroups.tsx` 的 `CollapsedSummary`）** —— 未读判据同源；警示点补无快照回落。
- **分页尾段未读透出（`SidebarGroups.tsx`）** —— 抽出 `GroupRowsWithMore` 供 `WorkspaceGroup` / `ProjectGroup` 共用（原先两处各抄一份 `arrange + slice + ShowMoreToggle`），内部按 `rows.slice(visibleCount)` 用同一谓词判定 `hiddenHasUnread` 并传给 `ShowMoreToggle`；`ShowMoreToggle` 新增 `hasUnread` 可选入参，命中时在「展开 N 条（剩余 M 条）」文案前渲染金点（`aria-hidden`，仅「展开更多」分支；「收起」分支即全量可见，不点）。

## 验证与待实测

- **定向单测（按契约 417 未跑全量）** —— `npx vitest run` **20 文件 / 204 例全绿**，含新增/改动的回归锚点：`src/shared/sessionActivity.test.ts`（谓词的已读覆盖 / 非空闲态 / 后台 / 投递 / 赛马 / 打断 / `starting` 全覆盖）、`mobile/src/pages/HomePage.positionGroup.test.tsx`（折叠组头与卡片口径一致 3 例）、`mobile/src/pages/HomePage.groupExpansion.test.tsx`（隐藏尾段真实未读点亮胶囊、`starting` 残留不误报）、`mobile/src/components/SessionCard.bgBadge.test.tsx`（`starting` / `error` / 打断 / `locallyRead` 压制）、`src/renderer/src/components/Sidebar.collapse.test.tsx`（折叠摘要与「展开更多」未读透出）。
- **可失败性自检（契约 203）** —— 临时剥离谓词的状态/相位过滤后，5 个测试文件按预期转红（6 例失败），恢复后全绿。
- **静态门禁** —— `npm run typecheck:web`（含 `hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` 等全链）与 `node scripts/check-reuse.mjs --selftest` 通过；涉改 11 个源文件 `oxlint` 零新增违规（仅 `SessionCard.tsx` 基线内 2 个历史未用形参）。
- **并发会话阻塞项** —— `typecheck:mobile` / `tsconfig.node.json` / `test/tsconfig.json` 仅因同一工作树内另一会话在途的 `src/main/browser/screenshotTool.ts` 报 1 处类型错误（本对话未触碰该文件），本次改动文件零错误。
- **待用户实测** —— ① 手机端折叠含运行中（或后台 / 赛马在跑）会话的位置组：左侧星轨照常、右侧不再亮误报金点；② 第 8 条及之后的会话为真实未读时：「展开剩余 N 条」胶囊左侧出现金点，展开到可见后消退；③ 桌面侧栏折叠工作区 / 项目组重复以上两步，表现一致。

## 行为口诀

**「一枚金点只认一份判据 —— 卡片怎么压，组头就得怎么压；看不见的条目有未读，就在能看到的那颗按钮上说清楚」**。
