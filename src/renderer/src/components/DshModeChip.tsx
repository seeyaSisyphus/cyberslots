/**
 * DshModeChip — dsh 会话头部的「模式」chip：dsh 字形 + 模式名。
 *
 * 模式名的来源（2026-10-03 起）：走 `@shared/dshPresets` —— dsh 内置四档
 * （standard/ptc/minimal/cordis）在 `agentPresets/list` 的 roster 里**不带
 * name/description**（文案在 dsh 客户端包里，本程序读不到），故这四档由本程序
 * 按 id 查字典显示「标准模式 / PTC 模式 / …」；用户自建 preset 用它自己的名字。
 * 只有**未知 id** 才回落裸 id。
 *
 * 为什么必须常驻可见：agent preset 是**会话身份** —— 引擎在会话跑过首个回合后即锁死
 * （`agent-preset/locked`），本程序也没有任何事后切换入口。若不上屏，用户建完会话就
 * 再也无从核对这一跑的是 standard 还是 minimal（两者工具面差异很大：标准档才有
 * plan/todo/goal/subagent/workflow），只能去翻 sessions.json。
 *
 * 只读展示：不挂点击（不制造假可点），Tip 说明「创建时确定，之后不可更改」。
 * 非 dsh 会话、或 dsh 但 preset 尚未回填（legacy 会话首次建连才由适配器回写）→ 不渲染。
 */

import { useEffect } from 'react';

import type { SessionMeta } from '@shared/types';
import { dshPresetLabel } from '@shared/dshPresets';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { useChatStore } from '../store/chatStore';
import { useLang, useT } from '../i18n';
import { EngineIcon } from './EngineIcon';
import { Tip } from './Tip';

export default function DshModeChip({
  meta,
  compact = false,
}: {
  meta?: SessionMeta | null;
  /** 顶栏紧凑档：收紧模式名上限，给标题与 Heartbeat 让位。 */
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const lang = useLang();
  const catalog = useChatStore((s) => s.dshCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const preset = engineSupportsAgentPreset(meta?.engine) && meta?.agentPreset ? meta.agentPreset : '';
  // 冷启动直接进会话时清单可能没被拉过 → 补拉一次。内置四档的名字不依赖它
  //（见文件头），但**用户自建** preset 的名字在 roster 里，补拉后才会显示成它自己
  // 的名字而不是裸 id。
  useEffect(() => {
    if (preset && !catalog) void loadDshCatalog();
  }, [preset, catalog, loadDshCatalog]);
  if (!preset) return null;
  // 展示名走 @shared/dshPresets：dsh 内置四档在 roster 里**没有 name**，只靠
  // `p.label ?? p.id` 会显示裸 id（用户看不出 ptc / cordis 是什么）。清单里查不到
  // 该项（自建 preset 被删、清单未到）时该函数自身回落 id，不空白不瞎猜。
  const entry = catalog?.presets?.find((p) => p.id === preset);
  const label = dshPresetLabel(entry ?? { id: preset }, lang);

  return (
    <Tip
      content={
        <div className="space-y-1">
          <div className="text-ink">{`${t('agentPreset')} · ${label}`}</div>
          <div className="text-ink-faint">{t('agentPresetLocked')}</div>
        </div>
      }
    >
      <span className="flex min-w-0 items-center gap-1.5 rounded-md bg-bg-panel px-2 pb-[2px] pt-[4px] text-[11px] leading-[1.2] text-ink-soft">
        <EngineIcon engine="dsh" size={11} className="shrink-0 self-center" />
        {/* 模式名来自引擎清单（可能很长）→ 截断保护，完整值在 Tip 里 */}
        <span className={`${compact ? 'max-w-24' : 'max-w-40'} truncate`}>{label}</span>
      </span>
    </Tip>
  );
}
