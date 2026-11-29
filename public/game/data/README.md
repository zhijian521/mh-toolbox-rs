# public/game/data/ —— 游戏事实数据

**游戏更新时这批数据会变，代码不该跟着改**；表里写脚本名的由脚本生成、不手改。

| 文件                   | 内容                                     | 谁维护                      |
| ---------------------- | ---------------------------------------- | --------------------------- |
| `icons.json`           | 生活/剧情/特技清单                       | `slice.py`                  |
| `school-icons.json`    | 门派技能 147 张                          | `slice-school.py`           |
| `gear-icons.json`      | 装备 83 张                               | `import-slot-icons.py`      |
| `weapon-icons.json`    | 武器 231 张                              | `import-slot-icons.py`      |
| `lingshi-icons.json`   | 灵饰 20 张                               | `import-client-icons.py`    |
| `schools.json`         | 门派、技能、上限                         | 手改                        |
| `skills.json`          | 生活 21、剧情 11                         | 手改                        |
| `quick-items.json`     | 固定价与浮动价速记物品                   | 手改；id 不改               |
| `pet-skills.json`      | 技能 ID 与 353 张 PNG                    | `import-pet-skill-icons.py` |
| `pet-portraits.json`   | 头像编号与物种                           | `import-pet-portraits.mjs`  |
| `pet-panel.json`       | 属性、加点、标签                         | 手改                        |
| `character-rules.json` | 属性、修炼、OCR 标签                     | 手改（同改断言）            |
| `activities.json`      | 活动周期与时段                           | 手改                        |
| `gameplay.json`        | 物价品类、抓鬼容差                       | 手改                        |
| `fengyao.json`         | 普通封妖最低挑战等级与场景别名           | 手改（官网挖宝封妖核对）    |
| `level-costs.json`     | 养成代价、丹果、转门派、宝石与召唤兽场景 | 手改（官网工具箱抄录）      |

五份 `*-icons.json` 同一套路：`slice-*.py` 定名字与顺序并出图，`import-*-icons.py` 只覆写 `img` 与 `source`（第 120 批起用客户端 `item120` 大图），**先切后导**；`img` 只写文件名（目录见 `../icons/README.md`），`id` 稳定。不能并成一份：谁后跑谁覆盖对方分组且不报错，`slice-weapon.py` 曾把「截图没覆盖最底那格」当成「没有 160 造型」，名字表各砍一条（第 121 批）——切到的档要覆盖名字表每一档，**少一档不报错，后面的档整体前移一格**。

## 逐表：字段与踩坑

- **`gear-icons.json`**：`groups` 七部位拼音，每项 `{id, img, name, level, source}`；**序号 = 等级升序**（60→160），五部位各 11 件、腰带饰品各 14 件（60/70/80 各两款），只覆盖 60 级以上（2026-11-04 确认）。坑：83 张与官网防具五页（`dj005.html` 及 `dj005_2~5`）131 张逐格比对定死（头盔第 1~10 连续命中 60/70/…/150，60 水晶帽 / 160 浑天玄火盔另复核）；`source` 混用 `item120`（120×120 大图）与 `shot`（96×96 带米黄卡片底），现全 `item120`。
- **`weapon-icons.json`**：分组键用中文种类名、文件名用英文 key、装备用拼音，**故意的**；21 组 = **231 件** = 19 种武器加双巨斧拆成的乾、坤两件（`骠城双戚（乾）/（坤）`，各 17 档 0~160、各 11 张、末档 160 是「非天」；官网写作一件「隳城双戚」，以客户端为准）；`level` 与 `level_hi` 在 60/70/80/150/160 相等，90 级起几款官网写 `90-150` 照实写，同区间多款用 `b`/`c` 后缀；名称等级抄 `dj004_2~19.html`。坑：前 15 种**靠位置不靠红线**（对齐 340 行序列求偏移，再取 `level >= 60`），后五种（巨剑 灯笼 伞 双巨斧 棍）写死 `LATE_PAGES`，起始档三样互校（红圈、选中框加详情、两页 3 格像素差为 0）；第 121 批全换 `item120`（231 条、120×120 透明），早先百科截图带卡片底、格子底更暗（`240,212,176` vs `248,228,184`）。
- **`lingshi-icons.json`**：`jiezhi`/`ershi`/`shouzhuo`/`peishi` 各 5 级（60/80/100/120/140），共 **20 件不是 24**，面板到 140 结束（第二张末行第三格空），官网另列的 160 级四件（太虚渺云 焰云霞珠 浮雪幻音 碧海青天）**这个客户端里没有**，只能自己画。坑：2026-11-05（第 116 批）换透明底后 `item120` 19 条、`item50` 一条（`玄龙苍珀`，唯一本地缺 `item120` 的一件，`missing-images.csv` 记着 21129 个找不到的图资源）——**两套画稿，不是同一张的小大版**，`item50` 在 40px 能看但别再放大。
- **`school-icons.json`**：只有 `groups.skill` 一组七项门派技能，面板中间那列**师门法术不收**（`schools.json` 无对应字段）；不并进 `icons.json`：两份由两个脚本生成（4×3 网格 vs 竖排 7 行固定坐标）。坑：**这是面板上下顺序**，与 `schools.json` 按重要度排的 `skills` 不同（大唐「十方无敌」面板第 1 位、表里第 5 位），查图标**按名字**。
- **`icons.json`**：**资源清单**不是实体表，序号不自解释，`game-icons.test.ts` 与 `skills.json` / `character-rules.json` 名字表逐项比对，错位直接红；结构 `{"generated-by": "…", "groups": {"skill": [{"id", "name"}]}}`。
- **`schools.json`**：`id` 拼音小写 `[a-z0-9-]` 稳定、`name` 是显示名。坑：`cap` 180 是**表级**一个数不是每项一份，分开放要改 147 处；`skills` 按重要度排。
- **`skills.json`**：`life` 21、`story` 11，只是**有序名录**，按名字查、图标按**下标**拼文件名（`skill-01` = 生活表第 1 项）。坑：中间插一项后面整体错位（`game-icons.test.ts` 会红，但红在「名字对不上」而非「顺序错了」）。
- **`quick-items.json`**：`fixed` `{id: 1, name: 60武器, file: item-1.png}` / `variable` `{id: 99, name: 金币, file: item-99.png}`。分开有游戏依据：`fixed` 有牌价（宝石、五宝）、点一下按参考单价入账，`variable` 随行就市（兽决 内丹 图册）、每条现填单价；「金币」（id 99）记金额本身、不乘单价。坑：`id` 稳定，单价表按它存，改了等于清空所有人的单价；加物品用没出现过的号。储灵袋的速记编号为 41，图标从客户端 `item120/4029.tcp` 解包，资源 MD5 为 `1b605ea71bbf2b582651fa05d3bb41f5`。
- **`pet-skills.json`**：低级 68、高级 52、超级 48、特殊 185 张，含藏宝阁常规名录 264 个技能 ID 与神兽升星扩展 89 项，已接入召唤兽功能与游戏资源图鉴；`categories` 四类各有 `id`、`name`、`iconDir`（`../icons/pet-basic/` 等四个），`icons` 每项 `id`、`name`、`displayName`、`categoryId`、`subgroup`、`scope`、`img` 与 SHA-256，图鉴用 `displayName` 区分物理 / 法术与强化版（同名按 ID 区分），`subgroup` 展示技能来源。坑：`missing` 留触类旁通（56150）与强化版（56196，官网 404、`img: null`）。
- **`pet-panel.json`** 记属性、加点、标签与别名；**`pet-portraits.json`** 记头像编号、物种、来源与缺项。图片见 `../icons/README.md`。
- **`character-rules.json`** 的 `gear.suitActiveCount` 是套装激活件数；`pets.cardAttributes` 按卡片展示顺序列出属性，`pets.growthLabel` 是独立成长字段的名称。修改这些字段同步更新规则契约断言。

## 约定与来源

养成计算表取自 [电脑版官网工具箱](https://xyq.163.com/tools/)，快照日期见 JSON 的
`capturedAt`。人物、师门、辅助、修炼、召唤兽升级取工具箱接口；乾元丹、潜能果、转门派等级表、
宝石与练级场景取同页脚本。辅助技能按代价曲线去重，技能上限不得超过所挂曲线长度。
剧情技能、育兽术没有对应代价表，不套用普通技能或宠修；月华露与宠修任务轮次为官网估算口径。
综合预算只组合这些表，不增加另一份公式，也不修改角色资料。

只写数据不写路径前缀（图片只写文件名、目录由常量拼，同 `maps.json` 的 `img`；一份清单配一个图标目录）；`id` 稳定唯一、显示名可改；不写界面文案（`tag`/`note` 属夹具或 UI 常量）；没量过的数值不写。新表用复数名（`items.json`），**不要做成一个大 `game.json`**。

`pet-skills.json` 取自 2026-11-07 的[藏宝阁技能配置](https://cbg-xyq.res.netease.com/js/game_auto_config.js)快照与 `C:/games/MHXY` 客户端：167 张用客户端 PNG、186 张由官网具名 GIF 无损转 PNG，逐项记 `provenance` 与 SHA-256；同批修正低级 / 高级反击与冥思对调（反击 302、冥思 310 蓝，高级反击 402、高级冥思 410 红），脚本固定这四张已核对图、旧素材被拒，重导用 `python tools/game-icons/import-pet-skill-icons.py --src <素材包目录>`（分类从 `C:/games/MHXY-icons/召唤兽技能专用包/manifest.json` 读，不猜前缀）。

PNG 允许同格式无损重编码，文件名、尺寸与解码 RGBA 保持一致；`sha256` 对应当前发布文件，
四张纠错图的 `sourceSha256` 固定原始来源摘要，其他来源沿用 `resourceMd5` / `provenance`。
导入命令添加 `--sharp <sharp模块目录>` 可同步压缩，独立重编码入口见 `docs/GAME-ASSETS.md`。

基础表由 `services/game-data.ts` 在业务路由开放前统一加载，外壳可先显示，之后同步读缓存；组件不直接 `fetch`。首次失败仍显示应用，角色页提供重试入口并暂停修改；重试成功补全内存模板，不自动写盘。已有有效缓存时失败保留旧值。召唤兽资源另由 `pet-assets.ts` 按需加载。规则见 `docs/GAME-ASSETS.md` §6。

## 活动日历核对（2026-11-16）

范围为电脑版时间服的固定周期活动。activities.json 已同步下表的官方差异并补入天罡星、皇宫飞贼；原表 24 项中有 23 项在[官网游戏资料](https://xyq.163.com/introduce/)找到对应页面，这不代表所有开启条件均已确认。下表保留原值与来源，作为维护依据。

| 活动         | 现表                          | 官网当前展示与来源                                                                                                                                      |
| ------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 地煞星       | 每天 12:00、18:00 两场        | [周一至周六 9:30–23:30，每两小时出现一次，存在一小时](https://xyq.163.com/introduce/2012/3/16/5032_266725.html)；最后一场跨日，现解析器不支持跨日时段。 |
| 帮派迷宫     | 周一、三、六 20:00–21:00      | [周一、周三，以及非帮战周的周五、周日 20:00–22:00](https://xyq.163.com/introduce/sys/bp005.html)；需要本帮申请开启，不能简单改成每周四天必有。          |
| 天下美食     | 周一至周四 19:30–21:10        | [周一、周三 19:00–21:10](https://xyq.163.com/introduce/cg022.html)；19:30 是首轮饕餮时间。                                                              |
| 乾坤盘对抗赛 | 周三 19:30–20:00              | [周三 20:00–21:05 正式比赛，19:30–20:00 入场](https://xyq.163.com/introduce/cg020.html)；现表将入场阶段当作比赛。                                       |
| 卡牌风云赛   | 周三 20:00–21:10              | [周二 20:00–21:10，19:30–20:00 入场](https://xyq.163.com/introduce/cg008.html)。                                                                        |
| 英雄大会     | 第四周周日 13:00–18:00        | [第四周周日 14:00–16:30、16:45–18:55](https://xyq.163.com/introduce/zm004.html)；报名截止 13:30，分阶段展示更准确。                                     |
| 小龟快跑     | 每天 12:00–12:30、22:00–22:30 | [12:00、22:00 开始，各十场，以最后一场第一只小龟到达后结算](https://xyq.163.com/introduce/cg001.html)；官网没有固定半小时结束的规则。                   |
| 星辰碎片     | 每小时第 10 分                | 暂未找到独立活动的官方时间依据；保留为待核对，不能去掉玩家来源标记。                                                                                    |

已补入的原漏项：

- [天罡星](https://xyq.163.com/introduce/2014/7/30/5032_452705.html)：周一至周六 10:30–22:30，每两小时出现一次，存在一小时。
- [皇宫飞贼](https://xyq.163.com/introduce/2012/6/11/5032_331239.html)：周一至周五 12:00–14:00。

其余已查页面：[二十八星宿](https://xyq.163.com/introduce/cg003.html)、[衣冠古丘](https://xyq.163.com/2015/4/7/4999_509735.html)、[师门守卫](https://xyq.163.com/introduce/tf002.html)、[幻境寻宝](https://xyq.163.com/introduce/cg007.html)、[钓鱼大赛](https://xyq.163.com/introduce/cg014.html)、[慈心渡鬼](https://xyq.163.com/introduce/2013/1/10/5033_348617.html)、[降妖伏魔](https://xyq.163.com/introduce/cg005.html)、[寻梦追忆](https://xyq.163.com/introduce/2012/6/4/5033_330599.html)、[帮派竞赛](https://xyq.163.com/introduce/sys/2013/7/15/5025_381987.html)、[决战华山](https://xyq.163.com/introduce/2013/1/10/5033_356775.html)、[门派闯关](https://xyq.163.com/introduce/zm001.html)、[科举大赛](https://xyq.163.com/introduce/zm002.html)、[彩虹争霸赛](https://xyq.163.com/introduce/zm007.html)、[长安保卫战](https://xyq.163.com/introduce/zm005.html)。

日历将入场、报名写在备注中，提醒使用正式开场；随机触发和玩家来源仍保留标记。小龟快跑只记开场，不推测半小时结束。跨日时段显式标 nextDay；帮战、寻梦追忆与非帮战周活动按同一周末的周日确定月份与第几次，monthWeek 的 anchorWeekday 为 0，周五和周六不再独立计次。迷宫还需本帮申请开启，固定日期只代表可能开启的时段。

活动提醒按活动 ID 与开场时刻关联，共用日历规则，月度活动也持续循环；旧手动闹钟不按同名自动迁移。节日、限时活动和赛季赛事不在现表范围，不能将固定周期表描述为完整活动目录。
