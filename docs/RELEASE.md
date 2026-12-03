# Windows 打包与发布

## 打包

按 [AGENTS.md](../AGENTS.md) 配置 Windows 编译环境，运行 `npm ci` 与 `npm run desktop:build`。版本由项目清单和锁文件确定，打包前自动执行版本一致性检查。安装包输出到 `src-tauri/target/release/bundle/nsis/`。

[Windows 安装包工作流](../.github/workflows/package.yml)也可手动运行。选择待发布的分支或标签，工作流会上传安装包、`SHA256SUMS.txt` 和 `SOURCE.txt`，产物保留 14 天。维护者验收后将附件上传到 GitHub Releases。

官方工作流默认编入 `https://mh-sync.yuwb.dev`，也可通过仓库变量 `MH_SYNC_SERVER_URL` 指定 HTTPS 源地址。手动打官方包时，在根目录 `.env` 或环境变量指定同一地址。发包前先备份同步服务数据目录并更新服务端，再用隔离账本按 [在线同步验收流程](../sync-server/README.md#指定验证) 验收实际安装包和旧版覆盖安装。

## 运行条件

- Windows 10 2004（19041）及以上、Windows 11 x64。安装器检查 `dxcore.dll`、`d3d12.dll`、`dxgi.dll`，界面要求 WebView2 123 或更新版本，缺失时由安装器联网引导安装。
- [打包脚本](../scripts/bundle-windows.mjs)附带 DirectML、x64 VC++ 运行库、标准与快速 OCR 的资源，并检查缺文件、重名和错误架构。工具链及运行库变化后复核 PE 导入。捉鬼助手降级到 Windows OCR 时需要中文识别语言包。
- 当前包未签名，可能遇到 SmartScreen 或安全软件拦截。排查时记录原始提示和被拦截的文件。游戏窗口采集条件分别见 [提醒助手](FENGYAO.md)与 [捉鬼助手](GHOST-HUNT.md)。

## 发布流程

1. 新版本同步更新 `package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock`。使用 `npm run check:version` 核对。
2. 按 [验证分档](../AGENTS.md)对发布提交做全量检查，再用同一候选包在独立 Windows 环境验收安装、升级、系统通知、离线 OCR、导入导出和备份恢复。检查两套界面往返和重启记忆，并确认卸载保留账本。公开分发前核对随包壁纸的[署名与分发依据](../assets/textures/wallpaper-previews/ATTRIBUTION.txt)。
3. 新版本在通过验收的提交上创建相同版本的标签。发布附件附带校验值与源码提交。补发同版本安装包时保留原标签，从 `master` 选择验收通过的提交重打包，并更新 `SHA256SUMS.txt`、`SOURCE.txt`。

「设置 → 关于 → 检查更新」比较正式 Release 标签的三段版本号，发现新版本后可点击「下载」打开发布页。同版本补发需从发布页重新下载安装。

账本目录、旧版迁移和备份口径见 [架构](ARCHITECTURE.md)与 [项目 README](../README.md#数据与备份)。历史验收结果见 [改动记录](RECORD.md#历史资料)。
