# 内置工具行为对齐审计（pi 1.8.0–1.10.0）

审计对象：`dist/core/tools/{read,edit,edit-diff,truncate,path-utils}.js`。目的：确保不因为"重写"而丢掉内置工具已经处理好的常见问题。

这份审计与版本绑定，pi 升级后必须重跑；设计决策本身在 [design.md](./design.md)，不随版本过时。

2026-12-10 按 1.9.0 复核过一遍：R2 / R4 / R5 / R8 / R12 与 §4 的"我们的做法"列此前写的是意图而非事实，已按代码改写；有意偏离的地方标了原因。凡是标注"同"的行，都以 `src/` 里的实现为准，不以这张表为准。

2026-12-14 在 1.10.0 上复核了 `renderCall` / `renderResult` 与 `ToolRenderContext` 的接口，并在 1.10.0 下跑过全量测试；read/edit 对齐表本身仍以 1.9.0 复核为准，下一次大版本升级前需要重跑。

## 1. read：必须复刻

| # | 行为 | 内置做法 | 我们的做法 |
|---|---|---|---|
| R1 | 路径归一 | 去 `@` 前缀、展开 `~`、Unicode 空格（U+00A0 / U+202F 等）归一 | 同；自行实现约 20 行 |
| R2 | 图片 | 探测 JPEG/PNG/GIF/WebP/BMP，返回 image 块 + 尺寸说明；模型不支持图片时给 note | 同：BMP 先用 `convertToPng` 转码，再按 `ctx.model.inputLimits.images.resize`（缺省 2000×2000 / 4.5MB）调 `resizeImage`，缩放后附 `formatDimensionNote`；模型 `input` 不含 `image` 时 `details.imageUnsupportedByModel`。内置的 `processImage` 未导出，但它是这三个公开函数加一段转码判断，行为可复刻。唯一差异：`resizeImage` 返回 null（压不到限制内或 Photon 不可用）时只给一句说明、不给图——原图必然超过刚失败的那个限制 |
| R3 | 二进制 | 无 NUL 检查，按文本兜底 | 收紧：含 NUL 字节 → 拒绝并提示用 bash |
| R4 | 截断 | 2000 行 / 50KB 头部截断，附 `[Showing lines A-B of N. Use offset=X to continue.]` | 自写截断（未复用 `truncateHead`），文案同款，超字节时多一句 `(50KB limit)` |
| R5 | 首行超限 | 提示 `Use bash: sed -n 'Np' …` | 显示带锚点的占位行（`[line is 12KB, too long to show]`），仍可整行替换；没有内置那句 bash 提示 |
| R6 | offset 越界 | `Offset N is beyond end of file (M lines total)` | 同款 |
| R7 | 空文件 | 返回空字符串 | 返回一个空锚点行，可直接编辑 |
| R8 | 大文件 | 流式读取，按上限截断 | 字节上限 100MB；锚定 read/edit 另受 **32,768 行**（= 锚点空间）限制，超出 → `E_TOO_LARGE`；`read({anchors:false})` 不建 rows，不受行数限制。此前这一段既没有上限也没有出口，33,000 行会静默挂死 |
| R9 | BOM / 编码 | `splitBom`；UTF-8 宽容解码（非法字节 → U+FFFD） | BOM 剥离；读容忍 U+FFFD，写拒绝 |
| R10 | 目录 / 不存在 / 无权限 | `access` 后给可读错误 | 同款文案 |
| R11 | 1-indexed offset | `startLine = offset - 1` | 同，但类型即语义：JSON number 是行号，string 是 3 字符锚点（整行也可，取 `│` 前） |
| R12 | `outputSchema` | 声明 text / image 联合类型 | **有意偏离**：未声明。本仓库没有 codemode 用例，缺省时 `tools.read()` 的行为未验证；为一个没测过的路径往常驻定义里加一段 schema，违背"不确定就不付 token"。何时补：有人真的在 codemode 里用 `read` |

## 2. edit：必须复刻

| # | 行为 | 内置做法 | 我们的做法 |
|---|---|---|---|
| E1 | 参数宽容 | `edits` 可能是 JSON 字符串 / 单对象 / 旧版顶层 `oldText`+`newText` | `edits` 接受字符串、单对象、数组，另接受顶层 `from`/`to`/`text`/`at`；**不接受** `oldText`/`newText`（见 [design.md](./design.md) §3.3） |
| E2 | 队列 | 整个操作包在 `withFileMutationQueue(abs)` | 同 |
| E3 | abort | 不在监听器里 reject，逐个 `await` 后检查 `signal.aborted` | 同（见 design.md §4.4 第 7 条） |
| E4 | 权限预检 | `access(R_OK \| W_OK)` | **不做独立预检**：读/写失败各自给可读错误，写失败标 `publication: UNKNOWN` |
| E5 | diff 先算 | 写前生成 diff，避免写成功但 diff 失败 | 同 |
| E6 | 无变化 | 抛 `No changes made to <path>` | `E_NOOP`，并计入循环检测 |
| E7 | 路径归一 | 同 R1 | 同 |
| E8 | 约束采样 | `constrainedSampling: { type: "json_schema", strict: "prefer" }` | 同 |
| E9 | 写回保真 | 匹配在 LF 归一化空间，回贴原文，未触碰行字节不变 | 逐行终止符模型（design.md §4.5）达成同一目标 |
| E10 | 渲染 | 自带 diff 渲染器 | 0.5.0 起自带 `renderCall` / `renderResult`：标题 `edit <path>`，正文按 `content` 里的带锚回执上色；不写 `renderShell`，沿用 Pi 默认壳；HTML 导出仍走模板 fallback（上游白名单） |

## 3. 有意的偏离

| 偏离 | 内置 | 我们 | 理由 |
|---|---|---|---|
| 寻址方式 | `oldText` 精确 / 模糊匹配，要求唯一 | 锚点 | 项目前提 |
| 模糊匹配 | NFKC + 去尾空白 + 智能引号 / 破折号归一 | **不做** | 模糊会静默落到"相似行"，与"绝不改错行"冲突 |
| 非法 UTF-8 | 读写都用 U+FFFD 兜底 | 读容忍、写拒绝 | 写回会不可逆损坏字节 |
| 孤立 UTF-16 代理项 | 写回不做检查，UTF-8 编码会把它换成 U+FFFD | 写前 `E_BAD_SHAPE` 拒绝 | 同一条"落盘字节必须等于发出的字符"；GBK 同样写不出它，现在统一在写前报同一句 |
| 行数口径 | `split("\n")`，尾部空行算一行 | 尾部换行不算一行 | 与 grep / 编辑器一致 |
| 二进制 | 按文本兜底返回 | 含 NUL 直接拒绝 | 把乱码塞进上下文比报错贵 |

## 4. 实际复用的公开 API

运行时导入五个，全部在包根公开：`withFileMutationQueue`（edit 的进程内队列）、`detectSupportedImageMimeTypeFromFile` / `convertToPng` / `resizeImage` / `formatDimensionNote`（图片路径，见 R2）。

TUI 渲染另用 `@earendil-works/pi-tui` 的 `Text`、`hyperlink` 与 `getCapabilities`；它们不在 `pi-coding-agent` 包根导出，所以 `pi-tui` 是单独的 peer 依赖。

审计时列为"应复用"、最终**没有**采用的，逐个说明原因：

- `truncateHead` / `DEFAULT_MAX_LINES` / `DEFAULT_MAX_BYTES` / `formatSize`：截断要带锚点续读提示，文案自己写更省 token，也免得跟着上游数值变；
- `generateDiffString` / `generateUnifiedPatch`：内置的 diff 不携带新锚点，而这正是"免二次 read"的全部来源；
- `processImage`：未从包导出（内部模块），由上面三个公开函数拼出，见 R2；
- `StringEnum`：参数用 typebox 直接表达。

不引用 `dist/core/tools/path-utils.js` 等内部模块：路径归一自己写，避免与私有实现耦合。

## 5. 审计得出的两条硬结论

1. **参数宽容不是可选项**。内置源码注释直接点名 Opus 4.6 / GLM-5.1 会把 `edits` 发成 JSON 字符串。不做这一层，插件对这类模型直接不可用，而且失败现象是"参数校验错误"，看起来像我们的 bug。
2. **abort 与文件队列的交互是正确性问题**。在 abort 监听器里 reject 会让 `withFileMutationQueue` 在文件操作仍在飞行时释放，另一个工具（内置 `write` 或另一个 `edit`）立刻进来改同一个文件，产生丢失更新。内置特意留了注释说明，照抄。
