import { describe, expect, it } from 'vitest';
import {
  PI_EVENT_CATALOG,
  PI_STATELESS_NOOP_TELEMETRY,
  PI_UI_METHOD_CATALOG,
} from './dialect';
import { decodePiUiInbound } from './dialectInbound';
import { isPiExtensionUIRequest, parsePiFrame } from './piProtocol';
import { decodePiWireResult } from './piWireDecoder';

describe('pi dialect catalogs and wire classification', () => {
  it('defines disjoint handled and ignored sets and shares noop telemetry list', () => {
    for (const cat of [PI_EVENT_CATALOG, PI_UI_METHOD_CATALOG]) {
      const known = cat.listKnownTypes();
      for (const h of known.handled) {
        expect(cat.isIgnored(h)).toBe(false);
      }
    }
    expect(PI_EVENT_CATALOG.isIgnored('entry_appended')).toBe(true);
    expect(PI_UI_METHOD_CATALOG.isIgnored('setStatus')).toBe(true);
    expect(PI_STATELESS_NOOP_TELEMETRY.has('entry_appended')).toBe(true);
  });

  it('routes safe-ignore, unknown, and parse-fail consistently through decodePiWireResult', () => {
    const safe = decodePiWireResult({ type: 'entry_appended', id: 'e1' }, { turnId: 1 });
    expect(safe.issues).toMatchObject([{ kind: 'safe-ignore', engine: 'pi', detail: 'event:entry_appended' }]);

    const unknown = decodePiWireResult({ type: 'future_pi_event' }, { turnId: 1 });
    expect(unknown.issues).toMatchObject([{ kind: 'unknown', engine: 'pi', detail: 'event:future_pi_event' }]);

    const parseFail = decodePiWireResult('bad-frame', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([{ kind: 'parse-fail', engine: 'pi', detail: 'invalid-pi-wire-record' }]);
  });

  /**
   * 回归锚点（升级体检帧普查口径）：`scripts/engine-wire-diff.mjs` 的 `unclassifiedFrames`
   * 按**帧类型键**判未分类 —— pi 的 `extension_ui_request` 按方法再分派，但类型本身也必须
   * 在事件目录里登记，否则 question/question-free-text 夹具会一直被当成未分类帧阻断晋级。
   * 这里同时钉住「类型级登记不改变无状态解码输出」（仍然不产出帧、不报 unknown）。
   */
  it('registers the extension_ui_request wrapper type for census classification', () => {
    expect(PI_EVENT_CATALOG.isHandled('extension_ui_request')).toBe(true);
    for (const method of ['select', 'confirm', 'input', 'editor', 'notify']) {
      expect(PI_UI_METHOD_CATALOG.isHandled(method)).toBe(true);
    }
    const decoded = decodePiWireResult(
      {
        type: 'extension_ui_request',
        id: 'ui-1',
        method: 'select',
        title: 'WIRE question',
        options: ['red', 'blue'],
      },
      { turnId: 1 },
    );
    expect(decoded).toMatchObject({ intents: [], issues: [] });
  });

  /**
   * 类型级登记**不得**变成方法级免检：未知 UI 方法仍必须在运行期路径上被标成 `unknown`。
   *
   * 为什么单独钉：`decodePiWireResult`（回放静态解码）对 UI 请求整体早退，方法级分类只发生
   * 在 `decodePiUiInbound`。若这一层也失守，上游新增/改名 UI 方法就会**完全无告警**地
   * 落到「忽略」，而升级体检又因为包装类型已登记而不报未分类 —— 两处同时静默。
   */
  it('keeps method-level classification authoritative: unknown methods still report unknown', () => {
    // 方法目录是**运行期**唯一判据（`decodePiUiInbound` 先过它再分派）：
    // 已知方法 → handled 且不报 issue；上游新增/改名的未知方法 → unknown（不是静默忽略）。
    expect(PI_UI_METHOD_CATALOG.classify('select')).toBe('handled');
    expect(PI_UI_METHOD_CATALOG.classify('setStatus')).toBe('ignored');
    expect(PI_UI_METHOD_CATALOG.classify('brand_new_ui_method')).toBe('unknown');

    const known = decodePiUiInbound({
      type: 'extension_ui_request',
      id: 'ui-2',
      method: 'select',
      title: 'pick',
      options: ['a', 'b'],
    });
    expect(known.event.kind).toBe('prompt');
    expect(known.result.issues).toEqual([]);

    // 运行期**分派**契约（目录之外还要看 `decodePiUiInbound` 的 default 分支）：
    // 未知方法必须落 `unknown` 并报 issue —— 若那层被改成「未知一律 ignored」，
    // 只断言目录的测试仍然会绿。这里经 `parsePiFrame` 进入（源码内已做一次边界
    // 收窄），测试侧不新增任何类型逃逸。
    const parsed = parsePiFrame(
      JSON.stringify({ type: 'extension_ui_request', id: 'ui-x', method: 'brand_new_ui_method', title: 'x' }),
    );
    if (!parsed.frame || !isPiExtensionUIRequest(parsed.frame)) throw new Error('expected pi ui frame');
    const unknown = decodePiUiInbound(parsed.frame);
    expect(unknown.event).toEqual({ kind: 'unknown', method: 'brand_new_ui_method' });
    expect(unknown.result.issues).toMatchObject([
      { kind: 'unknown', engine: 'pi', detail: 'extension-ui:brand_new_ui_method' },
    ]);
  });
});
