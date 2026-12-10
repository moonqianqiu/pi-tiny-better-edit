# 内置工具行为对齐审计（pi 1.8.0）

审计对象：`dist/core/tools/{read,edit,edit-diff,truncate,path-utils}.js`。目的：确保不因为"重写"而丢掉内置工具已经处理好的常见问题。

这份审计与版本绑定，pi 升级后必须重跑；设计决策本身在 [design.md](./design.md)，不随版本过时。

## 1. read：必须复刻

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

## 2. edit：必须复刻

| # | 行为 | 内置做法 | 我们的做法 |
|---|---|---|---|
| E1 | 参数宽容 | `edits` 可能是 JSON 字符串 / 单对象 / 旧版顶层 `oldText`+`newText` | 同款 `prepareArguments`（见 [design.md](./design.md) §3.3） |
| E2 | 队列 | 整个操作包在 `withFileMutationQueue(abs)` | 同 |
| E3 | abort | 不在监听器里 reject，逐个 `await` 后检查 `signal.aborted` | 同（见 design.md §4.4 第 7 条） |
| E4 | 权限预检 | `access(R_OK \| W_OK)` | 同 |
| E5 | diff 先算 | 写前生成 diff，避免写成功但 diff 失败 | 同 |
| E6 | 无变化 | 抛 `No changes made to <path>` | `E_NOOP`，并计入循环检测 |
| E7 | 路径归一 | 同 R1 | 同 |
| E8 | 约束采样 | `constrainedSampling: { type: "json_schema", strict: "prefer" }` | 同 |
| E9 | 写回保真 | 匹配在 LF 归一化空间，回贴原文，未触碰行字节不变 | 逐行终止符模型（design.md §4.5）达成同一目标 |
| E10 | 渲染 | 自带 diff 渲染器 | v1 用默认渲染，v2 再补 |

## 3. 有意的偏离

| 偏离 | 内置 | 我们 | 理由 |
|---|---|---|---|
| 寻址方式 | `oldText` 精确 / 模糊匹配，要求唯一 | 锚点 | 项目前提 |
| 模糊匹配 | NFKC + 去尾空白 + 智能引号 / 破折号归一 | **不做** | 模糊会静默落到"相似行"，与"绝不改错行"冲突 |
| 非法 UTF-8 | 读写都用 U+FFFD 兜底 | 读容忍、写拒绝 | 写回会不可逆损坏字节 |
| 行数口径 | `split("\n")`，尾部空行算一行 | 尾部换行不算一行 | 与 grep / 编辑器一致 |
| 二进制 | 按文本兜底返回 | 含 NUL 直接拒绝 | 把乱码塞进上下文比报错贵 |

## 4. 复用的公开 API

`withFileMutationQueue`、`truncateHead`、`DEFAULT_MAX_LINES`、`DEFAULT_MAX_BYTES`、`formatSize`、`detectSupportedImageMimeTypeFromFile`、`resizeImage`、`formatDimensionNote`、`generateDiffString`、`generateUnifiedPatch`、`StringEnum`。

不引用 `dist/core/tools/path-utils.js` 等内部模块：路径归一自己写，避免与私有实现耦合。

## 5. 审计得出的两条硬结论

1. **参数宽容不是可选项**。内置源码注释直接点名 Opus 4.6 / GLM-5.1 会把 `edits` 发成 JSON 字符串。不做这一层，插件对这类模型直接不可用，而且失败现象是"参数校验错误"，看起来像我们的 bug。
2. **abort 与文件队列的交互是正确性问题**。在 abort 监听器里 reject 会让 `withFileMutationQueue` 在文件操作仍在飞行时释放，另一个工具（内置 `write` 或另一个 `edit`）立刻进来改同一个文件，产生丢失更新。内置特意留了注释说明，照抄。
