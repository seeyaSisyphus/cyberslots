# 4.55 手机端「加载更早消息」（按完整回合取 + 点击/上滑双通道）

> 手机端默认只拉尾部 ≤ 100 条历史——长会话里用户往上滑只能看到底部一小截，再往上「看似无内容实则没渲染」。桌面 Composer 没有这个限制（一次性全量历史），但手机全量拉会拖慢首屏。属「分页只按固定 N 条规划、未按『不卡首屏 + 不卡分页回合边界』双约束规划」的功能设计补齐。

## 通道：点击 + 上滑双入口

顶部条件渲染 `{messages.length < total && <button>↑ 加载更早消息</button>}`：

- **首屏不满一屏时无滚动** → 点击是唯一入口
- **上滑到顶** → `onListScroll` 触发 `if (el.scrollTop < 80) void loadOlder()`

按钮在加载中切 `<BrandSpinner> 正在加载…`、禁用；非加载态只显「↑ 加载更早消息」——不显示剩余条数（原始记录数含思考/工具/统计行无用户语义；剩余问答轮数在不预载时算不出来）。

## 拉取算法：按完整回合取

桌面是「全量历史」、手机是「只拉尾部 —— 不做分页就会『滚到某处停住』」的矛盾。最坏情况是「拉了 200 条但批次首条落在某回合中间、Worked for 组缺头、用户看到残缺回合」。落地：

```ts
let offset = Math.max(0, total - messages.length - 200);
const probe = offset > 0; // 前端多取 1 条做回合边界探测
let fetched = probe
  ? await call('session.getMessages', { offset: offset - 1, limit: 201 })
  : await call('session.getMessages', { offset, limit: Math.min(200, total - messages.length) });
let boundary = probe ? fetched[0] : undefined;
let older = probe ? fetched.slice(1) : fetched;
let guard = 0;
while (probe && boundary && older[0] && boundary.turnId === older[0].turnId && guard < 4 && offset > 0) {
  // 回合被截断：向前再取 200 条，直到边界消息换 turnId
  const more = Math.min(200, offset);
  offset -= more;
  const r2 = await call('session.getMessages', { offset, limit: more });
  boundary = r2.items[0];
  older = [...r2.items, ...older];
  guard += 1;
}
```

三件事一起：

1. **基础量 50 → 200 条**：从「一次一拉 ≈ 1 个问答」升到「一次一拉 ≈ 3-5 个问答」
2. **回合边界探测**：多取 1 条做探针（`probe === offset > 0`），若探针与批次首条同 `turnId`（说明该回合被拦腰截断）→ 自动向前再取 200 条，循环直到探针换 turnId
3. **上限 4 次扩页**（最坏一次拉 ~1000 条），防极端长回合失控

## 视口锚定（2026-11-12 升级）

分页回包先过手势闸：手指在屏或离手惯性未停时，`waitForPrependIdle` 延后提交，避免主线程写 `scrollTop` 掐断原生滚动。停稳后由 `mobile/src/pages/prependAnchor.ts` 采集最多 6 个候选锚点（普通前插用内容坐标、gap 回填用视口坐标），`applyPrependCompensation` 取首个存活项同帧归位；边界回合折叠组改座导致首选锚点消失时自动顺延，不再退回单锚点或 `scrollHeight` 差猜测。程序化补偿同步滚动/触摸基线，防止紧随的 scroll 回声被误判为用户上滑。详见 §4.69「长对话按需加载边界与前插手势避让」。

## 配套性能改动

配合服务端 `getMessages` clamp 100 → 500（见 §4.59），手机端初始拉取也可一次到 400 条——大多数会话初次即拉全，无需翻页。

## 验证

- `tsc -p tsconfig.web.json` 通过；改动文件零类型错误
- 改动 = `mobile/src/pages/SessionPage.tsx`（`loadOlder` + `prependAnchorRef` + 顶部按钮 + `onListScroll` 上滑触发）
- 不动：服务端 `getMessages` 接口形态（limit clamp 改动见 §4.59）

> [← 返回总览](../index.md)