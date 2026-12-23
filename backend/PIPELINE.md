# 离线采集、加工和回放

本模块供单写入端的小批量合成演练使用。默认仅在内存中运行。调用方提供受控输入，没有自动发现数据源、定时采集、发号、发布或外部通知功能。

在仓库根目录执行 `node --import ./src/runtime.mjs --test tests/pipeline*.test.mjs`。测试在系统临时目录创建独立记录，运行结束自动清理。

## 采集和断点

[分页接收器](src/integration/receiver.mjs) 的 `createReceiver({ source, scope, limit, capacity, directory, expectedHead, policy })` 只调用传入的读取接口。

| 接口 | 约定 |
| --- | --- |
| `source.boundary()` | 返回 `manifest(scope, revision, events)` 生成的范围、版本、累计事件数和完整有序内容摘要。同一版本对应一个固定批次。 |
| `source.changes({ after, limit, revision })` | 从序号 `after` 之后读取，返回 `{ revision, changes, next, more }`。下一位置等于本页最后的连续序号。 |
| `await receiver.poll()` | 读取所有新增页，再次确认来源版本，核实旧前缀和新批次的合并摘要后一次性提交。失败时保留上次进度，修正原因后再次调用。 |
| `receiver.status()` | 返回进度、待补事件数、本地链头、当前进程尝试次数和执行状态。状态可为 `idle`、`running`、`succeeded`、`failed`。并发请求以 `BUSY` 拒绝。 |

每页默认 50 条、最多 100 条。一次新增或待补事件默认最多 4096 条。来源超过容量时需拆分为多个完整可校验的版本。来源版本与本地链头分别用于来源对账和持久化完整性检查。

新来源版本首次通过核验时，接收器将版本、完整内容摘要与增量事件一并登记。即使来源为空或没有新增事件，也会更新本地链头。重复核验同一版本的相同内容不重复登记。来源内容有变化时必须更换版本。

## 直接装载及加工

[管线](src/jobs/pipeline.mjs) 的 `createPipeline({ scope, directory, expectedHead, capacity, policy })` 也支持调用方自行组批。

- `commit({ batch, events })` 接受非空、可无损 JSON 序列化的事件数组。每条包含唯一的 `id`、从 1 开始的连续序号 `seq`、带毫秒的 UTC 时间 `at` 和 `data`。按序号排列后时间不得倒退。新批号即使只含重复事件也登记一次，事件只计一次。同一批号或事件标识对应不同内容时拒绝。
- `state()` 返回已连续应用的序号 `position`、待补数 `pending` 和链头 `revision`。普通模式下缺口以后的事件只暂存，保留一个位置等待缺失的前序。补齐后才可见。
- `rows()` 读取已应用的载荷。 `replay({ from, to })` 按序号闭区间返回完整事件。省略范围时返回全部已应用事件。

[任务加工](src/jobs/transform.mjs) 的 `runJob({ catalog, contract, inputs })` 使用调用方提供的字段目录和任务契约。目录版本为 64 位小写十六进制摘要，目录节点须唯一且明确可用。输入必须按声明顺序连接，右侧完整唯一键和字段类型必须匹配。重复键、缺值、歧义和类型错误会记录行号及原因。输出含汇总、结果行、隔离记录和字段及行来源。[合成关联用例](../tests/pipeline-job.test.mjs) 展示了完整输入格式。

## 五类事件的合成验证

显式传入 [policy](src/processing/cdm.mjs) 后，事件还须有 `type`。工作状态、允许的转换、可报告状态、结束状态、完成步骤和是否计入在途数量由调用方指定。规则和范围共同绑定记录，同一目录不能用不同规则恢复。每批必须补齐完整连续序列，校验失败时不更新进度。

| 范围 | `snapshot()` 读取方法 | 演练语义 |
| --- | --- | --- |
| 存货 | `material(code)` | 根据标识读取当前物料资料 |
| 订单 | `order(id, { at, seq })` | 读取指定时间和序号以内的最近状态 |
| 齐套 | `readiness(ids)` | 按交期和标识分配共享数量，已预留数量单独扣除。缺少必需来源时返回未知。 |
| 执行 | `transfers(id)`、`executions(id)` | 保留转序和报告记录，在指定完成步骤累计数量 |
| 追溯 | `trace(id, { direction, from, to })` | 拒绝环路，按方向和左闭右开时间区间追溯节点与边 |

数量采用非负安全整数，输入方应先统一计量单位。上述算法只用于[合成五主题用例](../tests/pipeline-model.test.mjs)，没有绑定企业业务口径、检验明细、设备和人员资料。

## 审计和恢复边界

[记录链](src/processing/journal.mjs) 的 `createJournal({ scope, directory, expectedHead })` 接受非空 JSON 对象。`append(record)` 成功返回 `true`，失败抛出错误。`read()` 返回记录副本，`head()` 返回链头。调用方负责限制记录字段，禁止写入凭据、业务原文和查询结果。

若要跨进程恢复，给每条记录链指定仓库外独占的可信空目录，采集与审计各用一个目录。先写入并刷新暂存文件，再以硬链接发布，因此文件系统须支持硬链接。重启时传入原目录、原范围、原规则及独立保存的链头。缺失末尾记录只有通过外部链头才能识别。该机制仅用于本地复验，不能替代正式备份、访问控制和分布式事务。[异常用例](../tests/pipeline.test.mjs) 覆盖篡改、并发写入、断点补齐与中断重试。

每次提交成功后都应保存返回的链头，包括 `accepted` 为 0 的情况。旧记录中已有的来源版本可按当时的进度和事件前缀核对。未曾登记的批号或来源版本无法从记录链恢复。
