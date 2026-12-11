# 六个同类插件：我们借了什么、拒了什么

这张表存在的目的不是排名，而是**下一次改设计时的对照基线**：谁已经解决了某个问题、谁踩过某个坑、我们当初为什么选择另一条路。

**抓取日期 2026-12-10**，版本为当日 npm 上的最新版。这类包发版很快——`pi-better-edit` 已经到 2.22，`@criogaid/pi-hashline-edit` 是 0.15.1——所以每条都写了"重审触发"：不是"以后再看"，而是具体的、能观察到的信号。

刷新方式：

```sh
npm view pi-better-edit pi-hashline-edit pi-hashline-edit-pro version
npm view @criogaid/pi-hashline-edit @pi-kaush/pi-better-read-edit version
# 然后读各自的 README，按下表逐条核对
```

---

## 1. `pi-better-edit` · rianico · 2.22.2

[npm](https://www.npmjs.com/package/pi-better-edit) · [repo](https://github.com/rianico/pi-better-edit)

**做法**：4 字符 base62 锚点（`[A-Za-z0-9]`，`│` 分隔），底下是 (File, Content)-Addressed Line Identity 加一套 **MVCC v2**：租约落在 `${XDG_STATE_HOME}/pi-better-edit/` 的本地状态库里，所以"survives a format pass is the lease, not the anchor spelling"——一次 formatter 重排不会让锚点作废。失败即拒绝并回吐当前行 + 新租约。`undo_last_edit` 持久。可选 **bash 视图拦截**：`cat` / `head` / `tail` / `sed -n` / `grep` / `rg` / `od` / `xxd` 的输出被换成带锚点的行。

**我们借了**：拒绝即回吐可用行（我们是拒绝时 `adopt` 进快照，不存租约）、编辑后 diff 自带新锚、undo、行首 `│` 分隔符。

**我们拒了**：MVCC + 本地状态库（我们用进程内存，重启就重读）、bash 视图拦截（隐式改变别的工具的输出，出问题难以归因）、formatter 漂移 rebase（2% 场景，代价是整套租约机制）、4 字符锚点（多一个字符，每行多付 token）。

**重审触发**：出现无状态的模式（不写 XDG 目录也能工作）；或锚点宽度变成可配——那会直接改变我们的成本模型。

---

## 2. `pi-hashline-edit` · RimuruW · 原版

[npm](https://www.npmjs.com/package/pi-hashline-edit) · [repo](https://github.com/RimuruW/pi-hashline-edit)

**做法**：`LINE#HASH:` 前缀——**保留 1-indexed 行号**，锚点挂在行号后面。stale 时先试 3-way snapshot merge（fuzz 0）自动恢复，失败才报错并给新锚。原子写（temp + rename），符号链接链与硬链接安全。

**我们借了**：一次调用内所有编辑对同一份 pre-edit 快照校验、自底向上应用（与下面的 kaush 同源）。

**我们拒了**：行号。行号一出现，"插入一行导致后面全错位"这类失败就回来了，而我们全部收益的一半来自消除它。

**重审触发**：它去掉行号，或提供无行号模式。

---

## 3. `pi-hashline-edit-pro` · YuGiMob · 原版的严格 fork

[npm](https://www.npmjs.com/package/pi-hashline-edit-pro) · [repo](https://github.com/YuGiMob/pi-hashline-edit-pro)

**做法**：九个工具（`read` `outline` `replace` `replace_match` `insert` `copy` `move` `grep` `undo_last_change`），语义严格：不静默重定位、不自动纠正、不模糊匹配。**锚点是分配的，不是派生的**：每个被服务过的行（read / grep / write 后的 auto-read 块 / 编辑后的 diff）拿到下一个空锚，分配表就是身份，因此跨代不会重算。锚点 5 字母小写，`anchor│` 单元控制在 3 tok 内。错误码细（`E_WRITE_HASH_ECHO`、`E_MATCH_NOT_ISOLATED`）。

**我们借了**："重复行各自可寻址"这个目标。手段不同：他们用分配表，我们用 `k`（同内容出现序号）派生，再加邻行指纹判断跨代是否仍是同一物理行——不需要持久化；重复组大小变化时旧 tag 进入 dead，拒绝而不是滑到另一条同内容行。

**我们拒了**：`outline` / `replace_match` / `copy` / `move` / auto-read-all。每一个都要进常驻描述，而使用频率撑不起这笔开销。

**重审触发**：它把工具砍回 2 个（回到我们假设的形态，说明多工具不是市场要求）；或分配式锚点在无持久化前提下也能跨会话。

---

## 4. `@criogaid/pi-hashline-edit` · Criogaid · 0.15.1

[npm](https://www.npmjs.com/package/@criogaid/pi-hashline-edit) · [repo](https://github.com/Criogaid/pi-hashline-edit)

**做法**：`LINE#HASH` 加 `steps` / `then_run` 结构，一次最多 64 个操作、区间不许重叠、缝隙最多一次插入。**一个陈旧锚点拒绝整次调用**，报告直接指向移动后的行。写绑定到"调用时读到的字节"，失败时分别报告 publication 与命令状态（三态）。**结果预算随模型上下文窗口缩放**。`shiftRadius`（默认 15，0–100）控制 stale 时在多大范围内找行。**`grep` 合法 UTF-8 的命中行始终带锚**（默认 4 字符 `LINE#HASH`，没有开关；`anchors: false` 是 `read` 的开关，不是 `grep` 的）：内容模式会重读命中文件，算好行哈希再输出，所以 grep 的行可以直接拿去 edit。

**我们借了**：错误直接指向移动后的行、发布三态、输出预算随窗口缩放。

**我们拒了**：区间内部行不做单独校验（我们的 `to` 也校验，但退化时依赖邻居指纹）；`steps`/`then_run` 这种"编辑里套命令"的组合——它把一个编辑变成一段脚本，失败面变大。

**重审触发**：它引入邻行指纹或等价的歧义判定——那说明我们的 `E_AMBIG` 设计不是唯一解，值得比较误报率。

---

## 5. `@pi-kaush/pi-better-read-edit` · pi-kaush · 0.2.7

[npm](https://www.npmjs.com/package/@pi-kaush/pi-better-read-edit)

**做法**：`read` 返回一个短版本 tag 加编号行，`edit` 用结构化 splice 加**原始坐标**（同一次调用里前面的操作不影响后面的行号）。16 字符可见 tag 解析到会话分支上的 SHA-256 摘要。多文件**预检**：每个目标、tag、range、权限、live digest、目标数量、计划总大小都在第一次写之前校验。资源投影把目录、URL、HTML、PDF（`pdftotext`）、notebook、ZIP/TAR、SQLite、GitHub PR 都变成带行号的投影。`avoidModels` 按模型回退到内置工具。可编辑快照上限 4 MiB / 100,000 行。

**我们借了**：原始坐标（自底向上应用）、写前预检。

**我们拒了**：资源投影（工具职责蔓延：一个 `read` 背后挂八九个外部命令）、`avoidModels` 路由（维护成本不明，且等于承认自己的工具对某些模型不适用）、多文件事务。

**修正原表的说法**：这张表以前写"批量全量预检 + **原子写** | kaush"。预检是真，原子写不是——它自己的 README 写着 "Preflight, not transactions"，OS 层写失败仍可能部分提交。我们的原子性是**单文件** temp+rename，多文件跨文件并不保证原子；两者都不是事务，别把它写成我们有的东西。

**重审触发**：它的 `avoidModels` 名单变长且出现公开理由（说明内置工具在某些模型上确实更稳，那是我们的盲区）。

---

## 6. 自有 lean 系列 · 本项目作者

本仓库是这套东西的一员，共享同一条判据（"写成 prompt 是每轮付费，写成报错是失败才付费"）。没有可比的外部链接，列在这里只为说明表格里的"自有 lean 系列"指的是什么：**同一作者的极简插件家族**，不是某个第三方包。

---

## 7. 能力对照

`来源` 列写包名，便于按需回查上面对应小节。

| 能力 | 来源 | v1 | 说明 |
|---|---|---|---|
| 行锚点取代文本复述 | 全部 | ✅ | 本项目的存在前提 |
| 失败即回吐当前行 + 新锚 | `pi-better-edit` / `pi-hashline-edit-pro` | ✅ | 一轮恢复的核心；我们靠 `adopt`，他们靠租约/分配表 |
| 编辑后自带新锚 diff | `pi-better-edit` / `pi-hashline-edit-pro` | ✅ | 免二次 read |
| 行移动静默重定位 | `pi-better-edit`（租约）/ 本文用内容 + 邻行指纹 | ✅ | 0 token 且无需 MVCC |
| 批量预检 + 单文件原子写 | `pi-hashline-edit`（原子写）/ `@pi-kaush/...`（预检） | ✅ | 消除半写状态；跨文件不保证原子，谁都不保证 |
| 原始坐标不漂移 | `@pi-kaush/pi-better-read-edit` | ✅ | 自底向上应用 |
| 结构化错误 + 下一步提示 | `@criogaid/pi-hashline-edit` | ✅ | 恢复成本前移 |
| 发布三态 | `@criogaid/pi-hashline-edit` | ✅ | 防盲目重试导致重复写 |
| 重复行各自可寻址 | `pi-hashline-edit-pro`（分配式） | ✅ | 用 `k` 派生 + 邻行指纹 pin，无需持久分配表 |
| 输出预算随上下文缩放 | `@criogaid/pi-hashline-edit` | ❌ | 我们的文本上限是常量（2000 行 / 50KB / diff 200 行）；只有图片按 `model.inputLimits` 缩放。要做就得先有一个"这个模型能吞多少"的判据，现在没有 |
| 去除行号 | `pi-hashline-edit` 保留 1-indexed 行号，我们去掉了 | ✅ | 收益是消除"插入一行、后面全错位"这类失败，不是省 token（内置 `read` 也没有行号） |
| 无规则描述、按需 help | 自有 lean 系列 | ✅ | 渐进披露 |
| MVCC / 本地状态库 / 多会话授权 | `pi-better-edit` | ❌ | 复杂度换不到 token 与正确性 |
| formatter 漂移 rebase | `pi-better-edit` | ❌ | 2% 场景 |
| auto-read-all | `pi-hashline-edit-pro` | ❌ | 与目标对立（把上下文换成"省下来的 read"） |
| copy / move / outline / replace_match | `pi-hashline-edit-pro` | ❌ | 低频、高常驻成本 |
| bash 视图拦截 | `pi-better-edit` | ❌ | 改别的工具的输出，隐式且难归因 |
| 资源投影（PDF / URL / ZIP / SQLite / PR） | `@pi-kaush/pi-better-read-edit` | ❌ | 工具职责蔓延 |
| 模型黑名单路由 | `@pi-kaush/pi-better-read-edit` | ❌ | 维护成本不明 |

### 为什么他们能给 grep 加锚，我们不能顺手加

`pi-hashline-edit-pro` 与 `@criogaid` 都**换掉了 `grep` 本身**。命中行本来就带行号，他们读一遍命中文件、给每行算 `LINE#HASH`，同一行既是输出也是可编辑地址；代价是一套 grep 的常驻 schema/描述、每个命中文件一次重读、每行多一个 4–5 字符锚点。`pi-better-edit` 没有换原生 `grep`，它拦的是 `bash` 里的 `grep`/`rg`：先改写命令逼出真实行号，再用 AST 分类器重放并核对输出，单是分类器就在 60KB 级。我们的锚是快照里的 3 字符标签，不是行号哈希；grep 命中不指向任何快照，要服务锚就得先读文件建快照，再挂一个第三工具。

`write` 之后同样没有免费的锚：`pi-better-edit` 用 `tool_result` 把写后的文件再打印一遍（带锚、有上限），`@criogaid` 直接在 edit 指南里写"write 后要重新 read/grep 拿锚"，`pi-hashline-edit-pro` 不处理 write。这个问题在同类里要么付一次重读，要么付一次重复打印，没有零成本解。

---

## 8. 观察中（没进对照表，但值得盯着）

- **`pi-hashline-context-edit`**：锚点由"行号 + 前一行 + 本行 + 后一行"的 FNV-1a 派生，一行变了会让邻居的锚点失效。思路和我们的邻行指纹相同，**用途相反**：他们用它让陈旧锚点更早失效，我们用它让歧义行可判定。重审触发：如果真实使用里 `E_AMBIG` 误报变多。
- **`pi-hashline-readmap`**（0.11.1）：`read` `edit` `grep` `ls` `find` 全换，加 `ast_search`、可选 `nu`、bash 输出压缩。它是对照组：工具面铺到最大会变成什么样。
