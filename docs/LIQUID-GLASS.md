# Liquid Glass 界面

透明玻璃和经典账簿通过[启动入口](../src/entry.ts)按本机选择加载，共用业务逻辑和 SQLite 账本。玻璃界面默认开启，设置切换前会等待账本写入完成。

## 预览与组件

- `npm run dev` 后打开 `/#/overview` 查看页面，打开 `/#/components` 查看组件。桌面端连续快速点击 Dock 的「设置」五次也可进入组件目录。
- 组件目录展示控件尺寸、错误与禁用状态，以及表格、分页和弹层。新增可复用控件时在这里补一个可操作的示例。
- 调试经典账簿时可用 `npm run dev -- --mode legacy`，它只调整无本机偏好时的默认界面。调试 OCR 或账本使用 `start.bat`。

## 维护入口

- [导航](../src/navigation.ts)、[玻璃路由](../src/liquid-main.ts)和[应用外壳](../src/LiquidApp.vue)管理 Dock、页面入口和切换。浏览器性能面板可查看路由加载、首次挂载及账本读取等 User Timing 读数，冷启动和已缓存切换分别比较。
- [外观偏好](../src/composables/use-liquid-preferences.ts)维护浅色、深色与壁纸。控件统一从[玻璃组件入口](../src/components/liquid-glass/index.ts)引入，按[玻璃公共样式](../src/components/liquid-glass/style.css)和[工程规范](CONVENTIONS.md#24-样式)维护表面、文字、控件尺寸、浮层和分页。
- 账本视图复用 [LiquidLedgerFrame](../src/components/LiquidLedgerFrame.vue) 和[玻璃账本样式](../src/components/liquid-glass/ledger.css)。查询、校验、写入沿用原领域的 store，桌面调用走 `src/services/`。修改共享字段或保存逻辑时，同时核对两套界面。
- 表单和历史弹层可参考[物价编辑器](../src/views/prices/LiquidPriceEditor.vue)。弹窗通过 [GlassDialog](../src/components/liquid-glass/GlassDialog.vue) 管理响应式布局，编辑草稿沿用公用的离开确认，保存失败沿用原入口重试。
