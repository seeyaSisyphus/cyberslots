# 4.139 移动端计划评审贴底大抽屉形态升级与主次操作收口 · 告别 240px 狭小浮窗 · 去除嵌套框一体化通铺 · 顶栏清洗底层工具名 · 主次按钮横向栅格重构

> 2026-09-11 落地 · 手机端（PWA `mobile/`）Plan 计划模式实施审批全链路体验升级：**① 容器形态升维**（针对 `card.planReview` 与 `card.planDocument`，`SessionPage` 的 `<Sheet>` 自动切换为 `dock` 贴底通栏抽屉，高度锁定为 `h-[85vh] max-h-[88vh]`，纵向可用阅读视口扩大近 3 倍，横向通铺消除边缘大留白）；**② 告别 240px 限制与消灭嵌套框（Box-in-Box）**（彻底移除 `ApprovalCard` 内部 `rounded-2xl border border-line bg-bg-panel p-3` 多层嵌套实线小方盒，正文由固定死板的 `max-h-60`（240px）升级为 `flex-1 min-h-0 overflow-y-auto px-4 py-2 overscroll-contain`，自适应撑满中间全部视口，数十行 Markdown 方案与代码块舒展排布）；**③ 顶栏精炼与降噪**（彻底清洗 `ExitPlanMode · Presenting plan and exiting plan mode · 退出计划评审` 底层内部工具名与方法名噪音，统一提炼为纯净优雅的「💡 计划评审」+ 引擎与会话胶囊；右侧紧凑收纳「📋 复制计划」与关闭按钮）；**④ 底部操作区主次分层重构**（废除原先 `allow_once` 与 `allow_always` 两个金色大按钮竖排堆叠占地 150px 的怪异视觉：首行全宽突出金色大按钮「▶ 批准并执行」直通单手黄金触控区，次行横向双列并排「拒绝」与「本会话总是允许」轻量线框按钮，高度收敛为两行）。功能设计遗漏与移动端长文决策排版体验收口（承接并演进 §4.113）。

---

## 背景与用户反馈

用户在手机端（`mobile/`）使用 Plan 模式出方案后，LLM 申请退出计划模式开始执行时，截取实机交互画面反馈界面严重受限与排版痛点：「手机端plan模式出方案后llm会申请退出计划模式开始执行，这个弹窗太小了，怎么优化设计呢」。

### 根因分析（功能设计遗漏与长文排版失调）

1. **容器形态错位（float 居中小卡片 vs 贴底抽屉 dock）**：
   - 此前 `SessionPage.tsx` 挂载审批弹层时统一使用缺省的 `<Sheet>`（`dock=false` 居中悬浮卡片），四周带 `px-6 pb-10` 留白且被 `max-w-md` 限制；
   - 这对于普通单行命令授权（如 bash `ls`）尚可，但 Plan 方案（包含任务拆解、文件修改路径、实施步骤、明确不做、测试命令等数十上百行 Markdown）属于典型的**重度长文决策**，强行装在居中浮动小卡片里导致视野极度受限。
2. **正文高度硬编码封死（`max-h-60` = 240px）**：
   - `ApprovalCard.tsx` 中计划正文容器写死了 `max-h-60`（240px，不到现代手机屏幕的 1/4 高度），用户只能在邮票大小的狭小窗口里上下艰难划动，一次只能看 4~5 行。
3. **多层嵌套方盒与硬线实线（Box-in-Box）吃掉可用宽度**：
   - 经历了 `Sheet` 留白 → `Sheet` 容器 `p-4` → `ApprovalCard` `p-3.5` + 边框 → 内层小方盒 `p-3` + 实线边框等 **4 层套娃**，横向近 200px 宽度被边框与内边距吃掉，正文代码块与列表频繁挤压折行，违背了移动端「去嵌套框、去硬线」规范。
4. **底部操作区 3 个大按钮纵向堆叠占地 ~150px 喧宾夺主**：
   - 过滤逻辑将 `allow_once`（允许）与 `allow_always`（本会话总是允许）均归为 `primaryOptions`，渲染成 2 个全宽金色大按钮，加上「拒绝」线框按钮竖排堆积 3 行，侵占了弹窗近半纵向高度，本末倒置。
5. **标题底层方法名噪音堆砌折行**：
   - 引擎透传的内部底层方法名被粗暴拼装为 `ExitPlanMode · Presenting plan and exiting plan mode · 退出计划评审`，中英混杂折成 3 行糊脸，缺乏人类可读的统一方案标题。

属「移动端审批流只按普通权限等待规划、未按『长文技术方案贴底大抽屉 + 弹性撑满视口 + 去嵌套框通铺 + 顶栏降噪 + 主次按钮横向栅格』规划」的功能设计遗漏与全链路交互体验收口。

---

## 落地细节

### ① 贴底大抽屉（Dock Sheet）与自适应弹性视口（`SessionPage.tsx`）

在挂载 `<Sheet>` 时动态识别当前是否属于计划评审（`planReview` 或 `planDocument`），升格为贴底大抽屉：

```tsx
<Sheet
  open={showApproval && !!currentApproval}
  onClose={() => setShowApproval(false)}
  dock={Boolean(currentApproval?.planReview || currentApproval?.planDocument)}
  cardClassName={currentApproval?.planReview || currentApproval?.planDocument ? 'h-[85vh] max-h-[88vh] flex flex-col p-0' : ''}
>
  {currentApproval && (
    <ApprovalCard
      key={currentApproval.requestId}
      card={currentApproval}
      dock={Boolean(currentApproval.planReview || currentApproval.planDocument)}
      onClose={() => setShowApproval(false)}
      onDone={() => {
        /* 应答成功：等 resolved 推送移除本卡 */
      }}
    />
  )}
</Sheet>
```

- **贴底通栏展示**：彻底消除两侧与底部浮动大留白，横向自然铺满；
- **85vh 沉浸式视口**：高度扩大至 `h-[85vh] max-h-[88vh]`，纵向空间充裕度提升 3 倍。

### ② ApprovalCard 计划评审专属架构与消灭嵌套框（`ApprovalCard.tsx`）

当命中 `isPlan`（`planDocument || planReview`）时启用专属解耦分支：

```tsx
if (isPlan) {
  // 提取主要批准项、拒绝项与总是允许辅助项
  const allowAlwaysOpt = card.options.find((o) => o.kind === 'allow_always' || o.optionId.includes('always'));
  const rejectOpt = card.options.find(isRejectOption);
  const primaryApproveOpt =
    card.options.find(
      (o) => (KIND_MAIN[o.kind] || /^approve/i.test(o.optionId) || o.optionId === 'true') && o !== allowAlwaysOpt,
    ) ?? card.options.find((o) => KIND_MAIN[o.kind] || /^approve/i.test(o.optionId) || o.optionId === 'true');
  const otherSecondaryOptions = card.options.filter(
    (o) => o !== primaryApproveOpt && o !== allowAlwaysOpt && o !== rejectOpt,
  );

  const primaryBtnText =
    primaryApproveOpt && (primaryApproveOpt.name === '允许' || primaryApproveOpt.name === 'Allow')
      ? (t('planApprovedAndExecute') || (isZh ? '批准并执行' : 'Approve & Execute'))
      : primaryApproveOpt?.name ?? (t('planApprovedAndExecute') || (isZh ? '批准并执行' : 'Approve & Execute'));

  return (
    <div className={`flex flex-col transition ${dock ? 'h-full min-h-0' : 'max-h-[85vh] rounded-2xl border p-3.5 shadow-sm'}`}>
      {/* 顶栏 Header：去噪、紧凑、复制右上角置顶 */}
      <div className="flex shrink-0 items-center justify-between px-4 pt-3.5 pb-2">
        <div className="min-w-0 flex-1 pr-2">
          <div className="flex items-center gap-1.5">
            <Lightbulb size={15} className="shrink-0 text-accent" />
            <span className="truncate text-[14px] font-semibold text-ink">
              {t('planReviewTitle') || (isZh ? '计划评审' : 'Plan Review')}
            </span>
          </div>
          {showSession && host && (
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-faint">
              <span className="flex shrink-0 self-center text-accent">
                <EngineIcon engine={host.engine ?? ''} size={11} />
              </span>
              <span className="truncate max-w-[220px]">{host.title ?? `Session ${card.sessionId.slice(0, 8)}`}</span>
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {card.body && (
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(card.body ?? '').then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
              className="flex items-center gap-1 rounded-full border border-line bg-bg-panel px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
            >
              {copied ? <Check size={11} className="text-ok" /> : <Copy size={11} />}
              <span>{copied ? t('copied') : t('planCopy')}</span>
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t('close')}
              className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* 方案正文区：自适应撑满，去嵌套框、无硬线，流畅自然滚动 */}
      {card.body ? (
        <div className="relative flex-1 min-h-0 overflow-y-auto px-4 py-2 overscroll-contain">
          <MdFenceScope text={card.body}>
            <div className="md-body text-[12.5px] leading-relaxed select-text">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  pre: StableMdPre,
                  a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
                }}
              >
                {card.body}
              </ReactMarkdown>
            </div>
          </MdFenceScope>
        </div>
      ) : (
        <div className="flex flex-1 min-h-0 items-center justify-center px-4 py-6 text-center text-[12px] text-ink-faint">
          {card.title}
        </div>
      )}

      {/* 底部操作区：主次分层，主操作突出全宽，次操作横向双列收纳 */}
      <div className="shrink-0 p-4 pt-2 space-y-2">
        {card.planDocument ? (
          <button
            disabled={busy}
            onClick={() => void respond('Yes')}
            className="flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-[13.5px] font-semibold text-white shadow-sm transition active:scale-[0.99]"
            style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
          >
            <Play size={14} fill="currentColor" />
            <span>{t('planImplement')}</span>
          </button>
        ) : (
          <>
            {primaryApproveOpt && (
              <button
                disabled={busy}
                onClick={() => void respond(primaryApproveOpt.optionId)}
                className="flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-[13.5px] font-semibold text-white shadow-sm transition active:scale-[0.99]"
                style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
              >
                <Play size={14} fill="currentColor" />
                <span>{primaryBtnText}</span>
              </button>
            )}
            {(rejectOpt || allowAlwaysOpt || otherSecondaryOptions.length > 0) && (
              <div className="flex gap-2">
                {rejectOpt && (
                  <button
                    disabled={busy}
                    onClick={() => void respond(rejectOpt.optionId)}
                    className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                    style={{ opacity: busy ? 0.5 : 1 }}
                  >
                    {rejectOpt.name}
                  </button>
                )}
                {allowAlwaysOpt && (
                  <button
                    disabled={busy}
                    onClick={() => void respond(allowAlwaysOpt.optionId)}
                    className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                    style={{ opacity: busy ? 0.5 : 1 }}
                  >
                    {allowAlwaysOpt.name}
                  </button>
                )}
                {otherSecondaryOptions.map((o) => (
                  <button
                    key={o.optionId}
                    disabled={busy}
                    onClick={() => void respond(o.optionId)}
                    className="flex-1 rounded-full border border-line bg-bg-panel py-2 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
                    style={{ opacity: busy ? 0.5 : 1 }}
                  >
                    {o.name}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
```

- **去除俄罗斯套娃**：在 `dock` 抽屉模式下，移除卡片多余的 `border` 和 `rounded-2xl`，正文直接通铺在抽屉底色上，横向释放超 30% 视口；
- **正文全高弹性伸缩**：`flex-1 min-h-0 overflow-y-auto` 自适应撑满剩余全部空间，长篇方案可一次性浏览 20~30 行；
- **顶栏噪音清洗**：自动规范化为「💡 计划评审」，右上角常驻「📋 复制计划」与关闭按钮；
- **操作区分层收纳**：首行全宽金色按钮突出「▶ 批准并执行」（单手舒适触控），次行横向双列紧凑并排「拒绝」与「总是允许」，整体高度收纳在两行内，彻底消除三行大按钮堆叠。

---

## 研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 移动端设计规范中沉淀第 66 条强制规则：

> 66. **移动端计划评审贴底大抽屉与主次操作收口契约（强制）**：技术实施方案评审（`card.planReview` / `planDocument`，如 `ExitPlanMode`）属于决策型重度长文阅读，一律禁止使用居中狭小浮动卡片（float Modal）与固定 `max-h-60` 盒体；必须自动升格为 85vh 贴底通栏大抽屉（`Sheet dock`，`h-[85vh] max-h-[88vh]`），正文声明 `flex-1 min-h-0 overflow-y-auto` 自适应撑满视口；坚决杜绝 Box-in-Box 多层嵌套实线边框，计划正文直接通铺在抽屉底色上；顶栏清洗底层方法名英文噪音（如 `ExitPlanMode...`），右置复制方案与关闭；操作区主次分明：首行单颗金色实色通栏大按钮「批准并执行」，次行横向双列并排「拒绝」与「总是允许」轻量线框按钮，严禁多颗全宽大按钮纵向堆叠抢占视口。

---

## 验证

1. **单元测试**：`mobile/src/components/ApprovalCard.test.tsx` 新增并执行 5/5 项单测，**全部 PASS**（覆盖 `planReview` 模式下标题清洗、复制按钮、Markdown 正文渲染、全宽主操作按钮批准响应、次级双列按钮派发以及 `planDocument` 模式）。
2. **移动端全量测试**：`npx vitest run mobile/` **64 个测试文件，259 项单测全部 PASS**。
3. **全局类型检查**：`npm run typecheck`（Node + Web 双配置 + `hooks-guard` 208 个文件 AST 校验）**零错误通过**。
4. **移动端生产打包**：`npm run build:mobile`（包含高分辨率 PWA 图标生成、TS 检查与 Vite 生产打包）顺利通过。

---

> [← 返回功能索引](../index.md)
