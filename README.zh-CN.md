# pi-tiny-better-edit

[![ci](https://github.com/moonqianqiu/pi-tiny-better-edit/actions/workflows/ci.yml/badge.svg)](https://github.com/moonqianqiu/pi-tiny-better-edit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-tiny-better-edit)](https://www.npmjs.com/package/pi-tiny-better-edit)
[![license](https://img.shields.io/npm/l/pi-tiny-better-edit)](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/LICENSE)

给 [pi](https://pi.dev) 的 `read` 与 `edit`，换成锚点协议：模型用 3 个字符的哈希定位一行，不再复述旧文本；每一次拒绝都连同重试所需的行一起返回。

两个工具的常驻提示词合计 **595 token**，内置的一对是 454。差额覆盖纯读参数及其使用纪律、`offset` 的 number / 数字串 / 锚点契约，以及 read/edit 的行为说明；逐项实测见 [docs/bench.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/bench.md)。

```
y5r│        return 1;
```

[English](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/README.md) · 中文

## 为什么

编辑里最贵也最脆的一步，是把旧文本一字不差地抄回去：少一个空格就匹配失败，重试还要为同一段文本再付一次钱。锚点只有 3 个字符。当它解析不到时，错误里带着当前那一行和新的锚点，修复是一次往返，不需要重读。

已有六个插件做了这件事，但都在提示词上付了账：常驻 1 190 到 4 779 token，多半花在描述模型很少用到的工具、模式和配置上。这个是精简版——模型可见的那一面保持同样的 fail-closed 编辑语义，复杂度全部塞进模型看不见的代码里。

## 安装

```sh
pi install npm:pi-tiny-better-edit
```

或直接加载本地检出：

```sh
pi -e ./index.ts
```

扩展用原来的名字注册 `read` 和 `edit`，覆盖内置工具。

## read

```
read({ path, offset?, limit?, anchors?, help? })
```

```
src/cart.ts · 42 lines
k9m│import { price } from "./price";
w4k│
d2x│export function total(items) {
```

- `│` 前的 3 个字符是锚点。不显示行号：锚点就是地址，行移动了也不会失效。
- 锚点按「一次会话、一个文件」发放：同样的文本在两个文件里得到不同的锚点，所以把一个文件的锚点用到另一个文件上会被拒（`E_FOREIGN`），而不是落到那个碰巧同内容的行上。
- `offset`：JSON number 是从 1 开始的行号；只含数字的字符串（`"2"`、`"2.0"`、`" 4 "`）同样当行号——除非它正好是本文件的 live 锚点，或另一个文件的锚点（本文件已退役的旧锚点不算），锚点优先。优先用纯数字，把字符串留给锚点。其余字符串是 3 字符锚点。整行也可以，diff 的 `+ ` 前缀会被忽略，`│` 前的文本必须恰好是 3 个字符。
- 默认上限 2000 行 / 50 KB，超出时给出继续读的提示；单行超过 50 KB 会显示为占位符并保留锚点，仍然可以替换。
- 图片以附件返回，并按模型自己的限制缩放（超限的会被缩小并在文字里注明比例；看不了图的模型照样拿到文件）。二进制、目录、UTF-16/32 直接拒绝。

## edit

```
edit({ path, edits: [{ from, to?, text?, at? }], undo? })
```

```
edited src/cart.ts (-1 +1)
- k9m│  let sum = 0;
+ w4k│  let sum = items.reduce((a, b) => a + b.price, 0);
  d2x│}
```

- `from`/`to` 是首尾都包含的锚点；省略 `to` 就是单行。
- 区间按整体校验：读完之后 `from` 与 `to` 之间有任何一行被插入、删除或改写，整条编辑都会被拒绝（`E_STALE`）并回吐那一窗——不会静默替换掉你没读过的行。
- 区间还要求「整段都被服过」：先读 1–100、再读 201–300，中间 101–200 只在快照里、从没打印给你；跨过这段空洞的区间同样会被拒，并回吐该先读的那一窗。`at` 插入不受此限：它不替换任何东西，只需要它点名的那一端被服过。
- `text` 是用 `\n` 连接的正文；空 `text` 表示删除。`at: "before" | "after"` 表示插入而不是替换，新行沿用锚点行的行尾。
- 一次调用里的所有编辑都对「你读到的那一刻」校验，然后自底向上整体生效，否则一个都不写。区间重叠在写入前就被拒绝。
- 回执里的 diff 带新锚点，所以连着改下一处不必重读。
- `undo: true` 撤销本会话对该文件的上一次编辑；期间文件变过则拒绝。undo 记录只留在本会话，且有界（64 个文件 / 64MB）；更旧的文件可能失去撤销记录，刚成功的这次编辑永远保留。
- 在 TUI 里，edit 行自己画标题和完整回执，与内置 edit 一致；折叠成多紧交给压缩插件决定，这里不替它做策略。

## 出问题时

| 发生了什么 | 你会拿到 |
|---|---|
| 行移动了，内容没变 | 静默生效 |
| 行在磁盘上被改过，或区间内部被改过 | `E_STALE` + 当前几行 |
| 区间里有一部分从没被服过 | `E_STALE` + 该先读的那一窗 |
| 锚点从未发出过 | `E_UNKNOWN` |
| 锚点属于另一个文件 | `E_FOREIGN` |
| 重复行现在有歧义 | `E_AMBIG` + 候选 |
| 区间重叠 | `E_OVERLAP`，一个字都不写 |
| 内容与原来相同 | `E_NOOP`；连续三次变成 `E_LOOP` |
| 写入失败 | `E_IO` + `publication: UNKNOWN` |
| `text` 里还带着 `tag│` 前缀 | `E_BAD_SHAPE` |

`UNKNOWN` 表示这次写可能落了盘、也可能没有，重试前先读一次。`help: true` 按需返回完整手册——长篇解释都放在那里，不问就不花 token。

## 字节

- 换行是逐行保留、从文件里复制的：CRLF 还是 CRLF，LF 还是 LF，混用还是混用。1:1 替换时每行拿回自己的行尾，插入的新行沿用相邻锚点行的行尾。工具不会自行增删文件末尾的换行：在末行之后插入时保留末行原本有无换行；删除末行会连同它的终止符一起删掉，新的末行以什么结尾，文件就以什么结尾。
- BOM 显示时剥掉，写入时保留。
- GBK 文件只有在「解码→重编码」逐字节一致时才按中文读出、按 GBK 写回，read 头部会标 `· GBK, no emoji`。不能往返的 GBK（例如 U+3000 的另一个合法字节对），或 UTF-8 BOM 配 GBK 正文，仍然可以读，但头部会标 `not UTF-8` / `BOM · not UTF-8`，edit 会带原因拒绝。GBK 装不下的字符（emoji 等）会被点名拒绝，绝不改成另一种编码——**文件用什么编码是文件的事实，不是参数**。UTF-16/32 直接拒绝；既非 UTF-8 也非 GBK 的字节可以读，但头部标 `not UTF-8`，不能编辑。
- 写入走临时文件 + `fsync` + `rename`，并在宿主提供的按文件写入队列里执行。

## 成本

真分词器、真工具调用，不是字符估算：

| | 本插件 | 内置 |
|---|---:|---:|
| 常驻提示词（read + edit） | **595** | 454 |
| `read`，173 行文件 | 2,336 | 1,764 |
| `read`，173 行文件，`anchors: false` | 1,774 | 1,764 |
| `edit` 参数，单行 | 47 | 71 |

锚点让每读一行多花 3.3 token；不想付就传 `anchors: false`，拿回内置的纯文本形状，那些行要补一次带锚的 read 才能编辑。五个任务、每个五次、两个模型：小模型 **41,614 → 32,275**，`deepseek-flash` 上 **42,331 → 32,292**。但这个数字的诚实形态是：**普通编辑上两者基本打平**（四个任务合计 −4.7%），89% 的节省来自同一格——「目标行在读到动手之间被改掉」。内置只能回 `Could not find the exact text...`，模型于是猜偏移、失败、重读，每一轮都重发整段对话，即便是强模型也要 5.6 次调用；锚点拒绝里带着当前那一行，一次重试就够。方法、完整表格与保留意见见 [docs/bench.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/bench.md)，用 `npm run audit` 和 `npm run ab` 可复现。

## 什么时候别用它

- **改一行就走。** read 印出的行会留在上下文里、之后每一轮都重发。打开文件、改一行、结束——内置便宜几百 token（22 行文件约 4,750 对 5,070）。
- **读很多、几乎不改。** 传 `anchors: false`，付内置的价。理解项目、看某个文件干什么、做决定前扫一遍：这些都不需要地址。
- **永远不会改的文件。** 同上；锚点协议在这里没有可提供的价值。

这套测量支持的判据：一次 read 后面跟两次以上编辑，本插件才赢。低于这个数，你买的是没人花的地址。

## 缩进漂移

`text` 是原样写入的，所以「文字对、行首空格漏了」这种替换会把文件打平。这时成功回执里会多一行：

```
! indentation changed on line 12: "    " → ""
```

只比较 1:1 替换，每次最多 3 条，**只报告、绝不改写**——对工具来说，"本来就该顶格"和"忘了缩进"长得一模一样，所以报出来让人判断。行数变了的重排不比较。

## 并发写入

`withFileMutationQueue` 只在单个 pi 进程内串行；另一个 agent 或另一个写同一文件的程序仍可能读到同一版本，然后被静默覆盖。所以每次编辑都在「读 → 解析 → 写」整段持有一把文件锁：锁被占时最多等 3 秒，然后报 `E_IO` + `lock: TIMEOUT` 且一个字不写。锁龄超过 15 秒只有在其记录的 PID 已不存在时才会被抢占；活着的持有者永远不会被顶掉。这把锁是协作式的：本插件的另一进程会遵守它，但不拿这把锁的编辑器或 formatter 仍可能竞争。细节见 [docs/design.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/design.md)。

## 明确不做的事

不做 MVCC / SQLite 状态，不做 formatter 漂移自动 rebase，不自动重读，不接管 `grep`/`write`，不做 copy/move/outline 工具，不做换行符配置，不自动修缩进。锚点只活在进程内存里：重启就要重读，反正上下文也已经丢了。

## 什么时候该换别家

本插件刻意停在两个工具、零状态。需要更多能力时，诚实的答案是换插件，而不是在这里打补丁：

- **outline、自动重读、持久 undo、租约、`cat`/`grep` 输出带锚** —— [pi-better-edit](https://www.npmjs.com/package/pi-better-edit)。
- **输出里保留行号、`LINE#HASH`、stale 时做三方合并** —— [pi-hashline-edit](https://www.npmjs.com/package/pi-hashline-edit)。
- **`grep` 直接回可编辑锚点、`outline`、`copy`/`move`、`replace`** —— [pi-hashline-edit-pro](https://www.npmjs.com/package/pi-hashline-edit-pro)。
- **输出预算随上下文缩放、`grep` 锚点、编辑后执行命令** —— [@criogaid/pi-hashline-edit](https://www.npmjs.com/package/@criogaid/pi-hashline-edit)。
- **PDF/ZIP/URL/SQLite 当可读资源、多文件预检** —— [@pi-kaush/pi-better-read-edit](https://www.npmjs.com/package/@pi-kaush/pi-better-read-edit)。

完整对照（含每家付出的常驻 token）：[docs/plugins.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/plugins.md)。

## 延伸阅读

- [docs/design.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/design.md) — 协议、正确性模型、每个 token 为什么在提示词里；开头是其余文档的地图
- [docs/decisions.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/decisions.md) — 每条走的路、放弃的路，以及什么情况下会翻案
- [docs/risks.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/risks.md) — 还没被证实的赌注，与各自的重估信号
- [docs/plugins.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/plugins.md) — 六个同类插件：借了什么、拒了什么
- [docs/testing.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/testing.md) — 每层验证证明什么，以及它抓到过的真 bug
- [docs/bench.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/bench.md) — 测量方法与全部保留意见
- [docs/audit-pi-1.8.0.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/audit-pi-1.8.0.md) — 与 pi 内置 `read` / `edit` 的逐条行为对照；1.10.0 只补查渲染接口
- [docs/development.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/development.md) — 脚本、CI 与发布
- 自审计记录（历史，不再更新）：[2026-12-10](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/audit-2026-12-10.md)、[2026-12-11](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/audit-2026-12-11.md)、[2026-12-13](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/docs/audit-2026-12-13.md)
- [CHANGELOG.md](https://github.com/moonqianqiu/pi-tiny-better-edit/blob/main/CHANGELOG.md) — 逐版本变更

MIT.
