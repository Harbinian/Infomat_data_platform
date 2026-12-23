# Infomat_data_platform

中台产品版本为 **0.0.1**。仓库提供通用目录与查询页面、[离线采集和加工模块](backend/PIPELINE.md)、[接口契约](contracts/catalog.openapi.yaml)及隔离的 MySQL 8.4 开发工具。当前页面和接口只提供本机合成演示，未接入企业服务。

## 本机预览

在仓库根目录使用 Node.js 24.4.0 或以上版本执行 `npm run preview`，打开终端显示的回环地址。随机端口只在进程运行时有效，按 Ctrl+C 关闭。无需配置文件、安装依赖或启动数据库。

页面提供三个合成数据集。打开“原始样本”可核对 36 条记录中 3 条缺少测量值。查看血缘可追溯到有效样本和分区汇总。自助取数支持按列搜索、选择返回列和翻页。预览的授权和审计只在本进程内有效。浏览器端不能指定身份、扩大列权限或选择实际数据源。

[目录模块](backend/src/catalog/index.mjs)要求调用方显式提供授权、行权限判断和审计三个回调。缺少 `allowRow` 时拒绝创建目录。只有全量可见的合成演示或已按授权隔离的输入才能明确传入 `allowRow: () => true`。授权失败、撤权、审计不可用或目录版本变化时中止供数。[对账工具](backend/src/quality/reconcile.mjs)按稳定标识比较两组记录，分别统计缺键、重复、增删和内容差异，不选取业务正确值。

产品版本、目录内容摘要和数据库迁移序号分别管理。隔离开发库只启用迁移序号 `0001`，创建 `portal_catalog` 并登记合成目录版本。预览通过内存载入合成数据，不依赖这张表。

## 协作与配置

开发前阅读 [AGENTS.md](AGENTS.md)。[后台服务](backend/server.mjs)和[前端页面](frontend/index.html)按 [契约说明](contracts/README.md) 维护接口。需要业务确认的问题可按 [信息缺口模板](.github/ISSUE_TEMPLATE/gap_report.md) 整理，脱敏后归档到 `docs/gaps/`。

[.env.example](.env.example) 只允许空行、含中文说明的 `#` 注释和形如 `PLATFORM_DB_HOST=` 的空值变量。变量名使用大写英文字母、数字和下划线，不能以数字开头或重复。中台数据库、认证服务、质量编号库、用友、勤哲和前端接口路径均为预留项，当前没有接入这些服务。只读权限须由数据源端授予，变量名不能限制权限。前端仅可使用公开的接口基础路径。隔离迁移演示的四项变量保持留空，由本地 npm 命令注入固定的演示库名和合成参数。

## 从克隆到验证

准备 Git、Node.js（最低 24.4.0，推荐 24 LTS）、npm 和使用 Linux 容器的本机 Docker。版本过低时，迁移、扫描和测试入口会报错退出。建议使用 Docker Engine 25 及以上、Compose v2.24 及以上。首次运行需要下载依赖和公共镜像。进入仓库根目录后执行下列命令。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run hooks
npm run project
npm run dev
npm run verify
```

首次运行的 `current` 和 `latest` 均为 1，`reader` 为 `ok`。再次运行 `npm run dev` 应返回 `changed: false`。只有读账号身份、角色、授权范围和目录登记均复核通过才会输出 `reader: ok`。

| 命令 | 作用 |
| --- | --- |
| `npm run project` | 只显示当前工作目录使用的 Compose 项目名，不启动容器 |
| `npm run status` | 通过迁移账号核对结构和历史。实例已运行时，即使只读账号异常也可诊断，不会重新创建实例。实例停止时会先启动并等待两个账号均可连接 |
| `npm run dev` | 启动本机 MySQL，顺序应用待执行的版本，用独立只读账号查询 |
| `npm run verify` | 检查版本、历史、表结构、目录登记及读账号实际授权和查询。存在待执行版本或权限异常时失败 |
| `npm run rollback -- 1` | 仅在当前版本为 1 时回退一步。会删除演示表，保留历史和重建所需的登记值 |
| `npm run stop` | 停止开发库，保留数据卷。下次运行开发命令会再次启动 |
| `npm run check` | 检查工作区迁移文件和 Git 暂存快照 |
| `npm test` | 离线验证合成页面、接口、授权、采集、加工、回放、迁移与扫描 |
| `npm run test:mysql` | 在三个独立临时项目中验证回退中断、重建与迁移全流程、只读授权异常与恢复。仅清理本次生成的测试项目及其卷 |

回退演练按 `npm run rollback -- 1`、`npm run status`、`npm run dev`、`npm run verify` 的顺序执行。回退后应为版本 0，重跑后应恢复版本 1。请勿在有其他写入者的环境演练。

## 工作目录与已有数据卷

开发命令以仓库实际路径的 SHA-256 前 16 位生成 `catalog-dev-<标识>`。不同克隆和 Git 工作树各自使用独立容器与卷。同一目录切换分支仍共用开发库，路径别名指向同一个库。移动或重命名工作目录会选中新的项目，原卷保留。操作前用 `npm run project` 核对目标，统一使用上表的 npm 命令。

[开发编排文件](dev/compose.catalog.yml)由 npm 命令显式指定。命令会核对 Compose 渲染后的项目名和四个卷名，不接受外部卷或自定义挂载参数。不要直接运行 Compose，也不要沿用旧项目名操作卷。

旧的 `catalog-dev` 项目及其卷不自动挂载、搬迁或删除。可以用 `docker volume ls --filter label=com.docker.compose.project=catalog-dev` 查看旧卷。仅需合成示例时，直接在新目录执行 `npm run dev` 重新生成。若要带入旧数据，先确认旧项目归属和授权，停止写入，保留旧卷并取得应用库与历史库同一时点的一致备份。将两库成对恢复到独立目标，保留目标自己的账号和凭据，用匹配的迁移文件执行 `npm run status` 和 `npm run verify`。验证前不要覆盖旧卷或单独替换数据卷。

## 本地数据与权限

- 编排命令指定 `.env.example`，无需创建真实配置。示例输入来自 `seeds/demo.json`。禁止提交真实地址、账号凭据、业务记录、转储和部署文件。
- 数据库和执行容器均禁用网络，使用共享 Unix socket。工具拒绝外部数据库连接和远程 Docker 上下文。首次初始化在本机卷中生成随机凭据，管理员凭据仅挂载到数据库容器。
- `catalog_dev` 存放示例表。`catalog_history_dev.migration_log` 单独记录每步的版本、校验值、方向、状态、时间和示例登记值。恢复时两库必须来自同一一致性时间点。
- 开发角色 `reader` 可查询整个示例库，不能写入或读取迁移历史。`migrator` 可变更示例表，在历史库只授予查询、建表、插入和更新权限。初始化脚本仅在新建库时授权。已有开发库在 `dev` 和 `verify` 的读账号复核阶段会核对当前库、账号、角色和 `SHOW GRANTS`，只接受初始的登录及示例库查询授权，不会自动修复权限。

## 如何提交结构变更

1. 从最新 `main` 创建特性分支。先核对完整迁移序列和已批准的公开范围。序号 `0002` 已分配，当前开发工具拒绝替代脚本、跳号和未经核准的新增序号。后续须先验证升级、恢复与历史兼容，再一并更新 [开发序列检查](src/manifest.mjs)及测试。已登记的文件不得改名、删除或重写。
2. 每个连续的四位序号同时提供三个文件，遵循 `V<序号>__<英文名称>.up.sql`、`.down.sql` 和 `.schema.json` 规则，名称用小写英文和下划线。使用 UTF-8 无 BOM 和 LF 换行。每段 SQL 只写一条可预处理语句，多段之间单独写一行 `-- migrate:split`。可用绑定参数 `:portalId` 和 `:catalogVersion`。
3. 结构快照按首版格式保存升级后全部应用表的 `SHOW CREATE TABLE` 结果。仅忽略表选项中的下一自增值。迁移执行前预检所有快照的 InnoDB 声明，并在核对应用库和历史库时检查实际表引擎。只支持普通表，不管理视图、触发器、存储过程或事件。回退必须恢复上一版快照，并在 PR 中说明数据保留方式和核验办法。
4. 暂存本次文件，运行 `npm run check`、`npm test` 和 `npm run test:mysql`。每份克隆执行一次 `npm run hooks` 启用提交与推送钩子。本地推送和 GitHub Actions 均逐提交检查完整可达历史中的模板空值。只有固定的早期合成示例提交作为历史祖先时兼容原格式，当前目标始终严格检查。可用 `node checks/scan.mjs --history` 单独检查历史。扫描只能覆盖已定义的规则，仍须人工核对公开范围。
5. 提交 PR。合并到 `main` 需分支与基线同步、GitHub Actions 的 `migration-checks` 通过和另一位有权限的评审人批准。追加提交后须重新评审。请勿在数据库里手工改表。

## 失败时如何处理

迁移使用同一连接持有 MySQL 命名锁。每次变更先登记 `running`，执行后核对目标结构，通过后才写入 `complete`。每版校验值覆盖三个文件的名称与原始字节。回退后仍检查历史校验值。

| 提示 | 处理 |
| --- | --- |
| `MIGRATION_BUSY` | 等其他执行者退出，再查状态。不要手工解锁 |
| `AUTOCOMMIT_REQUIRED` | 迁移连接必须启用自动提交。先核实本机演示库的会话默认值，工具会在加锁和写入历史之前停止，不会代为修改实例设置 |
| `MIGRATIONS_PENDING` | 查看待执行版本，确认后运行 `npm run dev` |
| `HISTORY_MISMATCH`、`HISTORY_DRIFT` | 核对分支与历史版本，找回原文件和配套历史库，禁止改写校验值 |
| `UNSUPPORTED_ENGINE` | 检查各版本快照和实际表是否使用 InnoDB，先确认异常来源，禁止改写已合入的迁移 |
| `stage: reader` | 命令非零退出。先用 `npm run status` 核对版本。`migration: completed` 表示迁移已完成，`unchanged` 表示版本未变。按错误码排查连接、授权或登记值，修正后重新执行 `npm run verify`，不要盲目回滚 |
| `READER_PRIVILEGE_DRIFT` | 读账号身份、角色或授权范围不符合预期。请有权限的维护者核对现有授权，确认之前不要依赖该账号的只读性 |
| `TABLE_SET_DRIFT`、`SCHEMA_DRIFT`、`REGISTRATION_DRIFT` | 停止变更，核对表清单、完整建表语句和登记行，保留现场 |
| `INCOMPLETE_MIGRATION` | MySQL 的 DDL 可能已提交。停止重试，保留两库和历史记录，查明已执行的语句。用一致的恢复点重建并复核，不能直接标记成功 |

可用 `npm run test:mysql` 从零复验。第一套临时库模拟回退删表后中断，检查未完成记录和重试保护。第二套从合成输入全新建库，复核自动提交、版本、表结构、读账号及升级中断保护。第三套只在本次临时库对读账号额外授予演示表的更新权限，确认 `verify` 报错，撤销后再验证只读权限和迁移版本。演练不使用已有开发卷，也不验证真实备份的可恢复性。
