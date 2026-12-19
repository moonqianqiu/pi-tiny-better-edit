# 维护者文档

根目录的 [README](../README.md) 是使用说明。本目录只放维护者文档：现行文档跟着代码更新，历史审计只读。

## 现行

| 文件 | 内容 | 何时改 |
|---|---|---|
| [design.md](./design.md) | 目标、协议、正确性模型、错误码、预算、结构、约束、限制 | 设计变了 |
| [decisions.md](./decisions.md) | 每个取舍、当时的替代方案、重审触发 | 只增不改 |
| [risks.md](./risks.md) | 尚未被证实的赌注、处置方式、赌错的信号 | 每月或发版前 |
| [testing.md](./testing.md) | 四层验证各验什么、抓到过哪些真 bug | 测试策略变了 |
| [bench.md](./bench.md) | token 数字、A/B 方法与全部 caveat（数字的唯一出处） | 提示词或锚点格式变了 |
| [compatibility.md](./compatibility.md) | 与 pi 内置 `read` / `edit` 的逐条行为对齐 | pi 升级后重跑 |
| [plugins.md](./plugins.md) | 六个同类插件：借了什么、拒了什么 | 别人发版后复核 |
| [development.md](./development.md) | 脚本、发版、CI、仓库注意事项 | 流程变了 |

## 历史审计（只读）

| 文件 | 记录 |
|---|---|
| [audit-2026-12-10.md](./history/audit-2026-12-10.md) | v0.3.4 全仓库自审计：8 个已复现 bug、10 处文档漂移 |
| [audit-2026-12-11.md](./history/audit-2026-12-11.md) | 0.3.8 工作区与 0.3.9 定版：锚点空间、路径别名、undo 半发布、pin 回填、GBK 欧元 |
| [audit-2026-12-13.md](./history/audit-2026-12-13.md) | 0.3.10 + 0.4.0 工作区到 0.4.3：区间编辑、行尾、空文件授权、undo 等 11 处修复 |
| [audit-2026-12-14.md](./history/audit-2026-12-14.md) | 0.5.0 发布后到 0.5.1：未配对代理项被写成 U+FFFD、32,768 行文案、发布 tag 版本守卫、畸形扁平参数被当成删除/替换、`undo: "false"` 撤上一笔、行号当锚点与 `limit`/`offset` 的类型退化、`read` 不读取消信号、本进程漏掉的锁永不收回、e2e 闸门不看退出码 |
| [audit-2026-12-19.md](./history/audit-2026-12-19.md) | 0.5.4 上循环审计第 1–2 轮：纯读保 tag 后重复行重建 tag 互换、双 BOM 被解码器吞掉、行尾提示按 index 误报/漏报，以及 `limit:null`/空白参数、`@` 后空白路径、混合形状 `from`、undo 写失败 `E_IO`、`E_LOOP` 读后重置、release awk 精确匹配 |

## 一条规矩

数字只在 [bench.md](./bench.md) 写一次；判断在 [design.md](./design.md) 与 [decisions.md](./decisions.md)；未证实的赌注在 [risks.md](./risks.md)。同一件事写成两处，两处就会开始互相矛盾。
