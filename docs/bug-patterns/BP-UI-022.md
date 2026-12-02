# BP-UI-022：分通道冷却缺键回落账户级字段，同号另一通道被误判 0%

- **症状**：Antigravity 账号只有 Claude（`thirdParty`）在前一回合撞 429，对话已切到 Gemini 模型；`+` 菜单「切换账号」行右侧胶囊仍显示该槽 `0%`（单值红色，无 `5h/7d` 双窗），而同槽 Gemini 实际 `5h 100% / 7d 68%`。展开账号列表可见 Gemini 通道高亮且余量正常 —— 「列表是对的、入口胶囊是错的」。
- **根因**：后端 `setCooldown` 同时写两份状态 —— 分通道 `cooldowns[channel]` 与账户级 `cooldownUntil = max(所有通道)`。胶囊取值写成 `account.cooldowns?.[channel] ?? account.cooldownUntil`：当 `cooldowns` **存在但缺当前通道键**（只冷却了 Claude）时，`?.` 得到 `undefined` 再由 `??` 回落到账户级字段（即 Claude 的截止时刻），于是 Gemini 被判「冷却中」并返回不带 `windows` 的 `{ percent: 0, tone: 'err' }`。同文件 `antigravityPoolQuotaSummary` 与主进程 `slotCooldownFor` 早已是正确口径（有映射只读通道），属同一语义的两份实现分叉。
- **修复模式**：冷却读取收敛成单一真源 `antigravityChannelCooldownUntil(account, channel)` —— **存在 `cooldowns` 映射时只读 `cooldowns[channel]`（未命中即该通道无冷却），仅完全无映射时才回落旧版账户级 `cooldownUntil`**；任何按通道取冷却的新代码必须走它，禁止在调用点再写 `?.` + `??` 组合。
- **错误示例**：
  ```ts
  // ❌ cooldowns 存在但缺该通道键时，?? 会回落到另一通道的冷却截止时刻
  const cdUntil = account.cooldowns?.[channel] ?? account.cooldownUntil;
  ```
- **正确实现**：
  ```ts
  // ✅ 有分通道映射就只认该通道；无映射（旧数据）才回落账户级
  function antigravityChannelCooldownUntil(
    account: Pick<AntigravityAccountView, 'cooldowns' | 'cooldownUntil'>,
    channel: AntigravityQuotaChannel,
  ): number | undefined {
    return account.cooldowns ? account.cooldowns[channel] : account.cooldownUntil;
  }
  ```
- **回归锚点/守卫**：`src/shared/antigravity.test.ts`（「`cooldowns.thirdParty` + 账户级 `cooldownUntil`」下 Gemini 判 72% 正常、Claude 判 `0%`）；`mobile/src/pages/session/SessionComposerFooter.antigravitySwitch.test.tsx`（会话切到 `gemini-4-neon` 时胶囊 `100%/68%`、切回 `claude-opus-4-6` 时 `0%`）；契约 599 / 700（`docs/agents/ui.md`：冷却或受限槽只记该通道 0，不得误伤同号其他通道）。
- **相关模式**：BP-UI-021（同一语义两处实现各自取近似口径，必须收口到单一真源）。
