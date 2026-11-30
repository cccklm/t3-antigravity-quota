# Antigravity Quota Bridge

[English](README.en.md)

**非官方 Windows 工具，与 T3 Tools 或 Google 无关联。** 将本机 Antigravity CLI 的 `/usage` 读数转换为 T3 Code 支持的本地 HTTP 额度源。可选安装与 Codex 风格相近的额度卡片补丁。

核心服务无需第三方运行依赖，不分发 T3、Antigravity 程序或任何账号登录文件。

## 支持范围

- Windows、本地可写目录、Node.js **22.12 或更新版本**。
- 已安装 T3 Code，并在其中登录 Antigravity OAuth 账号；只有 API Key、没有 OAuth 登录文件的配置不适用。
- 本机验收组合：T3 Code **v0.1.13**、Antigravity CLI **1.5.20**、Node.js **24.18.1**。
- CLI 低于 1.1.11 会被拒绝；其他版本仍需执行探测验证。卡片补丁只支持经过哈希锁定的 Windows v0.1.13 安装包。
- 不支持 macOS/Linux；HTTP 源能否用于其他 T3 版本取决于其额度协议，未逐版验证。

## 快速开始

下载源码 ZIP，解压到一个较短、可写的本地路径。在项目目录打开 PowerShell：

```powershell
node --version
npm run configure
npm run doctor
npm run probe
npm start
npm run status
npm run t3-config
```

核心服务可以直接运行这些命令，无需先 `npm install`。

`configure` 只读 T3 设置，发现 CLI 和实例登录目录，生成本项目的 `config.json`。不会改动 T3 设置或登录文件；已有配置需显式加 `--force` 才能重写。`doctor` 只检查环境和文件是否存在，不启动 CLI；`probe` 才真正读取一次额度。

然后在 T3 设置中新增 **HTTP 额度源**：

- ID：`antigravity-local`
- 名称：`Antigravity 额度`
- 地址：`http://127.0.0.1:8731/usage`
- 启用，认证留空（配置了本地 bearer 时填写相同值）。

也可把 `npm run t3-config` 打印的 JSON 片段手动合并进 T3 的 `usageLimitSources`。本工具只打印，不自动修改 T3 配置。

首次启动通常需要数秒；读取完成前 `/usage` 返回 503，随后返回 200。默认每 45 秒后台刷新，有效期 60 秒。T3 原版会显示文字额度列表；安装下述可选补丁后显示进度条卡片。

## 多实例和自定义路径

多个启用的 Antigravity 实例不会被自动任选一个：

```powershell
npm run configure -- --instance YOUR_INSTANCE_ID
```

自动发现依次使用 T3 配置中的 CLI 路径、T3 托管运行时、PATH 中的 `agy.exe`。登录目录按 T3 v0.1.13 的 SHA-256 实例规则定位，不扫描其他账号目录。

自定义 T3 目录或完全手动配置：

```powershell
npm run configure -- --t3-userdata "E:\Apps\T3Data\userdata"
npm run configure -- --instance YOUR_INSTANCE_ID --binary "E:\Apps\Antigravity\agy.exe" --profile "E:\Apps\T3Data\userdata\providers\antigravity\INSTANCE_HASH"
```

`--profile` 指向包含 `antigravity-acp` 子目录的实例目录。已有配置加 `--force`。也可参考 [config.example.json](config.example.json) 创建本地配置。`T3CODE_HOME` 可改变默认 T3 主目录。

常用配置还包括 `port`、`lang`（`zh`/`en`）、`cacheMs`、`runTimeoutMs`、`refreshIntervalMs`、`token`。端口改变后重新运行 `t3-config` 获取对应地址。调整配置前先停止该目录的服务，再启动。

## 可选：额度卡片补丁

参见 [ui/README.md](ui/README.md)。这一步需要额外安装开发依赖：

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run ui:verify
```

核验通过后正常退出 T3，按 UI 说明显式安装；备份存入本项目 `data/ui-backup`。未知版本一律拒绝修改，回滚也不会覆盖更新后的安装包。核心 HTTP 源可单独使用。

## 停止与移除

```powershell
npm stop
```

停止只识别本项目绝对入口对应的进程，并清理私有登录副本；不会按进程名称批量结束 Node/agy。前台手动启动时请使用绝对入口路径，或直接 Ctrl+C 停止。

移除时先停止本工具，在 T3 中删除对应 HTTP 额度源；安装过 UI 补丁的先按说明恢复。没有系统服务或自动开机启动项。保留 `data/ui-backup`，直到确定不再需要恢复。

## 数据与故障处理

- 服务只监听 `127.0.0.1`；可选 `token` 或 `AGY_QUOTA_TOKEN` 提供本地 bearer 认证。管理命令支持同一环境变量或本地配置中的 token。
- 原始登录目录只读；最小认证文件复制到项目 `data` 下的沙箱，写入前用 Windows ACL 限制为当前用户与 SYSTEM。ACL 失败会停止读取。建议保持 `acl: "on"`。
- CLI 的 HOME、TEMP、APPDATA 等指向项目沙箱，代理和证书变量按白名单继承，其他模型密钥不传入。不要公开 `config.json`、`data` 或日志。
- 第一次解包 CLI 可能需要约 1 GB 临时空间；路径太长、磁盘空间不足或安全软件占用都可能导致启动失败。推荐短路径、本地支持 ACL 的磁盘。
- 使用官方 CLI 的 `/usage`，不调用 Google 内部 API；检查 CLI 报告的 `num_turns` 和 token 统计。如果不能证明本次未产生推理消耗，停止自动读取并保留熔断状态。
- 每次 `/usage` 前先可靠保存 `unconfirmed-run` 保护记录，确认零消耗后才清除。写盘失败时不启动读取；读取途中强杀、超时或输出异常可能保留该记录，重启也不会自动绕过。状态文件损坏或不可读同样阻止读取。
- 503 表示冷启动、缓存过期或读取失败，不会把旧账号/过期额度冒充实时值。用 `npm run status` 查看脱敏原因。
- 超时先检查网络和代理环境；需要的代理由使用者自行配置，本工具不改系统代理或全局环境变量。
- 出现熔断时先在官方界面核实原因，停止本工具后运行 `npm run reset-spent -- --force` 并重新启动。不要把重置当作普通重试。
- 单次探测和后台服务共用熔断状态，同一项目目录一次只允许一个读取进程。服务运行时先 `npm stop` 再执行 `probe`。异常断电或强杀可能留下 `data/state/runtime.lock`；核实该文件中的 PID 已退出、该目录没有服务或探测进程后，才手动删除这个锁文件。不要删除 `probe.json` 来恢复运行。

## 验证与源码打包

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run test:ui
npm run check:release
npm run build:release
```

测试使用合成登录数据和假 CLI，不要求真实账号。发布脚本按白名单生成 `artifacts` 下的源码 ZIP、SHA-256 和文件清单，排除运行数据、安装包、完整上游仓库、实验和本地依赖。Windows CI 配置覆盖 Node 22/24；仓库上传前无法声称远端 CI 已运行。

可选 UI 的源码 diff 随项目提供；没有在这里运行整个 T3 monorepo 的类型检查、lint 或原生浏览器套件。触屏精确重置时刻仍依赖 T3 原生 tooltip，当前实机验收范围为 Windows 桌面。

MIT，见 [LICENSE](LICENSE) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。这是独立兼容工具，不是 T3 Code 或 Antigravity 的官方版本。
