# 验证计划

`npm run check` 是唯一入口（`tsc` + 全部单元测试）。这里记的是**每一层验证什么、为什么这样分层、以及验证真的抓到过什么**。

数字不在这里：[bench.md](./bench.md) 是 token 与 A/B 结果的唯一出处，本文件不复述它的表。

## 1. 单元测试

- 锚点：唯一性、重复行、碰撞探测、加盐确定性、跨代重建不换含义、**同一行在两个文件发出不同 tag（scope 只参与哈希）**、**重复组缩小/前方插入重复行时旧 tag 进入 dead 而不是滑到另一条物理行**、**满 32,768 行仍能按查表重建**、**删除已服务行的 tag 不会被新内容复用**
- 读：分页、空文件、**纯读越过锚点上限不建 rows**、`offset` 类型契约（number 是行 / string 先当锚点、全数字串兜底为行 / 整行与 diff 的 `+ ` 前缀）、**跨文件锚点 `E_FOREIGN` 在两个文件同文本时仍然成立**
- 应用：单行/区间/删除/追加、自底向上、重叠拒绝、**乱序提交且改变行数时不漂移**、**1:1 替换逐槽保留各自行尾 / 插入继承锚点行行尾**
- 字节：CRLF/LF/CR、BOM、末尾换行、空文件、非法 UTF-8、**写 NUL 被拒**
- 重定位：行移动、行内容变更、多行歧义、**重复组缩小 / 旧索引插入重复行 / dead tag 不复活**、**拒绝时不回吐超长行**、**区间内部在期间被改时整体拒绝 / 整块移动仍应用 / 区间跨过没被服务过的分页空洞时拒绝（`at` 插入只要求两端）**
- 渲染：diff 的四段标记、哪些行带锚、200 行硬顶、计数描述整体变更、**长行占位**、**beforeRows 不覆盖整份文件时回退重建**、**未重读即变化时 `-` 行仍携带模型持有的 tag**
- 图片：小图直传、超限缩放并给尺寸说明、BMP 转码、纯文本模型标记
- 锁：互斥顺序、超时不写、死锁抢占、**活着的 stale holder 不被抢**、**token 不符的锁不被删除**
- undo：**记录数 / 字节双上限**、最新记录软保留、覆盖同一文件时刷新 LRU 顺序
- 文件系统：符号链接写的是目标而不是链接本身（Windows 无权限时跳过）；**删除文件后，通过目录别名/短路径访问仍命中快照并报 `E_NOT_FOUND`**

## 2. 端到端场景（真机 pi）

脚本化模型按工具的**真实返回**决定下一步，所以它测的是"模型能不能用"，不是"函数能不能跑"。

这一层**只有五条**，每条都要起一个真 pi 进程、跑十几秒。多加一条的判据不是"想到了一个场景"，而是"这条的正确性依赖模型在上一轮看到了什么"——不依赖的，放在单测里更快也更好定位。每条都比对目标文件的**最终字节**，并把 pi 的**退出码**折进同一个判定：`timeout`、非 0 都算失败（pi 可以在写完文件之后崩掉，只看内容会把那当成通过）。

**已验证（`npm run e2e`，真机 pi（当前 devDep 1.10.0）+ 本地 OpenAI 兼容 mock 端点）**：

| 场景 | 结果 |
|---|---|
| 读 → 用输出的锚改一行 | ✅ 文件按预期重写 |
| 读 → 外部改目标行 → 用 `E_STALE` 回吐的锚直接重试 | ✅ 一次成功，无 re-read |
| 读 → 改 → 用 diff 里的新锚再改 | ✅ 一次成功，无 re-read |
| `offset: "2"`（被加引号的行号）+ `limit` → 该页的锚点 → 改该行 | ✅ 分页与锚点都对 |
| 读 → 改 → `{path, undo: true}` | ✅ 文件回到原字节，回执含 `undone a.ts` |

第 2 条第一次跑就抓到一个真 bug：`E_STALE` 回吐里的"新锚"是 `windowRows` 临时重建的，从未进过快照，模型照着它重试只会拿到 `E_UNKNOWN`——**声称的零成本恢复其实是假的**。修法是拒绝路径上把回吐的窗口行 `adopt` 进快照（`SnapshotStore.adopt`），并发抖的 `next` 文案由"Read the file again"改成"Retry with the fresh anchor printed below"。单测（`the anchor printed in a rejection can be used immediately`）与 e2e 双重锁住。

第 3 条同时验证了"diff 里的新锚可用"这条免 read 承诺；它此前失效过一次，原因是 `servedFrom/servedTo` 按范围授权，与实际印出的行并不一致。

另外五类拒绝路径不进这一层：跨文件串用锚点（`E_FOREIGN`）、批量区间重叠（`E_OVERLAP`）、把 `x9k│` 前缀抄进 `text`（`E_BAD_SHAPE`）、同一 no-op 连打（`E_LOOP`）、写失败三态（`UNKNOWN`）。它们的正确性在返回值里就能判定，不需要模型参与，因此在 `test/tools.test.mjs` 与 `test/edge.test.mjs` 里按错误码直接断言——190 条在本机 Windows 约一分钟，其中大半花在锁用例要起的子进程上。其中 9 条在 `test/render.test.mjs`：用 identity 主题直接调 `renderCall`/`renderResult`，锁住原生标题与 `~` 缩写、折叠与展开同体、三色、undo/真实 help 不吃 diff 色、没有变更行的回执保留摘要、报错只吃 error、partial 零行。参数形状的五条在 `test/edge.test.mjs`：未配对的 UTF-16 代理项被 `E_BAD_SHAPE` 拦下且一个字节不写、完整代理对（emoji）照常落盘、扁平形状的畸形 `to`/`text`/`at` 各自点名字段（`text: null` 不再变成删除，拒绝里还带"要删就整个省略"）、布尔写成字符串（`undo: "false"` 不撤销 / `"true"` 撤销 / `"0"`、`"1"` 同样按布尔读 / `anchors: "false"` 印纯行，而 `undo: "yes"` 这类读不出方向的写法直接 `E_BAD_SHAPE`、文件不动、undo 记录还在）、行号当锚点被点名；`test/tools.test.mjs` 另锁 `limit: "2"` 与 `offset: [2]` 的两面（前者照读、后者拒绝）、`offset: NaN` 同样拒绝、`offset: {}`/`true` 在 33,000 行文件上报的是 `E_BAD_SHAPE` 而不是 `E_TOO_LARGE`（形态检查先于 rows 构建）、`undo` 带 `edits` 一笔不做、已取消的调用读不到也写不进（`read` 之后快照仍为空）、以及 33,000 行用例里 `anchors: false` 已传时不再重复建议这个开关。2026-12-19 审计新增：双 BOM 内容保留与写回（`real`）、纯读保 tag 后重复行重建不换 tag（`tools`）、行尾提示按存活行对象判定（`real`：删行+追加不误报、无结尾换行的末行被补终止符要报）、`limit: null` 与空白 `offset`/`limit`（`tools`）、`@` 后带空白的路径与 Unicode 空格路径（`tools`）、`E_LOOP` 读后重置（`tools`）、undo 写失败 `E_IO` 带 `publication: UNKNOWN`（`tools`）、顶层 `from` 与非空 `edits` 同现、空白 `from`/`to`（`edge`）。

CI 在 Ubuntu 和 Windows 上各跑一次 e2e，都是对着 `@latest`（用户正在跑的版本）；锁定版本只用于单测基线，不额外跑旧版 e2e。

## 3. token 测量

裁决只有 `scripts/token-audit.mjs`：`tiktoken`（o200k）真分词 + 真跑两边的工具，量常驻定义、read 输出、edit 参数、edit 回执、陈旧恢复五段。chars/4 那套折算已被它证伪（[design.md](./design.md) §6.1），旧脚本随之删除——一个必须声明"别信我"的数字工具，留着只会被谁再引用一次。

基准输入是冻结的（`scripts/fixtures/bench.ts`）：一份不再随源码变动的切片。以前它直接读 `src/read.ts`，于是每次改代码，基准也跟着变，数字看起来在漂移。

A/B 的边界写清楚：本脚本量的是**必然过线的字节**（工具输出 + 调用参数），不含模型散文，也不含"多久回读一次"的采样统计。后者见 §4。

## 4. 真模型 A/B

`scripts/ab.mjs`：凭据从 `.testkey`（已 gitignore）读取，把网关注册成临时 agent 目录里的 OpenAI 兼容 provider，每个任务在 `--tools read,edit` 限制下跑 N 次，从 `--mode json` 的 `message_end` 事件里累加 `input + cacheRead` 与 `output`，并按文件最终内容判定成功（失败时打印首处 before/after 差异，不靠猜）。结果见 [bench.md](./bench.md) §2。

陈旧任务由 `scripts/stale.ts` 构造，它只在 A/B 时加载，不随插件发布：挂 `tool_call`，在第一次 `edit` 的执行前把目标行改掉——此刻模型已经读过旧文本，两种模式都拿到过期视图。选这个钩子而不是 `tool_execution_end`，因为 `tool_call` 在工具体之前且被 await，注入点确定；`ctx.cwd` 是本次运行的临时目录，各 run 互不影响。

一条出题教训记在这里：A/B 的 prompt 必须点名唯一目标。最初写成 "make the clamp 200 instead of 100"，而 stage5 里有两个 `100`（`scaled > 100` 与 `return 100;`），模型改在后者也是合理解读，于是 34 次里出现 1 次"2 次调用就成功但判失败"——那是断言的问题，不是工具的问题。现在 prompt 明确点名比较式，断言同时约束 `scaled > 200` 出现 1 次、`scaled > 100` 保持 11 次、`return 100;` 保持 12 次。
