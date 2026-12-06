# 项目、检查与维护

以下命令在仓库目录运行，使用安装器默认数据目录。也可为每条命令显式传 `--config /absolute/path/config.json`。

```sh
export SHARED_MEMORY_CONFIG="$HOME/.local/share/shared-agent-memory/admin.config.json"
npm run cli -- inspect
npm run cli -- check
```

check 要求 `integrity_check` 为 `ok`，`orphan_chunks`、`orphan_vectors`、`missing_vectors`、`unindexed`、`search_mismatch`、`missing_chunk_fts`、`orphan_chunk_fts`、`orphan_identifiers` 均为 0。

## 注册项目

写入项目记录前需注册 UUID 与真实目录别名。同一个项目的多个 worktree 可共用一个 UUID；不根据目录名称猜测身份。默认只读与管理员配置的 `all_projects: true` 让新注册项目自动参与跨项目检索。

```sh
PROJECT_ID=$(node -p 'crypto.randomUUID()')
npm run cli -- project --id "$PROJECT_ID" --name my-project --alias /absolute/path/to/project
npm run cli -- resolve-project --path /absolute/path/to/project
```

这只登记项目，不自动导入文件或聊天，也不创建记忆。需要限制某个连接时，可另外生成 `all_projects: false`、指定 `allowed_projects` 的配置；默认用法不按任务分配可见清单。

## 检查、降级与重建

```sh
npm run cli -- maintenance
npm run cli -- reindex
npm run cli -- check
```

维护前暂停其他写入，保留程序版本、lockfile、schema 与最新撤销清单。reindex 需要整个数据库的管理范围。编码完成后通过 generation 检查切换，失败时保留原正文和索引。

`lexical_degraded` 时先检查 `model_dir`、模型文件和 manifest hash、依赖以及索引完整性。降级读取可继续提供关键词结果；不能因此声称向量检索正常。修复后重新连接、check，并按需要 reindex，不要修改 manifest 接受损坏文件。

## 导出、迁移与撤销

```sh
npm run cli -- export --project "$PROJECT_ID"
npm run cli -- import --input /absolute/path/export.json
npm run cli -- import --mode restore --input /absolute/path/export.json --revocations /absolute/path/latest-revocations.jsonl --maintenance /absolute/path/maintenance.json --commit
```

import 默认只预览。提交时选择 `--mode new` 导入新的外部记录数组，或选择 `--mode restore` 恢复导出。两种模式都使用活跃安装的最新 `--revocations` 和 `--maintenance` 文件。全新库可显式用空清单。恢复保留 ID 和 revision，有冲突时返回错误。 [Schema 13 维护和恢复](upgrade-v1/lifecycle.md)

`sources[].source_hash` 是来源文件 hash；导入预览中的 source_hash 是整个来源描述集合的摘要，二者含义不同。

导出文件登记在库内，遗忘会触发受管理副本清理。文件清理失败返回 pending，可修复权限或路径问题后重跑 maintenance。撤销清单同步失败时，`REVOCATIONS_UNSYNCED_RESTORE_FORBIDDEN` 表示尚不能进行恢复。数据库 tombstone 是权威，外部清单通过可重试维护同步。

文件级恢复用 `restore-backup` 生成隔离副本。使用 SQLite 一致性备份，独立保存最新撤销和维护清单。通过核验后按安装清单切换运行库。 [恢复步骤](upgrade-v1/lifecycle.md#installation-archives-and-recovery)

## 本地嵌入守护进程

非 Windows 环境下，多个 MCP / CLI 客户端默认通过本机 Unix Domain Socket 共享同一个无状态本地嵌入守护进程（`dist/embedding/daemon.js`），避免每个进程重复常驻 BGE ONNX 模型；若目录或套接字检查失败，客户端透明回退到进程内 `BgeEncoder`。

- 默认套接字目录：Linux 优先 `$XDG_RUNTIME_DIR/sam-e`（需满足 `SUN_LEN < 100`），macOS 与过长路径使用 `/tmp/sam-e-<uid>`（权限必须为本用户 `0700`、非符号链接）。
- 常用环境变量：
  - `SHARED_MEMORY_EMBED_DAEMON=0`：禁用共享守护进程，强制进程内编码。
  - `SHARED_MEMORY_EMBED_SOCK_DIR`：自定义套接字目录（测试/沙箱隔离）。
  - `SHARED_MEMORY_EMBED_IDLE_MS`：空闲退出毫秒数（默认 `1800000`，即 30 分钟）。
  - `SHARED_MEMORY_EMBED_THREADS`：覆盖守护进程推理线程数（`1..8`；未设置时沿用 `config.threads`）。
  - `SHARED_MEMORY_EMBED_TIMEOUT_MS`：单次 RPC 超时毫秒数（默认 query/profile 20s、chunks 60s）。
  - `SHARED_MEMORY_EMBED_QUERY_CACHE=0`：关闭查询向量内存 LRU 缓存（基准测量冷编码耗时使用）。

## 停用

从客户端配置移除新增的服务器条目或扩展参数，关闭相应 STDIO 子进程。若需立即释放常驻本地嵌入内存，可在停用后终止后台 `dist/embedding/daemon.js`（默认空闲 30 分钟也会自动退出）。保留数据目录即可在以后重新连接。安装器没有修改客户端原生记忆。

程序和依赖可重新构建；数据库、模型、撤销清单和配置属于用户数据。删除代码不会自动撤回聊天上下文、非托管导出或系统快照。

## 为实际项目生成 Codex 配置

```sh
node scripts/client-configs.mjs --config "$HOME/.local/share/shared-agent-memory/config.json" --project-id "$PROJECT_ID" --project /absolute/path/to/project --output .local/client-configs/my-project
```

生成器校验UUID已注册且当前连接可访问、路径存在且是目录、最长别名映射匹配。失效别名、错误UUID和路径映射冲突会失败，不再使用allowed_projects的第一项猜测身份。安装器自动用实际工作目录及返回UUID生成三种角色的Codex配置。

Schema4→5 的备份、迁移、完整性检查与回滚步骤见[按需检索架构](retrieval-architecture.md)。首次用新版打开库会在事务中迁移；升级前保留备份，旧程序不能打开Schema5。


## 0.4.0 查询状态

canonical仍为Schema5，无新迁移。首次查询会创建database真实路径旁的 `.retrieval.db`、WAL和SHM，仅保存短期查询进度与轻量候选，不保存正文。备份可忽略它；停掉全部实例后才可删除或VACUUM。新建 `.retrieval.db` 默认启用 `auto_vacuum=INCREMENTAL`，过期清理与 `purgeBefore()` 时触发增量回收；存量早期建立的 `.retrieval.db` 若 `auto_vacuum=0`，可在停掉全部读写实例后删除 `.retrieval.db*` 或执行 `PRAGMA auto_vacuum=INCREMENTAL; VACUUM;` 启用。默认30分钟滑动TTL，后续查询清理到期状态。游标过期或generation变化时重新检索，不强行续取。回滚到0.3无需回滚canonical数据，详见[升级与回滚](adaptive-retrieval.md#升级备份与回滚)。

## 测试与评测产物

`npm test` 把测试库放在按次管理的系统临时目录，每次测试退出后回收。
直接运行单个测试文件时，测试结束后回收其 fixture。需要导出测试报告时，运行
`npm test -- --report-dir=.local/test-report`。测试和评测支持 `--keep=failed`
或 `--keep=all`，将报告和截取后的标准输出、错误输出保留到 `.local/runs/`。

基准构建命令显式生成可复用的语料库。测量时使用临时工作副本，评测结束
自动回收。传入原有输出参数可导出 JSON 报告。并发和真实 MCP 压测使用
`BENCH_CORPUS` 指定已构建的合成语料库，旧版默认基准库路径仍可使用。
对比不同版本时，用较旧内核构建双方能够打开的基准库。

```sh
npm run artifacts:prune
npm run artifacts:prune -- --apply
```

清理入口默认列出候选。应用时清理带有本项目标记的过期诊断与已退出的
遗留运行。诊断保留最近 3 份每类、最多 7 天、合计 128 MiB。正式数据库、
模型和迁移备份由各自的运维流程管理。
