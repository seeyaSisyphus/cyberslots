/**
 * DshModeChip — dsh 会话头部的「模式」chip：dsh 字形 + 模式名（预设清单里的 label，
 * 清单拿不到时回落 preset id）。挂在 cwd / 分支 chip 之后，与它们同款样式。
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
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { EngineIcon } from './EngineIcon';
import { Tip } from './Tip';

export default function DshModeChip({ meta }: { meta?: SessionMeta | null }): JSX.Element | null {
  const t = useT();
  const catalog = useChatStore((s) => s.dshCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const preset = meta?.engine === 'dsh' && meta.agentPreset ? meta.agentPreset : '';
  // 冷启动直接进会话时清单可能没被拉过 → 补拉一次换友好名（拉不到就一直显示 id，
  // 不影响「这跑的是哪个模式」这个判断本身）。
  useEffect(() => {
    if (preset && !catalog) void loadDshCatalog();
  }, [preset, catalog, loadDshCatalog]);
  if (!preset) return null;
  const label = catalog?.presets.find((p) => p.id === preset)?.label ?? preset;

  return (
    <Tip
      content={
        <div className="space-y-1">
          <div className="text-ink">{`${t('agentPreset')} · ${label}`}</div>
          <div className="text-ink-faint">{t('agentPresetLocked')}</div>
        </div>
      }
    >
      <span className="flex items-center gap-1.5 rounded-md bg-bg-panel px-2 pb-[2px] pt-[4px] text-[11px] leading-[1.2] text-ink-soft">
        <EngineIcon engine="dsh" size={11} className="shrink-0 self-center" />
        {/* 模式名来自引擎清单（可能很长）→ 截断保护，完整值在 Tip 里 */}
        <span className="max-w-40 truncate">{label}</span>
      </span>
    </Tip>
  );
}
