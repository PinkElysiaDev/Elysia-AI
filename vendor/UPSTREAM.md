# vendor：内嵌的 cordis v4 底座

> 本文是 vendor 目录的**唯一登记口**。任何对 `vendor/cordis/**` 的本地修改，必须先在这里登记，再动代码。

## 1. 为什么 vendor 而不是 npm 依赖

dsh 给出的三条理由（见 `reports/03-dsh-研究报告.md` §2.1），Elysia-AI 全部适用：

| 理由 | 在我们这里的含义 |
|---|---|
| **可审计** | 底座源码就在仓库里，安全评审与排障不必去 npm 包或上游仓库翻版本 |
| **可打补丁** | 上游仍是 RC（rc.11/rc.12 连续破坏性变更），遇到阻塞性 bug 我们必须能当天修 |
| **可钉死** | 框架行为不能随上游漂移；升级是**显式动作**，不是 `pnpm update` 的副作用 |

代价也要写在明处：我们成了上游的 fork，必须维护 diff。第 4 节的登记表与第 5 节的升级流程就是为此存在的。

## 2. 收录范围与重命名

| 上游包 | 本地包名 | 是否收录 | 理由 |
|---|---|---|---|
| `cordis`（core） | `@elysia-ai/cordis` | ✔ | Fiber / Service / Events / Registry，一切的地基 |
| `@cordisjs/plugin-loader` | `@elysia-ai/cordis-loader` | ✔ | 配置树 → 插件树 |
| `@cordisjs/plugin-include` | `@elysia-ai/cordis-include` | ✔ | 配置文件双向同步、journal、原子写 |
| `@cordisjs/plugin-hmr` | `@elysia-ai/cordis-hmr` | ✔ | 三阶段部分热重载 |
| `@cordisjs/plugin-group` | `@elysia-ai/cordis-group` | ✔ | 分组插件 |
| `@cordisjs/plugin-timer` | `@elysia-ai/cordis-timer` | ✔ | 定时器服务 |
| `@cordisjs/plugin-logger-console` | `@elysia-ai/cordis-logger-console` | ✔ | 控制台日志渲染 |
| `create-cordis` | — | ✘ | 脚手架，我们有自己的 `create-elysia` |
| `cosmokit` | 保持原名 | 依赖 | 工具函数库，无修改需求 |
| `@standard-schema/spec` | 保持原名 | 依赖 | 纯类型 |

**重命名规则**：包名统一 `@elysia-ai/cordis-*`；源码内的自引用 import 同步改写；`cosmokit` / `@standard-schema/spec` 不改名（它们是被依赖的库，不是我们的 fork）。

**访问规则**：业务代码**不得**直接 `import '@elysia-ai/cordis-loader'`。全仓只允许 `packages/kernel` import vendor 包，再由它 re-export。这样将来换回 npm 或换版本，改动面只有 `packages/kernel`。

## 3. 上游基线

| 项 | 值 |
|---|---|
| 上游仓库 | https://github.com/cordiverse/cordis |
| 基线分支 / commit | `main` |
| 基线版本 | `cordis@4.0.0-rc.12`（上游 2026-10-21 发布） |
| 快照日期 | 2026-11-12 |
| 本地命名版本 | `@elysia-ai/cordis@4.0.0-rc.12-elysia.0`（后缀 `-elysia.N` 表示第 N 轮本地修改） |

> 每次升级基线，必须同步更新本表与第 4 节，并在 `docs/61-版本化与演进.md` 记录升级决策。

## 4. 本地修改登记表

格式固定，**一条修改一行**，不许合并：

| ID | 包 | 修改内容 | 动机 | 影响面 | 处置 |
|---|---|---|---|---|---|
| — | — | （尚无本地修改） | — | — | — |

字段说明：

- **ID**：`E1`、`E2`…（Elysia 的 E，与 dsh 的 `V1…V24` 编号体系区分）。
- **包**：受影响的 vendor 包。
- **修改内容**：改了什么，必要时附 `file:line` 与 diff 摘要。
- **动机**：为什么非改不可；"上游 bug"要附上游 issue/PR 链接。
- **影响面**：哪些模块行为会变，是否改变公开 API。
- **处置**：`retain`（长期保留）/ `partial`（部分可回馈上游）/ `retire`（上游已修复，下个基线删除）。

**硬规矩**：

1. 没有登记表的条目，代码评审直接打回。
2. 每条修改必须有对应测试（放在 vendor 包自己的 `tests/` 下，命名 `elysia-<ID>.spec.ts`）。
3. `retire` 条目在下一个基线升级时必须真的删掉，否则升级 PR 不合入。

## 5. 升级流程（按 concern 拆 PR）

```
① 拉取上游目标版本，在 vendor/cordis 下逐包 diff
② 生成"上游变更 × 本地修改"交叉表：每条 E 标记 retain / partial / retire
③ PR-1：纯上游同步（不改本地修改），跑全量测试
④ PR-2…N：逐条重放本地修改，每条一个 PR，附登记表更新
⑤ 全量回归：核心 spec + 我们的集成测试 + 冷启动冒烟
⑥ 更新第 3 节基线表与 docs/61-版本化与演进.md
```

**禁止**：

- 一次 PR 同时做"上游同步"和"新增本地修改"（无法定位回归来源）。
- 在上游文件里散落 `// elysia: ...` 注释却不登记（注释只作为辅助定位，登记表才是事实源）。

## 6. 与 dsh 的差异（我们不做的事）

dsh 的 vendor 带 24 条本地修改，其中多数是为 agent 产品打磨的并发安全与配置能力。Elysia-AI **不照抄**，按需引入：

| dsh 修改 | 我们的态度 | 说明 |
|---|---|---|
| V6 fiber 生命周期加固（重入销毁漏洞） | **候选**，实测有竞态再引入 | 引入时必须附复现测试 |
| V11 补丁算法导出 + 修复 | 观察 | 我们初期不使用多层补丁链（见 `11-技术选型.md`） |
| V15 懒配置解析 | 暂不 | 我们的配置表达式在依赖就绪前不做求值 |
| V22 volatile 配置 | **采纳思路，不采纳实现** | 我们在 ConfigStore 层做 L0 热读，不改底座 |

理由：每一条本地修改都是长期维护成本，能放到我们自己的层解决就不动底座。
