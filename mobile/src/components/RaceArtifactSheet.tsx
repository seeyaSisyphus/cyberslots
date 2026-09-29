/**
 * RaceArtifactSheet — 赛马产物正文查看器（方案 / 反驳 / 最终方案）。
 * 投影只外发存在性位图，正文经 race.artifact 按需拉取并缓存（raceArtifacts）。
 * 关闭离场动画期间保留最后一份正文/标题（ref 兜底），避免内容闪成加载态。
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { defaultRemarkPlugins, defaultRehypePlugins, markdownUrlTransform } from './mdPlugins';
import { MobileMdLink, type OpenLocalFile } from './MobileMdLink';

import { repairStrayFence } from '@shared/mdFence';
import { engineRoleModelLabel } from '@shared/claudeModelLabels';
import { useI18nStore, useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import MdPre from './MdCodeBlock';
import { MdFenceScope } from './mdFence';
import { EngineIcon } from './EngineIcon';
import { Sheet } from './Sheet';
import type { RemoteRaceArtifactKind, RemoteRaceRoleConfig } from '../rpc/protocol';

/** 稳定 pre 渲染器：轮询刷新时避免 ReactMarkdown 因 inline 组件函数身份变化
 *  而重建 <pre>，导致代码块横向滚动位置归零（同 ApprovalCard）。 */
function StableMdPre({ children }: { children?: ReactNode }): JSX.Element {
  return <MdPre>{children}</MdPre>;
}

export default function RaceArtifactSheet({
  raceId,
  kind,
  title,
  roleConfig,
  modelLabels,
  fallbackText,
  onClose,
  onOpenFile,
}: {
  raceId: string;
  kind: RemoteRaceArtifactKind | null;
  title: string;
  roleConfig?: RemoteRaceRoleConfig | null;
  /** claude 别名槽位 → 展示名（race.modelLabels 投影）：把 sonnet 等槽位别名
   *  显示为网关转接后的真实模型名，无映射回落内置友好名。 */
  modelLabels?: Record<string, string>;
  /** 兜底正文（本地已有摘要时首帧呈现，避免网络在途或失败时空屏） */
  fallbackText?: string;
  onClose: () => void;
  /** 产物正文里的本地文件链接出口（宿主会话文件预览）；未传则链接不外跳、不动作。 */
  onOpenFile?: OpenLocalFile;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const lastKeyRef = useRef('');
  const lastTitleRef = useRef('');
  const lastRoleConfigRef = useRef<RemoteRaceRoleConfig | null>(null);
  if (kind) {
    lastKeyRef.current = `${raceId}:${kind}`;
    lastTitleRef.current = title;
    if (roleConfig !== undefined) lastRoleConfigRef.current = roleConfig;
  }
  const currentCfg = lastRoleConfigRef.current;
  const currentKey = kind ? `${raceId}:${kind}` : lastKeyRef.current;
  const cachedText = useRemoteStore((s) => (currentKey ? s.raceArtifacts[currentKey] : undefined));
  /** 服务端正文为空串时回落到本地摘要；undefined 表示结果尚未回来（≠ 空正文）。 */
  const text = cachedText || fallbackText;
  const loaded = cachedText !== undefined;
  const loadRaceArtifact = useRemoteStore((s) => s.loadRaceArtifact);
  const [failed, setFailed] = useState(false);
  // 请求序号：重试可能并发多个请求，只有最后一次的结果允许改写失败态。
  const seqRef = useRef(0);

  // 每次打开都重拉：冻结产物（plan/rebuttal）不变，finalPlan 随版本更替；
  // 新鲜度由「打开动作」保证；失败置 failed 走重试态（有本地摘要时保留摘要并提示）。
  const fetchArtifact = useCallback(() => {
    if (!kind) return;
    const seq = ++seqRef.current;
    setFailed(false);
    void loadRaceArtifact(raceId, kind).then((ok) => {
      if (seqRef.current === seq && !ok) setFailed(true);
    });
  }, [raceId, kind, loadRaceArtifact]);

  useEffect(() => {
    fetchArtifact();
    // 关闭/切换产物时作废在途回调，避免旧请求把新面板打成失败态。
    return () => {
      seqRef.current += 1;
    };
  }, [fetchArtifact]);

  return (
    <Sheet open={!!kind} onClose={onClose} dock>
      <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--line)' }}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 text-[14px] font-semibold text-ink">{lastTitleRef.current}</span>
          {currentCfg && (
            <span
              className="inline-flex min-w-0 max-w-[220px] items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-ink-soft"
              style={{ background: 'var(--bg-hover)', border: '1px solid var(--line)' }}
            >
              <EngineIcon engine={currentCfg.engine} size={12} className="shrink-0 self-center" />
              <span className="truncate leading-none">
                {engineRoleModelLabel(currentCfg.engine, currentCfg.modelId, modelLabels, locale, { short: true }) || currentCfg.engine}
              </span>
            </span>
          )}
        </div>
        <button type="button" onClick={onClose} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink" aria-label={t('close')}>
          <X size={15} />
        </button>
      </div>
      {/* pt-3：正文首元素若是标题，.md-body > :first-child 会把它的 margin-top 清零，
      没有容器上边距就会贴住顶栏分隔线（实测事故）。 */}
      <div data-testid="race-artifact-scroll" className="max-h-[70vh] overflow-y-auto px-4 pt-3 pb-4">
        {text ? (
          <>
            {failed && (
              <div
                className="mb-2 flex items-center gap-2 rounded-lg px-2 py-1 text-[11px]"
                style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
              >
                <span className="min-w-0 flex-1">{t('raceArtifactLoadFailed')}</span>
                <button
                  type="button"
                  onClick={() => fetchArtifact()}
                  className="shrink-0 rounded-md px-1.5 py-0.5"
                  style={{ color: 'var(--accent)' }}
                >
                  {t('raceRetry')}
                </button>
              </div>
            )}
            <MdFenceScope text={text}>
              <div className="md-body text-[12.5px] leading-relaxed">
                <ReactMarkdown
                  remarkPlugins={defaultRemarkPlugins}
                  urlTransform={markdownUrlTransform}
                  rehypePlugins={defaultRehypePlugins}
                  components={{
                    pre: StableMdPre,
                    a: (props) => <MobileMdLink {...props} onOpenFile={onOpenFile} />,
                  }}
                >
                  {repairStrayFence(text)}
                </ReactMarkdown>
              </div>
            </MdFenceScope>
          </>
        ) : failed ? (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <span>{t('raceArtifactLoadFailed')}</span>
            <button
              type="button"
              onClick={() => fetchArtifact()}
              className="rounded-lg border px-3 py-1 text-[11px] text-ink transition active:bg-bg-hover"
              style={{ borderColor: 'var(--line)' }}
            >
              {t('raceRetry')}
            </button>
          </div>
        ) : loaded ? (
          <div className="py-10 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('raceArtifactEmpty')}</div>
        ) : (
          <div className="flex justify-center py-10">
            <BrandSpinner size={18} color="var(--brand-star)" />
          </div>
        )}
      </div>
    </Sheet>
  );
}
