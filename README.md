# Infomat_data_platform

本仓库提供 MySQL 8.4 的版本化迁移工具、隔离开发库和自动检查。首版创建 `portal_catalog`，写入一条合成的目录版本记录，再用只读账号核对。当前范围仅限数据库开发和测试，尚未包含门户应用、业务数据或部署入口。

## 协作与配置

开发前阅读 [AGENTS.md](AGENTS.md)。`backend/` 和 `frontend/` 分别预留给后台服务和中台前端。前后端按 [契约说明](contracts/README.md) 维护接口。需要业务确认的问题可按 [信息缺口模板](.github/ISSUE_TEMPLATE/gap_report.md) 整理，脱敏后归档到 `docs/gaps/`。

[.env.example](.env.example) 只列变量和中文说明。中台数据库、认证服务、质量编号库、用友、勤哲和前端接口路径均为预留项，当前没有接入这些服务。只读权限须由数据源端授予，变量名不能限制权限。前端仅可使用公开的接口基础路径。隔离迁移演示的四项变量留空时，编排使用原有默认值，本地命令使用固定演示库和合成数据。

## 从克隆到验证

准备 Git、Node.js 24 LTS、npm 和使用 Linux 容器的本机 Docker。建议使用 Docker Engine 25 及以上、Compose v2.24 及以上。首次运行需要下载依赖和公共镜像。进入仓库根目录后执行下列命令。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run hooks
npm run dev
npm run verify
```

首次运行的 `current` 和 `latest` 均为 1，`reader` 为 `ok`。再次运行 `npm run dev` 应返回 `changed: false`。使用同一台机器上的多份克隆时请注意，开发命令共享同一个 `catalog-dev` Compose 项目。

| 命令 | 作用 |
| --- | --- |
| `npm run status` | 校验当前结构与历史，显示当前版本和仓库最新版本 |
| `npm run dev` | 启动本机 MySQL，顺序应用待执行的版本，用独立只读账号查询 |
| `npm run verify` | 检查版本、历史、表结构、目录登记和只读查询，存在待执行版本时失败 |
| `npm run rollback -- 1` | 仅在当前版本为 1 时回退一步。会删除演示表，保留历史和重建所需的登记值 |
| `npm run stop` | 停止开发库，保留数据卷。下次运行开发命令会再次启动 |
| `npm run check` | 检查工作区迁移文件和 Git 暂存快照 |
| `npm test` | 离线测试配置、迁移版本和敏感信息扫描 |
| `npm run test:mysql` | 创建独立临时项目，测试升级、回退、权限、漂移和中断，再移除该项目及其卷 |

回退演练按 `npm run rollback -- 1`、`npm run status`、`npm run dev`、`npm run verify` 的顺序执行。回退后应为版本 0，重跑后应恢复版本 1。请勿在有其他写入者的环境演练。

## 本地数据与权限

- 编排命令指定 `.env.example`，无需创建真实配置。示例输入来自 `seeds/demo.json`。禁止提交真实地址、账号凭据、业务记录、转储和部署文件。
- 数据库和执行容器均禁用网络，使用共享 Unix socket。工具拒绝外部数据库连接和远程 Docker 上下文。首次初始化在本机卷中生成随机凭据，管理员凭据仅挂载到数据库容器。
- `catalog_dev` 存放示例表。`catalog_history_dev.migration_log` 单独记录每步的版本、校验值、方向、状态、时间和示例登记值。恢复时两库必须来自同一一致性时间点。
- 开发角色 `reader` 可查询整个示例库，不能写入或读取迁移历史。`migrator` 可变更示例表，在历史库只授予查询、建表、插入和更新权限。新权限在创建全新开发库时生效。

## 如何提交结构变更

1. 从最新 `main` 创建特性分支。在 `migrations/` 追加连续的四位版本，名称用小写英文和下划线。已合入的文件不得改名、删除或重写。版本冲突时更新分支，给尚未合入的迁移重新编号，用新临时库复测。
2. 每版同时提交三个文件。例如 `V0002__example.up.sql`、`V0002__example.down.sql` 和 `V0002__example.schema.json`。使用 UTF-8 无 BOM 和 LF 换行。每段 SQL 只写一条可预处理语句，多段之间单独写一行 `-- migrate:split`。可用绑定参数 `:portalId` 和 `:catalogVersion`。
3. 结构快照按首版格式保存升级后全部应用表的 `SHOW CREATE TABLE` 结果。仅忽略表选项中的下一自增值。当前支持普通表，限定 InnoDB，不管理视图、触发器、存储过程或事件。回退必须恢复上一版快照，并在 PR 中说明数据保留方式和核验办法。
4. 暂存本次文件，运行上述三项检查。首次安装的提交钩子检查完整暂存快照。推送前再运行 `node checks/scan.mjs --history` 检查完整克隆中本地可达的提交和标签。扫描只能覆盖已定义的规则，仍须人工核对公开范围。
5. 提交 PR。合并到 `main` 需分支与基线同步、GitHub Actions 的 `migration-checks` 通过和另一位有权限的评审人批准。追加提交后须重新评审。请勿在数据库里手工改表。

## 失败时如何处理

迁移使用同一连接持有 MySQL 命名锁。每次变更先登记 `running`，执行后核对目标结构，通过后才写入 `complete`。每版校验值覆盖三个文件的名称与原始字节。回退后仍检查历史校验值。

| 提示 | 处理 |
| --- | --- |
| `MIGRATION_BUSY` | 等其他执行者退出，再查状态。不要手工解锁 |
| `MIGRATIONS_PENDING` | 查看待执行版本，确认后运行 `npm run dev` |
| `HISTORY_MISMATCH`、`HISTORY_DRIFT` | 核对分支与历史版本，找回原文件和配套历史库，禁止改写校验值 |
| `TABLE_SET_DRIFT`、`SCHEMA_DRIFT`、`REGISTRATION_DRIFT` | 停止变更，核对表清单、完整建表语句和登记行，保留现场 |
| `INCOMPLETE_MIGRATION` | MySQL 的 DDL 可能已提交。停止重试，保留两库和历史记录，查明已执行的语句。用一致的恢复点重建并复核，不能直接标记成功 |

需要从零复现时可用 `npm run test:mysql`。它使用独立卷，保留现有开发库供排查。
