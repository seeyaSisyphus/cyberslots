import { create } from 'zustand';
import { useRemoteStore } from '../store/remoteStore';
import type { SearchHit } from '../rpc/protocol';
import type { SearchReturnSnapshot } from '@shared/searchReturn';

interface SearchReturnState {
  snapshot: SearchReturnSnapshot<SearchHit> | null;
  set: (snapshot: SearchReturnSnapshot<SearchHit> | null) => void;
}

/** 搜索返场是运行期临时状态：独立于远端持久化 store，永不写入凭据/草稿存储。 */
export const useSearchReturnStore = create<SearchReturnState>((set) => ({
  snapshot: null,
  set: (snapshot) => set({ snapshot }),
}));

useRemoteStore.subscribe((state, previous) => {
  if (state.hostId !== previous.hostId || previous.deviceToken && !state.deviceToken) useSearchReturnStore.setState({ snapshot: null });
});
