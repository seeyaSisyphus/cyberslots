/**
 * turnFold 共享真源测试 —— 抽取前录制的双端 golden（60 组边界语料）。
 *
 * 录制纪律：改任何生产代码之前，先用同一份语料分别驱动「桌面 MessageList
 * 私有实现（逐字复制的临时夹具）」「手机端同构移植实现」，把 `buildStream`
 * 的 items 序列、`foldFinishedTurns` 的 RenderItem 序列、流尾活动位、
 * `toolLabel` 输出序列化落盘；两端实测 60/60 完全一致。共享真源建成后，
 * 三者逐字节相等（含条目顺序、组 id 生成、worked key/durationMs）。
 * 一次性对拍脚本与临时夹具已按纪律删除；语料与投影在本文件内联，不参与应用构建。
 *
 * 覆盖：空数组 / 单条 / plan（空 / sessionLevel / turnId=0）/ 已定稿空 text /
 * streaming 空 text / 已作答与未作答 permission / 未作答 ask_user / todo 工具行 /
 * 连续活动成组（shell + line 不再分家）/ 同类组不相邻（同一组）/ 组前 thinking
 * 回拉 / 组间 thinking 并入 / 产物卡打断活动组 / 同 turnId 撞号跨代 / 多回合 / trailing text /
 * 单 text 不折叠 / 无 turn_end 进行中 / 组内含进行中工具 / planDoc / 中文 /
 * 超长行 / 围栏碎片 / toolLabel 全动词表 + 双端 diff 形态。
 */

import { describe, expect, it } from 'vitest';

import { agentMessageDetail, agentMessageView, buildStream, buildTurnConclusions, collapseSnapshotRuns, foldFinishedTurns, getTurnConclusion, hasInFlightTurn, hasTailOpenActivityGroup, hasVisibleActivity, isTransparentPlanMsg, isUserStoppedTurn, parseAgentRoster, shouldShowWorkingTail, snapshotSignature, toolGroupSummary, toolLabel, type StreamMsg } from './turnFold';

/** 录制 golden：键 = 语料名，值 = 规范化输出序列（录制自抽取前桌面实现）。 */
const GOLDEN: Record<string, TurnFoldGolden> = {
 "空数组": {
  "stream": [],
  "folded": [],
  "activity": false,
  "labels": []
 },
 "单条 user": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   }
  ],
  "activity": false,
  "labels": []
 },
 "单条 thinking 流式": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "thinking",
    "id": "m2"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "thinking",
    "id": "m2"
   }
  ],
  "activity": true,
  "labels": []
 },
 "plan 空 entries": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   }
  ],
  "activity": false,
  "labels": []
 },
 "plan sessionLevel": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   }
  ],
  "activity": false,
  "labels": []
 },
 "plan turnId=0": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   }
  ],
  "activity": false,
  "labels": []
 },
 "已定稿空 text": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   }
  ],
  "activity": false,
  "labels": []
 },
 "streaming 空 text 保留": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m2"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m2"
   }
  ],
  "activity": true,
  "labels": []
 },
 "已作答 permission": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   }
  ],
  "activity": false,
  "labels": []
 },
 "未作答 permission": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "permission",
    "id": "m2"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "permission",
    "id": "m2"
   }
  ],
  "activity": true,
  "labels": []
 },
 "未作答 ask_user": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "ask_user",
    "id": "m2"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "ask_user",
    "id": "m2"
   }
  ],
  "activity": true,
  "labels": []
 },
 "todo 工具行跳过": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 5000,
    "items": [
     "tools:tools-m3[tool_call:m3]"
    ]
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Planned",
    "object": "todowrite"
   },
   {
    "verb": "Read",
    "object": "c.ts"
   }
  ]
 },
 "read+search+fetch 连续成组": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2",
     "tool_call:m3",
     "tool_call:m4"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 9000,
    "items": [
     "tools:tools-m2[tool_call:m2|tool_call:m3|tool_call:m4]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   },
   {
    "verb": "Grepped",
    "object": "search 3"
   },
   {
    "verb": "Fetched",
    "object": "c.ts"
   }
  ]
 },
 "execute 成组": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2",
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 4000,
    "items": [
     "tools:tools-m2[tool_call:m2|tool_call:m3]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Ran",
    "object": "execute 2"
   },
   {
    "verb": "Ran",
    "object": "execute 3"
   }
  ]
 },
 "同类组不相邻": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2",
     "tool_call:m3",
     "tool_call:m4"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 7000,
    "items": [
     "tools:tools-m2[tool_call:m2|tool_call:m3|tool_call:m4]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   },
   {
    "verb": "Ran",
    "object": "execute 3"
   },
   {
    "verb": "Read",
    "object": "b.ts"
   }
  ]
 },
 "组前紧邻 thinking 回拉": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "thinking:m2",
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 3000,
    "items": [
     "tools:tools-m3[thinking:m2|tool_call:m3]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   }
  ]
 },
 "组间 thinking 并入": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2",
     "thinking:m3",
     "tool_call:m4"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 8000,
    "items": [
     "tools:tools-m2[tool_call:m2|thinking:m3|tool_call:m4]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   },
   {
    "verb": "Read",
    "object": "b.ts"
   }
  ]
 },
 "line 工具入组": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m2"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 6000,
    "items": [
     "tool_call:m2",
     "tools:tools-m3[tool_call:m3]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Edited",
    "object": "a.ts"
   },
   {
    "verb": "other 3"
   }
  ]
 },
 "同 turnId 撞号跨代": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "user",
    "id": "m5"
   },
   {
    "t": "tools",
    "id": "tools-m6",
    "e": [
     "tool_call:m6"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m7"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m8"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 3000,
    "items": [
     "tools:tools-m2[tool_call:m2]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "user",
    "id": "m5"
   },
   {
    "t": "worked",
    "key": "1#1",
    "d": 2500,
    "items": [
     "tools:tools-m6[tool_call:m6]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m7"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m8"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   },
   {
    "verb": "Read",
    "object": "b.ts"
   }
  ]
 },
 "多回合多 turn_end 进行中尾回合": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "thinking:m2",
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "user",
    "id": "m6"
   },
   {
    "t": "tools",
    "id": "tools-m8",
    "e": [
     "thinking:m7",
     "tool_call:m8"
    ]
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 1000,
    "items": [
     "tools:tools-m3[thinking:m2|tool_call:m3]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "user",
    "id": "m6"
   },
   {
    "t": "tools",
    "id": "tools-m8",
    "e": [
     "thinking:m7",
     "tool_call:m8"
    ]
   }
  ],
  "activity": true,
  "labels": [
   {
    "verb": "Ran",
    "object": "execute 3"
   },
   {
    "verb": "Read",
    "object": "z.ts"
   }
  ]
 },
 "trailing text 保持可见": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m2"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 12000,
    "items": [
     "text:m2",
     "tools:tools-m3[tool_call:m3]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   }
  ]
 },
 "单个 text 不折叠": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 2000,
    "items": [
     "tools:tools-m2[tool_call:m2]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   }
  ]
 },
 "无 turn_end 进行中不折叠": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "thinking:m2",
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "thinking:m2",
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   }
  ],
  "activity": true,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   }
  ]
 },
 "组内含进行中工具不折叠": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2",
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2",
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   },
   {
    "verb": "Read",
    "object": "b.ts"
   }
  ]
 },
 "planDoc text": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "thinking",
    "id": "m2"
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 2000,
    "items": [
     "thinking:m2"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "activity": false,
  "labels": []
 },
 "中文内容 + system + error": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "system",
    "id": "m2"
   },
   {
    "t": "msg",
    "k": "error",
    "id": "m3"
   },
   {
    "t": "tools",
    "id": "tools-m5",
    "e": [
     "thinking:m4",
     "tool_call:m5"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m6"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m7"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "system",
    "id": "m2"
   },
   {
    "t": "msg",
    "k": "error",
    "id": "m3"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 3000,
    "items": [
     "tools:tools-m5[thinking:m4|tool_call:m5]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m6"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m7"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Ran",
    "object": "execute 5"
   }
  ]
 },
 "超长行与特殊字符": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 1000,
    "items": [
     "tools:tools-m2[tool_call:m2]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m3"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.ts"
   }
  ]
 },
 "空字符串 toolName 与缺失字段": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2",
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 1,
    "items": [
     "tools:tools-m2[tool_call:m2|tool_call:m3]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m4"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m5"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": " 2"
   },
   {
    "verb": "orphan"
   }
  ]
 },
 "嵌套中括号 markdown 围栏碎片": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "tool_call:m3",
     "tool_call:m5"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m6"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m7"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 1000,
    "items": [
     "tools:tools-m3[tool_call:m3|tool_call:m5]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m6"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m7"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "a.ts"
   },
   {
    "verb": "Read",
    "object": "b.ts"
   }
  ]
 },
 "toolLabel 动词表 grep": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Grepped",
    "object": "grep.ts"
   }
  ]
 },
 "toolLabel 动词表 glob": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Globbed",
    "object": "glob.ts"
   }
  ]
 },
 "toolLabel 动词表 read": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "read.ts"
   }
  ]
 },
 "toolLabel 动词表 ls": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Listed",
    "object": "ls.ts"
   }
  ]
 },
 "toolLabel 动词表 list_dir": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Listed",
    "object": "list_dir.ts"
   }
  ]
 },
 "toolLabel 动词表 web_search": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Searched web",
    "object": "web_search.ts"
   }
  ]
 },
 "toolLabel 动词表 search": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Searched",
    "object": "search /dir/sub/obj.ts"
   }
  ]
 },
 "toolLabel 动词表 fetch": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Fetched",
    "object": "fetch.ts"
   }
  ]
 },
 "toolLabel 动词表 todo": {
  "stream": [],
  "folded": [],
  "activity": false,
  "labels": [
   {
    "verb": "Planned",
    "object": "todo.ts"
   }
  ]
 },
 "toolLabel 动词表 plan": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Planned",
    "object": "plan.ts"
   }
  ]
 },
 "toolLabel 动词表 task": {
  "stream": [
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m1"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m1"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Delegated",
    "object": "task.ts"
   }
  ]
 },
 "toolLabel 动词表 agent": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Delegated",
    "object": "agent.ts"
   }
  ]
 },
 "toolLabel 动词表 lsp": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Inspected",
    "object": "lsp.ts"
   }
  ]
 },
 "toolLabel 动词表 debug": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Debugged",
    "object": "debug.ts"
   }
  ]
 },
 "toolLabel 动词表 browser": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Browsed",
    "object": "browser.ts"
   }
  ]
 },
 "toolLabel 动词表 eval": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Evaluated",
    "object": "eval.ts"
   }
  ]
 },
 "toolLabel 动词表 python": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Evaluated",
    "object": "python.ts"
   }
  ]
 },
 "toolLabel 动词表 notebook": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Evaluated",
    "object": "notebook.ts"
   }
  ]
 },
 "toolLabel 动词表 hub": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Coordinated",
    "object": "hub.ts"
   }
  ]
 },
 "toolLabel 动词表 ast_grep": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Grepped",
    "object": "ast_grep.ts"
   }
  ]
 },
 "toolLabel 动词表 inspect_image": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Inspected",
    "object": "inspect_image.ts"
   }
  ]
 },
 "toolLabel 动词表 vision": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Inspected",
    "object": "vision.ts"
   }
  ]
 },
 "toolLabel 动词表 generate_image": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Generated",
    "object": "generate_image.ts"
   }
  ]
 },
 "toolLabel 动词表 edit": {
  "stream": [
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m1"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m1"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Edited",
    "object": "edit.ts"
   }
  ]
 },
 "toolLabel 动词表 patch": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Edited",
    "object": "patch.ts"
   }
  ]
 },
 "toolLabel 动词表 write": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Wrote",
    "object": "write.ts"
   }
  ]
 },
 "toolLabel 动词表 unknown_tool": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "unknown_tool",
    "object": "obj.ts"
   }
  ]
 },
 "toolLabel 顶层 diff 形态（手机端）": {
  "stream": [
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m1"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m1"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Edited",
    "object": "a.ts"
   }
  ]
 },
 "toolLabel content.diff 形态（桌面端）": {
  "stream": [
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m1"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m1"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Edited",
    "object": "b.ts"
   }
  ]
 },
 "toolLabel 无 locations 用标题路径": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Edited",
    "object": "file.ts"
   }
  ]
 },
 "toolLabel kind 回退（read/search/fetch/edit/write/other）": {
  "stream": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   },
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m2"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "tool_call:m3",
     "tool_call:m4",
     "tool_call:m5",
     "tool_call:m6"
    ]
   }
  ],
  "folded": [
   {
    "t": "tools",
    "id": "tools-m1",
    "e": [
     "tool_call:m1"
    ]
   },
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m2"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "tool_call:m3",
     "tool_call:m4",
     "tool_call:m5",
     "tool_call:m6"
    ]
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Read",
    "object": "x.ts"
   },
   {
    "verb": "Edited",
    "object": "y.ts"
   },
   {
    "verb": "Wrote",
    "object": "z.ts"
   },
   {
    "verb": "Searched",
    "object": "搜索关键字"
   },
   {
    "verb": "Fetched",
    "object": "抓取 URL"
   },
   {
    "verb": "Plain 标题"
   }
  ]
 },
 "background Bash + read + turn_end": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m2"
   },
   {
    "t": "tools",
    "id": "tools-m3",
    "e": [
     "tool_call:m3"
    ]
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "msg",
    "k": "tool_call",
    "id": "m2"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 4000,
    "items": [
     "tools:tools-m3[tool_call:m3]"
    ]
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m4"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "Ran",
    "object": "execute 2"
   },
   {
    "verb": "Read",
    "object": "a.ts"
   }
  ]
 },
 "other/agent 混合入组": {
  "stream": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "tools",
    "id": "tools-m2",
    "e": [
     "tool_call:m2",
     "tool_call:m3",
     "tool_call:m4"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "folded": [
   {
    "t": "msg",
    "k": "user",
    "id": "m1"
   },
   {
    "t": "worked",
    "key": "1#0",
    "d": 5000,
    "items": [
     "tools:tools-m2[tool_call:m2|tool_call:m3|tool_call:m4]"
    ]
   },
   {
    "t": "msg",
    "k": "text",
    "id": "m5"
   },
   {
    "t": "msg",
    "k": "turn_end",
    "id": "m6"
   }
  ],
  "activity": false,
  "labels": [
   {
    "verb": "other 2"
   },
   {
    "verb": "Listed",
    "object": "1 agent · 0 peers"
   },
   {
    "verb": "Read",
    "object": "a.ts"
   }
  ]
 }
};

// ---------------------------------------------------------------- 录制语料（内联，不参与应用构建）

/**
 * turnFold 录制语料 —— 抽取共享真源前，用同一份语料分别驱动
 * 桌面私有实现与手机端移植实现，把输出序列钉成 golden。
 *
 * 语料为「双端共有字段子集」的普通对象：桌面 UnifiedMessage 与手机
 * RemoteMessage 都是其超集。仅 toolLabel 需要 diff 路径，故两种平台的
 * 形状各给一组用例（content.diff / 顶层 diff）。
 */

/** 语料消息：双端共有字段子集（宽类型，便于两端各自消费）。 */
interface CorpusMsg {
  kind: string;
  id: string;
  turnId: number;
  text?: string;
  streaming?: boolean;
  planDoc?: boolean;
  sessionLevel?: boolean;
  entries?: Array<{ content: string; status: string; priority?: string }>;
  requestId?: string;
  title?: string;
  question?: string;
  options?: unknown[];
  answeredOptionId?: string;
  toolCallId?: string;
  toolKind?: string;
  toolName?: string;
  status?: string;
  locations?: string[];
  createdAt?: number;
  durationMs?: number;
  stopReason?: string;
  engine?: string;
  modelId?: string;
  message?: string;
  content?: {
    text?: string;
    diff?: { path: string; oldText?: string; newText?: string };
    background?: boolean;
    bgFallbackSettled?: boolean;
    progress?: unknown;
    images?: string[];
  };
  diff?: { path: string; oldText?: string; newText?: string };
  planImplemented?: boolean;
}

interface CorpusCase {
  name: string;
  messages: CorpusMsg[];
}

let seq = 0;

/** 稳定 id 生成（批次内递增，跨批次重置）。 */
function resetCorpusSeq(): void {
  seq = 0;
}

const id = (): string => `m${++seq}`;

const base = () => ({ id: id(), createdAt: 1000 + seq });

const user = (turnId: number, text: string): CorpusMsg => ({ ...base(), kind: 'user', turnId, text });
const text = (turnId: number, t: string, streaming = false, planDoc = false): CorpusMsg => ({
  ...base(),
  kind: 'text',
  turnId,
  text: t,
  streaming,
  planDoc,
});
const thinking = (turnId: number, t: string, streaming = false, durationMs?: number): CorpusMsg => ({
  ...base(),
  kind: 'thinking',
  turnId,
  text: t,
  streaming,
  durationMs,
});
const tool = (
  turnId: number,
  toolKind: string,
  extra: Partial<CorpusMsg> = {},
): CorpusMsg => ({
  ...base(),
  kind: 'tool_call',
  turnId,
  title: `${toolKind} ${seq}`,
  toolKind,
  toolName: toolKind,
  status: 'completed',
  ...extra,
});
const turnEnd = (turnId: number, durationMs?: number): CorpusMsg => ({
  ...base(),
  kind: 'turn_end',
  turnId,
  stopReason: 'end_turn',
  durationMs,
  engine: 'codex',
  modelId: 'gpt-5-codex',
});
const plan = (
  turnId: number,
  entries: Array<{ content: string; status: string }>,
  sessionLevel = false,
): CorpusMsg => ({ ...base(), kind: 'plan', turnId, entries, sessionLevel });
const permission = (turnId: number, answered: boolean): CorpusMsg => ({
  ...base(),
  kind: 'permission',
  turnId,
  requestId: `req-${seq}`,
  title: 'allow?',
  options: [],
  ...(answered ? { answeredOptionId: 'allow' } : {}),
});
const askUser = (turnId: number, answered: boolean): CorpusMsg => ({
  ...base(),
  kind: 'ask_user',
  turnId,
  requestId: `req-${seq}`,
  question: 'which?',
  options: [],
  ...(answered ? { answeredOptionId: 'a' } : {}),
});
const system = (turnId: number, t: string): CorpusMsg => ({ ...base(), kind: 'system', turnId, text: t });
const error = (turnId: number, m: string): CorpusMsg => ({ ...base(), kind: 'error', turnId, message: m });

/** 规范化投影（录制器与永久测试共用同一把尺子）：保留折叠结构与顺序、
 *  分组 id、条目 kind:id 序列、worked key/durationMs、流尾活动位、
 *  toolLabel 输出；消息正文不投影（由结构化对拍与实际数据驱动断言覆盖）。
 *  组类型（旧版的分组类别字段）已删除：渲染端改用 summarizeActivity 派生。 */
interface TurnFoldGolden {
  stream: Array<Record<string, unknown>>;
  folded: Array<Record<string, unknown>>;
  activity: boolean;
  labels: Array<{ verb: string; object?: string }>;
}

function projectTurnFold(
  stream: ReadonlyArray<{ type: string; msg?: { kind: string; id: string }; id?: string; entries?: ReadonlyArray<{ kind: string; id: string }> }>,
  folded: ReadonlyArray<object>,
  activity: boolean,
  labels: Array<{ verb: string; object?: string }>,
): TurnFoldGolden {
  const entryKey = (e: { kind: string; id: string }): string => `${e.kind}:${e.id}`;
  const streamItem = (it: (typeof stream)[number]): Record<string, unknown> =>
    it.type === 'msg'
      ? { t: 'msg', k: it.msg!.kind, id: it.msg!.id }
      : { t: 'tools', id: it.id, e: (it.entries ?? []).map(entryKey) };
  return {
    stream: stream.map(streamItem),
    folded: folded.map((raw): Record<string, unknown> => {
      const it = raw as unknown as {
        type: string;
        msg?: { kind: string; id: string };
        id?: string;
        entries?: Array<{ kind: string; id: string }>;
        key?: string;
        durationMs?: number;
        items?: Array<{ type: string; msg?: { kind: string; id: string }; id?: string; entries?: Array<{ kind: string; id: string }> }>;
      };
      if (it.type === 'worked') {
        return {
          t: 'worked',
          key: it.key,
          d: it.durationMs ?? null,
          items: (it.items ?? []).map((c) => (c.type === 'msg' ? `${c.msg!.kind}:${c.msg!.id}` : `tools:${c.id}[${(c.entries ?? []).map(entryKey).join('|')}]`)),
        };
      }
      return streamItem(it as (typeof stream)[number]);
    }),
    activity,
    labels,
  };
}

/** 单子代理花名册（新语料用；结构同真实样本，只缩短字段内容）。 */
const ROSTER_ONE =
  'This session is s1 [aa11bb]\n\nSubagents (1):\n  id1  ·  role-a  ·  running  ·  started 1m ago';

const ENTRIES = [
  { content: 'step 1', status: 'completed' },
  { content: 'step 2', status: 'pending' },
];

/** ≥20 组边界语料（含双端共有与各自形态各一）。 */
function corpusCases(): CorpusCase[] {
  resetCorpusSeq();
  const cases: CorpusCase[] = [];
  const add = (name: string, messages: CorpusMsg[], reset = true): void => {
    if (reset) resetCorpusSeq();
    cases.push({ name, messages });
  };

  add('空数组', []);

  add('单条 user', [user(1, '你好')]);

  add('单条 thinking 流式', [user(1, '问题'), thinking(1, '推理中…', true)]);

  add('plan 空 entries', [user(1, 'q'), plan(1, [])]);

  add('plan sessionLevel', [user(1, 'q'), plan(1, ENTRIES, true)]);

  add('plan turnId=0', [user(1, 'q'), plan(0, ENTRIES)]);

  add('已定稿空 text', [user(1, 'q'), text(1, '   '), text(1, '结论')]);

  add('streaming 空 text 保留', [user(1, 'q'), text(1, '', true)]);

  add('已作答 permission', [user(1, 'q'), permission(1, true), text(1, 'ok')]);

  add('未作答 permission', [user(1, 'q'), permission(1, false)]);

  add('未作答 ask_user', [user(1, 'q'), askUser(1, false)]);

  add('todo 工具行跳过', [
    user(1, 'q'),
    tool(1, 'other', { toolName: 'todowrite', title: 'todowrite' }),
    tool(1, 'read', { locations: ['/a/b/c.ts'] }),
    turnEnd(1, 5000),
  ]);

  add('read+search+fetch 连续成组', [
    user(1, 'q'),
    tool(1, 'read', { toolName: 'read', locations: ['/p/a.ts'] }),
    tool(1, 'search', { toolName: 'grep', locations: ['/p/b.ts'] }),
    tool(1, 'fetch', { toolName: 'fetch', locations: ['/p/c.ts'] }),
    text(1, '完成'),
    turnEnd(1, 9000),
  ]);

  add('execute 成组', [
    user(1, 'q'),
    tool(1, 'execute', { toolName: 'bash' }),
    tool(1, 'execute', { toolName: 'bash' }),
    text(1, 'done'),
    turnEnd(1, 4000),
  ]);

  add('同类组不相邻', [
    user(1, 'q'),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    tool(1, 'execute', { toolName: 'bash' }),
    tool(1, 'read', { locations: ['/p/b.ts'] }),
    text(1, 'done'),
    turnEnd(1, 7000),
  ]);

  add('组前紧邻 thinking 回拉', [
    user(1, 'q'),
    thinking(1, '先看看'),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    text(1, '结论'),
    turnEnd(1, 3000),
  ]);

  add('组间 thinking 并入', [
    user(1, 'q'),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    thinking(1, '再看看'),
    tool(1, 'read', { locations: ['/p/b.ts'] }),
    text(1, '结论'),
    turnEnd(1, 8000),
  ]);

  add('line 工具入组', [
    user(1, 'q'),
    tool(1, 'edit', { toolName: 'edit', locations: ['/p/a.ts'] }),
    tool(1, 'other', { toolName: 'mcp__x__y' }),
    text(1, 'done'),
    turnEnd(1, 6000),
  ]);

  add('同 turnId 撞号跨代', [
    user(1, '第一轮'),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    text(1, '第一轮结论'),
    turnEnd(1, 3000),
    user(1, '第二轮'),
    tool(1, 'read', { locations: ['/p/b.ts'] }),
    text(1, '第二轮结论'),
    turnEnd(1, 2500),
  ]);

  add('多回合多 turn_end 进行中尾回合', [
    user(1, 'q1'),
    thinking(1, 't1'),
    tool(1, 'execute', { toolName: 'bash' }),
    text(1, 'r1'),
    turnEnd(1, 1000),
    user(2, 'q2'),
    thinking(2, 't2', true),
    tool(2, 'read', { locations: ['/p/z.ts'] }),
  ]);

  add('trailing text 保持可见', [
    user(1, 'q'),
    text(1, '中间陈述'),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    text(1, '最终结论'),
    turnEnd(1, 12000),
  ]);

  add('单个 text 不折叠', [
    user(1, 'q'),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    text(1, '唯一结论'),
    turnEnd(1, 2000),
  ]);

  add('无 turn_end 进行中不折叠', [
    user(1, 'q'),
    thinking(1, '还在想', true),
    tool(1, 'read', { locations: ['/p/a.ts'], status: 'in_progress' }),
    text(1, '半截'),
  ]);

  add('组内含进行中工具不折叠', [
    user(1, 'q'),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    tool(1, 'read', { locations: ['/p/b.ts'], status: 'in_progress' }),
    text(1, '中间过程陈述'),
    text(1, '结论'),
    turnEnd(1, 15000),
  ]);

  add('planDoc text', [
    user(1, 'q'),
    thinking(1, '规划'),
    text(1, '## 计划\n1. 做', false, true),
    turnEnd(1, 2000),
  ]);

  add('中文内容 + system + error', [
    user(1, '请修复中文乱码'),
    system(1, '系统提示：已重置'),
    error(1, '失败原因：超时'),
    thinking(1, '中文推理，含标点。'),
    tool(1, 'execute', { toolName: 'bash', locations: ['C:\\工作\\脚本.ps1'] }),
    text(1, '中文结论'),
    turnEnd(1, 3000),
  ]);

  add('超长行与特殊字符', [
    user(1, 'q'),
    tool(1, 'read', { locations: [`/p/${'x'.repeat(5000)}.ts`], title: `${'y'.repeat(1000)}` }),
    text(1, `${'z'.repeat(20000)}`),
    turnEnd(1, 1000),
  ]);

  add('空字符串 toolName 与缺失字段', [
    user(1, 'q'),
    tool(1, '', { toolName: '', locations: [] }),
    { kind: 'tool_call', id: id(), turnId: 1, title: 'orphan' } as CorpusMsg,
    { kind: 'text', id: id(), turnId: 1, text: 'tail' } as CorpusMsg,
    turnEnd(1, 1),
  ]);

  add('嵌套中括号 markdown 围栏碎片', [
    user(1, 'q'),
    text(1, '```'),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    text(1, '~~~'),
    tool(1, 'read', { locations: ['/p/b.ts'] }),
    text(1, '[link [nested]]'),
    turnEnd(1, 1000),
  ]);

  // toolLabel 专属：两端各自 diff 形态 + 动词表全档
  const labelCases = [
    'grep', 'glob', 'read', 'ls', 'list_dir', 'web_search', 'search', 'fetch', 'todo', 'plan',
    'task', 'agent', 'lsp', 'debug', 'browser', 'eval', 'python', 'notebook', 'hub', 'ast_grep',
    'inspect_image', 'vision', 'generate_image', 'edit', 'patch', 'write', 'unknown_tool',
  ];
  for (const name of labelCases) {
    add(`toolLabel 动词表 ${name}`, [
      tool(1, name, { locations: [`/dir/sub/${name}.ts`], title: `${name} /dir/sub/obj.ts` }),
    ]);
  }

  add('toolLabel 顶层 diff 形态（手机端）', [
    tool(1, 'edit', { diff: { path: '/p/a.ts' }, title: 'edit /p/a.ts' }),
  ]);
  add('toolLabel content.diff 形态（桌面端）', [
    tool(1, 'edit', { content: { diff: { path: '/p/b.ts' } }, title: 'edit /p/b.ts' }),
  ]);
  add('toolLabel 无 locations 用标题路径', [
    tool(1, 'unknown_raw', { title: 'Edited /very/long/path/file.ts' }),
  ]);
  add('toolLabel kind 回退（read/search/fetch/edit/write/other）', [
    tool(1, 'other', { toolKind: 'read', title: 'Read /p/x.ts' }),
    tool(1, 'other', { toolKind: 'edit', title: 'Edit /p/y.ts' }),
    tool(1, 'other', { toolKind: 'write', title: 'Write /p/z.ts' }),
    tool(1, 'other', { toolKind: 'search', title: '搜索关键字' }),
    tool(1, 'other', { toolKind: 'fetch', title: '抓取 URL' }),
    tool(1, 'other', { toolKind: 'other', title: 'Plain 标题' }),
  ]);

  // 后台跨回合 Bash 不得入组：组内一旦含进行中条目，foldFinishedTurns 会让整组
  // 永不折叠（活动窗只留最后 3 行、整回合进不了 Worked for）。本条 golden 钉住
  // 「background 独立成行 + 同回合 read 组照常折叠」；删掉 isBackgroundTool 判定 → 红。
  add('background Bash + read + turn_end', [
    user(1, 'q'),
    tool(1, 'execute', { toolName: 'bash', status: 'in_progress', content: { background: true } }),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    turnEnd(1, 4000),
  ]);

  // other/agent 混合入组：ListAgents（line）与 MCP、read 属于同一段连续活动，
  // 不再各自单独成行。把 ListAgents 改回卡片 early-return / 让 other 不入组 → 红。
  add('other/agent 混合入组', [
    user(1, 'q'),
    tool(1, 'other', { toolName: 'mcp__x__y' }),
    tool(1, 'other', { toolName: 'ListAgents', content: { text: ROSTER_ONE } }),
    tool(1, 'read', { locations: ['/p/a.ts'] }),
    text(1, 'done'),
    turnEnd(1, 5000),
  ]);

  return cases;
}





describe('turnFold 共享真源（录制 golden 对拍）', () => {
  const cases = corpusCases();

  it('语料规模 ≥ 20 组边界', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
    expect(cases.length).toBe(62);
  });

  for (const c of cases) {
    it(`逐项等价：${c.name}`, () => {
      // 语料是「双端共有字段子集」的宽类型（故意不绑任一平台消息类型）。
      const msgs = c.messages as never;
      const stream = buildStream(msgs);
      const got = projectTurnFold(
        stream,
        foldFinishedTurns(stream, msgs),
        hasVisibleActivity(msgs),
        c.messages.filter((m) => m.kind === 'tool_call').map((m) => toolLabel(m as never)),
      );
      expect(got).toEqual(GOLDEN[c.name]);
    });
  }

  it('流尾活动位与折叠规则勾选（防 golden 全 false 假绿）', () => {
    const byName = new Map(cases.map((c) => [c.name, c.messages]));
    const activity = (name: string): boolean => hasVisibleActivity(byName.get(name)!);
    expect(activity('未作答 permission')).toBe(true);
    expect(activity('未作答 ask_user')).toBe(true);
    expect(activity('无 turn_end 进行中不折叠')).toBe(true);
    expect(activity('单条 user')).toBe(false);
    expect(activity('已作答 permission')).toBe(false);
    // 已封闭回合的流式思考不算可见活动（turn_end 之后不得再报进行态）。
    expect(
      hasVisibleActivity([
        { kind: 'thinking', id: 'h', turnId: 1, text: 'x', streaming: true, createdAt: 1 },
        { kind: 'turn_end', id: 'e', turnId: 1, stopReason: 'end_turn', createdAt: 2 },
      ]),
    ).toBe(false);
  });

  it('兜底工具卡不算可见活动，已封闭回合可正常折入 Worked for', () => {
    resetCorpusSeq();
    const fallback = tool(1, 'execute', { status: 'in_progress', content: { bgFallbackSettled: true } });
    expect(hasVisibleActivity([fallback])).toBe(false);
    const msgs = [user(1, '任务'), fallback, turnEnd(1)];
    const folded = foldFinishedTurns(buildStream(msgs), msgs);
    expect(folded.some((item) => item.type === 'worked')).toBe(true);
  });

  it('foldFinishedTurns 不破坏进行中回合（无 turn_end → 原样返回）', () => {
    const msgs = cases.find((c) => c.name === '无 turn_end 进行中不折叠')!.messages;
    const stream = buildStream(msgs);
    expect(foldFinishedTurns(stream, msgs)).toEqual(stream);
  });

  it('同回合 steer 用户气泡切开 Worked for，后续工具不回吸到气泡上方', () => {
    resetCorpusSeq();
    const before = tool(1, 'read');
    const after = tool(1, 'shell');
    const steer = user(1, '引导');
    const msgs = [user(1, '任务'), before, steer, after, text(1, '完成'), turnEnd(1)];
    const folded = foldFinishedTurns(buildStream(msgs), msgs);
    const worked = folded.filter((it) => it.type === 'worked');
    const idsOf = (items: typeof worked[number]['items']): string[] => items.flatMap((item) => {
      if (item.type === 'tools') return item.entries.map((entry) => (entry as CorpusMsg).id);
      return item.type === 'msg' ? [item.msg.id] : [];
    });
    expect(worked).toHaveLength(2);
    expect(new Set(worked.map((it) => it.key)).size).toBe(2);
    expect(idsOf(worked[0]!.items)).toContain(before.id);
    expect(idsOf(worked[0]!.items)).not.toContain(after.id);
    expect(idsOf(worked[1]!.items)).toContain(after.id);
    expect(folded.findIndex((it) => it.type === 'msg' && it.msg.id === steer.id)).toBeLessThan(
      folded.findIndex((it) => it.type === 'worked' && it.key === worked[1]!.key),
    );
  });

  it('首条用户气泡前已有工具时也切段，不依赖前一条 user 消息', () => {
    resetCorpusSeq();
    const before = tool(1, 'read');
    const steer = user(1, '引导');
    const after = tool(1, 'shell');
    const msgs = [before, steer, after, text(1, '完成'), turnEnd(1)];
    const folded = foldFinishedTurns(buildStream(msgs), msgs);
    const worked = folded.filter((it) => it.type === 'worked');

    expect(worked).toHaveLength(2);
    expect(JSON.stringify(worked[0]!.items)).toContain(before.id);
    expect(JSON.stringify(worked[0]!.items)).not.toContain(after.id);
    expect(JSON.stringify(worked[1]!.items)).toContain(after.id);
    expect(folded.findIndex((it) => it.type === 'msg' && it.msg.id === steer.id)).toBeLessThan(
      folded.findIndex((it) => it.type === 'worked' && it.key === worked[1]!.key),
    );
  });

  // ── 流尾「是否还有未收尾回合」与 Working… 准入判据（2026-10-13 真机报障：
  //    中止回答后「已停止」统计行下方透出半截 Working…，会话状态投影晚于消息流
  //    落地时旧门控只看 status 就会渲染虚假进行态）。契约 8 的互斥子句在此钉死。
  //    可失败性自检（契约 203）：把 shouldShowWorkingTail 里的 hasInFlightTurn
  //    改回恒 true，下面「已停止收尾」两例当场变红；把 hasInFlightTurn 的
  //    turn_end 分支删掉，同样变红（不会永远返回「通过」）。
  describe('流尾在途回合判据（hasInFlightTurn / shouldShowWorkingTail）', () => {
    const user = (turnId: number, id = `u${turnId}`) => ({ kind: 'user', id, turnId, text: 'q', createdAt: 1 });
    const doneTool = (turnId: number, id = `t${turnId}`) => ({
      kind: 'tool_call',
      id,
      turnId,
      toolName: 'read',
      toolKind: 'read',
      status: 'completed',
      title: 'read /p/a.ts',
      createdAt: 2,
    });
    const turnEnd = (turnId: number, stopReason: string, id = `e${turnId}`) => ({
      kind: 'turn_end',
      id,
      turnId,
      stopReason,
      createdAt: 3,
    });

    it('未收尾回合（尾部只有已完成的工具卡/思考）算在途 → 允许 Working…', () => {
      const msgs = [user(1), doneTool(1)];
      expect(hasInFlightTurn(msgs)).toBe(true);
      // 无可见进行态 + 回合在途 = 静默空窗 → 指示器该出现
      expect(shouldShowWorkingTail(msgs)).toBe(true);
    });

    it('回合被 turn_end 收尾（含用户停止）算收口 → 不得再挂 Working…', () => {
      // 报障现场：用户停止 → turn_end(cancelled) 已落消息流，统计行显示「已停止」。
      const stopped = [user(1), doneTool(1), turnEnd(1, 'cancelled')];
      expect(hasInFlightTurn(stopped)).toBe(false);
      expect(hasVisibleActivity(stopped)).toBe(false);
      expect(shouldShowWorkingTail(stopped)).toBe(false);

      // 正常收尾同规（status 投影迟到/丢帧时同样不得造虚假进行态）
      const completed = [user(1), doneTool(1), turnEnd(1, 'end_turn')];
      expect(hasInFlightTurn(completed)).toBe(false);
      expect(shouldShowWorkingTail(completed)).toBe(false);
    });

    it('收尾后起新回合（user 气泡或新活动在尾）→ 重新算在途', () => {
      const nextTurn = [user(1), turnEnd(1, 'cancelled'), user(2)];
      expect(hasInFlightTurn(nextTurn)).toBe(true);
      expect(shouldShowWorkingTail(nextTurn)).toBe(true);
    });

    it('turn_end 后的会话公告不构成新回合；进行中原有回合不受公告影响', () => {
      const notice = { kind: 'system', id: 'notice', turnId: -1, text: '后台任务已完成', createdAt: 4 };
      const stoppedWithNotice = [user(1), doneTool(1), turnEnd(1, 'cancelled'), notice];
      expect(hasInFlightTurn(stoppedWithNotice)).toBe(false);
      expect(shouldShowWorkingTail(stoppedWithNotice)).toBe(false);

      const runningWithNotice = [user(1), doneTool(1), notice];
      expect(hasInFlightTurn(runningWithNotice)).toBe(true);
      expect(shouldShowWorkingTail(runningWithNotice)).toBe(true);
      expect(hasInFlightTurn([...stoppedWithNotice, user(2)])).toBe(true);
    });

    it('流内已有可见进行态时一律静默（不与思考/工具/正文的进行态标签重复）', () => {
      const streaming = [
        user(1),
        { kind: 'text', id: 'x1', turnId: 1, text: '写', streaming: true, createdAt: 2 },
      ];
      expect(hasInFlightTurn(streaming)).toBe(true);
      expect(shouldShowWorkingTail(streaming)).toBe(false);
    });

    it('空流不判定在途（hasInFlightTurn=false）但准入为真（由调用方门控决定）', () => {
      expect(hasInFlightTurn([])).toBe(false);
      // 桌面新建会话首投：消息流还没落任何条目，指示器必须能出（否则像死机）。
      expect(shouldShowWorkingTail([])).toBe(true);
    });

    it('只有 turn_end 的异常流同样按「已收口」处理', () => {
      expect(hasInFlightTurn([turnEnd(1, 'end_turn')])).toBe(false);
      expect(shouldShowWorkingTail([turnEnd(1, 'end_turn')])).toBe(false);
    });

    it('未绑号历史 user(turnId=0) 在已封口新回合之前不污染在途判据，落在流尾仍算在途', () => {
      const trailingUnbound = [user(1), doneTool(1), turnEnd(1, 'end_turn'), user(0, 'steer-tail')];
      expect(hasInFlightTurn(trailingUnbound)).toBe(true);

      const closedAfterUnbound = [
        user(1),
        doneTool(1),
        turnEnd(1, 'end_turn'),
        user(0, 'steer-mid'),
        user(2),
        doneTool(2),
        turnEnd(2, 'end_turn'),
      ];
      expect(hasInFlightTurn(closedAfterUnbound)).toBe(false);
      expect(shouldShowWorkingTail(closedAfterUnbound)).toBe(false);
    });

    it('透明 plan 快照（turnId<=0 / sessionLevel / 空 entries）前后置都不造虚假 Working…；无 turn_end 仍在途', () => {
      // 可失败性自检（契约 203）：删掉 hasInFlightTurn 的 isTransparentPlanMsg 分支，
      // 下列含前置或迟到 plan(turnId: 0) 的已收尾断言会当场变红（hasInFlightTurn 误报 true）。
      const planEntries = [{ content: 'step 1', status: 'completed' }];
      const planMsg = (
        turnId: number,
        over: { id?: string; sessionLevel?: boolean; entries?: typeof planEntries } = {},
      ) => ({
        kind: 'plan' as const,
        id: over.id ?? `p-${turnId}`,
        turnId,
        entries: over.entries ?? planEntries,
        ...(over.sessionLevel !== undefined ? { sessionLevel: over.sessionLevel } : {}),
        createdAt: 4,
      });

      expect(isTransparentPlanMsg(planMsg(0))).toBe(true);
      expect(isTransparentPlanMsg(planMsg(-1))).toBe(true);
      expect(isTransparentPlanMsg(planMsg(1, { sessionLevel: true }))).toBe(true);
      expect(isTransparentPlanMsg(planMsg(1, { entries: [] }))).toBe(true);
      expect(isTransparentPlanMsg(planMsg(1))).toBe(false);
      expect(isTransparentPlanMsg({ kind: 'text', id: 'pd', turnId: 1, text: '## 计划', planDoc: true })).toBe(false);

      // 前置 plan(turnId: 0)：与已封口回合 turn_end(1) 编号不同，不得反推流尾仍在跑。
      const leadingZeroPlan = [planMsg(0), user(1), doneTool(1), turnEnd(1, 'end_turn')];
      expect(hasInFlightTurn(leadingZeroPlan)).toBe(false);
      expect(shouldShowWorkingTail(leadingZeroPlan)).toBe(false);
      expect(shouldShowWorkingTail(leadingZeroPlan, { turnActive: true })).toBe(false);

      // 迟到透明 plan 落在 turn_end(1) 之后：同样不得污染已收尾态。
      const lateZeroPlan = [user(1), doneTool(1), turnEnd(1, 'end_turn'), planMsg(0)];
      expect(hasInFlightTurn(lateZeroPlan)).toBe(false);
      expect(shouldShowWorkingTail(lateZeroPlan)).toBe(false);
      expect(shouldShowWorkingTail(lateZeroPlan, { turnActive: true })).toBe(false);

      // sessionLevel / 空 entries 变体同规。
      const lateSessionPlan = [user(1), doneTool(1), turnEnd(1, 'end_turn'), planMsg(2, { sessionLevel: true })];
      expect(hasInFlightTurn(lateSessionPlan)).toBe(false);
      expect(shouldShowWorkingTail(lateSessionPlan)).toBe(false);
      const leadingEmptyPlan = [planMsg(9, { entries: [] }), user(1), doneTool(1), turnEnd(1, 'end_turn')];
      expect(hasInFlightTurn(leadingEmptyPlan)).toBe(false);
      expect(shouldShowWorkingTail(leadingEmptyPlan)).toBe(false);

      // 去掉 turn_end 后同一消息流真实在途：hasInFlightTurn 必须保持 true。
      const inFlightWithLeadingPlan = [planMsg(0), user(1), doneTool(1)];
      expect(hasInFlightTurn(inFlightWithLeadingPlan)).toBe(true);
      expect(shouldShowWorkingTail(inFlightWithLeadingPlan)).toBe(true);
      const inFlightWithTrailingPlan = [user(1), doneTool(1), planMsg(0)];
      expect(hasInFlightTurn(inFlightWithTrailingPlan)).toBe(true);
      expect(shouldShowWorkingTail(inFlightWithTrailingPlan)).toBe(true);
      expect(hasTailOpenActivityGroup(inFlightWithTrailingPlan)).toBe(true);

      // 正常 turnId > 0 的非空 plan 与 planDoc 行为保持不变。
      const normalClosedPlan = [user(1), planMsg(1), turnEnd(1, 'end_turn')];
      expect(hasInFlightTurn(normalClosedPlan)).toBe(false);
      expect(shouldShowWorkingTail(normalClosedPlan)).toBe(false);
      expect(buildStream(normalClosedPlan).some((it) => it.type === 'msg' && it.msg.kind === 'plan')).toBe(true);

      const normalOpenPlanAfterEnd = [user(1), turnEnd(1, 'end_turn'), planMsg(2)];
      expect(hasInFlightTurn(normalOpenPlanAfterEnd)).toBe(true);
      expect(shouldShowWorkingTail(normalOpenPlanAfterEnd)).toBe(true);
      expect(hasTailOpenActivityGroup([user(1), doneTool(1), planMsg(1)])).toBe(false);

      const planDocOpen: StreamMsg[] = [user(1), { kind: 'text', id: 'pd1', turnId: 1, text: '## 计划', planDoc: true, createdAt: 2 }];
      expect(hasInFlightTurn(planDocOpen)).toBe(true);
      expect(shouldShowWorkingTail(planDocOpen)).toBe(true);
      expect(buildStream(planDocOpen).some((it) => it.type === 'msg' && it.msg.planDoc === true)).toBe(true);

      const planDocClosed = [...planDocOpen, turnEnd(1, 'end_turn')];
      expect(hasInFlightTurn(planDocClosed)).toBe(false);
      expect(shouldShowWorkingTail(planDocClosed)).toBe(false);
      expect(
        hasInFlightTurn([
          user(1),
          turnEnd(1, 'end_turn'),
          { kind: 'text', id: 'pd2', turnId: 2, text: '## 下轮计划', planDoc: true, createdAt: 4 },
        ]),
      ).toBe(true);
    });

    it('已收口 compact 卡（无独立 turn_end）不拖累后续已封口回合误判在途；仍在跑的 compact 仍算在途', () => {
      const compactCard = (turnId: number, status: 'completed' | 'failed' | 'in_progress') => ({
        kind: 'tool_call' as const,
        id: `cmp-${turnId}`,
        turnId,
        toolName: 'compact',
        toolKind: 'compact',
        status,
        title: 'Compressed context',
        createdAt: 4,
      });

      expect(
        hasInFlightTurn([user(1), doneTool(1), turnEnd(1, 'end_turn'), compactCard(2, 'completed'), user(3), turnEnd(3, 'end_turn')]),
      ).toBe(false);
      expect(
        hasInFlightTurn([user(1), doneTool(1), turnEnd(1, 'end_turn'), compactCard(1, 'failed'), user(2), turnEnd(2, 'end_turn')]),
      ).toBe(false);
      expect(hasInFlightTurn([user(1), doneTool(1), turnEnd(1, 'end_turn'), compactCard(2, 'completed')])).toBe(false);
      expect(hasInFlightTurn([user(1), doneTool(1), turnEnd(1, 'end_turn'), compactCard(2, 'in_progress')])).toBe(true);
    });

    it('已作答的外部审批卡（turnId: 0）不拖累已封口回合误判仍在途；未答审批仍算在途', () => {
      // 可失败性自检（契约 203）：删掉 hasInFlightTurn 的已答 permission 跳过分支，
      // 下列含 permission(turnId: 0, answeredOptionId) 的已收尾断言会当场变红（hasInFlightTurn 误报 true）。
      const extPerm = (answeredOptionId?: string) => ({
        kind: 'permission' as const,
        id: 'perm-ext-1',
        turnId: 0,
        requestId: 'computer:req-1',
        title: '[Desktop] Click',
        ...(answeredOptionId !== undefined ? { answeredOptionId } : {}),
        createdAt: 2,
      });

      const closedAfterApproval = [user(1), doneTool(1), extPerm('allow'), turnEnd(1, 'end_turn')];
      expect(hasInFlightTurn(closedAfterApproval)).toBe(false);
      expect(shouldShowWorkingTail(closedAfterApproval)).toBe(false);

      const resolvedAfterTurnEnd = [user(1), doneTool(1), turnEnd(1, 'end_turn'), extPerm('allow')];
      expect(hasInFlightTurn(resolvedAfterTurnEnd)).toBe(false);
      expect(shouldShowWorkingTail(resolvedAfterTurnEnd)).toBe(false);

      // 同一回合未封口时（无论审批已答或未答）仍判定为在途。
      expect(hasInFlightTurn([user(1), doneTool(1), extPerm('allow')])).toBe(true);
      expect(hasInFlightTurn([user(1), doneTool(1), extPerm(undefined)])).toBe(true);
      expect(shouldShowWorkingTail([user(1), doneTool(1), extPerm(undefined)])).toBe(false);
    });
  });

  // ── 活动组流尾驻留（holdOpen）：工具间隙保持展开、永久后继单次封口。
  //    可失败性自检（契约 203）：删掉 hasTailOpenActivityGroup 的 permission /
  //    空白 text 透明分支，或让 applyTailHold 忽略 turnActive，下列用例会转红。
  describe('流尾活动组驻留与封口（hasTailOpenActivityGroup / holdOpen）', () => {
    const user = (turnId: number, id = `u${turnId}`) => ({ kind: 'user', id, turnId, text: 'q', createdAt: 1 });
    const tool = (turnId: number, id: string, over: Record<string, unknown> = {}) => ({
      kind: 'tool_call',
      id,
      turnId,
      toolName: 'read',
      toolKind: 'read',
      status: 'completed',
      title: 'read /p/a.ts',
      createdAt: 2,
      ...over,
    });
    const turnEnd = (turnId: number, stopReason = 'end_turn') => ({ kind: 'turn_end', id: `e${turnId}`, turnId, stopReason, createdAt: 9 });
    const holdOf = (items: Array<{ type: string; holdOpen?: boolean }>): Array<boolean | undefined> =>
      items.filter((it) => it.type === 'tools').map((it) => it.holdOpen);

    it('连续工具之间的等待空隙：流尾仍是活动组 → 驻留，不生成第二份 Working…', () => {
      const gap = [user(1), tool(1, 't1'), tool(1, 't2')];
      expect(hasTailOpenActivityGroup(gap)).toBe(true);
      expect(shouldShowWorkingTail(gap, { turnActive: true })).toBe(false);
      // 没有真实在途宿主时保持旧准入（历史静态会话不会假驻留）。
      expect(shouldShowWorkingTail(gap)).toBe(true);
      expect(shouldShowWorkingTail(gap, { turnActive: false })).toBe(true);

      const items = foldFinishedTurns(buildStream(gap), gap, { turnActive: true });
      expect(holdOf(items)).toEqual([true]);
      // 未传 turnActive（存量调用）输出不变：不写 holdOpen。
      expect(holdOf(foldFinishedTurns(buildStream(gap), gap))).toEqual([undefined]);
    });

    it('空白流式正文是透明项：不封口、不产生双活动组', () => {
      const msgs = [
        user(1),
        tool(1, 't1'),
        { kind: 'text', id: 'blank', turnId: 1, text: '   ', streaming: true, createdAt: 3 },
        tool(1, 't2'),
      ];
      expect(hasTailOpenActivityGroup(msgs)).toBe(true);
      expect(buildStream(msgs).filter((it) => it.type === 'tools')).toHaveLength(1);
    });

    it('未答 permission 透明；批准后整行消失仍并回原组（不先折再展）', () => {
      const pending = [
        user(1),
        tool(1, 't1'),
        { kind: 'permission', id: 'perm', turnId: 1, requestId: 'r1', title: '允许？', options: [], createdAt: 3 },
      ];
      expect(hasTailOpenActivityGroup(pending)).toBe(true);
      const approvedThenNext = [user(1), tool(1, 't1'), tool(1, 't2')];
      expect(hasTailOpenActivityGroup(approvedThenNext)).toBe(true);
      expect(holdOf(foldFinishedTurns(buildStream(approvedThenNext), approvedThenNext, { turnActive: true }))).toEqual([true]);
    });

    it('ask_user / 正文首字 / planDoc / 独立产物卡 / system 到达即封口', () => {
      const base = [user(1), tool(1, 't1')];
      expect(hasTailOpenActivityGroup(base)).toBe(true);
      expect(
        hasTailOpenActivityGroup([...base, { kind: 'ask_user', id: 'q', turnId: 1, requestId: 'q1', title: '?', options: [], createdAt: 3 }]),
      ).toBe(false);
      expect(hasTailOpenActivityGroup([...base, { kind: 'text', id: 'tx', turnId: 1, text: '答', streaming: true, createdAt: 3 }])).toBe(false);
      expect(hasTailOpenActivityGroup([...base, { kind: 'text', id: 'pd', turnId: 1, text: '计划', planDoc: true, createdAt: 3 }])).toBe(false);
      expect(hasTailOpenActivityGroup([...base, tool(1, 'edit', { toolName: 'edit', toolKind: 'edit', title: 'edit /p/a.ts' })])).toBe(false);
      expect(hasTailOpenActivityGroup([...base, tool(1, 'task', { toolName: 'task', toolKind: 'task' })])).toBe(false);
      expect(hasTailOpenActivityGroup([...base, tool(1, 'wf', { toolName: 'workflow', toolKind: 'workflow' })])).toBe(false);
      expect(hasTailOpenActivityGroup([...base, tool(1, 'cmp', { toolName: 'compact', toolKind: 'compact' })])).toBe(false);
      expect(hasTailOpenActivityGroup([...base, tool(1, 'skill', { toolName: 'Skill', toolKind: 'skill_proposal' })])).toBe(false);
      expect(hasTailOpenActivityGroup([...base, { kind: 'system', id: 's', turnId: -1, text: '公告', createdAt: 3 }])).toBe(false);
      // 已封口后新工具只形成新组：旧组不再写 holdOpen，新组才驻留。
      const afterText = [...base, { kind: 'text', id: 'tx', turnId: 1, text: '答', createdAt: 3 }, tool(1, 't2')];
      expect(hasTailOpenActivityGroup(afterText)).toBe(true);
      expect(holdOf(foldFinishedTurns(buildStream(afterText), afterText, { turnActive: true }))).toEqual([undefined, true]);
    });

    it('turn_end 封口：不驻留、不重复收拢；已封口组不再带 holdOpen', () => {
      const msgs = [user(1), tool(1, 't1'), turnEnd(1)];
      expect(hasTailOpenActivityGroup(msgs)).toBe(false);
      expect(shouldShowWorkingTail(msgs, { turnActive: true })).toBe(false);
      const items = foldFinishedTurns(buildStream(msgs), msgs, { turnActive: true });
      expect(items.some((it) => it.type === 'tools')).toBe(false);
      expect(items.some((it) => it.type === 'worked')).toBe(true);

      // 用户停止：保留现场（不折叠），但同样不得驻留。
      const stopped = [user(1), tool(1, 't1'), turnEnd(1, 'cancelled')];
      expect(hasTailOpenActivityGroup(stopped)).toBe(false);
      expect(foldFinishedTurns(buildStream(stopped), stopped, { turnActive: true }).some((it) => it.type === 'worked')).toBe(false);
    });

    it('独立完成态卡片在流尾：不命中驻留，Working… 正常补位', () => {
      const msgs = [user(1), tool(1, 'edit', { toolName: 'edit', toolKind: 'edit', title: 'edit /p/a.ts' })];
      expect(hasTailOpenActivityGroup(msgs)).toBe(false);
      expect(shouldShowWorkingTail(msgs, { turnActive: true })).toBe(true);
      expect(holdOf(foldFinishedTurns(buildStream(msgs), msgs, { turnActive: true }))).toEqual([]);
    });

    it('空流 / 只有透明项 / 历史缺 turn_end 但宿主非在途：不得产生假驻留', () => {
      expect(hasTailOpenActivityGroup([])).toBe(false);
      expect(hasTailOpenActivityGroup([user(1)])).toBe(false);
      expect(hasTailOpenActivityGroup([user(1), tool(1, 't1')])).toBe(true);
      // 历史缺 turn_end：消息流判据为真，但宿主 turnActive=false 时投影不得标记。
      expect(holdOf(foldFinishedTurns(buildStream([user(1), tool(1, 't1')]), [user(1), tool(1, 't1')], { turnActive: false }))).toEqual([undefined]);
    });
  });

  it('★ 带 detail 的普通系统公告（合流回源/目录切换）不阻断多阶段任务链折叠；⇄ 切换分割线仍作链边界', () => {
    const mergeNoteWithDetail = {
      kind: 'system',
      id: 'sys-merge',
      turnId: -1,
      text: '✅ 隔离区改动已合并回源仓库（cs/1102 → 39df1d38），隔离检出与任务分支已清理。',
      detail: '工作目录已切回源仓库，Oh My Pi 会话已在新目录原生接续。',
      createdAt: 3.5,
    };
    const chainWithMergeNote = [
      user(1, '请修复'),
      tool(1, 'bash'),
      { ...turnEnd(1, 500), backgroundPending: true },
      mergeNoteWithDetail,
      tool(2, 'bash'),
      text(2, '最终结论'),
      turnEnd(2, 600),
    ];
    const folded = foldFinishedTurns(buildStream(chainWithMergeNote), chainWithMergeNote);
    expect(folded.filter((it) => it.type === 'worked')).toHaveLength(1);

    const switchDividerWithDetail = {
      ...mergeNoteWithDetail,
      id: 'sys-switch',
      text: '⇄ 已切换引擎 Codex → Oh My Pi · 原生交接',
    };
    const chainWithSwitch = [
      user(1, '请修复'),
      tool(1, 'bash'),
      { ...turnEnd(1, 500), backgroundPending: true },
      switchDividerWithDetail,
      tool(2, 'bash'),
      text(2, '最终结论'),
      turnEnd(2, 600),
    ];
    const foldedSwitch = foldFinishedTurns(buildStream(chainWithSwitch), chainWithSwitch);
    // 切引擎分割线带 detail 仍作为链边界拦截跨引擎折叠
    expect(foldedSwitch.some((it) => it.type === 'msg' && it.msg.id === 'sys-switch')).toBe(true);
  });

  it('同 turnId 撞号跨代按代折叠（key 带代号）', () => {
    const msgs = cases.find((c) => c.name === '同 turnId 撞号跨代')!.messages;
    const folded = foldFinishedTurns(buildStream(msgs), msgs);
    const worked = folded.filter((it) => it.type === 'worked').map((it) => (it as { key: string }).key);
    expect(worked).toEqual(['1#0', '1#1']);
  });

  it('大序列（10650 条 / 150 回合）走热路径且结果稳定', () => {
    const big: Array<Record<string, unknown>> = [];
    // 每回合：thinking → read/search 工具组 → 中间陈述 text → 结论 text → turn_end
    for (let turn = 0; turn < 150; turn++) {
      const t = turn + 1;
      let n = turn * 38;
      big.push({ kind: 'thinking', id: `h${t}`, turnId: t, text: `think ${t}`, streaming: false, createdAt: 1000 + n++ });
      for (let k = 0; k < 35; k++) {
        big.push({ kind: 'tool_call', id: `k${n}`, turnId: t, title: `read ${n}`, toolKind: k % 2 ? 'search' : 'read', toolName: 'read', status: 'completed', createdAt: 1000 + n++ });
      }
      for (let k = 0; k < 32; k++) {
        big.push({ kind: 'text', id: `w${n}`, turnId: t, text: `mid ${t}-${k}`, streaming: false, createdAt: 1000 + n++ });
      }
      big.push({ kind: 'text', id: `f${t}`, turnId: t, text: `final ${t}`, streaming: false, createdAt: 1000 + n++ });
      for (let k = 0; k < 32; k++) {
        big.push({ kind: 'text', id: `w${n}`, turnId: t, text: `mid ${t}-${k}`, streaming: false, createdAt: 1000 + n++ });
      }
      big.push({ kind: 'turn_end', id: `e${t}`, turnId: t, stopReason: 'end_turn', durationMs: 5, createdAt: 99999 });
    }
    const t0 = Date.now();
    const stream = buildStream(big as never);
    const folded = foldFinishedTurns(stream, big as never);
    const elapsed = Date.now() - t0;
    expect(stream.length).toBe(10050); // 150 回合 × 71 条 − 600 条空 text 段（被 buildStream 跳过）
    expect(folded.filter((it) => it.type === 'worked').length).toBe(150);
    expect(elapsed).toBeLessThan(2000); // 宽松上限，防 flaky；实测 ~10ms
  });
});

  it('上下文压缩卡片（toolKind: compact 或 title 匹配）不折入 Worked for', () => {
    const msgs: Array<Record<string, unknown>> = [
      { kind: 'user', id: 'u1', turnId: 1, text: '/compact', createdAt: 1000 },
      {
        kind: 'tool_call',
        id: 'c1',
        turnId: 1,
        toolCallId: 'comp-1',
        title: '已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k',
        toolKind: 'compact',
        status: 'completed',
        createdAt: 1001,
      },
      { kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'background', durationMs: 100, createdAt: 1100 },
    ];
    const stream = buildStream(msgs as never);
    const folded = foldFinishedTurns(stream, msgs as never);
    // 压缩卡片保持独立的 msg 项，不包装进 worked
    expect(folded.some((it) => it.type === 'worked')).toBe(false);
    const compItem = folded.find((it) => it.type === 'msg' && it.msg.id === 'c1');
    expect(compItem).toBeDefined();
  });

/**
 * 用户主动停止的回合不折叠（保留现场）—— 2026-10-03 用户报障：手动停止后
 * 正盯着的工具卡被收进钉在回合开头的「Worked for」折叠行，原地蒸发找不到。
 * 口径：停止 = 用户要介入检查，过程块原位保留（组/思考块自带二级摘要）；
 * 正常结束、出错结束的回合行为不变。判据唯一真源 isUserStoppedTurn。
 */
describe('用户主动停止的回合不折叠（保留现场）', () => {
  const stoppedTurn = (stopReason: string): Array<Record<string, unknown>> => [
    { kind: 'user', id: 'u1', turnId: 1, text: '干活', createdAt: 1 },
    { kind: 'thinking', id: 'h1', turnId: 1, text: '想想', streaming: false, createdAt: 2 },
    { kind: 'tool_call', id: 'k1', turnId: 1, title: 'ls', toolKind: 'execute', toolName: 'bash', status: 'completed', createdAt: 3 },
    { kind: 'tool_call', id: 'k2', turnId: 1, title: 'pwd', toolKind: 'execute', toolName: 'bash', status: 'completed', createdAt: 4 },
    { kind: 'text', id: 'w1', turnId: 1, text: '中间陈述', streaming: false, createdAt: 5 },
    { kind: 'tool_call', id: 'k3', turnId: 1, title: 'stop svc', toolKind: 'execute', toolName: 'bash', status: 'completed', createdAt: 6 },
    { kind: 'turn_end', id: 'e1', turnId: 1, stopReason, durationMs: 5000, createdAt: 7 },
  ];

  it('isUserStoppedTurn 只认 cancelled / interrupted', () => {
    expect(isUserStoppedTurn('cancelled')).toBe(true);
    expect(isUserStoppedTurn('interrupted')).toBe(true);
    expect(isUserStoppedTurn('end_turn')).toBe(false);
    expect(isUserStoppedTurn('error')).toBe(false);
    expect(isUserStoppedTurn('background')).toBe(false);
    expect(isUserStoppedTurn(undefined)).toBe(false);
  });

  it.each(['interrupted', 'cancelled'])('stopReason=%s 的回合整体不折叠，条目原位保留', (stopReason) => {
    const msgs = stoppedTurn(stopReason);
    const stream = buildStream(msgs as never);
    const folded = foldFinishedTurns(stream, msgs as never);
    // 不产 Worked 行，渲染序列与未折叠的流序列逐项相等。
    expect(folded.some((it) => it.type === 'worked')).toBe(false);
    expect(folded).toEqual(stream);
    // 工具卡确实留在流里（壳组 + 独立组），不是被吞掉。
    const toolCount = (stream as Array<{ type: string; entries?: Array<{ kind: string }> }>)
      .flatMap((it) => (it.type === 'tools' ? (it.entries ?? []) : []))
      .filter((e) => e.kind === 'tool_call').length;
    expect(toolCount).toBe(3);
  });

  it('中断回合带收尾正文时中间陈述同样保留（不被吞进折叠行）', () => {
    const msgs = [
      ...stoppedTurn('interrupted').slice(0, -1),
      { kind: 'text', id: 'f1', turnId: 1, text: '最终结论', streaming: false, createdAt: 6.5 },
      { kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'interrupted', durationMs: 5000, createdAt: 7 },
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    expect(folded.some((it) => it.type === 'worked')).toBe(false);
    const texts = folded
      .filter((it) => it.type === 'msg' && it.msg.kind === 'text')
      .map((it) => (it as { msg: { id: string } }).msg.id);
    expect(texts).toEqual(['w1', 'f1']);
  });

  it('同会话混合：中断回合不折、正常回合照折', () => {
    const msgs = [
      ...stoppedTurn('interrupted'),
      { kind: 'user', id: 'u2', turnId: 2, text: '再来', createdAt: 8 },
      { kind: 'tool_call', id: 'k4', turnId: 2, title: 'ls', toolKind: 'execute', toolName: 'bash', status: 'completed', createdAt: 9 },
      { kind: 'text', id: 'f2', turnId: 2, text: 'done', streaming: false, createdAt: 10 },
      { kind: 'turn_end', id: 'e2', turnId: 2, stopReason: 'end_turn', durationMs: 1000, createdAt: 11 },
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    const workedKeys = folded.filter((it) => it.type === 'worked').map((it) => (it as { key: string }).key);
    expect(workedKeys).toEqual(['2#0']);
    // 中断回合的过程块原位：壳组在中间陈述之前，独立组在其后。
    const ids = folded.map((it) => (it.type === 'msg' ? it.msg.id : it.type === 'tools' ? it.id : it.key));
    expect(ids.indexOf('tools-k1')).toBeLessThan(ids.indexOf('w1'));
    expect(ids.indexOf('w1')).toBeLessThan(ids.indexOf('tools-k3'));
  });
});





/**
 * 代理间消息类工具（claude 的 `SendMessage` / `ListAgents`）的**人话化**回归。
 *
 * 事故面：这两条工具的结果是一行 JSON，旧口径下卡面只有工具原名 + 原始 JSON ——
 * 用户读到「SendMessage {…}」既看不出对谁做了什么（唤醒已在跑的代理？还是派发新代理？），
 * 也容易误当 Task/Agent 的**子代理派发卡**。
 *
 * 语料取自真实会话落盘（`%APPDATA%/CyberSlots/messages/<id>.json`，2026-09-21）：
 * `{"success":true,"message":"Resuming agent a32c245","resumedAgentId":"a32c245ddeaa58fd4",
 *   "pin":{"id":"a32c245ddeaa58fd4","name":"a32c245ddeaa58fd4","ref":"737d2d"}}`
 */
describe('代理间消息类工具人话化（SendMessage / ListAgents）', () => {
  const sendMsg = (text: string | undefined) => ({ title: 'SendMessage', toolKind: 'other', toolName: 'SendMessage', content: text == null ? {} : { text } });
  const REAL = '{"success":true,"message":"Resuming agent a32c245","resumedAgentId":"a32c245ddeaa58fd4","pin":{"id":"a32c245ddeaa58fd4","name":"a32c245ddeaa58fd4","ref":"737d2d"}}';

  it('★ 真实结果：动词 = Resumed（不是 Delegated），对象 = CLI 的 6 位短引用', () => {
    const label = toolLabel(sendMsg(REAL) as never);
    expect(label.verb).toBe('Resumed');
    expect(label.object).toBe('737d2d');
  });

  it('★ 明细人话化：引擎自报的那句话 + 「→ 全名 (短引用)」，不再吐原始 JSON', () => {
    const detail = agentMessageDetail(sendMsg(REAL))!;
    expect(detail).toBe('Resuming agent a32c245\n→ a32c245ddeaa58fd4 (737d2d)');
    expect(detail).not.toContain('resumedAgentId');
  });

  it('排队投递类（message 以 Message queued 开头）→ 动词 Queued（与唤醒 Resumed 区分）', () => {
    const queued = '{"success":true,"message":"Message queued for delivery","pin":{"name":"worker-1","ref":"ab12cd"}}';
    expect(toolLabel(sendMsg(queued) as never)).toEqual({ verb: 'Queued', object: 'ab12cd' });
    // 明细带全名 + 短引用（行对象位只有短引用，明细补全名，两者不重复）
    expect(agentMessageDetail(sendMsg(queued))).toBe('Message queued for delivery\n→ worker-1 (ab12cd)');
  });

  it('其余非唤醒非排队类 → 动词 Messaged', () => {
    const other = '{"success":true,"message":"ok","pin":{"name":"worker-1","ref":"ab12cd"}}';
    expect(toolLabel(sendMsg(other) as never)).toEqual({ verb: 'Messaged', object: 'ab12cd' });
  });

  it('失败结果：明细带引擎自报的 error，动词仍按语义（不因失败改成别的）', () => {
    const failed = '{"success":false,"error":"agent not found"}';
    expect(agentMessageDetail(sendMsg(failed))).toBe('agent not found');
    expect(toolLabel(sendMsg(failed) as never).verb).toBe('Messaged');
  });

  it('引擎将来加字段：未被消费的顶层键以 k: v 尾巴兜住（不静默吞数据）', () => {
    const extra = '{"success":true,"message":"ok","pin":{"ref":"zz9999"},"queuedAt":1789881378522}';
    expect(agentMessageDetail(sendMsg(extra))).toBe('ok\n→ zz9999\nqueuedAt: 1789881378522');
  });

  it('ListAgents：动词 Listed + 代理数；非花名册输入（JSON 数组）明细保持 undefined（不猜格式）', () => {
    const list = '[{"name":"a","ref":"aa0001"},{"name":"b","ref":"bb0002"}]';
    const label = toolLabel({ title: 'ListAgents', toolKind: 'other', toolName: 'ListAgents', content: { text: list } } as never);
    expect(label).toEqual({ verb: 'Listed', object: 'agents (2)' });
    // 非花名册文本不猜格式：明细返回 undefined，调用方回退原始文本
    expect(agentMessageDetail({ toolName: 'ListAgents', content: { text: list } })).toBeUndefined();
  });

  it('ListAgents：真实纯文本花名册 → 明细返回原文（供工具行展开），计数含 peers', () => {
    const roster =
      'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
      'Subagents (1):\n  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago\n\n' +
      'Peer sessions (3):\n  cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago\n' +
      '  cyberslots-c2 [4606e7]  ·  interactive  ·  idle  ·  started 3m ago\n' +
      '  cyberslots-0b [de783b]  ·  interactive  ·  busy  ·  started 6m ago';
    const label = toolLabel({ title: 'ListAgents', toolKind: 'other', toolName: 'ListAgents', content: { text: roster } } as never);
    expect(label).toEqual({ verb: 'Listed', object: '1 agent · 3 peers' });
    expect(agentMessageDetail({ toolName: 'ListAgents', content: { text: roster } })).toBe(roster);
  });

  it('解析不出 JSON（空 / 非 JSON / 半截）：只给动词、不带对象与明细（不编数据也不吞原文）', () => {
    // 在途 / 结果异常时的行标签：读作 Messaged 而不是工具原名，但对象与明细都留空
    for (const text of [undefined, '', 'plain text result', '{"success":true']) {
      expect(agentMessageView(sendMsg(text))).toEqual({ verb: 'Messaged' });
      expect(agentMessageDetail(sendMsg(text))).toBeUndefined(); // 调用方回退原文
    }
    expect(toolLabel(sendMsg('plain text result') as never)).toEqual({ verb: 'Messaged', object: undefined });
  });

  it('手机端承载字段（投影后结果正文在 `detail`）同样认', () => {
    const mobile = { title: 'SendMessage', toolKind: 'other', toolName: 'SendMessage', detail: REAL };
    expect(toolLabel(mobile as never)).toEqual({ verb: 'Resumed', object: '737d2d' });
    expect(agentMessageDetail(mobile)).toContain('Resuming agent a32c245');
  });

  it('agy manage_task 是后台任务管理，不是子代理派发（不读 Delegated）', () => {
    expect(toolLabel({ title: 'Run manage_task', toolKind: 'other', toolName: 'Run manage_task' } as never)).toEqual({
      verb: 'Managed',
      object: 'Run manage_task',
    });
    // 真正的 task 派发卡不受影响。
    expect(toolLabel({ title: 'Task', toolKind: 'task', toolName: 'Task', content: { progress: {} } } as never).verb).toBe('Delegated');
  });

  it('★ 与 Task/Agent 的子代理派发卡刻意区分：派发仍读 Delegated，递消息读 Messaged/Resumed', () => {
    // 这条是需求原文的落点：SendMessage **不是**派发新代理，行标签不许读成 Delegated。
    expect(toolLabel({ title: 'Task', toolKind: 'task', toolName: 'Task', content: { progress: {} } } as never).verb).toBe('Delegated');
    expect(toolLabel({ title: 'Agent', toolKind: 'task', toolName: 'Agent', content: { progress: {} } } as never).verb).toBe('Delegated');
    expect(toolLabel(sendMsg(REAL) as never).verb).toBe('Resumed');
    expect(toolLabel(sendMsg('{"success":true,"message":"hi"}') as never).verb).toBe('Messaged');
  });

  it('其它引擎 / 其它工具完全不受影响（回归护栏）', () => {
    expect(agentMessageView({ toolName: 'Bash', content: { text: '{"success":true}' } })).toBeUndefined();
    expect(agentMessageView({ toolName: undefined })).toBeUndefined();
    // 同名但非代理消息语义（别的引擎自造）→ 解析不出就回落，不会误改动词
    expect(toolLabel({ title: 'Read', toolKind: 'read', toolName: 'read', locations: ['a/b.ts'] } as never)).toEqual({ verb: 'Read', object: 'b.ts' });
  });

  it('cyberslots-agents 五个 XAgent 工具各自渲染语义动词 + 短对象，不再全落成 Messaged', () => {
    expect(
      toolLabel({
        title: 'agent_spawn',
        toolKind: 'other',
        toolName: 'mcp__cyberslots-agents__agent_spawn',
        content: { text: JSON.stringify({ ok: true, taskId: 'xt-1', engine: 'codex', role: 'auditor', access: 'shared' }) },
      } as never),
    ).toEqual({ verb: 'Delegated', object: 'auditor · codex' });

    const waitCall = {
      title: 'agent_wait',
      toolKind: 'other',
      toolName: 'mcp__cyberslots_agents__agent_wait',
      content: {
        text: JSON.stringify({
          ok: true,
          settled: true,
          tasks: [{ taskId: 'xt-1', engine: 'codex', role: 'auditor', status: 'completed', resultSummary: 'done' }],
        }),
      },
    };
    expect(toolLabel(waitCall as never)).toEqual({ verb: 'Waited', object: '1 agent' });
    expect(agentMessageDetail(waitCall)).toContain('xt-1 (auditor · codex): completed — done');

    const longLine1 = `line1-${'X'.repeat(240)}`;
    const longLine2 = `line2-${'Y'.repeat(120)}-END`;
    const longSummary = `${longLine1}\n${longLine2}`;
    const longWaitCall = {
      title: 'agent_wait',
      toolName: 'mcp__cyberslots_agents__agent_wait',
      content: {
        text: JSON.stringify({
          ok: true,
          settled: true,
          tasks: [{ taskId: 'xt-long', engine: 'kimi', role: 'analyst', status: 'completed', resultSummary: longSummary }],
        }),
      },
    };
    expect(agentMessageDetail(longWaitCall)).toBe(
      `- xt-long (analyst · kimi): completed — ${longLine1}\n  ${longLine2}\nsettled: true`,
    );

    expect(agentMessageDetail({
      title: 'agent_status',
      toolName: 'mcp:cyberslots-agents:agent_status',
      content: {
        text: JSON.stringify({
          ok: true,
          task: { taskId: 'xt-single', engine: 'kimi', status: 'completed', resultSummary: longSummary },
        }),
      },
    })).toBe(`taskId: xt-single\nengine: kimi\nstatus: completed\nresultSummary:\n  ${longLine1}\n  ${longLine2}`);

    expect(
      toolLabel({
        title: 'agent_send',
        toolKind: 'other',
        toolName: 'cyberslots-agents/agent_send',
        content: { text: JSON.stringify({ ok: true, taskId: 'xt-1', status: 'running', steered: true }) },
      } as never),
    ).toEqual({ verb: 'Messaged', object: 'xt-1' });

    expect(
      toolLabel({
        title: 'agent_cancel',
        toolKind: 'other',
        toolName: 'agent_cancel',
        content: { text: JSON.stringify({ ok: true, taskId: 'xt-1', cancelled: true, status: 'cancelled' }) },
      } as never),
    ).toEqual({ verb: 'Cancelled', object: 'xt-1' });

    expect(
      toolLabel({
        title: 'agent_status',
        toolKind: 'other',
        toolName: 'mcp:cyberslots-agents:agent_status',
        content: { text: JSON.stringify({ ok: true, tasks: [{ taskId: 'xt-1', status: 'running' }, { taskId: 'xt-2', status: 'completed' }] }) },
      } as never),
    ).toEqual({ verb: 'Checked', object: '2 agents' });

    // 在途无 JSON 结果时只给语义动词、不造对象
    expect(toolLabel({ title: 'agent_spawn', toolKind: 'other', toolName: 'mcp__cyberslots-agents__agent_spawn' } as never)).toEqual({
      verb: 'Delegated',
      object: undefined,
    });
    // Antigravity ACP `Run mcp_cyberslots-agents_*` 无 content 时也不得回落为 `Delegated Run mcp_...`
    expect(toolLabel({ title: 'Run mcp_cyberslots-agents_agent_wait', toolKind: 'other', toolName: 'Run mcp_cyberslots-agents_agent_wait' } as never)).toEqual({
      verb: 'Waited',
      object: undefined,
    });
    expect(toolLabel({ title: 'Run mcp_cyberslots-agents_agent_status', toolKind: 'other', toolName: 'Run mcp_cyberslots-agents_agent_status' } as never)).toEqual({
      verb: 'Checked',
      object: undefined,
    });
    expect(
      toolLabel({
        title: 'cyberslots-agents.agent_wait',
        toolKind: 'other',
        toolName: 'cyberslots-agents.agent_wait',
        content: { text: JSON.stringify({ ok: true, settled: true, tasks: [{ taskId: 'xa_1', status: 'completed' }] }) },
      } as never),
    ).toEqual({
      verb: 'Waited',
      object: '1 agent',
    });
  });
});

describe('snapshotSignature / collapseSnapshotRuns：终态快照相邻折叠', () => {
  const roster = (age: string, tail = ''): string =>
    'This session is s1 [aa11bb]\n\nSubagents (1):\n  id1  ·  role-a  ·  running  ·  started ' + age + ' ago' + tail;
  const snapshot = (id: string, text: string, over: Record<string, unknown> = {}) => ({
    kind: 'tool_call',
    id,
    turnId: 1,
    title: 'ListAgents',
    toolKind: 'other',
    toolName: 'ListAgents',
    status: 'completed',
    content: { text },
    ...over,
  });
  const thinking = (id: string) => ({ kind: 'thinking', id, turnId: 1, text: '想想' });
  const other = (id: string) => ({ kind: 'tool_call', id, turnId: 1, title: 'read a', toolKind: 'read', toolName: 'read', status: 'completed' });

  it('★ 忽略 age：同一份花名册年龄增长仍是同一签名', () => {
    // 把 age 加回 member 序列化（`age: m.age`）→ 本断言红（同一快照永远折不起来）。
    expect(snapshotSignature(snapshot('a', roster('6m')) as never)).toBe(snapshotSignature(snapshot('b', roster('9m')) as never));
    expect(snapshotSignature(snapshot('a', roster('6m')) as never)).toBeTruthy();
  });

  it('区分状态与原因：failed / completed、不同 rawLines / extras 不得同签名', () => {
    // 去掉签名里的 status → failed 与 completed 相等，断言红（失败快照被折叠成成功）。
    expect(snapshotSignature(snapshot('a', roster('6m')) as never)).not.toBe(snapshotSignature(snapshot('a', roster('6m'), { status: 'failed' }) as never));
    // 去掉签名里的 rawLines → 带告警与不带告警同签名，断言红。
    expect(snapshotSignature(snapshot('a', roster('6m')) as never)).not.toBe(snapshotSignature(snapshot('a', roster('6m', '\n  warning: rate limited'))) as never);
    // 去掉签名里的 extras → 带未知小节与不带同签名，断言红。
    expect(snapshotSignature(snapshot('a', roster('6m')) as never)).not.toBe(snapshotSignature(snapshot('a', roster('6m', '\nOrchestrators (1):\n  lead-1'))) as never);
  });

  it('非终态 / proposed / 非 listagents / 正文缺失 → undefined（禁止折叠）', () => {
    // 把 proposed 放进终态集合 → 第三条断言红（在途提案被折叠）。
    for (const status of ['in_progress', 'pending', 'proposed']) {
      expect(snapshotSignature(snapshot('a', roster('6m'), { status }) as never)).toBeUndefined();
    }
    // 终态集合必须含 canceled（用户取消的快照同样可折叠）。
    expect(snapshotSignature(snapshot('a', roster('6m'), { status: 'canceled' }) as never)).toBeTruthy();
    // 放开「只认 listagents」→ read 工具也带签名，断言红。
    expect(snapshotSignature({ ...other('a'), content: { text: roster('6m') } } as never)).toBeUndefined();
    // 允许空正文签署名 → detailDeferred 未取回的快照会被误折，断言红。
    expect(snapshotSignature(snapshot('a', '') as never)).toBeUndefined();
    expect(snapshotSignature({ kind: 'tool_call', id: 'a', turnId: 1, title: 'ListAgents', toolKind: 'other', toolName: 'ListAgents', status: 'completed' } as never)).toBeUndefined();
  });

  it('正文取 content.text 与 detail 的第一个非空者（空串不得遮住 detail）', () => {
    // 把 `firstNonEmptyText(content.text, detail)` 写成 `content.text ?? detail` → 断言红。
    const viaDetail = { kind: 'tool_call', id: 'a', turnId: 1, title: 'ListAgents', toolKind: 'other', toolName: 'ListAgents', status: 'completed', content: { text: '' }, detail: roster('6m') };
    expect(snapshotSignature(viaDetail as never)).toBe(snapshotSignature(snapshot('b', roster('6m')) as never));
  });

  it('★ 只折叠相邻同签名行；思考/其它工具打断；rows 携带全部条目', () => {
    // 去掉 `signature === lastSignature` 条件 → 不同快照被折成一行，断言红；
    // 去掉「签名 undefined 也重置 lastSignature」→ 被思考隔开的两段合并，断言红。
    const entries = [
      snapshot('a', roster('6m')),
      snapshot('b', roster('9m')),
      thinking('c'),
      snapshot('d', roster('6m')),
      other('e'),
      snapshot('f', roster('6m'), { status: 'failed' }),
    ];
    const rows = collapseSnapshotRuns(entries);
    expect(rows.map((r) => r.repeat)).toEqual([2, 1, 1, 1, 1]);
    expect(rows[0]!.entries.map((e) => e.id)).toEqual(['a', 'b']);
    // 被折叠行携带全部条目（不是只留代表条目），供 `×N` 展开逐条查看。
    expect(rows[0]!.entries).toHaveLength(rows[0]!.repeat);
    // 每行 repeat 之和等于输入条数（既不多折也不丢行）。
    expect(rows.reduce((n, r) => n + r.repeat, 0)).toBe(entries.length);
  });

  it('没有快照时每行 repeat=1（普通活动组不产生假折叠）', () => {
    const rows = collapseSnapshotRuns([thinking('a'), other('b'), thinking('c')]);
    expect(rows.map((r) => r.repeat)).toEqual([1, 1, 1]);
  });
});

describe('ListAgents 行计数（header-only / headerless 与单复数）', () => {
  const view = (text: string) => agentMessageView({ toolName: 'ListAgents', content: { text } });

  it('★ header-only（合成样本）→ 0 agents · 0 peers，原因落 rawLines', () => {
    // 还原 parseAgentRoster 的 `header !== null ||` → 本用例红（行上出不来计数）。
    // 样本说明：本机真实会话未取得空团队 ListAgents 的逐字回包，此处按计划用
    // 「header + 原因句」合成形态，不冒充真实样本。
    const text = 'This session is cyberslots-f9 [42ba04]\n\nNo reachable agents or peer sessions.';
    expect(parseAgentRoster(text)!.rawLines).toEqual(['No reachable agents or peer sessions.']);
    expect(view(text)).toEqual({ verb: 'Listed', object: '0 agents · 0 peers' });
    // 解析成功时明细回退原文（工具行展开可看到原因）。
    expect(agentMessageDetail({ toolName: 'ListAgents', content: { text } })).toBe(text);
  });

  it('★ headerless 裸原因句 → 只给动词 Listed（不带计数、不回退成空花名册）', () => {
    // 把「解析不出」改成编一个空 roster / `1 agent · 0 peers` → 断言红。
    expect(view('No reachable agents or peer sessions.')).toEqual({ verb: 'Listed' });
    expect(toolLabel({ title: 'ListAgents', toolKind: 'other', toolName: 'ListAgents', content: { text: 'No reachable agents.' } } as never)).toEqual({ verb: 'Listed' });
  });

  it('计数单复数：0 / 1 与 3 peers', () => {
    // 把单复数判断删掉（恒用复数）→ 第二条断言红（1 agent / 3 peers）。
    const one = 'This session is s1 [aa11bb]\n\nSubagents (1):\n  id1  ·  role-a  ·  running  ·  started 1m ago';
    const three = one + '\n\nPeer sessions (3):\n  p1 [aa0001]  ·  interactive  ·  idle  ·  started 1m ago\n  p2 [aa0002]  ·  interactive  ·  idle  ·  started 1m ago\n  p3 [aa0003]  ·  interactive  ·  idle  ·  started 1m ago';
    expect(view('This session is s0 [aa0000]')).toEqual({ verb: 'Listed', object: '0 agents · 0 peers' });
    expect(view(three)).toEqual({ verb: 'Listed', object: '1 agent · 3 peers' });
  });
});

describe('dsh list_agents 纯文本花名册（0.2.2-alpha.3 形态）', () => {
  const text = [
    'lead [running] — root agent',
    'reviewer [inactive] — reviews the patch',
    'reviewer/checker [running] — checks the review',
  ].join('\n');
  const view = (value: string) => agentMessageView({ toolName: 'list_agents', content: { text: value } });

  it('★ 逐行 name [status] — description：根 lead 单列，其余进 subagents', () => {
    const roster = parseAgentRoster(text)!;
    expect(roster.format).toBe('dsh');
    expect(roster.root).toMatchObject({ name: 'lead', state: 'running', description: 'root agent' });
    expect(roster.subagents).toEqual([
      { kind: 'subagent', name: 'reviewer', state: 'inactive', description: 'reviews the patch' },
      { kind: 'subagent', name: 'reviewer/checker', state: 'running', description: 'checks the review' },
    ]);
    expect(roster.rawLines).toEqual([]);
  });

  it('★ 行标签只报 agent 数（单树无 peers，不硬凑 · 0 peers）', () => {
    expect(view(text)).toEqual({ verb: 'Listed', object: '2 agents' });
    expect(view('lead [running] — root agent')).toEqual({ verb: 'Listed', object: '0 agents' });
    expect(view('lead [running] — root agent\nreviewer [inactive] — x')).toEqual({ verb: 'Listed', object: '1 agent' });
  });

  it('★ 明细返回花名册原文（工具行展开）；未识别行落 rawLines 不丢', () => {
    expect(agentMessageDetail({ toolName: 'list_agents', content: { text } })).toBe(text);
    const mixed = `${text}\nunexpected line`;
    const roster = parseAgentRoster(mixed)!;
    expect(roster.rawLines).toEqual(['unexpected line']);
    expect(roster.subagents).toHaveLength(2);
  });

  it('★ 状态词收紧到 dsh 枚举：任意 x [y] 文本不被误报成花名册', () => {
    // 把状态正则放宽成 `[^\]]+` → 本用例红（`foo [bar]` 会被当成成员）。
    expect(parseAgentRoster('foo [bar] — not a roster')).toBeUndefined();
    expect(view('foo [bar] — not a roster')).toEqual({ verb: 'Listed' });
  });

  it('★ 快照签名认 dsh 名字与描述：不同成员/描述不折叠，同名同状态可折叠', () => {
    const snap = (t: string) =>
      snapshotSignature({
        kind: 'tool_call',
        id: 'a',
        turnId: 1,
        title: 'list_agents',
        toolKind: 'other',
        toolName: 'list_agents',
        status: 'completed',
        content: { text: t },
      } as never);
    expect(snap(text)).toBeTruthy();
    expect(snap(text)).toBe(snap(text));
    expect(snap(text)).not.toBe(snap('lead [running] — root agent\nreviewer [running] — reviews the patch'));
    expect(snap(text)).not.toBe(snap('lead [running] — root agent\nreviewer [inactive] — changed description'));
  });
});

describe('toolGroupSummary（引擎工具组摘要）', () => {
  const tool = (id: string, groupSummary?: string): { kind: 'tool_call'; id: string; content?: { groupSummary?: string } } =>
    ({ kind: 'tool_call', id, ...(groupSummary !== undefined ? { content: { groupSummary } } : {}) });

  it('取组内**最后一个**非空 groupSummary（按 id 归组，不受到达顺序影响）', () => {
    expect(toolGroupSummary([tool('a', 'first'), tool('b'), tool('c', 'last')])).toBe('last');
  });

  it('没有摘要 / 只有空白 → undefined（组头不留空槽）', () => {
    expect(toolGroupSummary([tool('a'), tool('b')])).toBeUndefined();
    expect(toolGroupSummary([tool('a', '   ')])).toBeUndefined();
    expect(toolGroupSummary([])).toBeUndefined();
  });

  it('忽略非工具条目（thinking 行不参与认领）', () => {
    const entries = [
      { kind: 'thinking' as const, content: { groupSummary: '不应命中' } },
      tool('a', 'tool-summary'),
    ];
    expect(toolGroupSummary(entries)).toBe('tool-summary');
  });

  it('摘要原样返回（不翻译、不裁剪）', () => {
    const long = '已定位登录态问题并补了两个回归用例，同时把重复的鉴权分支合并到同一个 helper';
    expect(toolGroupSummary([tool('a', long)])).toBe(long);
  });

  it('★ 手机端投影形态：顶层 groupSummary 同样命中（无 content 载体）', () => {
    expect(toolGroupSummary([{ kind: 'tool_call', id: 'a', groupSummary: 'remote-summary' }])).toBe('remote-summary');
    expect(toolGroupSummary([{ kind: 'tool_call', id: 'a' }, { kind: 'tool_call', id: 'b', groupSummary: 'later' }])).toBe('later');
    // 两种载体同时在场时嵌套优先（桌面历史行 + 远程投影混用的边界）。
    expect(toolGroupSummary([{ kind: 'tool_call', id: 'c', groupSummary: 'top', content: { groupSummary: 'nested' } }])).toBe('nested');
  });
});

describe('toolLabel：代码评审（ReportFindings）', () => {
  it('动词为 Reviewed，且不被 search 规则抢先（reportfindings 含 "find"）', () => {
    expect(toolLabel({ title: '2 findings', toolKind: 'review', toolName: 'ReportFindings' } as never)).toEqual({
      verb: 'Reviewed',
      object: '2 findings',
    });
  });

  it('别名 report_findings 同认', () => {
    expect(toolLabel({ title: '1 findings', toolKind: 'review', toolName: 'report_findings' } as never).verb).toBe('Reviewed');
  });
});

describe('toolLabel：搜索与命令行主体保真', () => {
  it('搜索对象是 pattern 原文，不被 locations 或 `/` 截成末段', () => {
    // 删掉 `toolKind === 'search'` 早退 → 两条断言红（退回 root / *.ts）。
    expect(
      toolLabel({ title: 'src/**/*.ts', toolKind: 'search', toolName: 'glob', locations: ['/p/root'] } as never),
    ).toEqual({ verb: 'Globbed', object: 'src/**/*.ts' });
    expect(
      toolLabel({ title: 'omp update', toolKind: 'search', toolName: 'grep', locations: ['/p/i18n'] } as never),
    ).toEqual({ verb: 'Grepped', object: 'omp update' });
  });

  it('命令对象是命令行原文，不被 `/` 截成首段', () => {
    // 删掉 `toolKind === 'execute'` 早退 → 默认分支按 `/` 切分，断言红。
    expect(
      toolLabel({ title: 'cd /home/x && npm test', toolKind: 'execute', toolName: 'shell' } as never),
    ).toEqual({ verb: 'Ran', object: 'cd /home/x && npm test' });
  });

  it('read 行补行区间：同一文件全文 + 区间不再显示成两行一模一样', () => {
    // 删掉区间拼接 → 第一条 object 变 foo.ts，断言红。
    expect(
      toolLabel({ title: 'src/foo.ts:204-397', toolKind: 'read', toolName: 'read', locations: ['src/foo.ts'] } as never),
    ).toEqual({ verb: 'Read', object: 'foo.ts:204-397' });
    // 无 locations 时标题自身带区间，不得重复追加。
    expect(
      toolLabel({ title: 'src/foo.ts:204-397', toolKind: 'read', toolName: 'read' } as never),
    ).toEqual({ verb: 'Read', object: 'foo.ts:204-397' });
    // 单行、复合选择器、ACP 的 `read: <path>` 前缀。
    expect(
      toolLabel({ title: 'src/foo.ts:100', toolKind: 'read', toolName: 'read', locations: ['src/foo.ts'] } as never),
    ).toEqual({ verb: 'Read', object: 'foo.ts:100' });
    expect(
      toolLabel({ title: 'read: src/foo.ts:raw', toolKind: 'read', toolName: 'read', locations: ['src/foo.ts'] } as never),
    ).toEqual({ verb: 'Read', object: 'foo.ts:raw' });
    expect(
      toolLabel({ title: 'src/foo.ts:1-10,20-30', toolKind: 'read', toolName: 'read', locations: ['src/foo.ts'] } as never),
    ).toEqual({ verb: 'Read', object: 'foo.ts:1-10,20-30' });
    // Windows 路径：分隔符归一取 basename，区间照常补。
    expect(
      toolLabel({ title: 'C:\\src\\foo.ts:204-397', toolKind: 'read', toolName: 'read', locations: ['C:\\src\\foo.ts'] } as never),
    ).toEqual({ verb: 'Read', object: 'foo.ts:204-397' });
    // 存量 omp 读卡：`[path#hash]` 信封必须剥掉（行内不留 `#CF84]`）。
    expect(
      toolLabel({ title: '[mobile/src/a.ts#CF84]', toolKind: 'read', toolName: 'read' } as never),
    ).toEqual({ verb: 'Read', object: 'a.ts' });
    // 路径本身含 `#`：按最后一个 `#` 切指纹，不得截成 `C`。
    expect(
      toolLabel({ title: '[docs/C#.md#CF84]', toolKind: 'read', toolName: 'read' } as never),
    ).toEqual({ verb: 'Read', object: 'C#.md' });
  });
});

/**
 * 终态任务链外层折叠（2026-10-20）：后台 subagent / tower 的一次用户指令会
 * 驱动多个引擎自发回合；每回合过程态各自折成自己的 Worked for，整条链真正
 * 终态后再把全部阶段收进一个外层 Worked for。展开外层与折叠前逐项同构。
 *
 * 精确判据全部钉在这里：用户边界、至少两回合、末回合 backgroundKind 证明
 * 不再自起、backgroundPending 证明无后台挂起、无迟到 bgDone（其后已有更新
 * 用户消息的历史段按持久事实放行；流尾段按实时消停）、末回合有
 * trailing text、段内无交互/进行中/报错。任一不满足都必须保持现状。
 */
describe('终态任务链外层折叠（多阶段 Worked for）', () => {
  let seq = 0;
  const msg = (id: string, kind: string, turnId: number, extra: Record<string, unknown> = {}) => ({
    id,
    kind,
    turnId,
    createdAt: ++seq,
    ...extra,
  });
  const user = (turnId: number, id = `u${turnId}`) => msg(id, 'user', turnId, { text: '任务' });
  const stage = (
    turnId: number,
    opts: { backgroundKind?: 'compact' | 'goal-idle' | 'task'; backgroundPending?: boolean; stopReason?: string; userStopped?: boolean } = {},
  ): Array<Record<string, unknown>> => {
    const stopReason = opts.stopReason ?? 'background';
    return [
      msg(`h${turnId}`, 'thinking', turnId, { text: `思考${turnId}`, streaming: false }),
      msg(`k${turnId}`, 'tool_call', turnId, {
        title: `read /p/${turnId}.ts`,
        toolKind: 'read',
        toolName: 'read',
        status: 'completed',
      }),
      msg(`t${turnId}`, 'text', turnId, { text: `阶段 ${turnId} 汇报`, streaming: false }),
      msg(`e${turnId}`, 'turn_end', turnId, {
        stopReason,
        durationMs: turnId * 1000,
        ...(opts.backgroundKind !== undefined ? { backgroundKind: opts.backgroundKind } : {}),
        ...(opts.backgroundPending !== undefined ? { backgroundPending: opts.backgroundPending } : {}),
        ...(opts.userStopped ? { userStopped: true } : {}),
      }),
    ];
  };

  it('两阶段自动链终态：收成外层一条，展开内含各阶段自己的 Worked for，最终正文与统计行外露', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      // 后台任务完成公告夹在阶段之间：它属于任务过程时间线，应一起收进外层。
      msg('n1', 'system', -1, { text: '后台任务已完成：X', notice: { type: 'bgDone', names: ['X'], count: 1 } }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    const outer = folded.find((it) => it.type === 'worked');
    expect(outer?.type).toBe('worked');
    if (!outer || outer.type !== 'worked') throw new Error('missing outer worked');
    expect(outer.key).toBe('task-e2');
    expect(outer.durationMs).toBe(3000); // 1s + 2s，后台等待墙钟不计
    // 外层展开项：阶段1 内层 Worked + 汇报 + 统计，阶段2 内层 Worked。
    const childTypes = outer.items.map((it) => (it.type === 'worked' ? `w:${it.key}` : it.type === 'msg' ? `${it.msg.kind}:${it.msg.id}` : 'tools'));
    expect(childTypes).toEqual([
      'w:1#0',
      'text:t1',
      'turn_end:e1',
      'system:n1',
      'w:2#0',
    ]);
    // 最终回合 trailing text 与 turn_end 不在外层里，留在外层之后。
    const afterOuter = folded.slice(folded.indexOf(outer) + 1);
    expect(afterOuter.map((it) => (it.type === 'msg' ? it.msg.id : it.type))).toEqual(['t2', 'e2']);
    // 阶段 1 的内层 Worked 仍可展开出自己的过程块（不是把阶段过程拍平）。
    const inner1 = outer.items[0]!;
    if (inner1.type !== 'worked') throw new Error('missing inner worked');
    // thinking 紧邻 read 会按 buildStream 回拉成同一活动组；过程块原样保留。
    expect(inner1.items).toHaveLength(1);
    const group = inner1.items[0]!;
    expect(group.type).toBe('tools');
    if (group.type !== 'tools') throw new Error('missing tools group');
    expect((group as unknown as { entries: Array<{ id: string }> }).entries.map((e) => e.id)).toEqual(['h1', 'k1']);
  });

  it('各阶段只读待办快照都进外层，最终正文与统计外露；可实施计划文档仍阻断', () => {
    const todo = (turnId: number, label: string) =>
      msg(`p${turnId}`, 'plan', turnId, {
        entries: [{ content: label, status: 'completed' }],
      });
    const second = stage(2, { backgroundKind: 'task', backgroundPending: false });
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      // 真实任务链里待办快照可在 turn_end 后到达，仍属于刚收尾的回合。
      todo(1, '阶段 1 待办'),
      msg('n1', 'system', -1, { text: '后台任务已完成：X', notice: { type: 'bgDone', names: ['X'], count: 1 } }),
      ...second.slice(0, 2),
      msg('n2', 'system', -1, { text: '后台任务已完成：Y', notice: { type: 'bgDone', names: ['Y'], count: 1 } }),
      // 最终过程块之后的待办与后台公告也不是交付正文。
      todo(2, '最终阶段待办'),
      ...second.slice(2),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    const taskRows = folded.filter((it) => it.type === 'worked' && it.key.startsWith('task-'));
    expect(taskRows).toHaveLength(1);
    const outer = taskRows[0]!;
    if (outer.type !== 'worked') throw new Error('missing outer worked');
    expect(outer.durationMs).toBe(3000);
    expect(outer.stageCount).toBe(2);
    expect(outer.items.map((it) => (it.type === 'worked' ? `w:${it.key}` : it.type === 'msg' ? `${it.msg.kind}:${it.msg.id}` : 'tools'))).toEqual([
      'w:1#0',
      'text:t1',
      'turn_end:e1',
      'plan:p1',
      'system:n1',
      'w:2#0',
      'system:n2',
      'plan:p2',
    ]);
    expect(folded.filter((it) => it.type === 'worked' && !it.key.startsWith('task-'))).toHaveLength(0);
    expect(folded.slice(folded.indexOf(outer) + 1).map((it) => (it.type === 'msg' ? it.msg.id : it.type))).toEqual(['t2', 'e2']);

    const withPlanDoc = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      msg('doc2', 'text', 2, { text: '待批准实施方案', planDoc: true }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
    ];
    expect(foldFinishedTurns(buildStream(withPlanDoc as never), withPlanDoc as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('链中间的信息型 system（自动重试）不阻断折叠；带 detail 的切引擎分割线仍阻断', () => {
    const info = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      msg('retry', 'system', -1, { text: '自动重试中（第 1/3 次）' }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
    ];
    expect(foldFinishedTurns(buildStream(info as never), info as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(true);

    const switchDivider = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      msg('switch', 'system', -1, { text: '⇄ 切换引擎', detail: 'codex → kimi' }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
    ];
    expect(foldFinishedTurns(buildStream(switchDivider as never), switchDivider as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('末尾 bgDone + 会话已消停：允许折叠；未消停仍拒绝', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
      msg('lateBg', 'system', -1, { text: '后台任务已完成：X', notice: { type: 'bgDone', names: ['X'], count: 1 } }),
    ];
    expect(foldFinishedTurns(buildStream(msgs as never), msgs as never, { taskRunSettled: true }).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(true);
    expect(foldFinishedTurns(buildStream(msgs as never), msgs as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('历史段终局后的迟到 bgDone：其后已有更新用户消息即按持久事实放行，不消费实时状态', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
      // 迟到公告落在段 1 终局之后、下一条用户消息之前 —— 段 1 已被用户边界
      // 封死，接续不可能再落回本段；入场 warmUp 的 starting 窗口 / 陈旧 status
      // 投影不得让它先展开再收起（幽灵公告卡根因）。
      msg('lateBg', 'system', -1, { text: '后台任务已完成：X', notice: { type: 'bgDone', names: ['X'], count: 1 } }),
      user(3),
      ...stage(3, { backgroundKind: 'task', backgroundPending: false }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    const outer = folded.find((it) => it.type === 'worked' && it.key.startsWith('task-'));
    expect(outer).toBeTruthy();
    if (!outer || outer.type !== 'worked') throw new Error('missing outer worked');
    // 迟到公告留在外层之外（与流尾段消停后的语义一致），不吞进过程时间线。
    expect(outer.items.some((it) => it.type === 'msg' && it.msg.id === 'lateBg')).toBe(false);
    expect(folded.some((it) => it.type === 'msg' && it.msg.id === 'lateBg')).toBe(true);
    // 实时信号全忙（未消停 + goal 活跃 + 在途重试）同样不得阻断已闭合的历史段。
    expect(
      foldFinishedTurns(buildStream(msgs as never), msgs as never, {
        taskRunSettled: false,
        goalActive: true,
        retryPending: true,
      }).some((it) => it.type === 'worked' && it.key.startsWith('task-')),
    ).toBe(true);
  });

  it('旧格式（缺精确字段）历史段：其后已有更新用户消息即视为已消停，无需实时兜底', () => {
    const msgs = [
      user(1),
      // 旧格式回合：backgroundKind / backgroundPending 均缺失。
      ...stage(1),
      ...stage(2),
      user(3),
      ...stage(3, { backgroundKind: 'task', backgroundPending: false }),
    ];
    // 不传 taskRunSettled：历史段 1 仍收口 —— 更新的用户消息即持久消停证据。
    expect(foldFinishedTurns(buildStream(msgs as never), msgs as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(true);
    // 对照（流尾段语义不变）：去掉后续用户消息后，未消停仍拒绝。
    const tail = [user(1), ...stage(1), ...stage(2)];
    expect(foldFinishedTurns(buildStream(tail as never), tail as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('链中间自动压缩卡（compact，resident 记录卡）不阻断外层折叠', () => {
    const closed = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      msg('h2', 'thinking', 2, { text: '思考2', streaming: false }),
      msg('c2', 'tool_call', 2, { title: '已压缩上下文：100k → 10k', toolKind: 'compact', status: 'completed' }),
      msg('t2', 'text', 2, { text: '阶段 2 汇报', streaming: false }),
      msg('e2', 'turn_end', 2, { stopReason: 'background', backgroundKind: 'task', backgroundPending: false, durationMs: 2000 }),
    ];
    expect(foldFinishedTurns(buildStream(closed as never), closed as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(true);

    const noEndTurn = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      msg('c2', 'tool_call', 2, { title: '已压缩上下文：100k → 10k', toolKind: 'compact', status: 'completed' }),
      ...stage(3, { backgroundKind: 'task', backgroundPending: false }),
    ];
    expect(foldFinishedTurns(buildStream(noEndTurn as never), noEndTurn as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(true);
  });

  it('旧格式纯文本 bgDone 公告在链中间：兼容为过程公告，不阻断外层折叠', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      msg('nOld', 'system', -1, { text: '后台任务已完成：旧任务，结果将在本轮结束后自动接续。' }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    expect(folded.some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(true);
  });

  it('goal 完成 system 公告在终局后：外层仍产生，公告留在外层之外', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'goal-idle', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'goal-idle', backgroundPending: false }),
      msg('goalDone', 'system', -1, { text: '🎯 Goal 完成：已交付' }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    const outer = folded.find((it) => it.type === 'worked' && it.key.startsWith('task-'));
    expect(outer).toBeTruthy();
    expect(folded.at(-1)?.type).toBe('msg');
    expect((folded.at(-1) as { msg: { id: string } }).msg.id).toBe('goalDone');
  });

  it('userStopped 权威盖章：stopReason 即使被引擎退化成 end_turn/background，也不折叠', () => {
    const stoppedBackground = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false, userStopped: true }),
    ];
    expect(foldFinishedTurns(buildStream(stoppedBackground as never), stoppedBackground as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);

    const stoppedEndTurn = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { stopReason: 'end_turn', backgroundPending: false, userStopped: true }),
    ];
    expect(foldFinishedTurns(buildStream(stoppedEndTurn as never), stoppedEndTurn as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('末回合仍有后台挂起（backgroundPending:true）→ 保持各阶段独立，不提前收口', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: true }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    expect(folded.filter((it) => it.type === 'worked').map((it) => (it as { key: string }).key)).toEqual(['1#0', '2#0']);
    expect(folded.some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('末回合 backgroundKind 缺省（goal 活跃续跑）→ 不提前收口', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundPending: false }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    expect(folded.some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('末回合 turn_end 后迟到 bgDone → 下一棒接续即将开始，不提前收口', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'goal-idle', backgroundPending: false }),
      msg('n1', 'system', -1, { text: '后台任务已完成：X', notice: { type: 'bgDone', names: ['X'], count: 1 } }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    expect(folded.some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('中间阶段用户停止 / 报错 / 进行中工具 → 一律保留现场，不套外层', () => {
    const stopped = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { stopReason: 'interrupted', backgroundKind: 'task', backgroundPending: false }),
    ];
    expect(foldFinishedTurns(buildStream(stopped as never), stopped as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);

    const errored = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { stopReason: 'error', backgroundKind: 'task', backgroundPending: false }),
    ];
    expect(foldFinishedTurns(buildStream(errored as never), errored as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);

    const active = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      msg('h2', 'thinking', 2, { text: '思考2', streaming: false }),
      msg('k2b', 'tool_call', 2, { title: 'read /p/b.ts', toolKind: 'read', toolName: 'read', status: 'in_progress' }),
      msg('t2', 'text', 2, { text: '阶段 2 汇报', streaming: false }),
      msg('e2', 'turn_end', 2, { stopReason: 'background', backgroundKind: 'task', backgroundPending: false, durationMs: 2000 }),
    ];
    expect(foldFinishedTurns(buildStream(active as never), active as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('单回合不套外层；最终回合没有 trailing text 也不套外层', () => {
    const single = [user(1), ...stage(1, { backgroundKind: 'task', backgroundPending: false })];
    const foldedSingle = foldFinishedTurns(buildStream(single as never), single as never);
    expect(foldedSingle.filter((it) => it.type === 'worked').map((it) => (it as { key: string }).key)).toEqual(['1#0']);

    const noTrailing = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      msg('h2', 'thinking', 2, { text: '思考2', streaming: false }),
      msg('k2', 'tool_call', 2, { title: 'read /p/2.ts', toolKind: 'read', toolName: 'read', status: 'completed' }),
      msg('e2', 'turn_end', 2, { stopReason: 'background', backgroundKind: 'task', backgroundPending: false, durationMs: 2000 }),
    ];
    expect(foldFinishedTurns(buildStream(noTrailing as never), noTrailing as never).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('用户消息切段：两条独立任务链各自外层折叠，互不吞并', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
      user(3),
      ...stage(3, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(4, { backgroundKind: 'task', backgroundPending: false }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    const taskKeys = folded.filter((it) => it.type === 'worked' && it.key.startsWith('task-')).map((it) => (it as { key: string }).key);
    expect(taskKeys).toEqual(['task-e2', 'task-e4']);
  });

  it('旧消息缺 backgroundKind/backgroundPending：仅会话已消停的兜底开关可收口', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }).map((m) => {
        if (m.kind !== 'turn_end') return m;
        const { backgroundKind: _k, backgroundPending: _p, ...rest } = m;
        return rest;
      }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }).map((m) => {
        if (m.kind !== 'turn_end') return m;
        const { backgroundKind: _k, backgroundPending: _p, ...rest } = m;
        return rest;
      }),
    ];
    const noFlag = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    expect(noFlag.some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
    const settled = foldFinishedTurns(buildStream(msgs as never), msgs as never, { taskRunSettled: true });
    expect(settled.some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(true);
  });

  it('活跃 goal 时即使 backgroundKind=task 也不得收口（DSH goal 续跑兜底）', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
    ];
    expect(foldFinishedTurns(buildStream(msgs as never), msgs as never, { goalActive: true }).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('旧消息兜底排除活跃 goal / 在途重试', () => {
    const oldMsgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }).map((m) => {
        if (m.kind !== 'turn_end') return m;
        const { backgroundKind: _k, backgroundPending: _p, ...rest } = m;
        return rest;
      }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }).map((m) => {
        if (m.kind !== 'turn_end') return m;
        const { backgroundKind: _k, backgroundPending: _p, ...rest } = m;
        return rest;
      }),
    ];
    expect(foldFinishedTurns(buildStream(oldMsgs as never), oldMsgs as never, { taskRunSettled: true }).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(true);
    expect(foldFinishedTurns(buildStream(oldMsgs as never), oldMsgs as never, { taskRunSettled: true, goalActive: true }).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
    expect(foldFinishedTurns(buildStream(oldMsgs as never), oldMsgs as never, { taskRunSettled: true, retryPending: true }).some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('claude goal 终态：backgroundKind 缺省但 pending=false，仅在会话已消停且无活跃 goal 时收口', () => {
    const goalMsgs = [
      user(1),
      ...stage(1, { backgroundKind: 'goal-idle', backgroundPending: true }),
      ...stage(2, { backgroundKind: undefined, backgroundPending: false }),
    ];
    const fold = (opts: { taskRunSettled?: boolean; goalActive?: boolean; retryPending?: boolean }) =>
      foldFinishedTurns(buildStream(goalMsgs as never), goalMsgs as never, opts).some((it) => it.type === 'worked' && it.key.startsWith('task-'));
    expect(fold({ taskRunSettled: true })).toBe(true);
    expect(fold({ taskRunSettled: true, goalActive: true })).toBe(false);
    expect(fold({ taskRunSettled: false })).toBe(false);
    expect(fold({ taskRunSettled: true, retryPending: true })).toBe(false);
  });

  it('allowTaskRunFold:false（移动端分页 gap）→ 不生成外层，避免跨缺口拼链', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { backgroundKind: 'task', backgroundPending: false }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never, { allowTaskRunFold: false });
    expect(folded.some((it) => it.type === 'worked' && it.key.startsWith('task-'))).toBe(false);
  });

  it('末回合正常 end_turn 同样可收口（普通用户回合结束整条链）', () => {
    const msgs = [
      user(1),
      ...stage(1, { backgroundKind: 'task', backgroundPending: true }),
      ...stage(2, { stopReason: 'end_turn', backgroundPending: false }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    expect(folded.some((it) => it.type === 'worked' && it.key === 'task-e2')).toBe(true);
  });
});

describe('toolLabel 裸工具名去重与 JSON 参数目标抢救', () => {
  const tc = (extra: Record<string, unknown>) =>
    ({ kind: 'tool_call' as const, id: 'tc1', turnId: 1, title: '', status: 'completed' as const, ...extra }) as Parameters<typeof toolLabel>[0];

  it('title 退化为裸工具名或与动词同义且无参数时，省略冗余 object（避免 Globbed glob / Read read / Ran bash）', () => {
    expect(toolLabel(tc({ title: 'glob', toolKind: 'search', toolName: 'glob' }))).toEqual({ verb: 'Globbed' });
    expect(toolLabel(tc({ title: 'grep', toolKind: 'search', toolName: 'grep' }))).toEqual({ verb: 'Grepped' });
    expect(toolLabel(tc({ title: 'read', toolKind: 'read', toolName: 'read' }))).toEqual({ verb: 'Read' });
    expect(toolLabel(tc({ title: 'Read', toolKind: 'read', toolName: 'Read' }))).toEqual({ verb: 'Read' });
    expect(toolLabel(tc({ title: 'edit', toolKind: 'edit', toolName: 'edit' }))).toEqual({ verb: 'Edited' });
    expect(toolLabel(tc({ title: 'write', toolKind: 'edit', toolName: 'write' }))).toEqual({ verb: 'Wrote' });
    expect(toolLabel(tc({ title: 'ls', toolKind: 'read', toolName: 'ls' }))).toEqual({ verb: 'Listed' });
    expect(toolLabel(tc({ title: 'bash', toolKind: 'execute', toolName: 'bash' }))).toEqual({ verb: 'Ran' });
  });

  it('title 为裸工具名但 content.text / detail / command 带有 JSON 参数或真实命令时，自动抢救出 object', () => {
    expect(
      toolLabel(
        tc({
          title: 'glob',
          toolKind: 'search',
          toolName: 'glob',
          content: { text: JSON.stringify({ pattern: 'src/**/*.ts' }) },
        }),
      ),
    ).toEqual({ verb: 'Globbed', object: 'src/**/*.ts' });

    expect(
      toolLabel(
        tc({
          title: 'read',
          toolKind: 'read',
          toolName: 'read',
          detail: JSON.stringify({ file_path: '/repo/src/shared/turnFold.ts' }),
        }),
      ),
    ).toEqual({ verb: 'Read', object: 'turnFold.ts' });

    expect(
      toolLabel(
        tc({
          title: 'bash',
          toolKind: 'execute',
          toolName: 'bash',
          command: 'npm run typecheck',
        }),
      ),
    ).toEqual({ verb: 'Ran', object: 'npm run typecheck' });
  });

  it('回归（Antigravity 首帧缺 toolName）：title 抄进 toolName 时文件名里的 eval 不再误判成 Evaluated', () => {
    expect(
      toolLabel(
        tc({
          title: 'Edit scripts/engine-candidate-eval.mjs',
          toolKind: 'edit',
          toolName: 'Edit scripts/engine-candidate-eval.mjs',
          locations: ['scripts/engine-candidate-eval.mjs'],
        }),
      ),
    ).toEqual({ verb: 'Edited', object: 'engine-candidate-eval.mjs' });

    expect(
      toolLabel(
        tc({
          title: 'Edited scripts/engine-candidate-eval.mjs',
          toolKind: 'edit',
          toolName: 'Edit scripts/engine-candidate-eval.mjs',
        }),
      ),
    ).toEqual({ verb: 'Edited', object: 'engine-candidate-eval.mjs' });

    expect(
      toolLabel(
        tc({
          title: 'Edited eval_config',
          toolKind: 'edit',
          toolName: 'Edited eval_config',
        }),
      ),
    ).toEqual({ verb: 'Edited', object: 'eval_config' });

    expect(
      toolLabel(
        tc({
          title: 'Write eval.gitignore',
          toolKind: 'write',
          toolName: 'Write eval.gitignore',
        }),
      ),
    ).toEqual({ verb: 'Wrote', object: 'eval.gitignore' });

    expect(
      toolLabel(
        tc({
          title: 'Edit eval.ts:10-20',
          toolKind: 'edit',
          toolName: 'eval.ts:10-20',
        }),
      ),
    ).toEqual({ verb: 'Edited', object: 'eval.ts:10-20' });

    expect(
      toolLabel(
        tc({
          title: 'src/a.ts',
          toolKind: 'edit',
          toolName: 'fs.write',
        }),
      ),
    ).toEqual({ verb: 'Wrote', object: 'a.ts' });
  });
});

describe('★ todo_reminder 续跑前已完成交付（continuedAfterStop）折叠与结论边界', () => {
  let seq = 0;
  const m = (id: string, kind: string, turnId: number, extra: Record<string, unknown> = {}) => ({
    id,
    kind,
    turnId,
    createdAt: ++seq,
    ...extra,
  });
  const textMsg = (id: string, turnId: number, text: string, extra: Record<string, unknown> = {}) =>
    m(id, 'text', turnId, { text, streaming: false, ...extra });
  const thinkMsg = (id: string, turnId: number, text = '思考') =>
    m(id, 'thinking', turnId, { text, streaming: false });
  const toolMsg = (id: string, turnId: number, toolName: string, extra: Record<string, unknown> = {}) =>
    m(id, 'tool_call', turnId, { title: toolName, toolKind: toolName === 'edit' ? 'edit' : 'execute', toolName, status: 'completed', ...extra });
  const planMsg = (id: string, turnId: number) =>
    m(id, 'plan', turnId, { entries: [{ content: '修订并复审', status: 'pending' }] });
  const endMsg = (id: string, turnId: number, extra: Record<string, unknown> = {}) =>
    m(id, 'turn_end', turnId, { stopReason: 'end_turn', durationMs: 1000, ...extra });

  const visibleIds = (folded: ReturnType<typeof foldFinishedTurns>) =>
    folded.map((it) => (it.type === 'worked' ? `worked:${it.key}` : it.type === 'tools' ? `tools:${it.id}` : `${it.msg.kind}:${it.msg.id}`));

  it('① 本例还原：Bash → thinking → 完整方案(continuedAfterStop) → plan → thinking → todo → 补充 → turn_end', () => {
    const msgs = [
      m('u1', 'user', 1, { text: '给出方案' }),
      toolMsg('bash1', 1, 'bash'),
      thinkMsg('th1', 1, '主方案前思考'),
      textMsg('planFull', 1, '7475字完整方案', { continuedAfterStop: 'todo_reminder' }),
      planMsg('p1', 1),
      thinkMsg('th2', 1, '清理待办思考'),
      toolMsg('todo1', 1, 'todo'),
      textMsg('supp', 1, '1270字补充说明'),
      endMsg('e1', 1),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    expect(visibleIds(folded)).toEqual([
      'user:u1',
      'worked:1#0',
      'text:planFull',
      'plan:p1',
      'text:supp',
      'turn_end:e1',
    ]);
    const worked = folded.find((it) => it.type === 'worked');
    expect(worked?.type).toBe('worked');
    if (worked?.type === 'worked') {
      expect(worked.items.map((it) => (it.type === 'tools' ? 'tools' : it.type === 'msg' ? it.msg.id : 'worked'))).toEqual([
        'tools',
        'th2',
      ]);
    }
    const end = msgs.at(-1)!;
    expect(getTurnConclusion(msgs as never, end)).toBe('7475字完整方案\n\n1270字补充说明');
  });

  it('② 提醒后无 todo 调用（纯思考 + 口头确认补充）与提醒后清理待办无补充正文均保留主方案', () => {
    const noTodo = [
      m('u1', 'user', 1, { text: 'q' }),
      thinkMsg('th1', 1),
      textMsg('full', 1, '主方案', { continuedAfterStop: 'todo_reminder' }),
      planMsg('p1', 1),
      thinkMsg('th2', 1),
      textMsg('verbal', 1, '口头确认'),
      endMsg('e1', 1),
    ];
    expect(visibleIds(foldFinishedTurns(buildStream(noTodo as never), noTodo as never))).toEqual([
      'user:u1',
      'worked:1#0',
      'text:full',
      'plan:p1',
      'text:verbal',
      'turn_end:e1',
    ]);
    expect(getTurnConclusion(noTodo as never, noTodo.at(-1)!)).toBe('主方案\n\n口头确认');

    const noSupp = [
      m('u1', 'user', 1, { text: 'q' }),
      toolMsg('b1', 1, 'bash'),
      textMsg('full', 1, '主方案', { continuedAfterStop: 'todo_reminder' }),
      planMsg('p1', 1),
      thinkMsg('th2', 1),
      toolMsg('todo1', 1, 'todo'),
      endMsg('e1', 1),
    ];
    expect(visibleIds(foldFinishedTurns(buildStream(noSupp as never), noSupp as never))).toEqual([
      'user:u1',
      'worked:1#0',
      'text:full',
      'plan:p1',
      'turn_end:e1',
    ]);
    expect(getTurnConclusion(noSupp as never, noSupp.at(-1)!)).toBe('主方案');
  });

  it('③ 提醒后出现真实工具（bash/edit/read）：blocker 阻断前文豁免，仅保留新终稿', () => {
    for (const realTool of ['bash', 'edit', 'read']) {
      const msgs = [
        m('u1', 'user', 1, { text: 'q' }),
        textMsg('first', 1, '第一版方案', { continuedAfterStop: 'todo_reminder' }),
        planMsg('p1', 1),
        thinkMsg('th2', 1),
        toolMsg('rt1', 1, realTool),
        textMsg('final', 1, '新终稿'),
        endMsg('e1', 1),
      ];
      expect(visibleIds(foldFinishedTurns(buildStream(msgs as never), msgs as never))).toEqual([
        'user:u1',
        'worked:1#0',
        'plan:p1',
        'text:final',
        'turn_end:e1',
      ]);
      expect(getTurnConclusion(msgs as never, msgs.at(-1)!)).toBe('新终稿');
    }
  });

  it('④ 连续两次提醒均只清待办全部保留；首次调真工具、二次只清待办则仅保二次前后', () => {
    const twoClean = [
      m('u1', 'user', 1, { text: 'q' }),
      toolMsg('b1', 1, 'bash'),
      textMsg('d1', 1, '交付一', { continuedAfterStop: 'todo_reminder' }),
      planMsg('p1', 1),
      thinkMsg('th1', 1),
      toolMsg('todo1', 1, 'todo'),
      textMsg('d2', 1, '交付二', { continuedAfterStop: 'todo_reminder' }),
      thinkMsg('th2', 1),
      toolMsg('todo2', 1, 'todo'),
      textMsg('d3', 1, '交付三'),
      endMsg('e1', 1),
    ];
    expect(visibleIds(foldFinishedTurns(buildStream(twoClean as never), twoClean as never))).toEqual([
      'user:u1',
      'worked:1#0',
      'text:d1',
      'plan:p1',
      'text:d2',
      'text:d3',
      'turn_end:e1',
    ]);
    expect(getTurnConclusion(twoClean as never, twoClean.at(-1)!)).toBe('交付一\n\n交付二\n\n交付三');

    const mixed = [
      m('u1', 'user', 1, { text: 'q' }),
      textMsg('d1', 1, '首版方案', { continuedAfterStop: 'todo_reminder' }),
      toolMsg('realBash', 1, 'bash'),
      textMsg('d2', 1, '补完工具后方案', { continuedAfterStop: 'todo_reminder' }),
      thinkMsg('th2', 1),
      toolMsg('todo2', 1, 'todo'),
      textMsg('d3', 1, '末段补充'),
      endMsg('e1', 1),
    ];
    expect(visibleIds(foldFinishedTurns(buildStream(mixed as never), mixed as never))).toEqual([
      'user:u1',
      'worked:1#0',
      'text:d2',
      'text:d3',
      'turn_end:e1',
    ]);
    expect(getTurnConclusion(mixed as never, mixed.at(-1)!)).toBe('补完工具后方案\n\n末段补充');
  });

  it('⑤ 调 todo 前无标过程陈述照常折叠；末段补充前带 thinking 不阻断主方案', () => {
    const msgs = [
      m('u1', 'user', 1, { text: 'q' }),
      toolMsg('b1', 1, 'bash'),
      textMsg('full', 1, '主方案', { continuedAfterStop: 'todo_reminder' }),
      planMsg('p1', 1),
      thinkMsg('th1', 1),
      textMsg('narration', 1, '我先清一下待办'), // stopReason=toolUse 无标过程陈述
      toolMsg('todo1', 1, 'todo'),
      thinkMsg('th2', 1),
      textMsg('supp', 1, '补充说明'),
      endMsg('e1', 1),
    ];
    expect(visibleIds(foldFinishedTurns(buildStream(msgs as never), msgs as never))).toEqual([
      'user:u1',
      'worked:1#0',
      'text:full',
      'plan:p1',
      'text:supp',
      'turn_end:e1',
    ]);
    expect(getTurnConclusion(msgs as never, msgs.at(-1)!)).toBe('主方案\n\n补充说明');
  });

  it('⑥ error / abort / ask_user / permission / planDoc / system 阻断豁免；缺字段旧消息回退旧算法', () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['error 卡(turnId=-1)', m('err1', 'error', -1, { message: 'boom' }), '新终稿'],
      ['未答 ask_user', m('ask1', 'ask_user', 1, { question: 'q?', options: [] }), '新终稿'],
      ['未答 permission', m('perm1', 'permission', 1, { title: 'allow?', options: [] }), '新终稿'],
      ['planDoc', textMsg('pd1', 1, 'Plan', { planDoc: true }), '新终稿'],
      ['system 公告', m('sys1', 'system', -1, { text: 'notice' }), '新终稿'],
    ];
    for (const [label, blocker, expectedConc] of cases) {
      const end = endMsg('e1', 1);
      const msgs = [
        m('u1', 'user', 1, { text: 'q' }),
        textMsg('full', 1, '旧正文', { continuedAfterStop: 'todo_reminder' }),
        thinkMsg('th1', 1),
        blocker,
        textMsg('final', 1, '新终稿'),
        end,
      ];
      const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
      expect(visibleIds(folded), label).not.toContain('text:full');
      expect(getTurnConclusion(msgs as never, end), label).toBe(expectedConc);
    }

    // turn_end(error / aborted / cancelled) 均不触发豁免
    for (const badEnd of [{ stopReason: 'error' }, { stopReason: 'aborted' }, { stopReason: 'cancelled' }, { stopReason: 'end_turn', userStopped: true }]) {
      const msgs = [
        m('u1', 'user', 1, { text: 'q' }),
        textMsg('full', 1, '旧正文', { continuedAfterStop: 'todo_reminder' }),
        thinkMsg('th1', 1),
        textMsg('final', 1, '尾段'),
        endMsg('e1', 1, badEnd),
      ];
      expect(getTurnConclusion(msgs as never, msgs.at(-1)!)).toBe('尾段');
    }

    // 历史旧消息缺 continuedAfterStop → 严格回退旧算法（旧正文被折叠）
    const legacy = [
      m('u1', 'user', 1, { text: 'q' }),
      toolMsg('b1', 1, 'bash'),
      textMsg('full', 1, '历史方案'),
      planMsg('p1', 1),
      thinkMsg('th2', 1),
      toolMsg('todo1', 1, 'todo'),
      textMsg('supp', 1, '补充'),
      endMsg('e1', 1),
    ];
    expect(visibleIds(foldFinishedTurns(buildStream(legacy as never), legacy as never))).toEqual([
      'user:u1',
      'worked:1#0',
      'plan:p1',
      'text:supp',
      'turn_end:e1',
    ]);
    expect(getTurnConclusion(legacy as never, legacy.at(-1)!)).toBe('补充');
  });

  it('⑦ 多阶段任务链末回合命中 todo_reminder：外层 delivery 同时保留主方案与补充', () => {
    const msgs = [
      m('u1', 'user', 1, { text: '多阶段任务' }),
      thinkMsg('h1', 1),
      toolMsg('k1', 1, 'read'),
      textMsg('t1', 1, '阶段 1 汇报'),
      endMsg('e1', 1, { stopReason: 'background', backgroundKind: 'task', backgroundPending: true }),
      // 阶段 2（末回合）：主方案 stop → todo_reminder → thinking + todo → 补充
      toolMsg('k2', 2, 'bash'),
      textMsg('full2', 2, '阶段 2 完整方案', { continuedAfterStop: 'todo_reminder' }),
      planMsg('p2', 2),
      thinkMsg('h2', 2, '清理待办'),
      toolMsg('todo2', 2, 'todo'),
      textMsg('supp2', 2, '阶段 2 补充说明'),
      endMsg('e2', 2, { stopReason: 'background', backgroundKind: 'task', backgroundPending: false }),
    ];
    const folded = foldFinishedTurns(buildStream(msgs as never), msgs as never);
    const outer = folded.find((it) => it.type === 'worked' && it.key === 'task-e2');
    expect(outer?.type).toBe('worked');
    expect(folded.slice(folded.indexOf(outer!) + 1).map((it) => (it.type === 'msg' ? it.msg.id : it.type))).toEqual([
      'full2',
      'supp2',
      'e2',
    ]);
    if (outer?.type === 'worked') {
      // plan 随过程折叠进外层 Worked for
      expect(outer.items.some((it) => it.type === 'msg' && it.msg.id === 'p2')).toBe(true);
    }
    expect(buildTurnConclusions(msgs as never).get('e2')).toBe('阶段 2 完整方案\n\n阶段 2 补充说明');
  });

  it('⑧ 严格 <session_link_return> 存在对应 returned 审计卡时从主消息流隐身；无配对或非严格文本保留', () => {
    const returnXml =
      '<session_link_return link_id="sl_ret_1" from_session="B" from_title="Worker">\n任务已完成。\n</session_link_return>\n\n上述已委派的对话任务已完成并自动回传结果。请审阅结论并继续当前任务。';
    const pairedMsgs = [
      m('n-ret', 'system', -1, {
        text: 'Worker 已回传结果',
        notice: {
          type: 'sessionLink',
          linkId: 'sl_ret_1',
          action: 'returned',
          targetSessionId: 'B',
          targetTitle: 'Worker',
          summary: '任务已完成。',
        },
      }),
      m('u-ret', 'user', 2, { text: returnXml }),
      textMsg('a-ret', 2, '我继续基于结果推进。'),
      m('u-mention', 'user', 3, { text: '请帮我排查 <session_link_return> 相关代码' }),
    ];
    const pairedIds = visibleIds(buildStream(pairedMsgs as never));
    expect(pairedIds).not.toContain('user:u-ret');
    expect(pairedIds).toContain('system:n-ret');
    expect(pairedIds).toContain('text:a-ret');
    expect(pairedIds).toContain('user:u-mention');

    // 无对应 returned 审计卡（历史旧消息）时，保留给视图层退化渲染里程碑卡
    const orphanMsgs = [
      m('u-orphan', 'user', 1, { text: returnXml }),
      textMsg('a-orphan', 1, '已阅'),
    ];
    expect(visibleIds(buildStream(orphanMsgs as never))).toContain('user:u-orphan');
  });

  it('⑨ 跨对话 dispatched / returned 审计卡始终留在外层 Worked for 之外，不吞入过程时间线', () => {
    const returnXml =
      '<session_link_return link_id="sl_ret_chain" from_session="B" from_title="Worker">\n完成结论。\n</session_link_return>\n\n上述已委派的对话任务已完成并自动回传结果。请审阅结论并继续当前任务。';
    const msgs = [
      m('u1', 'user', 1, { text: '开始主任务' }),
      toolMsg('t1', 1, 'read'),
      m('disp1', 'system', -1, {
        text: '已派给 Worker',
        notice: {
          type: 'sessionLink',
          linkId: 'sl_ret_chain',
          action: 'dispatched',
          targetSessionId: 'B',
          targetTitle: 'Worker',
        },
      }),
      textMsg('a1', 1, '已派出子任务。'),
      endMsg('e1', 1, { stopReason: 'background', backgroundKind: 'task', backgroundPending: true }),
      toolMsg('t2', 2, 'shell'),
      textMsg('a2', 2, '等待期间整理好索引。'),
      endMsg('e2', 2, { stopReason: 'end_turn', backgroundPending: false }),
      m('ret1', 'system', -1, {
        text: 'Worker 已回传',
        notice: {
          type: 'sessionLink',
          linkId: 'sl_ret_chain',
          action: 'returned',
          targetSessionId: 'B',
          targetTitle: 'Worker',
          summary: '完成结论。',
        },
      }),
      m('u_ret', 'user', 3, { text: returnXml }),
      toolMsg('t3', 3, 'shell'),
      textMsg('a3', 3, '综合完成。'),
      endMsg('e3', 3, { stopReason: 'end_turn', backgroundPending: false }),
    ];
    const stream = buildStream(msgs as never);
    const folded = foldFinishedTurns(stream, msgs as never, { taskRunSettled: true });
    const topSystems = folded
      .filter((it): it is Extract<typeof it, { type: 'msg' }> => it.type === 'msg' && it.msg.kind === 'system')
      .map((it) => it.msg.id);
    expect(topSystems).toContain('disp1');
    expect(topSystems).toContain('ret1');
    const nestedSystemIds = folded
      .filter((it): it is Extract<typeof it, { type: 'worked' }> => it.type === 'worked')
      .flatMap((w) =>
        w.items.filter((sub): sub is Extract<typeof sub, { type: 'msg' }> => sub.type === 'msg' && sub.msg.kind === 'system'),
      )
      .map((sub) => sub.msg.id);
    expect(nestedSystemIds).toEqual([]);
  });
});
