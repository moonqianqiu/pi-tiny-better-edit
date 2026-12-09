# pi-tiny-better-edit · 设计文档

> 状态：v1 设计定稿，待实现
> 目标读者：实现者（我）与评审者（你）
> 一句话：用与内置工具相当的提示词预算，换取锚点级的编辑可靠性。

---

## 1. 目标与非目标

### 1.1 目标

1. **可靠**：编辑要么精确落在模型看到的行上，要么拒绝并给出可立即重试的信息。不存在"改错行"和"静默改到相似行"。
2. **便宜**：常驻提示词与 pi 内置 `read` + `edit`（实测 534 tok）同一量级。
3. **一轮恢复**：任何拒绝都在返回值里带回当前真实行与新锚点，模型不需要额外 `read`。
4. **可预测**：不做隐式行为。同一个调用，无论谁调、什么时候调，结果只由文件内容和会话内已读记录决定。

### 1.2 非目标（v1 明确不做）

| 不做 | 理由 |
|---|---|
| 接管 `grep` / `write` | 每个多付约 250 tok 常驻；且会改变别的工具的行为契约。v2 再看 |
| 接管 `bash` 输出 | 把 `cat` 的输出悄悄换成锚点行是"魔法"，跨工具行为不一致 |
| `copy` / `move` / `replace_match` / `outline` | 低频，单项 480–1205 tok；需要时 `read` + `edit` 两次足够 |
| auto-read-all（首轮灌全仓库） | 与本项目目标直接对立 |
| MVCC / SQLite 状态库 / 跨进程锁 | 带来启动开销与一致性 bug 面，正确性收益可用更简单方式获得 |
| formatter 漂移自动 rebase | 约 20% 复杂度换 2% 场景；改为"失败 + 回吐新锚"，同样一轮结束 |
| URL / PDF / ZIP / SQLite / PR 投影 | 属于读资源适配器，会让 `read` 的参数与语义膨胀 |
| undo 持久化跨重启 | v1 只做会话内单级 undo；持久化留到有真实需求时 |

---

## 2. 设计原则

### 2.1 三层分工

| 层 | 载体 | 收什么 | 付费方式 |
|---|---|---|---|
| 契约层 | prompt（description / promptSnippet / promptGuidelines / schema） | 模型**调用前**必须知道的信息 | 每轮常驻 |
| 恢复层 | 工具返回值 | 模型**失败后**才知道的信息 | 失败才付 |
| 执行层 | 代码 | 校验、快照、原子写、EOL、并发、diff | 永不付费 |

判据：**同一件事，写成 prompt 是每轮付费，写成报错是失败才付费。** 失败率低于约 1/20 时，报错方案总成本更低。

### 2.2 token 是投资，不是成本

一句提示词是否值得写，看它能否减少一次误用：

- 一次失败的代价 ≈ 200–300 输出 token + 一轮延迟
- 一句 30 字符说明 ≈ 8 tok/轮

因此"省 40 tok 砍掉参数说明、导致每会话多两次失败"是净亏损。**预算不设硬顶，超出部分必须能指名它买的是哪一类失败。**

### 2.3 复杂度只能存在于模型看不见的地方

代码可以复杂，判据是模型不可见。唯一例外：复杂到影响启动时间、崩溃面、状态一致性的（SQLite、MVCC、跨进程锁）仍然不做——理由是可靠性，不是 token。

---

## 3. 协议

### 3.1 read 输出

```
src/cart.ts · 42 lines
a1b2│function total(items) {
kQ9m│  let sum = 0;
d2xX│}
```

- **首行 header**：`<path> · <n> lines`；分页时 `· lines A-B of N`。无锚点，不参与编辑。
- **锚点**：3 字符 base62（`[0-9A-Za-z]`），238,328 个/文件。
- **无行号**：省 3 chars/行（200 行 ≈ 150 tok），并彻底消除"插入行导致行号漂移"这一整类失败。
- **分隔符**：`│`（U+2502）。锚点与内容之间只有一个分隔符，`│` 右侧永远是原始行内容，字节保真。
- **行数口径**：末尾换行**不额外算一行**（与 `truncateHead`、grep、编辑器一致）。内置工具用 `split("\n")` 会把尾部空行算作一行，这里有意偏离，避免"42 lines 到底几行"的困惑。

### 3.2 锚点生成

```
k   = 该行内容在同一文件内相同行的出现序号（0 起）
h   = H(canonical(lineText) || 0x00 || k)     // canonical = 去掉行尾终止符
tag = base62_3(h)
```

其中 `H` 为进程内固定的非加密摘要，`base62_3` 取 3 字符。

- **重复行天然可分**：所有 `}` 行的 `k` 不同，锚点不同，各自可寻址（吸收 pro 的"分配式身份"思路，但不需要持久化分配表）。
- **碰撞处理**：不同内容命中同一 tag 时，用确定性加盐探测到空位，保证同一文件快照内锚点唯一。
- **已知代价**：在完全相同的一批行中间插入新行，会改变其后同组行的 `k`，从而改变它们的锚点。范围极小（仅同内容行），且失配时会被 `E_STALE`/`E_AMBIG` 捕获，不会误写。

### 3.3 edit 载荷

```json
{ "path": "src/cart.ts", "edits": [
  { "from": "kQ9m", "to": "kQ9m", "text": "  let sum = items.reduce((a,b)=>a+b.price,0);" }
]}
```

| 字段 | 语义 |
|---|---|
| `from` / `to` | 闭区间边界锚点。`from === to` 表示单行 |
| `text` | 替换内容，`\n` 连接多行；`""` 表示删除整段 |
| `edits` | 可选，缺省表示用 `text` 在 `path` 末尾追加（需 `to` 指向末行，见 §4.6） |

语义要点（必须写进提示词，因为二义性最高）：

- `from` 与 `to` 相同 = 单行
- `text` 为空 = 删除
- 一次调用多段编辑，全部对**读时的快照**校验，任一不合法则一条都不写

**参数宽容（必须实现，来自内置工具的实战教训）**：内置 `edit` 的源码里明确写着"有些模型（Opus 4.6、GLM-5.1）会把 `edits` 发成 JSON 字符串，另有模型直接发单个对象"。我们用 `prepareArguments` 做同样的兜底：

- `edits` 是字符串 → 尝试 `JSON.parse`，成功且为数组/对象则采用
- `edits` 是单个对象 → 包成单元素数组
- 顶层出现 `from`/`to`/`text` → 并入 `edits`
- 解析失败不抛错，交给 schema 校验给出可读错误

### 3.4 成功返回

```
edited src/cart.ts
- kQ9m│  let sum = 0;
+ w4kQ│  let sum = items.reduce((a,b)=>a+b.price,0);
  d2xX│}
```

- 只显示变更窗口（默认上下各 1 行），`+` 与上下文行携带**新锚点**，可直接用于下一次 `edit`
- `-` 行携带旧锚点且已失效（明确标记为失效，避免模型复用）
- 因此**编辑成功不需要再 read**

### 3.5 undo

`{ "path": "src/cart.ts", "undo": true }` 撤销该文件最近一次成功编辑。会话内单级；文件被外部改动后撤销会拒绝（`E_STALE`），不覆盖别人的修改。

---

## 4. 正确性模型

### 4.1 会话快照

每次 `read` 把结果记入会话内快照：

```
{ path, fileId(dev,ino), digest(全文件), lines: [{ lineNo, text, tag, k }], readAt }
```

快照是**授权来源**：只有被 read 过的行才可能被编辑。内存驻留，按 LRU 与锚点池上限（默认 400k 锚点）回收。

### 4.2 编辑时的三段解析

对每个 `from`/`to`：

1. **查快照**：锚点必须存在于该文件的快照中。不存在 → `E_UNKNOWN`（从未读过）或 `E_FOREIGN`（属于别的文件）。
2. **就地校验**：当前文件第 `lineNo` 行的内容是否仍与快照一致。
   - 一致 → 直接采用，**0 token 成本**
   - 不一致 → 进入 3
3. **重定位**：在全文件中按内容查找。
   - 唯一命中 → **静默重定位**（吸收 better-edit 的"行移动不打断编辑"）
   - 命中多行 → 用 `k` 定位同组的第 k 个；若该组数量已变，则 `E_AMBIG` 并列出候选
   - 无命中 → `E_STALE`，回吐当前窗口 + 新锚

### 4.3 批量

- 所有 `from`/`to` 先解析并换算为**读时快照中的行坐标**
- 区间重叠 → `E_OVERLAP`，一条不写
- 按坐标**自底向上**应用，前面的编辑不影响后面的坐标（吸收 kaush 的原始坐标语义）
- 任何一条校验失败 → 整体不写（吸收 kaush 的全量预检）
- 全部通过后一次性原子写

### 4.4 写路径

1. `withFileMutationQueue(absPath)` 排队（与 pi 内置 `edit`/`write` 共用队列，防相互覆盖）
2. 写前 `access(R_OK | W_OK)` 预检，失败给出可读错误
3. 重新读取并比对快照 digest 与目标区间字节；不一致 → 重跑 §4.2
4. **先算 diff 再写**（内置工具的做法）：diff 计算失败不能发生在写成功之后
5. 写临时文件 → `fsync` → `rename` 覆盖；保留权限位；解析符号链接只写目标实体
6. 发布结果三态（吸收 criogaid）：

| 状态 | 含义 | 模型应做 |
|---|---|---|
| `NOT_PUBLISHED` | 确定未写 | 按提示重试 |
| `PUBLISHED` | 确定已写 | 不要重试 |
| `UNKNOWN` | 写过程中异常，无法确认 | **先 read 再看**，禁止直接重试 |

7. **abort 语义（照抄内置的原因）**：不在 abort 监听器里 reject，而是在每个 `await` 之后检查 `signal.aborted`。在监听器里 reject 会让 `withFileMutationQueue` 在文件操作仍在飞行时释放队列，另一个工具随即进来改同一个文件。

### 4.5 行尾（EOL）与 BOM

**模型层永远只看得见 LF。** 回车符是显示不可见的控制字符，一旦泄漏进模型可见的文本，模型复制回来就会变成重复的 `\r` 或多出来的空行。所以：

1. **读取**：按 `\n` 切行，逐行去掉尾部 `\r`；**每行自己的终止符另存**（`\r\n` / `\n` / `\r` / 无）。模型看到的内容永远是纯 LF 语义的。
2. **锚点**：哈希输入是**去掉终止符**的行内容。因此同一行在 CRLF 与 LF 两种 checkout 下锚点相同；`git checkout`、`.gitattributes` 变化不会让整份文件失效。
3. **写入**：被替换的行沿用**该行原本的终止符**；新增的行继承被替换区间首行的终止符；区间为空时继承锚点行的终止符。**不做全文件统一，不做任何规范化。** 混合行尾的文件编辑后仍是混合的，只是被改的那几行保持它们原有的风格。
4. **模型传入的 `text`**：按 `\n` 切分，每行去掉尾部残留的 `\r`（宽容），末尾一个 `\n` 忽略（`"a\nb\n"` 等价于 `"a\nb"`，不制造空行）。要插入空行就写 `"\n\n"`。
5. **纯 CR 文件**（全文无 `\n`）：按 `\r` 切行处理，与内置工具的策略一致（内置仅在无 LF 时才把 CR 当行尾）。
6. **BOM**：读取时剥离、不参与哈希；写回时保留原状。
7. **披露**：仅当某行因为编辑而**真的换了终止符**时，在结果末行追加一句 `1 line ending changed: CRLF→LF`。混合行尾但没改到，就一个字都不说。
8. **编码**：UTF-8 严格校验，非法字节 → `E_ENCODING` 拒绝；UTF-16/UTF-32（BOM 判定）→ 拒绝。不做猜测性修复。
9. **空文件**：返回一行空锚点行，编辑该锚点即可写入内容。

> 不做 `eol: AUTO|LF|CRLF|CR` 这类配置项。行尾是文件的事实，不是用户偏好；让模型或用户去选，等于把机器能判断的事推给最贵的那个环节。

### 4.6 追加与 EOF

`to` 指向末行、`text` 非空时等价于在末行之后插入。

- 文件末尾是否以换行结尾是**独立属性**，编辑不得改变它：原本有结尾换行的，插入后仍有；原本没有的，插入后仍没有。
- 因此新增的中间行都带终止符，只有"成为新末行"的那一行按原文件的末尾状态决定。
- `text` 末尾的单个换行不参与判断（见 4.5 第 4 条的等价规则），空行必须显式写出来。

规则在实现里用测试钉死（覆盖：有/无结尾换行 × 插入到中间/末尾/空文件）。

### 4.7 防呆

- **补丁污染**：`text` 中任一行以 `^{3}字符}│` 开头 → `E_BAD_SHAPE`，提示"去掉 `xxxx│` 前缀"
- **no-op 循环**：同一文件连续 3 次 no-op → `E_LOOP`，禁止继续同调用
- **超长行**：单行 > 50KB → 该行显示为占位符但**保留锚点**，仍可整行替换

---

## 5. 错误码与文案

每个错误 ≤ 2 行，第一行是原因，第二行是下一步。唯一例外是三态发布（3 行）。

| 码 | 触发 | 文案模板 |
|---|---|---|
| `E_STALE` | 行内容已变 | `E_STALE: line changed since read.` + 当前行与新锚 |
| `E_UNKNOWN` | 锚点不在本会话快照 | `E_UNKNOWN: anchor never served. Read <path> first.` |
| `E_FOREIGN` | 锚点属于别的文件 | `E_FOREIGN: anchor belongs to <other>. Use anchors from <path>.` |
| `E_AMBIG` | 多行匹配且序号失效 | `E_AMBIG: anchor matches N lines.` + 候选行 |
| `E_OVERLAP` | 区间重叠 | `E_OVERLAP: edits 2 and 5 overlap. Nothing written.` |
| `E_BAD_SHAPE` | 参数或载荷非法 | 具体字段 + 修正方式 |
| `E_ENCODING` | 非 UTF-8 / UTF-16/32 | `E_ENCODING: not UTF-8. Edit rejected; bytes untouched.` |
| `E_LOOP` | 连续 no-op | `E_LOOP: same edit 3 times. Read the file before retrying.` |
| `E_NOT_FOUND` | 路径不存在（read 侧） | 路径 + 是否可创建 |

---

## 6. 提示词预算台账

实测基线：pi 1.8.0 内置 `read` 170 + `edit` 364 = **534 tok**。
本次目标：≈ **520**，允许上浮，但每一笔都要能说出"买的是什么失败"。

### 6.1 read（目标 ≈ 195）

| 组成 | 预算 | 买什么 |
|---|---:|---|
| name + label | 4 | — |
| description | 约 75 | 输出格式与锚点位置（不写清 → 模型自编锚点，最贵的一类失败） |
| promptSnippet | 约 15 | 让 `<tools>` 段有一行索引 |
| promptGuidelines | 0 | read 无使用纪律需要强调 |
| JSON schema（path/offset/limit/help） | 约 100 | 参数形状 |

### 6.2 edit（目标 ≈ 325）

| 组成 | 预算 | 买什么 |
|---|---:|---|
| description | 约 95 | 语义主干：闭区间、单行、删除、批量预检、返回带新锚 |
| 一个真实 JSON 示例 | 约 20 | 拦参数形状错误；单个示例的回报率最高 |
| promptGuidelines × 2 | 约 55 | ①锚点只能来自同文件的 read ②no-op 不要重试 |
| JSON schema | 约 150 | 参数形状 + 两处二义性的字段说明 |

### 6.3 验算

**实测（`npm run measure`，与基线同一把尺子 chars/4）**：

| 工具 | 实测 | 基线 | 差额 | 主要花在哪 |
|---|---:|---:|---:|---|
| read | 154 | 170 | −16 | schema 336 字符（path/offset/limit/help），description 219 字符 |
| edit | 360 | 364 | −4 | schema 703 字符（含 4 个字段说明），description 460 字符含示例，guidelines 218 字符 |
| 合计 | **514** | 534 | **−20** | — |

read 比预算省 41：空 guidelines 与"不显示行号"都兑现了。
edit 比预算超 35，买的是三样：一个真实 JSON 示例（拦参数形状错误）、"锚点只能来自同文件 read"（拦跨文件复用）与"no-op 不要重试"（拦无限循环）——每条对应的失败都值 200+ 输出 token，不砍。

**真正的裁决不在这里，在 §10 的 A/B 测量**：提示词 + 输出 + 重试轮次的**总和**更低，才算做到。

---

## 7. 与六个插件的能力对照

| 能力 | 来源 | v1 | 说明 |
|---|---|---|---|
| 行锚点取代文本复述 | 全部 | ✅ | 本项目的存在前提 |
| 失败即回吐当前行 + 新锚 | better-edit / pro | ✅ | 一轮恢复的核心 |
| 编辑后自带新锚 diff | better-edit / pro | ✅ | 免二次 read |
| 行移动静默重定位 | better-edit（租约）/ 本文用摘要 | ✅ | 0 token 且无需 MVCC |
| 批量全量预检 + 原子写 | kaush | ✅ | 消除半写状态 |
| 原始坐标不漂移 | kaush | ✅ | 自底向上应用 |
| 结构化错误 + next | criogaid | ✅ | 恢复成本前移 |
| 发布三态 | criogaid | ✅ | 防盲目重试导致重复写 |
| 重复行各自可寻址 | pro（分配式） | ✅ | 用 `k` 实现，无需持久分配表 |
| 输出预算随上下文缩放 | criogaid | ✅ | 一个函数 |
| 去除行号 | 原版 | ✅ | 省 150 tok/200 行 |
| 无规则描述、按需 help | 自有 lean 系列 | ✅ | 渐进披露 |
| MVCC / SQLite / 多会话授权 | better-edit / pro | ❌ | 复杂度换不到 token 与正确性 |
| formatter 漂移 rebase | better-edit | ❌ | 2% 场景 |
| auto-read-all | pro | ❌ | 与目标对立 |
| copy/move/outline/replace_match | pro | ❌ | 低频高税 |
| bash 视图拦截 | better-edit | ❌ | 隐式行为 |
| 资源投影（PDF/URL/ZIP/SQLite/PR） | kaush | ❌ | 工具职责蔓延 |
| 模型黑名单路由 | kaush | ❌ | 维护成本不明 |

---

## 8. 包结构与模块职责

```
index.ts       注册 read / edit，替换内置同名工具；版本与能力声明
protocol.ts    锚点生成、解析、碰撞探测、重复行序号
snapshot.ts    会话快照 + 锚点池（LRU 回收）
read.ts        分页、长行保护、空文件、编码与 BOM
edit.ts        参数规范化、预检编排、发布、undo
resolve.ts     就地校验 / 重定位 / 歧义判定
diff.ts        紧凑 diff 与新锚分配
apply.ts       自底向上区间应用（纯函数，可单测）
errors.ts      错误码 → 两行文案
bytes.ts       EOL 检测、UTF-8 校验、BOM、原子写
queue.ts       withFileMutationQueue 包装与重试
help.ts        完整手册（仅 help 调用时返回）
```

约定：

- `apply.ts`、`protocol.ts`、`diff.ts` 为纯函数，无 IO，便于穷举测试
- 所有 IO 集中 `read.ts` / `bytes.ts`，便于注入故障（模拟写失败以验证三态）
- 任何面向模型的字符串都从 `errors.ts` / `help.ts` 出，禁止散落在业务代码里（保证台账可审计）

---

## 9. 关键实现约束

1. **Node ≥ 22.19**，`"type": "module"`，TypeScript 源文件直接作为 `pi.extensions` 入口（与 lean 系列一致）
2. 依赖仅 `typebox` 与 `@earendil-works/pi-coding-agent`（peer）
3. 不得引入 SQLite、不得写全局状态文件；状态只在进程内存
4. 所有写操作必须经过 `withFileMutationQueue`
5. 提示词文本以常量形式集中在一个文件，token 台账可被脚本读取核对

---

## 10. 验证计划

### 10.1 单元测试

- 锚点：唯一性、重复行、碰撞探测、加盐确定性
- 应用：单行/区间/删除/追加、自底向上、重叠拒绝
- 字节：CRLF/LF/CR、BOM、末尾换行、空文件、非法 UTF-8
- 重定位：行移动、行内容变更、多行歧义、k 序号失效

### 10.2 端到端场景（真机 pi）

1. 读 → 改 → 结果带新锚 → 用新锚再改（不 re-read）
2. 读 → 外部插入 3 行 → 改（静默重定位成功）
3. 读 → 外部改目标行 → 改（`E_STALE` + 回吐 → 一次重试成功）
4. 跨文件串用锚点（`E_FOREIGN`）
5. 批量中一条区间重叠（`E_OVERLAP`，文件字节不变）
6. 把 `x9k2│` 前缀抄进 `text`（`E_BAD_SHAPE`）
7. 同一 no-op 连打 3 次（`E_LOOP`）
8. 模拟 rename 失败（三态 `UNKNOWN` → 模型改 read）

**已验证（`npm run e2e`，真机 pi 1.8.0 + 本地 OpenAI 兼容 mock 端点，脚本化模型按工具的**真实返回**决定下一步）**：

| 场景 | 结果 |
|---|---|
| 读 → 用输出的锚改一行 | ✅ 文件按预期重写 |
| 读 → 外部改目标行 → 用 `E_STALE` 回吐的锚直接重试 | ✅ 一次成功，无 re-read |
| 读 → 改 → 用 diff 里的新锚再改 | ✅ 一次成功，无 re-read |

第 2 条第一次跑就抓到一个真 bug：`E_STALE` 回吐里的"新锚"是 `windowRows` 临时重建的，
从未进过快照，模型照着它重试只会拿到 `E_UNKNOWN`——**声称的零成本恢复其实是假的**。
修法是拒绝路径上把回吐的窗口行 `adopt` 进快照（`SnapshotStore.adopt`），
并发抖的 `next` 文案由"Read the file again"改成"Retry with the fresh anchor printed below"。
单测（`the anchor printed in a rejection can be used immediately`）与 e2e 双重锁住。

第 3 条同时验证了"diff 里的新锚可用"这条免 read 承诺；它此前失效过一次，
原因是 `servedFrom/servedTo` 按范围授权，与实际印出的行并不一致。

### 10.3 token 测量

复用 `measure.mjs`（抓取注册的 tool 定义，按 chars/4 折算）与本项目 README 的对比表。

A/B 口径：同一批 fixture、同一模型、各跑 N 次，统计**提示词 + 全部输出 + 失败重试次数**的总和。目标：总和低于内置工具，且失败率不高于内置。

---

## 11. 待确认 / 风险

| 项 | 风险 | 处置 |
|---|---|---|
| 锚点宽度 3 字符 | 真实分词器下 `abc│` 可能 2–3 token；200 行 ≈ 400–600 tok | 用真实 tokenizer 复测；若超预算，评估 2 字符 + 序号方案 |
| 重复行 `k` 序号 | 同组行插入会改变后续锚点 | 已被 `E_STALE`/`E_AMBIG` 兜住；观察真实触发率 |
| 无行号 | 模型可能仍想"读第 50 行" | `offset` 同时接受行号与锚点，不增加参数 |
| 与内置 `grep` 的衔接 | grep 结果无锚点，需补一次 read | v1 接受；v2 评估以 `read` 的 range 参数补偿 |
| undo 不持久化 | 重启后无法撤销 | v1 接受；写入帮助文档，避免模型误判 |

---

## 12. 决策记录

| 日期 | 决策 | 理由 |
|---|---|---|
| 2026-12-09 | 提示词预算不设硬顶，改为投资回报判断 | 一次误用的输出成本远高于常驻成本 |
| 2026-12-09 | 只做 read + edit，不接管 grep/write | 常驻成本与契约一致性 |
| 2026-12-09 | 锚点 3 字符，不显示行号 | 省 tokens，消除行号漂移类失败 |
| 2026-12-09 | 不做 MVCC/SQLite，用内容摘要重定位替代租约 | 取 better-edit 的正确性，不取它的复杂度 |
| 2026-12-09 | 错误 ≤ 2 行，规则进 help | 恢复信息按次付费，契约按轮付费 |
| 2026-12-09 | 拒绝模糊匹配（内置的 NFKC 归一化） | 模糊会静默落到"相似行"，与"绝不改错行"冲突 |
| 2026-12-09 | 非法 UTF-8：读容忍、写拒绝 | 写回会不可逆损坏字节 |
| 2026-12-09 | 复用 `truncateHead` / `withFileMutationQueue` / 图片探测等公开 API | 行为对齐内置，且不与私有实现耦合 |

---

## 13. 内置工具行为对齐审计（pi 1.8.0）

审计对象：`dist/core/tools/{read,edit,edit-diff,truncate,path-utils}.js`。目的：确保不因为"重写"而丢掉内置工具已经处理好的常见问题。

### 13.1 read：必须复刻

| # | 行为 | 内置做法 | 我们的做法 |
|---|---|---|---|
| R1 | 路径归一 | 去 `@` 前缀、展开 `~`、Unicode 空格（U+00A0 / U+202F 等）归一 | 同；自行实现约 20 行 |
| R2 | 图片 | 探测 JPEG/PNG/GIF/WebP/BMP，返回 image 块 + 尺寸说明；模型不支持图片时给 note | 复用 `detectSupportedImageMimeTypeFromFile` + `resizeImage` |
| R3 | 二进制 | 无 NUL 检查，按文本兜底 | 收紧：含 NUL 字节 → 拒绝并提示用 bash |
| R4 | 截断 | 2000 行 / 50KB 头部截断，附 `[Showing lines A-B of N. Use offset=X to continue.]` | 复用 `truncateHead`，文案保持同款 |
| R5 | 首行超限 | 提示 `Use bash: sed -n 'Np' …` | 显示带锚点的占位行（仍可整行替换），提示同款 |
| R6 | offset 越界 | `Offset N is beyond end of file (M lines total)` | 同款 |
| R7 | 空文件 | 返回空字符串 | 返回一个空锚点行，可直接编辑 |
| R8 | 大文件 | 流式读取，按上限截断 | 100MB / 135 万行硬上限，超出报错 |
| R9 | BOM / 编码 | `splitBom`；UTF-8 宽容解码（非法字节 → U+FFFD） | BOM 剥离；读容忍 U+FFFD，写拒绝 |
| R10 | 目录 / 不存在 / 无权限 | `access` 后给可读错误 | 同款文案 |
| R11 | 1-indexed offset | `startLine = offset - 1` | 同，并额外接受锚点 |
| R12 | `outputSchema` | 声明 text / image 联合类型 | 声明 `Type.String()`，保证 codemode 的 `tools.read()` 可用 |

### 13.2 edit：必须复刻

| # | 行为 | 内置做法 | 我们的做法 |
|---|---|---|---|
| E1 | 参数宽容 | `edits` 可能是 JSON 字符串 / 单对象 / 旧版顶层 `oldText`+`newText` | 同款 `prepareArguments`（见 §3.3） |
| E2 | 队列 | 整个操作包在 `withFileMutationQueue(abs)` | 同 |
| E3 | abort | 不在监听器里 reject，逐个 `await` 后检查 `signal.aborted` | 同（见 §4.4 第 7 条） |
| E4 | 权限预检 | `access(R_OK \| W_OK)` | 同 |
| E5 | diff 先算 | 写前生成 diff，避免写成功但 diff 失败 | 同 |
| E6 | 无变化 | 抛 `No changes made to <path>` | `E_NOOP`，并计入循环检测 |
| E7 | 路径归一 | 同 R1 | 同 |
| E8 | 约束采样 | `constrainedSampling: { type: "json_schema", strict: "prefer" }` | 同 |
| E9 | 写回保真 | 匹配在 LF 归一化空间，回贴原文，未触碰行字节不变 | 逐行终止符模型（§4.5）达成同一目标 |
| E10 | 渲染 | 自带 diff 渲染器 | v1 用默认渲染，v2 再补 |

### 13.3 有意的偏离

| 偏离 | 内置 | 我们 | 理由 |
|---|---|---|---|
| 寻址方式 | `oldText` 精确 / 模糊匹配，要求唯一 | 锚点 | 项目前提 |
| 模糊匹配 | NFKC + 去尾空白 + 智能引号 / 破折号归一 | **不做** | 模糊会静默落到"相似行"，与"绝不改错行"冲突 |
| 非法 UTF-8 | 读写都用 U+FFFD 兜底 | 读容忍、写拒绝 | 写回会不可逆损坏字节 |
| 行数口径 | `split("\n")`，尾部空行算一行 | 尾部换行不算一行 | 与 grep / 编辑器一致 |
| 二进制 | 按文本兜底返回 | 含 NUL 直接拒绝 | 把乱码塞进上下文比报错贵 |

### 13.4 复用的公开 API

`withFileMutationQueue`、`truncateHead`、`DEFAULT_MAX_LINES`、`DEFAULT_MAX_BYTES`、`formatSize`、`detectSupportedImageMimeTypeFromFile`、`resizeImage`、`formatDimensionNote`、`generateDiffString`、`generateUnifiedPatch`、`StringEnum`。

不引用 `dist/core/tools/path-utils.js` 等内部模块：路径归一自己写，避免与私有实现耦合。

### 13.5 审计得出的两条硬结论

1. **参数宽容不是可选项**。内置源码注释直接点名 Opus 4.6 / GLM-5.1 会把 `edits` 发成 JSON 字符串。不做这一层，插件对这类模型直接不可用，而且失败现象是"参数校验错误"，看起来像我们的 bug。
2. **abort 与文件队列的交互是正确性问题**。在 abort 监听器里 reject 会让 `withFileMutationQueue` 在文件操作仍在飞行时释放，另一个工具（内置 `write` 或另一个 `edit`）立刻进来改同一个文件，产生丢失更新。内置特意留了注释说明，照抄。
