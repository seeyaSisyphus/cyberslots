/**
 * RaceArtifactSheet — 赛马产物正文查看器（方案 / 反驳 / 最终方案）。
 * 投影只外发存在性位图，正文经 race.artifact 按需拉取并缓存（raceArtifacts）。
 * 关闭离场动画期间保留最后一份正文/标题（ref 兜底），避免内容闪成加载态。
 */

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { defaultRemarkPlugins, defaultRehypePlugins } from './mdPlugins';

import { useT } from '../i18n';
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
  onClose,
}: {
  raceId: string;
  kind: RemoteRaceArtifactKind | null;
  title: string;
  roleConfig?: RemoteRaceRoleConfig | null;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const lastKeyRef = useRef('');
  const lastTitleRef = useRef('');
  const lastRoleConfigRef = useRef<RemoteRaceRoleConfig | null>(null);
  if (kind) {
    lastKeyRef.current = `${raceId}:${kind}`;
    lastTitleRef.current = title;
    if (roleConfig !== undefined) lastRoleConfigRef.current = roleConfig;
  }
  const currentCfg = lastRoleConfigRef.current;
  const text = useRemoteStore((s) => (lastKeyRef.current ? s.raceArtifacts[lastKeyRef.current] : undefined));
  const loadRaceArtifact = useRemoteStore((s) => s.loadRaceArtifact);
  const [failed, setFailed] = useState(false);

  // 每次打开都重拉：冻结产物（plan/rebuttal）不变，finalPlan 随版本更替；
  // 新鲜度由「打开动作」保证，失败置 failed 展示空态而非永久转圈。
  useEffect(() => {
    if (!kind) return;
    setFailed(false);
    let alive = true;
    void loadRaceArtifact(raceId, kind).then((ok) => {
      if (alive && !ok) setFailed(true);
    });
    return () => {
      alive = false;
    };
  }, [raceId, kind, loadRaceArtifact]);

  return (
    <Sheet open={!!kind} onClose={onClose} dock>
      <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--line)' }}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 text-[14px] font-semibold text-ink">{lastTitleRef.current}</span>
          {currentCfg && (
            <span
              className="inline-flex min-w-0 max-w-[220px] items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft"
              style={{ background: 'var(--bg-hover)', border: '1px solid var(--line)' }}
            >
              <EngineIcon engine={currentCfg.engine} size={12} className="shrink-0" />
              <span className="truncate">{currentCfg.modelId || currentCfg.engine}</span>
            </span>
          )}
        </div>
        <button type="button" onClick={onClose} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink" aria-label={t('close')}>
          <X size={15} />
        </button>
      </div>
      <div className="max-h-[70vh] overflow-y-auto px-4 pb-4">
        {text ? (
          <MdFenceScope text={text}>
            <div className="md-body text-[12.5px] leading-relaxed">
              <ReactMarkdown
                remarkPlugins={defaultRemarkPlugins}
                rehypePlugins={defaultRehypePlugins}
                components={{
                  pre: StableMdPre,
                  a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
                }}
              >
                {text}
              </ReactMarkdown>
            </div>
          </MdFenceScope>
        ) : failed || text === '' ? (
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
