# 4.435 赛马审修裁决、外部目标核验、裁判方案对比与整场调参草稿保留

> 围绕「审计 → 裁决 → 裁判方案 → 调参」的四段连续收口：执行者拒绝全部审计意见时把三项裁决收进顶部介入卡；空改动摘要下允许审计员对工作区外目标做只读核验；裁判方案从 36vh 窄折叠升级为多标签并排对比；整场调参弹窗在赛马推进时不丢草稿并明确告知锁定项。
>
> 关联代码提交：`55d8bc120`（执行者拒绝裁决卡）、`5912fed93`（空改动摘要外部目标核验）、`9a0dcd1a6`（裁判方案多标签并排）、`7d871cbec`（整场调参阶段推进）。

## 1. 执行者拒绝全部审计意见：顶部人工裁决卡（`55d8bc120`）

- 背景：`builder-rejected-all` 原只落 `race.error` 文案，双端顶部提示走通用错误横幅（只有「调整角色 / 重试当前阶段」）；「人工放行」埋在长审计摘要下方，用户也看不到执行者为什么拒绝。
- 共享语义：`raceViewModel` 新增 `RaceBannerErrorKind` 与 `isBuilderRejectedAllState()`（`stage === 'repairing' && !delivered && audit && !audit.passed && error` 匹配中英文案）→ `surface.banner.errorKind = 'builder_rejected_all'` 与 `surface.banner.showOverride`。
- 桌面 `RaceView` 新增 `BuilderRejectedBanner`（暖琥珀卡）：`roleViews.builder.activity` 理由摘要 + 三决策（调整角色 / 人工放行 3s 二段确认 / 弱化重试当前阶段）+ 停止修复守卫 + ✕ 关闭；手机 `RacePage` 同构 +「查看执行过程 →」入口。
- 去重：`showOverride` 为真时 `AuditCard.hideOverride` 隐藏审计卡底部重复的「人工放行」且不留孤立顶部分隔线；关闭横幅后自动回显兜底入口。
- 测试：`raceViewModel.test.ts`、`RaceView.auditCard.test.tsx`、`RacePage.test.tsx`、`RaceAuditCard.test.tsx`。

## 2. 空改动摘要：工作区外目标的只读核验（`5912fed93`）

- 背景：用户要求「桌面创建一个 txt 文件写入 helko」的 full 赛马被反复判 FAIL —— 执行者已在仓库外（桌面）建好文件，但 ShadowGit 仅覆盖工作区 cwd，审计输入 `【改动摘要】（无文件改动）` 撞上「无文件改动时不得判 PASS」的硬禁令，导致修复者 `REJECT_ALL` 死循环。
- 作用域提示：空 diff 时文案改为「工作区 `<cwd>` 无文件改动；若方案目标在工作区外，请直接只读核查目标路径」；并仅在空摘要时附带执行者声称的交付摘要（标注「未核实线索，严禁直接作为 PASS 依据」）。
- 凭据行：`raceAuditParser.hasExternalTargetVerification` 只认代码围栏外的 `EXTERNAL_TARGET_VERIFIED: <证据>`（≥4 字、不含只读规划借口）；单路 `runSingleAuditorSlot` 与多路屏障都要求**全部通过槽位**带有效凭据才放行 PASS，围栏内伪造仍被驳回（契约 483 的空交付闸口不放宽）。
- 测试：`racePrompts.test.ts` 44/44、`RaceOrchestrator.multiAudit.test.ts` M7 10/10、`RaceOrchestrator.auditStall.test.ts` 5/5、`RaceOrchestrator.resumePrompt.test.ts` 16/16。

## 3. 裁判方案：多标签阅读与并排对比（`9a0dcd1a6`）

- 背景：裁判页顶部把三名选手方案塞进 `h-[36vh]` 的窄折叠对比区（每列约 240px），同时把裁判泳道挤到只剩标题行。
- `JudgePanel`：移除 `JudgingContextStrip` 的「展开对比 / 收起对比」与 `ArtifactsPreview compact` 折叠盒；参考条保持单行 `h-6` 芯片（原方案 / A/B/C 方案 / 反驳），点击任一芯片打开宽幅 `ArtifactZoom`（标签按 plan / rebuttal 分组）。
- `ArtifactZoom`：`ArtifactZoomTab` 支持 `engine / subtitle / compareGroup`；`allowSideBySide` 提供「并排对比 / 单栏阅读」切换 —— 并排态 `max-w-[1680px]`、每列 `min-w-[340px] flex-1` 独立全高滚动 + 独立下载按钮，切反驳标签自动并排；单栏态 `max-w-4xl`。
- 手机端 `RaceArtifactSheet` 补「原方案」Tab；审计子审计标签条补 `pt-1` 与 `ring-inset`（并调上一行 `pb-1.5`），修掉「综合审计」胶囊顶边被 `overflow-x-auto` 容器裁切。
- 测试：`JudgePanel.preJudge.test.tsx` 11/11、`RaceArtifactSheet.test.tsx` 18/18、`RaceView.auditCard.test.tsx` 28/28。

## 4. 整场调参弹窗：阶段推进保留草稿与锁定提示（`7d871cbec`）

- 背景：停在「调整整场角色」弹窗里改配置，赛马推进到下一环节后，依赖 `race.stage` 的整表初始化把未保存草稿冲掉且无提示。
- 初始化边界：`RoleTuneDialog` / `RaceTuneSheet` 的完整重置仅依赖 `[open, race.id, overall, focusRole, tuneReopenRounds]`；阶段推进改用增量收敛 effect：保留已改草稿、同步未改角色、刷新阶段徽标。
- 增量锁定 + 提示：`canEditPreJudge` / `canEditAuditorRoster` / `builderPresetEditable` 收紧时记录 `lockedKeys`（`preJudge / roster / builderPreset`，对应初审模式、审计人数、DSH 模式），回锁对应控件但保留其余改动；`resolveTuneStageAdvanceNotice`（`@shared/raceM3Ui`）返回 `preserved / locked / done / done_readonly` 四态，顶部渲染暖色提示条（`data-testid="role-tune-stage-notice"` / `race-tune-stage-notice`）；`done` 时冻结角色只读并禁用保存；无改动静默不打扰。
- 顺修：`preJudgeMode=off` 但 `race.roles.preJudge` 已存在时，预填不再用 judge 覆盖（`race.roles.preJudge ?? race.roles.judge`），`hadRoleDirty` 忽略隐藏的 preJudge 草稿（此前会导致「无改动也弹已保留修改」误报且 Pre-judge 行显示 judge 的 Pi 配置）。
- 测试：`raceM3Ui.test.ts` 10/10、`RoleTuneDialog.test.tsx` 26/26、`RaceTuneSheet.test.tsx` 29/29；Dev Harness 复测 12/12 PASS。

## 5. 验证与待实测

- 以上均未跑全量（契约 417）；提交前各批定向单测 / `oxlint` / `check-deps` 均通过。
- Dev Harness 单 profile 实测（`race-tune-stage-test`）：12 项断言通过（无改动阶段推进 silent、改初审模式草稿保留、auditing 审计人数锁定提示、done 只读禁保存、layout 0 违规）。
- 待用户实测：拒审裁决卡、外部目标核验的真实模型链路、裁判并排对比视觉、整场调参阶段推进。
