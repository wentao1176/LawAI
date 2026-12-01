# 项目数据、迁移与备份

桌面数据默认位于 Electron 的 `userData/studio-data`。测试或隔离场景可指定 `LAWAI_DATA_DIR`，数据库在其下的 `studio-data`。独立服务的 `--data` 则直接指定数据库目录。

```text
studio-data/
  database.sqlite       项目、脚本、运行、预算、任务与事件
  database.sqlite-wal   后台运行时的写前日志
  secrets/*.key        Windows 系统加密的模型凭据
  projects/<uuid>/
    assets/<uuid>.*    以 ID 引用的工件
    temp/job-*/        下载与合成临时目录
```

SQLite 迁移记录在 `PRAGMA user_version`，启动时顺序执行事务化迁移。v1 创建实体与事件表，v2 添加索引和单后台所有者表。数据库来自较新版本时，应用会提示升级。剧本、工件、策略与项目包还有各自的 `schemaVersion`。

素材根目录设置作用于新项目。旧项目保留初始绑定。关闭后台后，可复制数据库和项目目录获得一致的本地备份。DPAPI 凭证与 Windows 账户关联，跨账户恢复后需重新配置密钥。

ZIP 导入校验路径、类型、版本、文件大小和 SHA-256，给项目及素材重新分配 ID。原始案例、API Key、密钥引用与签名下载链接不进入项目包。外部项目包导入后需重新审核剧本。单视频上限 512 MB，项目包 2 GB。启动时会回收超过一天的未登记文件和临时目录。

项目移除后可恢复。未被项目、剧本、候选或下游工件引用的素材可通过素材库删除。
