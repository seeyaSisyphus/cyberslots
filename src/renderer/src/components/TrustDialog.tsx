/**
 * TrustDialog  workspaceTrust 全局确认框：打开未信任的目录（项目/工作区）时
 * 弹出，确认后写信任记录并重试被拦截的动作。挂载在 App 根部，数据来自
 * trustStore.pendingTrust（createSession / sendPromptTo / startRace 卡口设入）。
 * 引擎特定的后果文案经 trustConsequence<Engine> 文案键选取（antigravity 豁免，
 * 永远不会出现在这里）。
 *
 * 对话框外壳走 DialogFrame 统一契约：常挂载保证离场动画、Esc capture、
 * 焦点入框/归还、Enter 确认。
 */

import { ShieldAlert } from 'lucide-react';

import type { EngineId } from '@shared/types';
import { useT, type MsgKey } from '../i18n';
import { useTrustStore } from '../store/trustStore';
import DialogFrame from './DialogFrame';
import { ENGINE_LABELS } from './EngineIcon';

/**
 * 引擎 → 「信任后果」文案键的**显式全量表**。
 *
 * 原实现是动态拼 `` `trustConsequence${Engine}` `` 再 `as MsgKey` 断言 ——
 * 断言绕过了类型检查，于是漏键的引擎会静默渲染成空文案（antigravity / dsh
 * 曾长期如此）。改成 `Record<EngineId, MsgKey>` 后，新增引擎漏登记即编译报错。
 * 注：antigravity 在 `trustService.isTrusted` 里是 `exempt`（永远不到这里），
 * 但表仍需给它一条，文案如实说明其豁免。
 */
const TRUST_CONSEQUENCE_KEY: Record<EngineId, MsgKey> = {
  kimi: 'trustConsequenceKimi',
  codex: 'trustConsequenceCodex',
  claude: 'trustConsequenceClaude',
  opencode: 'trustConsequenceOpencode',
  omp: 'trustConsequenceOmp',
  'omp-rpc': 'trustConsequenceOmpRpc',
  dsh: 'trustConsequenceDsh',
  antigravity: 'trustConsequenceAntigravity',
};

export default function TrustDialog(): JSX.Element | null {
  const t = useT();
  const pending = useTrustStore((s) => s.pendingTrust);
  const confirmTrust = useTrustStore((s) => s.confirmTrust);
  const cancelTrust = useTrustStore((s) => s.cancelTrust);
  const consequenceKey = pending ? TRUST_CONSEQUENCE_KEY[pending.engine] : null;

  return (
    <DialogFrame
      open={!!pending}
      onClose={cancelTrust}
      z="z-50"
      closeOnBackdrop
      ariaLabel={t('trustDialogTitle')}
      onEnter={() => void confirmTrust()}
      className="w-[520px] rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
      {pending && consequenceKey && (
        <>
          <div className="mb-3 flex items-center gap-2">
            <ShieldAlert size={17} className="shrink-0 text-warn" />
            <span className="text-sm font-semibold">{t('trustDialogTitle')}</span>
          </div>
          <div className="rounded-lg border border-line bg-bg-input px-3 py-2 font-mono text-ui break-all">{pending.cwd}</div>
          <div className="mt-3 text-ui text-ink-soft">{t('trustDialogBody')}</div>
          <div className="mt-2 text-[11.5px] text-ink-faint">
            {ENGINE_LABELS[pending.engine]}  {t(consequenceKey)}
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <button onClick={cancelTrust} className="rounded-full border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
              {t('cancel')}
            </button>
            <button
              data-autofocus
              onClick={() => void confirmTrust()}
              className="rounded-full bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
            >
              {t('trustConfirmBtn')}
            </button>
          </div>
        </>
      )}
    </DialogFrame>
  );
}