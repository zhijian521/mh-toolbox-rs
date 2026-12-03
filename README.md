# 梦幻养老助手

梦幻西游电脑版的本地工作台，用来管理角色养成、记录游戏收益、核算账号收支和接收游戏公告提醒。

[下载安装包](https://github.com/zhijian521/mh-toolbox-rs/releases) · [提醒助手使用说明](docs/FENGYAO.md) · [开发文档](docs/README.md)

## 安装与使用

支持 Windows 10 2004（内部版本 19041）及以上和 Windows 11 的 x64 版本。从 GitHub Releases 下载并运行 `*-setup.exe`。缺少 WebView2 时，安装器需要联网下载安装所需的运行时。

首次启动默认使用带底部 Dock 的透明玻璃界面，支持浅色、深色和壁纸。可在「设置 → 外观 → 界面」切换到经典账簿。两套界面共用同一份账本，应用会记住上次选择。

## 主要功能

- **总览**：查看近一周和近一个月的统计、收益趋势与养成进度，自定义常用入口。
- **角色与目标**：管理属性、技能、修炼、装备和召唤兽，支持离线截图识别、成长历史、复制角色长图到剪贴板，以及单角色和多角色目标。
- **收益与账号**：物品速记、角色上线计时、点卡成本与分账。梦幻币和人民币分别汇总，支持仓库、物品交易和藏宝阁手续费计算。
- **物价**：管理分类、记录价格，查看历史与近期走势。收益页设置的固定单价可联动物价记录。
- **游戏工具**：提醒助手识别独立聊天窗口的系统公告，可语音播报封妖、妖王、梦魇夜叉、衣冠古丘、二十八星宿和宝宝幼儿园。另有捉鬼助手、活动日历、闹钟、养成计算器和资源图鉴。

## 数据与备份

使用时无需注册账号，记账和截图识别均在本机完成。账本文件位于 `%APPDATA%\mh-tool-rs\mh-toolbox.db`。「设置 → 数据」提供 JSON 导入、导出和备份恢复。日常备份与替换前备份合计保留最近 5 份，卸载应用会保留账本。

从旧版 Electron 升级时，空账本首次启动可检测并导入旧数据。已有账本可在设置页手动预览并导入旧版资料。导入为整份替换，替换前自动备份，旧文件保留原样。

两种界面的设置页都支持在不同电脑之间同步账本，服务器地址由安装包预设。部署和邀请码管理见 [在线同步服务](sync-server/README.md)。

## 开发

项目基于 Rust、Tauri 2、Vue 3、TypeScript 和 SQLite。Windows 开发需要 Node.js 22、Rust、Visual Studio C++ Build Tools 和 Windows SDK。工具链版本与本机配置见 [协作约定](AGENTS.md)及 [打包说明](docs/RELEASE.md)。

```powershell
git clone https://github.com/zhijian521/mh-toolbox-rs.git
cd mh-toolbox-rs
npm ci
.\start.bat
```

`npm run dev` 可在浏览器预览界面。OCR、系统通知和本地账本操作需使用 Tauri 窗口。修改玻璃控件时可从 [Liquid Glass 指南](docs/LIQUID-GLASS.md)进入组件目录。

## 许可

项目采用 [PolyForm Noncommercial 1.0.0](LICENSE)，仅限非商业用途。字体与游戏资源的来源见 [字体说明](assets/fonts/README.md)和 [游戏资源规范](docs/GAME-ASSETS.md)。本项目为非官方工具，游戏资源与名称的版权归原权利人。
