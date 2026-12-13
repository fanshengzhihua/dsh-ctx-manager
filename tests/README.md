# 离线回归测试

用假的 `ctx` / `session` / `tokenMeter` 驱动真实的 `apply()`，不开会话。任何一次改完 `index.js` 或 `cordis.patch.yml` 都该先跑这里。

## 怎么跑

在 `ctx-manager\` 目录下（或 `tests\` 里直接跑）：

```powershell
node tests\meter-test.mjs
node tests\edit-test.mjs
node tests\search-test.mjs
node tests\range-past-test.mjs
node tests\room-test.mjs
node tests\ctx-config-test.mjs
node tests\structure-test.mjs
node tests\check-patch.mjs
node tests\origin-test.mjs
```

全部退出码 0 即通过。脚本自己会打印 `PASS ...` 逐项和最后的 `全部 N 项通过`；失败时打印 `FAIL 名字 :: 细节` 并以 1 退出。

## 各测什么

| 文件 | 项数 | 覆盖 |
|---|---|---|
| `meter-test.mjs` | 26 | 仪表注入：轮首必出、涨幅、负数、轮内补行（29,999 不注入 / 30,000 注入）、id 带步号、计量器抛错不拖住 agent、系统提醒包裹 |
| `edit-test.mjs` | 46 | `context_edit`：一种形状、写入、从后往前、每处 `sourceEventSeqs`、报告、各类拒绝（越界/顺序/系统消息/配对/空文本/重叠）、一处坏整次拒绝、批量提交原子（被拒就整次没写）、缓存行、不在表面时的最近节点、被替换的 seq 指向 past |
| `search-test.mjs` | 17 | `search`：表面与被改掉两边都搜、计数、大小写不敏感、读不到时分开说明 |
| `range-past-test.mjs` | 52 | `range` 的三种「没有」、`lines` 行数（截断/夹上限/默认）、`from` 负数从尾部数、`to` 负数被拒、`past` 拒绝负数、`past` 目录/全文/30,000 上限、多区间跨旧替换、嵌套替换归属、倒序替换、structure 的实测/估算/无用量三态与不可压・可压拆分、range 标注工具名、重复调用标旧副本 |
| `room-test.mjs` | 57 | 整理室：`start` 幂等、起点回退、`end` 后下一步收尾、`cancel` 不收尾、自动作废（90%）、用户插话也被整段收（留不留由模型在 `note` 里决定）、note 超 6000 字被拒且不收尾、失败留话、待收尾时再 `start` 被拒 |
| `ctx-config-test.mjs` | 29 | 提示词配置：传 config 生效、不传回落、坏值不崩、九个工具的 description/参数覆盖 |
| `structure-test.mjs` | 18 | `structure` 的分类：按用途分九类、assistant 按块长度比例拆 token、条数按块各计、表面拆成不可压・可压、中文密度修正、下一步预计 |
| `check-patch.mjs` | 12 | `cordis.patch.yml` 结构：单行插件插入、id/name、不带 config、`!!js` 标签；直接挂载默认描述，验授权句在最前、默认描述真的挂到了工具上 |
| `origin-test.mjs` | 16 | 「谁改的」：四种 replace 来源（我改的 / 整理室 / 自动剪裁 / 兜底压缩）分清、`past` 按来源分组且组内最近的在前、`search` 命中带来源、`edit` 单处也回报原文 seq、`structure` 报同文重复且不把前缀相同的误判成重复 |


合计 273 项。

## 依赖

- `js-yaml` 优先从插件自己的 `node_modules` 解析，其次从 profile 的 `node_modules`——换机器/换 profile 路径要改这一处。
- 其余只用 Node 内置。

## 加新测试

在对应文件里加 `check('名字', 条件, 细节)`；场景属于新能力就新建文件并在这里登记，更新项数。测的是「行为」不是「实现」：断言输出文案、事件形状、拒绝理由，不要断言内部函数名。

## 用整理室验证整理室时的注意

子智能体按「start → end → 看表面」验证整理室时，收尾本身会把验证证据收成一句痕迹，它看到证据没了可能以为没验证成功、又重做一遍，留下大量重复痕迹。派这类验证任务时二选一：验证完用 `cancel`（过程保留），或明确告诉它「收尾后去 `past` 读回证据」。
