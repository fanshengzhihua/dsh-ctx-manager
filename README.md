# dsh-ctx-manager

给 DeepSeek Harness 的三个上下文管理工具——查看、改写、整理——外加每轮一行的上下文仪表。

它们让模型在上下文涨满之前自己动手收拾，而不是等兜底压缩被动触发。

插件只提供能力：模型遵循什么压缩策略，得由你提供，要自行放进 AGENTS.md 中。仓库里带了一份《默认压缩策略》，可以直接用。默认情况下，模型在上下文达到 160000 token（1M 窗口下约 16%）时会开始考虑压缩。

## 装了什么

| 工具 | 作用 |
| --- | --- |
| `context_inspect` | 查看上下文：整体结构、按位置列出节点、搜索、读回被替换掉的原文 |
| `context_edit` | 把上下文里的一段或多段换成自己写的文字；原文不会丢，随时能读回 |
| `context_room` | 整理室：进去之后照常翻查改，退出时把整段过程收成一句话；原文仍可从 `past` 读回 |

另外每轮开头会多一行仪表，显示最近一次请求的 token 数、占建议线的百分比、比上一轮涨了多少（有滞后，见 `docs/DETAIL.md`）。

三个工具的描述里自带授权：模型可以自行决定何时使用，不必每轮询问用户。

## 安装

这是一个 DSH bundle 插件，挂在 profile 的宿主层，装一次对所有会话生效。

从 GitHub 仓库安装（需要能访问 GitHub）：

```bash
dsh plugin --profile desktop add github:fanshengzhihua/dsh-ctx-manager
```

发布到 npm 后，也可以直接用包名：

```bash
dsh plugin --profile desktop add dsh-ctx-manager
```

访问不了 GitHub 时，可以先把仓库下载到任意目录，再用绝对路径安装（路径换成你自己的；`dsh plugin` 会把参数原样交给 pnpm，相对路径按 profile 目录解析，所以这里必须用绝对路径）：

```bash
dsh plugin --profile desktop add link:D:/path/to/dsh-ctx-manager
```

装完重启 DSH。插件会把自己登记进 profile 的 `dsh.profile.bundles`；重启后会话里能看到三个工具就说明挂上了，没看到就检查 profile 的 `package.json` 里有没有 `dsh-ctx-manager`。

## 配套的压缩策略提示词

插件只提供能力，什么时候查、什么时候收、收到什么程度，交给模型判断。

仓库同时提供一份「默认压缩策略」（[`prompt/默认压缩策略.md`](prompt/默认压缩策略.md)），建议放进你的 `AGENTS.md` 或预设的常驻指令里。它讲的是什么时候收拾、留下什么、搬去哪里，不写任何工具操作步骤，也不绑具体模型。

不装这份提示词，工具照样能用；装了，模型更容易想起来主动整理。

## 配置

`meter.adviceLine`——仪表显示的百分比分母，默认 `160000`（1M 窗口下约 16%）。嫌太紧或太松，改 `index.js` 里的 `METER_ADVICE`；插件也支持用配置 `meter.adviceLine` 覆盖。

三个工具的描述支持覆盖（`config.inspect` / `config.edit` / `config.room`），用于微调措辞，一般不需要动。

## 限制

- **兜底压缩的阈值改不了。** DSH 内置预设的压缩在窗口 80% 处触发，本插件不修改它。想改只能自己建一个预设，做法见下一节。
- **依赖 DSH 内部接口。** 用到会话表面、token meter 等接口，其中 `session.eventAt()` 已被标记弃用，上游变更时需要跟着调整。
- **宿主层挂载。** 三个工具对所有会话可见，无法限定在某个预设里使用。
- **整理室是内存状态。** 重启后打开的整理室会丢，下一次 `start` 重新开一个。
- **压力到兜底线九成时整理室自动作废**，过程留在上下文里交给兜底压缩。
- **仪表可能一轮多行。** 一轮之内涨得太多（约 3 万 token）时会再补一行，提醒这一轮本身就涨得快。

## 改兜底压缩的触发点

内置预设的 80% 写在预设内部的插件行里，任何补丁层都碰不到，所以要自己建一个预设：

1. 在 `~/.dsh/.agent-presets/` 下新建一个目录，比如 `我的预设/`。
2. 放一个 `preset.yml`，写名字和描述：

   ```yaml
   name: 我的预设
   description: 兜底压缩提前到窗口一半
   order: 30
   ```

3. 放一个 `agent.cordis.yml`，内容是完整的插件列表——从你当前在用的预设照抄一份，只改 `compaction-basic` 这一行：

   ```yaml
   - id: compaction-basic
     name: '@deepseek-ai/dsh-compaction-basic'
     config:
       thresholdRatio: 0.5   # 窗口的 50% 触发；默认 0.8
   ```

4. 重启 DSH，新建会话时选这个预设。

阈值是相对上下文窗口的比例。调低意味着更早触发压缩、留给任务的上下文更少，按自己的使用习惯定。

## 卸载

```bash
dsh plugin --profile desktop remove dsh-ctx-manager
```

然后重启 DSH。按 `link:` 本地路径装的，还要把 profile `package.json` 里对应的依赖删掉。

## 开发

设计细节、数据来源与测试说明见 [`docs/DETAIL.md`](docs/DETAIL.md)。测试脚本在 `tests/` 下，用 Node 直接运行。

许可证：MIT。
