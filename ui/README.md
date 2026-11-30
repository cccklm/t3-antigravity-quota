# 可选额度卡片补丁 / Optional quota cards

非官方增强，仅适用于经过哈希锁定的 **Windows T3 Code v0.1.13**。不包含 T3 安装包；通过本机已有资源生成补丁。HTTP 额度服务不依赖它。

1. 在项目目录运行 `npm ci --ignore-scripts --no-audit --no-fund`。
2. 运行 `npm run ui:verify`。不匹配时停止，不要修改哈希常量以强行安装。
3. 正常退出 T3，然后执行：

```powershell
npm run ui:apply -- --allow-c-drive
```

默认读取 `%LOCALAPPDATA%\Programs\t3code\resources\server.asar`。此处在系统盘，`--allow-c-drive` 显式允许本次写入；同目录会使用并清理本次创建的临时文件。其他安装位置用 `--asar "E:\Apps\t3code\resources\server.asar"`。只支持本地驱动器路径，不支持 UNC、设备或卷标路径。

原版归档、目标路径与哈希清单保存在本项目 `data/ui-backup`。请保留此目录；运行中的服务停止不会删除 UI 备份。安装完成后自行启动 T3，在“用量 → 限制”查看卡片。

## 恢复

先正常退出 T3，再在同一个项目副本中运行：

```powershell
npm run ui:restore -- --allow-c-drive
```

非默认安装路径仍需传入相同 `--asar`。已经恢复的原版会幂等成功；目标路径、备份或补丁后哈希不匹配时拒绝覆盖，避免把新版 T3 回滚成旧版。T3 更新后不要强行恢复旧包；继续使用 HTTP 源，等待适配。

验证命令只读；apply/restore 不自动结束 T3、不自动重启、不改账号或 T3 settings。异常占用时会清理本次临时文件，解除占用后可重试。

## 源码与测试

`patches/t3code-v0.1.13-http-quota-cards.patch` 是面向上游源码的三个文件 diff；它与直接修改已编译资源是两种应用方式，不要同时叠加。这里只分发文本补丁，不分发原版或已修改的 T3 程序。

`npm run test:ui` 使用合成 ASAR 验证单文件修改、精确回滚、错误版本拒绝、备份失败、Windows 文件占用后重试、扩展路径及物理路径保护。真实 v0.1.13 安装包的兼容性已在本机单独验证；CI 不获取用户安装包或登录态。

精确重置时刻仍通过 T3 原生 tooltip 展示；可见卡片显示已知倒计时。未验证整个上游 monorepo 的类型检查或 lint。

基于 T3 Tools Inc. 的 MIT 源码，许可证见 [T3 Code MIT](../licenses/t3code-MIT.txt)。T3 商标、名称和图标不随 MIT 代码许可授予使用权；本项目仅作兼容性说明，不采用其图标作为项目品牌，也不分发 T3 程序。
