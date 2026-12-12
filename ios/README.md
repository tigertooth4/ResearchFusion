# ResearchFusion iOS

ResearchFusion 的原生 iPhone／iPad 客户端，当前版本 **v0.6.23**。界面使用 SwiftUI，项目文件本地优先保存；搜索、WebDAV、Zotero、SoMark 转换与 AI Agent 复用桌面端 Rust 实现，论文阅读复用桌面端 TypeScript／KaTeX 管线。

## 当前版本：v0.6.23（2026-12-12）

### 修复「HTTP 400 Invalid itemType '-note'」+ 抓取中断不再从头再来

针对大库抓取「报错 400、而且每次重试都要花很久」两个问题：

- **修复 400 错误**：顶层条目查询原来拼 `itemType=-attachment || -note`，Zotero 服务器不接受 `||` 连接的多个否定类型（实测报 `Invalid itemType '-note'`）；改为只带 `-attachment`，笔记等带子条目的条目（带 `parentItem`）改由客户端自动剔除，列表结果与之前完全一致
- **两段式缓存落盘**：全量抓取改为「附件路拉完先落一份半成品缓存 → 顶层路成功再补全」。以前顶层路中途失败（如分页时的 502）缓存完全不落盘，重试要把数千条附件全部重下；现在重试只补顶层路，附件表直接复用半成品缓存（配合 `?since=` 增量），耗时从几分钟降到几秒内
- **自动续传**：App 检测到半成品缓存时自动走「附件增量 + 顶层全量补齐」，无需手动清缓存
- 旧缓存完全兼容（缺 `complete` 字段视为完整缓存，继续走增量同步）
- 测试基线：共享核心 256 项（新增：顶层查询单否定 + 笔记子条目剔除、顶层失败落半成品缓存、半成品缓存恢复补全）

## 当前版本：v0.6.22（2026-12-12）

### 大库抓取提速：分页并行 + 增量同步

针对数千条目的大库（如 3100+ 附件），在线库列表的两次耗时大头分别攻克：

- **分页并行化**：全量拉取时首页拿到 `Total-Results` 后，剩余页按 Zotero 官方建议的并发上限 **4 路并行**拉取——60+ 页串行 → 约 1/4 时间；服务器不给该头（精简代理等）自动退回串行
- **`?since=` 增量同步**：库有变化时不再全量重拉，只拉「上次缓存版本之后修改过的条目」+ `/deleted` 删除清单，本地按 key 合并（修改覆盖、删除剔除、类型迁移兼容）；**库没变时只需 3 个小请求即可确认**，秒开；增量失败（如缓存超 30 天，`/deleted` 已不保留）自动回退全量，不会卡住
- **传输瘦身**：两路列表请求加 `include=data`，裁掉 meta/links 等未使用字段，大库传输量大约减半
- 连接日志同步升级：并行/串行、增量命中、合并条数、回退事件都会写入日志，排障信息更全
- 测试基线：共享核心 253 项（新增：并行分页按页序合并、增量合并含删除、增量失败回退全量、无变化三次小请求确认）

## 当前版本：v0.6.21（2026-12-12）

### Zotero 连接诊断日志 + 5xx 自动重试

- **连接日志**：在线库（及 @引用查询）的每次请求都记录到本地日志（Application Support/`zotero-api.log`）——请求 URL、状态码、耗时、重试事件、库版本号、缓存命中/回写，逐行带时间戳；日志不含 API Key，超 512 KB 自动截断保留尾部
- **一键复制**：在线库读取失败时，错误页新增「复制连接日志」按钮——把错误摘要和日志最近部分复制到剪贴板，直接发回即可排障
- **5xx 自动重试**：502/503 等 zotero.org 服务端临时故障（如大库分页中途的 502 Bad Gateway）现在会像 429 一样按 `Retry-After` 退避自动重试（最多 2 次），多数临时故障不再打断读取
- **错误文案**：5xx 错误不再倾倒原始 HTML，提取标题并提示「zotero.org 服务端问题，请稍后下拉刷新重试」
- 共享 Rust 核心改动（桌面不出包、版本号仍 v0.11.91；桌面 Web 通道同步受益）；新增 3 个单测（502 重试、HTML 清洗、日志记录）

## 当前版本：v0.6.20（2026-12-12）

### 「从 Zotero 导入 → 在线库」秒开缓存 + 限流与错误引导

- **条件请求缓存**：首次读取在线库后，把两路原始响应（附件表 + 条目表）和库版本号缓存到本地；再打开时自动带 `If-Modified-Since-Version` 头，Zotero 库没变（304）就直接用缓存构建列表——大库不再每次全量重拉。缓存损坏或读取失败自动回退全量拉取，不影响正确性
- **限流处理**：遇到 429（请求过于频繁）按 Zotero 返回的 `Retry-After` 秒数退避重试（最多 2 次），仍被限流时提示稍后再试
- **错误引导**：API Key 失效或无权限（403）时，错误页给出具体指引（zotero.org → Settings → Feeds/API 创建只读 Key，User ID 留空自动解析）；未填 Key 的提示同样带指引
- 共享 Rust 核心改动（桌面不出包、版本号仍 v0.11.90；桌面 Web 通道的 429/403 提示同步受益）；新增 4 个单测（304 缓存命中、库变更回写缓存、403 提示、429 重试），iOS core 248 全绿

## 当前版本：v0.6.19（2026-12-12）

### 「从 Zotero 导入 → 在线库」列表补齐期刊名与 DOI

- **背景**：Zotero Web API 返回的条目数据里本来就有期刊名（`publicationTitle`）和 DOI，此前共享核心解析时直接丢弃，列表只能看到标题、作者、年份
- **改进**：在线库列表每条文献的副标题拆成两行——作者一行，出处（期刊/会议/书名）· 年份一行；搜索框可按期刊名和 DOI 过滤（提示语同步更新为「标题、作者、期刊、DOI 或 key」）
- 出处字段按条目类型自动回退：期刊论文取 `publicationTitle`，会议论文取 `proceedingsTitle`，书章取 `bookTitle`
- 共享 Rust 核心 `ZoteroItem` 结构体同步加字段（桌面本地库路径留空，桌面界面不展示；桌面版本号不动，仍 v0.11.90）；新增 1 个单测（出处字段回退规则）并扩充列表测试断言

## 当前版本：v0.6.18（2026-12-11）

### 「从 Zotero 导入 → WebDAV 备份」列表直接显示论文标题

- **背景**：WebDAV 备份里只有按附件密钥命名的 zip（如 `ABCD1234.zip`），标题等元数据只在 Zotero 数据库里——此前列表只能显示密钥+大小+日期，看起来像「一个个文件夹」
- **改进**：列表时对每个 zip 发一个 HTTP Range 小请求（只读文件末尾 16 KB），从 zip 中央目录取出里面 PDF 的文件名——Zotero 默认命名即「作者 - 年份 - 标题」，列表主标题直接显示它，副标题变为「密钥 · 大小 · 日期」；搜索框也能按标题过滤
- 探测最多覆盖最近 400 条、6 路并发，不下载整个附件；服务器不支持范围读取或解析失败的条目自动回退显示密钥，不影响导入
- 共享 Rust 核心（桌面 v0.11.90 同步此改动，桌面界面未开放入口）；新增 2 个单测（尾部窗口解析、端到端 Range 丰富化），iOS core 243 全绿

## 当前版本：v0.6.17（2026-12-11）

### 项目页整页超出屏幕左右边界修复 + notes 目录图标修正

- 修复：设置了自定义封面照片的项目，封面、`更换封面` 按钮、图标标题行乃至整个文件列表全部超出屏幕左右边界。根因：`Image.resizable().scaledToFill()` 会按自身宽高比回报一个比提案更宽的尺寸，v0.6.14 把封面移出 List 后，普通 VStack 尊重子视图选择的宽度，整页被撑宽。修复：封面高度框架外再套一层 `frame(minWidth: 0, maxWidth: .infinity)`——内容比提案宽时该框架取提案宽度，把封面布局宽度钉回屏幕内（画面裁剪行为不变）
- 修正：`notes` 一级目录的 SF Symbol 由 `notebook`（符号不存在，实测零宽导致该行文字左移一个图标位）改为 `note.text`
- 验证：两个 Swift 文件 Tree-sitter 解析 0 错误；本轮未动 Rust

## 当前版本：v0.6.16（2026-12-11）

### 项目一级子目录语义图标

- 项目文件列表中，一级子目录按名称用固定 SF Symbol，与桌面 v0.11.88 的 Lucide 映射一一对应：`literature` → book、`notes` → notebook、`ai-chats` → message、`ideas` → lightbulb、`computation` → sum、`writing` → pencil.line
- 仅顶层目录（relativePath 不含「/」）且名称匹配时启用；二级及更深目录、未知一级目录回退文件夹图标
- 验证：LibraryModels.swift Tree-sitter 解析 0 错误；本轮未动 Rust

## 当前版本：v0.6.15（2026-12-11）

### 设置页版本号改读 Bundle

- 设置 → 关于 里的「版本」此前硬编码为「ResearchFusion iOS 0.4.1」，从 v0.4.1 起一直没更新过；改为读取 `CFBundleShortVersionString`（随 pbxproj 的 MARKETING_VERSION 自动更新），今后升版本号设置页自动跟随
- 验证：LibrarySheets.swift Tree-sitter 解析 0 错误；本轮仅此行改动，未动 Rust

## 当前版本：v0.6.14（2026-12-11）

### Zotero WebDAV 备份直导 + 封面头部移出列表（按钮裁剪与图标缺失根治）

- **新增「WebDAV 备份」来源**：「从 Zotero 导入」面板顶部加来源分段（在线库 / WebDAV 备份）。备份来源列出 WebDAV `zotero/` 目录下全部附件 zip（key、大小、修改时间，新→旧；兼容 `zotero/<key>.zip` 与 `zotero/<uid>/<key>.zip` 两种布局），点一条即下载、解出 PDF 入库——标题/作者/年份按 Zotero 默认文件名「作者 - 年份 - 标题」解析，不依赖 Zotero Web API 与 API Key。条目没同步到 zotero.org 时也能导入。共享 Rust 实现随桌面 v0.11.87 发布
- **封面「更换封面」按钮与标题图标根治**：上一版在列表行内的修复实测无效（按钮仍被裁、标题旁图标不显示）。本轮把封面＋图标＋标题整个头部**移出 List**——列表行的尺寸提案链（ZStack＋GeometryReader＋行圆角蒙版）会把行内右下角按钮的锚点推出卡片右边界并吞掉图标按钮；普通 VStack 里提案宽度恒受屏幕约束，按钮叠加在封面自身边界内，图标按钮恢复正常布局。头部改为固定在文件列表上方，不随列表滚动
- **验证**：桌面 cargo test 全绿（新增 WebDAV 备份 3 单测）；iOS core cargo test 全绿；改动 Swift 文件 Tree-sitter 逐进程解析 0 错误；静态断言全过

## 当前版本：v0.6.13（2026-12-11）

### 修复 Zotero 导入 400 Invalid user ID + 封面「更换封面」按钮文字被裁剪

- **Zotero 导入**（用户截图：`users/tigertooth4@gmail.com/items → 400 Invalid user ID`）：设置里的 User ID 填成邮箱被原样拼进 API 路径。修复在桌面 `zotweb.rs`（iOS 核心构建时共享同一文件）：`resolve_user_id` 只接受纯数字配置，留空或误填邮箱/用户名一律改用 API Key 调 `/keys/{key}` 自动解析数字 userID；桌面 v0.11.86 同修复并新增单测。设置页提示语同步改为「User ID（数字，留空则自动解析）」并说明误填会自动回退
- **封面按钮**：项目页封面右下角「更换封面」胶囊文字只露一半——ZStack 中 resizable 图片按理想宽度布局，insetGrouped 列表行的圆角蒙版裁掉超出部分。改为封面 `.frame(maxWidth: .infinity)` 钉死父容器宽度，按钮以 `.overlay(alignment: .bottomTrailing)` 叠加在封面自身边界内，任何行宽/裁剪下都完整显示
- **验证**：ProjectDetailView.swift／LibrarySheets.swift Tree-sitter 解析 0 错误；桌面 cargo test 全绿（含新单测 non_numeric_user_id_falls_back_to_key_resolution）；静态断言全过

## 当前版本：v0.6.12（2026-12-11）

### 项目页同步按钮标明「仅同步本项目」

- **需求**：进入项目后的「同步」按钮需要说明它只同步当前项目，与主页的「同步全部」区分开
- **改动**：ProjectDetailView 底部工具栏「同步」按钮文字改为「同步本项目」；菜单顶部加一行说明「仅同步当前项目；同步全部项目请回到主页使用『同步』按钮」（Section header，不可点），三种同步方向与预览确认链路不变；无障碍标签同步改为「同步当前项目」
- **验证**：ProjectDetailView.swift Tree-sitter 解析 0 错误；静态断言全过（按钮文案、范围说明、三方向链路不变、主页「同步全部」不受影响）。桌面版仍 v0.11.85 未动

## 当前版本：v0.6.11（2026-12-11）

### 速记抽屉移除「AI 对话」选项卡

- **需求**：速记里的「AI 对话」选项卡与独立的「问 AI」按钮重复，不需要了
- **改动**：`QuickNoteSheet` 的分段选择器只留 文字／语音／扫描 三项；删除 `onOpenChat` 回调与 `.chat` 分支，主页（HomeView）与项目页（ProjectDetailView）两处调用点同步精简；项目页随之清掉不再被赋值的 `activeChat`／`pendingChat` 状态与对应导航目的地。独立的「问 AI」入口（主页底部工具条 → AskAISheet → AgentChatView）不受影响
- **验证**：QuickTools.swift／HomeView.swift／ProjectDetailView.swift Tree-sitter 解析 0 错误；静态断言全过（无 .chat 残留、无 onOpenChat 残留、问 AI 入口完好）。桌面版仍 v0.11.85 未动

## 当前版本：v0.6.10（2026-12-11）

### 主页底部「同步」按钮可选三种同步方向

- **需求**：v0.6.6 把底部「同步」做成一键双向合并，用户要求恢复三种方向选择
- **改动**：主页底部工具条「同步」（倒数第二）从按钮改为菜单：双向合并（同步全部，立即执行）、以本地为准（同步全部，先弹确认对话框）、以远程为准（同步全部，先弹确认对话框）——与右上角省略号菜单同一条 `runLibrarySync` 链路、同样的镜像确认与 50% 删除阻断
- **「更多」菜单去重**：同步方向归入「同步」按钮后，「更多」（倒数第一）保留重建全部搜索索引与逐个项目同步
- **验证**：HomeView.swift Tree-sitter 解析 0 错误；静态断言全过（三方向入口、确认对话框链路、菜单去重）。桌面版仍 v0.11.85 未动

## 当前版本：v0.6.9（2026-12-11）

### 修复语音提问的可选解包编译错误

- **症状**：Xcode 编译 VoiceInputController.swift 报两处 `Value of optional type 'SFSpeechRecognizer?' must be unwrapped`（isAvailable 访问与 beginCapture 传参）
- **根因**：`SFSpeechRecognizer()` 无参初始化器同样可失败，`SFSpeechRecognizer(locale:) ?? SFSpeechRecognizer()` 整体仍是可选；v0.6.6 的属性声明处未在使用点解包
- **修复**：`guard let recognizer, recognizer.isAvailable` 一次完成解包与可用性检查，后续 beginCapture 传入非可选值；功能行为不变
- **验证**：VoiceInputController.swift Tree-sitter 解析 0 错误；静态断言全过。桌面版仍 v0.11.85 未动

## 当前版本：v0.6.8（2026-12-11）

### 修复 Xcode 26 编译错误（WebKit API 改名）

- **症状**：Xcode 26 SDK 编译 ChatMarkdownView.swift 报错 `'addScriptMessageHandler(_:contentWorld:name:)' has been renamed to 'add(_:contentWorld:name:)'`；新名字 `add(_:contentWorld:name:)` 仅 iOS 26+ 可用，与本工程部署目标 iOS 17 冲突
- **修复**：聊天气泡的高度回报通道改用 iOS 8 就有的简单版 `add(_:name:)`（默认 `.page` 内容域，行为与原来完全等价），配对的 `removeScriptMessageHandler(forName:)` 同样退回简单版；新旧 Xcode 均可编译。MarkdownReaderView 的 WithReply 三通道（rfImage/rfCite/rfPDF）在当前 SDK 下无诊断，保持不动
- **验证**：ChatMarkdownView.swift Tree-sitter 解析 0 错误；静态断言全过。功能与 v0.6.7 完全相同（扫描中文化＋照片备份开关），桌面版仍 v0.11.85 未动

## 当前版本：v0.6.7（2026-12-10）

### 扫描界面中文化与照片备份开关

- **扫描拍照界面按钮中文化**：新增 `Resources/zh-Hans.lproj`（folder reference 入 bundle，含 InfoPlist.strings）并开启 `CFBundleAllowMixedLocalizations`，VisionKit 文档扫描界面的「取消／完成／重拍」等系统按钮跟随 App 的简体中文声明显示中文；扫描功能本身零改动
- **扫描照片备份到系统相册（可选）**：速记 → 扫描拍摄的照片在进入 OCR 管线之前，先经 PhotoKit 备份一份到系统相册；从相册多选导入的图片已有原件，不会重复备份。备份失败或被拒均不阻塞扫描流程，只用气泡提示
- **设置项**：设置新增「速记与扫描」分区，「扫描照片备份到系统相册」开关默认开启，可一键关闭；首次备份时系统询问相册（仅添加）权限，文案为「把扫描拍摄的照片备份到系统相册」
- **验证**：两个改动 Swift 文件（QuickTools.swift、LibrarySheets.swift）Tree-sitter 解析 0 错误；20 项静态断言全过（版本号 ×2、本地化与相册权限键 ×2、lproj 四处登记、备份调用先于 OCR 管线、addOnly 权限链、开关同键）。本轮未改 Rust 与 Reader TypeScript，未重复运行对应测试；Xcode／真机最终编译、扫描界面中文按钮与相册权限弹窗确认仍需在 Mac 完成

## 当前版本：v0.6.6（2026-12-10）

### AI 气泡 LaTeX、语音提问与底部同步／更多按钮

- **问答气泡渲染 LaTeX**：AI 对话中用户与 AI 的气泡都改用离线 chat 页面渲染，与论文阅读器共用同一条 markdownRender／KaTeX 管线（同一构建脚本产出 chat.bundle），`$...$`、`$$...$$`、`\(...\)`、`\[...\]` 与围栏环境（定理／定义等）都能正确成稿，长公式在气泡内横向滚动，深浅色与用户气泡的强调底色均适配；气泡高度由页面实测回报，替代原先不支持公式的 AttributedString(markdown:)
- **语音提问**：AI 对话输入栏和快捷抽屉「问 AI」都新增麦克风按钮，点按开始说话、实时转写进输入框（部分结果边录边出），再点一次结束后可修改或直接发送。采用 Speech 框架＋AVAudioEngine，优先中文识别；首次使用分别申请语音识别与麦克风权限，拒绝、不可用或识别失败均有明确提示
- **主页底部工具条加「同步／更多」**：在搜索、问 AI、速记之后，倒数第二为「同步」（一键双向合并全部项目，同步中禁用），倒数第一为「更多」（三个省略号，含以本地为准、以远程为准、重建全部搜索索引、逐个项目同步），与右上角菜单同一条同步链路
- **验证**：chat 入口 TypeScript 经 esbuild 严格打包通过且离线自检（不得引用任何网络资源）；本轮修改与新增的 4 个 Swift 文件原始源码 Tree-sitter 解析 0 错误，全部 20 个 Swift 文件在兼容既有 Swift 6 写法后解析 0 错误。版本号、权限声明、底部按钮顺序均通过静态断言。本轮未改 Rust，未重复运行 Rust 测试；Xcode／真机最终编译与语音权限弹窗确认仍需在 Mac 完成

## 当前版本：v0.6.5（2026-12-10）

### PDF 背面方向与底部模式胶囊

- **PDF 原稿不再上下颠倒**：页面模式翻到 PDF 背面时，原生 PDFKit 绘制位图前先把 UIGraphics 的左上角坐标转换为 PDF 使用的左下角坐标（Y 轴翻转），返回给 WKWebView 的同页原稿方向与原 PDF 一致
- **右侧胶囊随主模式联动**：「阅读」时仍是「页面／连续」；「编辑」时改为「渲染／代码」，不再错误显示页面／连续。「代码」保留原源码编辑器；「渲染」立即用当前草稿（包括未保存改动）显示连续渲染面，切回阅读时仍按原逻辑保存
- **验证**：两处修改的 Swift 文件原始源码 Tree-sitter 解析 0 错误；全部 18 个 Swift 文件在兼容 Tree-sitter 尚未识别的既有 Swift 6 写法后解析 0 错误。PDF 变换顺序、底部胶囊条件、渲染/代码分支与版本号均通过静态断言。本轮未改 Rust 和 Reader TypeScript，未重复运行对应测试；Xcode／真机最终编译与方向确认仍需在 Mac 完成

## 当前版本：v0.6.4（2026-12-10）

### 首页同步、项目文件管理与桌面式 Markdown 阅读

- **最近只保留 5 个文件**：存储、旧记录读取和首页显示统一截到 5 条；移除额外混入的最近项目行，点击任一文件仍直达原位置
- **最爱与图标跨端同步**：桌面和 iOS 共同读写项目根 `.project-icon.json` 的 `icon` 与可选 `favorite`，随 WebDAV 同步。旧格式没有 `favorite` 时保留本机状态；换图标和切最爱均为合并写入，互不覆盖
- **项目图标全入口一致**：Reader 构建强制复制桌面 Tabler 目录、字体和 MIT 许可证，修复资源漏包导致的首字母「H」。首页、封面下项目名、顶部导航、搜索结果、同步列表、对话与项目选择器共用图标视图；无自定义图标时回退项目类型符号
- **嵌套内容长按删除**：六个项目根目录仍受保护，其内任意层级子目录和文件都有长按菜单；文件可打开／分享／删除，目录可分享／删除。删除前明确显示相对路径，目录删除会提示其中全部内容一并移除
- **阅读／编辑、页面／连续双分段控件**：Markdown 默认页面模式；底部原生控件可切换阅读与编辑、页面与连续。离开编辑时沿用共享核心保存和 refs 写回；连续模式隐藏页码跳转，页面模式保留逐页卡片
- **围栏、标签与翻面原稿**：补齐桌面实际生效的学术块族色背景、`#thm:…` 等标签气泡、@引文气泡和折叠箭头。每页右上角可翻至 PDF 背面，再点翻回；PDFKit 原生按需渲染同页，经 `rfPDF` 异步桥返回图片，支持缓存、失败提示和减少动态效果，短 Markdown 页不会裁切长 PDF
- **搜索卡死修复**：medium sheet 内不再使用会与导航栏焦点联动的 `.searchable`，改为普通搜索输入框；保留 280ms 防抖、立即搜索、清空、取消任务、进度与错误提示，结果点击仍在抽屉关闭后打开
- **验证**：Reader TypeScript 严格检查通过；18 个 Swift 文件语法解析全部通过。390px Chromium 实测 2 页、4 个 KaTeX 公式、2 个学术块标签、0 脚本错误和 0 横向溢出；页面／连续、PDF 第 1／2 页按需翻面、翻回、深色、引文、交叉引用、目录及减少动态效果通过。另验证 PDF 请求途中重渲染可正确挂回新卡片。Rust 核心本轮未改，未重复运行其测试；Xcode／真机最终编译与交互仍需在 Mac 完成

## 当前版本：v0.6.3（2026-12-10）

### 同步桌面 v0.11.68～v0.11.81 的非 UI 更新

- **共享阅读管线整体更新**：重建离线 Reader bundle，接收桌面最新 mdast 归一化、`[@ref-1]` 转义修复、带编号公式闭栅栏拆分、启发式环境提升、块引用与裸 `#cor` 标签、公式引用回填和 `#eg` 口径；修复桌面 v0.11.81 移除 `PaperDoc.fmHtml` 后的构建不兼容，Frontmatter 继续使用 iOS 原有静态属性区，不搬入桌面 React 属性编辑 UI
- **定理块标签回填与迁移**：共享核心补齐桌面新增 `regex` 依赖；PDF→Markdown 转换完成后自动按原文编号／顺序号补标签，旧 `auto-N` 可安全迁移；项目页「更多 → 补全定理块标签（全库）」可处理旧稿，旧 `#exa` 及同稿引用迁移为 `#eg`，重复执行幂等
- **笔记引用数据同步**：Markdown 保存改走共享核心，`notes/` 下的 `[@thm:main]`、`[@slug#thm:main]`、裸 `[@cor]` 等与桌面同口径写入 Frontmatter `refs:`；不再把 `@thm` 误当文献 slug，实际落盘文本会回显到编辑器
- **明确不移植的纯 UI 项**：桌面侧栏／面包屑调整、Recent 排列、阅读四态胶囊、逐页 PDF 翻面、Notion 属性编辑器和代码排版设置不进入 iOS；既有 SwiftUI 导航、静态属性区、目录、图片与引文桥保持不变
- **验证**：iOS Rust 核心 238 项中 **237 通过、0 失败、1 忽略**；阅读器 TypeScript 严格检查通过；4 个修改过的 Swift 文件语法解析通过。390px 移动宽度 Chromium 实测 2 页、2 个 KaTeX 公式、0 错误，Frontmatter、块引用浮卡、@引文桥、图片桥、目录与深色重渲染均通过；Xcode／真机最终编译仍需在 Mac 完成

## 当前版本：v0.6.2（2026-12-09）

### Markdown 渲染归一化层（与桌面 v0.11.67 同源）

- 阅读器 bundle 重打包：渲染链路最前端插入 mdast 归一化层（remark 成树 → 规则改写 → stringify），\(...\)/\[...\] Pandoc 定界符、$$ 同行开闭/尾随文字、吞稿怪物公式（`\end{aligned} $$` 类）、红 span 残尾与落单闭栅栏单线稿全部节点级修复
- 9 个真实夹具新旧链 katex 块数对齐、错误数不增、归一化幂等（验收脚本 app/scripts/mdast-repro.mjs）

## 当前版本：v0.6.1（2026-12-08）

### @ 引文点击修复、项目选择弹层重做、列表图标加大

- **修复点 @slug 无反应**：Coordinator 同时遵循 `WKScriptMessageHandlerWithReply` 与 `WKScriptMessageHandler` 时 WebKit 把全部消息优先路由到带 replyHandler 的回调，`rfCite` 落入 rfImage 的校验被静默丢弃——现在在该回调内显式分流 rfCite
- **项目选择弹层**：速记/问 AI/搜索抽屉的「所属项目」由 Menu（iPhone 上呈 action sheet，行标签被压平、Tabler 图标再次乱码）改为按钮 + 自绘 sheet 列表，图标/名称/对勾渲染可靠
- **列表图标加大**：首页最近/全部项目、同步列表、项目页标题的图标增大至与文字视觉同尺寸
- 顺带修复（共享核心）：LLM 短标题输出用【】包裹 + 首行截取 + 提示词回声过滤，不再混入指令残句（桌面 v0.11.66 同一修复）

## 当前版本：v0.6.0（2026-12-08）

### @ 引文点击跳转、扫描多选与日期-短标题命名、AI 对话自动存档

- **@ 引文点击**：阅读模式点正文里的 `@slug`——本地已有 `literature/<slug>/` 直接打开对应 Markdown；没有则自动按引用名查 Zotero（Web API，与桌面悬停查询同口径）并拉取 PDF→Markdown 后打开；未命中/失败给气泡提示（新 FFI：`rf_zotero_lookup_json`；阅读器经 `rfCite` 消息通道回传点击）
- **扫描多选**：速记扫描的「从相册选择手写图片」一次最多可选 20 张，合成同一份扫描笔记
- **日期-短标题命名**：手写速记 OCR/校对/结构化完成后，目录自动按「YY-MM-DD-短标题」改名——短标题由 LLM 从正文概括（未配置/失败回退正文 # 标题）；`note.md` 的 `image:` 路径自动回写（新 FFI：`rf_note_title_json`、`rf_note_rename_dated_json`）
- **AI 对话自动存档**：问 AI 抽屉与对话页每轮回答落定（无待审批操作）自动导出纯 Markdown（`ai-chats/<标题>-<散列8位>.md`，front matter + 分节，无 JSON 结构符号，同一会话覆盖同一文件）；对话页保留手动导出按钮

## 当前版本：v0.5.9（2026-12-08）

### 速记抽屉项目下拉列表图标乱码修复

- 速记／问 AI／搜索抽屉里的「所属项目」下拉由系统 Picker(.menu) 改为自绘 Menu：系统菜单会把行标签压平成纯文本，Tabler 图标字形（私有区码位）丢失显示为乱码；现在列表项与所选行都完整渲染项目图标＋名称，并带选中对勾
- 其余顺带：项目封面统一为隐藏 `.cover.jpg`（旧 `cover.jpg` 读取时自动迁移，文件列表不再出现封面）

## 当前版本：v0.5.7（2026-12-08）


### 项目菜单、图标一致性与速记 OCR

- **项目列表长按菜单**：除最爱外新增“重命名项目”“更换图标”；重命名同步修改本机项目目录，图标立即刷新到首页、项目页与各类项目选择菜单。
- **项目图标全链路一致**：项目页导航标题、项目选择器、搜索结果的所属项目、对话列表、同步列表均显示项目指定图标；未选择 Tabler 图标时回退项目类型符号，不再出现名称前空白。
- **速记图标统一**：首页与项目页速记均使用闪电图标。
- **手写速记后台管线（默认 PaddleOCR）**：扫描或从相册选图后，图片写入 `notes/<时间>/page-XX.jpg`，同时生成 `note.pdf` 与 `note.md`；后台默认执行 PaddleOCR（未配置时回退 SoMark OXR）、LLM 校对与 LLM 结构化，完成后刷新索引并提示 Markdown 路径。任务使用独立后台时间，不阻塞 WebDAV 同步。

### 首页条目缩进

- 「最近」「最爱」「全部项目」分组下的条目统一向右缩进一格，与分组标题的文字对齐，层次更清楚。

## v0.5.5（2026-12-08）

### 项目页工具栏与图标加固

- **底部工具栏新增「速记」**：与首页速记按钮完全相同的功能（文字／语音／扫描／AI 对话），进入时自动预选当前所属项目；抽屉关闭后再跳转到新建的笔记或对话。
- **项目名前的图标不再「隐形」**：未选 Tabler 图标时回退显示项目类型符号（与首页一致），白字＋主题色圆角底＋描边，任何主题下都清晰可见；点图标或「更多 → 更换图标」打开图标选择器。
- 「更多」菜单补充「更换图标」「更换封面」入口。

## v0.5.4（2026-12-08）

### 项目图标与封面

- **Tabler Icons 图标库**：内置 MIT 开源 Tabler Icons 3.56 的 5607 个图标，项目页与项目列表均可更换/移除图标；图标选择写入项目根 `.project-icon.json`，会随 WebDAV 同步到桌面端。
- **项目页封面**：项目页顶部新增封面区域，支持从相册选择、从项目手稿图片选择、12 种内置风格封面，或通过 OpenAI 兼容 `/images/generations` 服务按项目主题生成。封面统一裁切为 3:1 并保存为项目根 `.cover.jpg`（隐藏文件，不出现在文件列表，仅能通过外观 UI 更改），随项目数据同步；旧版 `cover.jpg` 在读取时自动迁移。
- **图像生成配置**：设置新增图像生成 Base URL、模型与 API Key，并随应用设置同步；未配置时其他封面来源不受影响。
- **桌面端对应能力**：桌面项目页同样提供 Tabler 图标搜索、图片上传、手稿图片、风格封面与 AI 生成；两端通过同名的项目文件和封面文件保持一致。

### 远端项目下载、后台同步与阅读器提速

- **远端项目自动发现**：库级同步会列出 WebDAV `ResearchFusion/` 下尚未下载到本机的项目；可逐个或全部下载。下载时创建本地项目并以远端为权威端拉取全部内容；「双向合并」和「以远端为准」的“同步全部”会先自动下载远端独有项目。
- **同步转入应用级后台任务**：同步使用 `UIApplication.beginBackgroundTask` 争取退出前台后的完成时间。关闭同步面板或离开项目页后任务继续；前台首页和项目页通过全局旋转进度指示显示当前阶段，完成后用通知气泡汇总结果。
- **WebDAV 网络任务降 QoS**：同步、镜像预览、远端发现与应用设置同步改为 utility 优先级，避免与主线程争抢资源造成界面卡顿。
- **Markdown 首开提速**：应用启动时预热 WebKit 内容进程；Markdown 文件读取移出主线程，加载期间立即显示进度；阅读器参数 JSON 编码移到后台线程。
- **阅读器首屏与翻页优化**：正文先显示、图片随后逐页在后台解码注入；页面 DOM 使用 DocumentFragment 一次挂载；离屏页面启用 `content-visibility`，降低长文档布局与翻页开销。
- **全量编译清理**：麦克风权限改用 iOS 17 `AVAudioApplication` API；iOS Rust 核心 0 警告，Xcode 模拟器与真机构建均为 0 警告并通过。

### 首同步 404 修复与同步入口调整

- **修复首同步报错**：坚果云对新项目远端目录的 PROPFIND 返回 404，此前「以远端为准」会直接抛出整段 XML 错误。现在远端目录不存在一律视为「空远端」：「以本地为准」正常全量上传；「以远端为准」阻止执行并提示先用「双向合并」或「以本地为准」上传，绝不能用空远端把本地文件清进回收站。
- **错误信息净化**：WebDAV 错误只显示简短原因（如 `the object /test doesn't exist`），不再倾倒整段 XML；完整响应体记入项目根 `.webdav.log`。
- **双向合并建目录失败立即报错**：远端目录逐级创建（MKCOL）失败不再静默，会直接提示检查 WebDAV 写权限。

### 首页与项目页操作入口重排

- **首页头部只留 RF 图标**：去掉「ResearchFusion」标题与「继续你的研究与阅读」小字。
- **同步移出 RF 菜单**：右上角新增**省略号按钮**，下拉菜单包含三种同步方式（双向合并／以本地为准／以远程为准，均为同步全部项目，镜像模式先确认）、重建全部搜索索引、逐个项目同步。
- **项目页底部居中工具栏**：去掉右上角「新建 Markdown」铅笔按钮和原「…」菜单，改为**底部居中悬浮工具栏**——「新建笔记」「同步」（三种方式）「更多」（Zotero 导入／重建索引／重命名／删除），样式与首页快捷工具条一致。

## v0.5.1（2026-12-08）

### 首页字号与工具栏布局调整

- 「最近」「最爱」「全部项目」分组标题从 15 磅加大到 **20 磅**，图标同步加大到 17 磅，展开箭头 12 磅，分组层次更醒目。
- 项目行（如 test）名称从 18 磅缩小到 **15 磅**，图标缩小到 15 磅，项目名称比分组标题明显小一档。
- 左下角快捷工具条（搜索／问 AI／速记）从贴左改为**水平居中**悬浮。

## v0.5.0（2026-12-08）

### 库级 WebDAV 同步入口

- **RF 菜单新增「同步」**：首页左上角 RF 圆形图标点开的下拉菜单中新增「同步」项，打开整库同步面板，不再只能进入单个项目后同步。
- **三种同步方式**：面板顶部选择**双向合并（不传播删除）**、**以本地为准**或**以远程为准**，选择会记住，下次直接沿用。
- **逐个同步**：项目列表中每个项目一行，点击右侧同步按钮即按所选模式同步该项目；镜像模式先显示变更预览（上传／拉取／删除清单），确认后才执行。
- **同步全部**：一键按所选模式顺序同步所有项目；镜像模式会先逐项目检查变更、跳过已一致的项目，删除数量超过目标端 50% 的项目会被安全保护自动阻止，完成后以气泡通知汇总每个项目的结果。
- **未配置提醒**：WebDAV 地址、账号或密码不完整时面板给出提示并禁用同步按钮。

## v0.4.1（2026-12-07）

### 首页列表视觉调整

- 去掉项目与最近页面图标后面的浅灰色圆角底板，图标直接融入应用背景，浅色与深色模式均不再出现突兀色块。
- 图标和标题统一为 **18 磅**，标题保持中等字重，图标比上一版更清晰。
- 最近、最爱和全部项目只保留页面／项目大标题，移除项目类型、所属项目等小号副标题；项目归属仍可从页面内容或项目详情确认。

## v0.4.0（2026-12-07）

### Notion 风格首页与快捷工具

- **左上角 RF 菜单**：RF 圆形图标移到更靠左的位置；点击出现下拉菜单，包含设置、新建项目、导入项目文件夹和对话。
- **简洁分组首屏**：最近、最爱和全部项目采用轻量列表；最近区同时显示最近打开的项目页面和项目。页面按项目与相对路径去重，文件不存在时自动跳过，点击页面直接回到原文件。
- **最近记录**：打开 Markdown、PDF、图片或其他文档时记录页面；最多保留 12 条，项目删除后自动清理，记录仅保存在本机 UserDefaults。
- **左下快捷工具区**：搜索、问 AI、速记三个入口均以带中等／全屏停靠位的底部抽屉打开；工具中选择的内容在抽屉关闭后直达对应页面或 AI 对话。
- **跨项目搜索**：快捷搜索独立搜索全部项目，结果显示所属项目、相对路径和上下文，点击直达。
- **问 AI**：选择所属项目并输入问题，创建 Agent 会话、完成第一轮问答后打开对话；沿用写操作审批与 iOS strict 安全限制。
- **文字速记**：选择项目并输入内容，保存为 `ideas/速记 <时间>.md`，随后打开笔记。
- **语音速记**：系统授权后录制 AAC／M4A，音频保存到 `ideas/`，同时生成带录音链接的 Markdown 笔记；不会上传音频。
- **文档扫描**：使用 VisionKit 系统扫描界面，多页合成 PDF 保存到所选项目的 `literature/`，随后可直接阅读。已声明相机与麦克风用途；录音和扫描需要真机验证。

## v0.3.0（2026-12-07）

### 项目数据同步：三种明确模式

- **双向合并（默认）**：沿用桌面增量同步，一端删除不会立即传播；之后该文件可能被另一端重新拉取。两端冲突保留本地 `.conflict` 副本，`.researchfusion` 派生索引和同步状态不上传。
- **以本地为准**：上传本地新增／修改并覆盖远端同名文件，删除远端多余文件。执行前展示上传、覆盖和删除数量及文件清单，必须手动确认。
- **以远端为准**：拉取远端新增／修改并覆盖本地同名文件；本地多余文件移入 `.researchfusion/trash/<时间戳>/`，保留原相对路径以便手动恢复。未同步的本地修改可能被远端覆盖。
- **删除保护**：两种镜像都会在执行时重新生成计划；删除或移入回收站的数量超过目标端文件总数的 50% 时自动阻止，空权威端不能清空另一端。
- **同步范围**：项目内文档、PDF、图片和其他研究文件；`.researchfusion`、`.git`、冲突副本及诊断日志继续排除。设置同步不会随项目数据自动执行。

### 应用设置同步：两个独立操作

- **上传设置到 WebDAV**：用本机当前设置覆盖远端 `ResearchFusion/.settings/app-settings.json`。
- **从 WebDAV 拉取设置**：用远端设置覆盖本机外观、SoMark OXR、Zotero、LLM 和 Google CSE 配置及对应 API Key。
- **设备专属信息不同步**：WebDAV 地址、账号和密码始终保留本机，不进入设置文件；本机密钥仍存 Keychain。
- **安全提示**：远端设置文件包含 OCR／LLM／Zotero 等云端 API Key，应只使用可信的 WebDAV 服务。Rust 核心按固定结构重建上传 JSON，未知字段和 WebDAV 凭据会被剔除。

## v0.2.1（2026-12-07）

### 本版修复

- 修复 Xcode 编译错误 `MarkdownReaderView.Coordinator does not conform to expected type`：图片桥的 Coordinator 实现 `WKScriptMessageHandlerWithReply`，现改用与其匹配的 `addScriptMessageHandler(_:contentWorld:name:)` 注册，并在销毁时使用相同 `contentWorld` 移除。
- 图片请求仍在 `.page` 内容世界中由 `window.webkit.messageHandlers.rfImage` 调用，阅读器图片桥协议不变。

## v0.2.0（2026-12-07）

### 本版新增

- **WebDAV 双向同步**：直接复用桌面 `dav.rs` 与 `davsync.rs`，支持增量上传／拉取、空目录补建和冲突副本；删除不传播，`.researchfusion` 派生索引不同步。远端项目目录为 `<WebDAV root>/ResearchFusion/<项目名>/`。
- **Zotero Web 文献库**：原生列表支持刷新与按标题、作者、年份、key 搜索；导入沿用桌面元数据、slug 和附件处理规则，PDF 附件通过 Zotero WebDAV 获取。
- **SoMark OXR 转 Markdown**：项目内 PDF 可调用桌面 `pdf_convert_work`，保留 OXR JSON 机械分页、front matter、标题摘要、定理环境、引用修复和图片写回管线。
- **AI Agent 对话**：使用 OpenAI 兼容 `/chat/completions` 与桌面工具调用协议；会话保存到 `ai-chats/<UUID>.agent.json`，可导出 Markdown。写文件必须逐条审批，审批后自动重建搜索索引。
- **移动端安全限制**：iOS 强制 Agent strict 模式；`run_python` 只能拒绝。即使请求伪造 yolo 模式或审批数据，Rust 核心也不会执行本地 Python。
- **离线论文阅读器**：复用桌面 `paper.ts`、`markdownRender.ts`、marked 与 KaTeX，支持分页、公式、图表与章节编号、交叉引用、参考文献卡片、目录、页码跳转、深色主题和 0.8～1.6 倍正文缩放。
- **项目图片桥**：阅读器图片由原生 Swift 按当前项目根目录解析并注入；拒绝绝对越界、`..`、非图片 MIME 和超过 30 MB 的单张图片。
- **离线资源**：Reader JS、CSS 与 60 个 KaTeX 字体文件全部随 App 打包，阅读器 HTML 不引用远程脚本、样式或字体。
- **密钥保护**：WebDAV 密码、Zotero／SoMark／LLM／Google CSE Key 存入 Keychain；普通 URL、账号与模型名存入 UserDefaults，秘密配置不写入项目文件。

### 保留的 v0.1.0 能力

- 手绘主界面、最近／最爱／Projects 折叠分组、新建与导入桌面项目。
- 桌面六目录骨架：`literature`、`notes`、`ai-chats`、`ideas`、`computation`、`writing`。
- 原生文件树、Markdown 新建／编辑、PDFKit 阅读、图片缩放、Quick Look 和系统分享。
- Rust SQLite FTS5 trigram 搜索、中文子串匹配与 LIKE 回退；核心未编译时仅搜索保留原生兜底。
- 浅色／深色／跟随系统、中文界面、VoiceOver 标签、iPhone／iPad 布局。

### 当前移动端边界

- 手机只开放 **SoMark OXR**；依赖桌面 Python／虚拟环境的 MinerU、MiniCPM 和本地 Python 工具不开放。
- Zotero 使用 Web API／WebDAV，不读取桌面本地 Zotero sqlite。
- AI 采用完成后返回，不复制桌面逐 token 输出；保留会话状态、工具调用和写操作审批协议。
- 融合视图尚未移植，本版完成的是分页论文阅读器。
- 导入桌面项目仍会复制到本机 ResearchFusion 文档库；删除项目会删除本机导入副本，不修改原始目录。

## 在 Mac 上构建

要求：macOS、Xcode 16 或更新版本、Rust（rustup）、可用的 Apple 开发者签名。Rust 依赖默认走 rsproxy 国内镜像。

解压交付包后，`ResearchFusion/` 同时包含 `ios/` 与构建共享核心所需的 `app/` 源文件子集。逐行执行：

```bash
cd ResearchFusion/ios
zsh scripts/build-rust.sh
open ResearchFusion.xcodeproj
```

`build-rust.sh` 会构建：

- `aarch64-apple-ios`：iPhone 真机；
- `aarch64-apple-ios-sim`：Apple Silicon 模拟器；
- `x86_64-apple-ios`：Intel 模拟器；

然后生成 `ResearchFusionCore/build/ResearchFusionCore.xcframework`。首次构建需要下载 Rust crate，耗时取决于网络。

在 Xcode 中：

1. 选择 **ResearchFusion** target → **Signing & Capabilities**，选择自己的 Team。
2. 选择一台 iPhone 模拟器或已连接真机。
3. 按 **⌘R** 运行。真机首次运行需在 iPhone 的「设置 → 通用 → VPN与设备管理」中信任开发者证书；免费签名 App 通常有 7 天有效期。

离线 Reader 已预构建，正常构建 App **不需要运行 npm**。只有修改 `ReaderSrc/` 或共享阅读器 TS 后才需要重新生成：

```bash
cd ResearchFusion/app
npm ci --registry=https://registry.npmmirror.com --no-audit --no-fund
node ../ios/ReaderSrc/build.mjs
```

如果只想检查界面，可暂时移除 Xcode Frameworks 阶段的 `ResearchFusionCore.xcframework` 引用；搜索会使用原生兜底，WebDAV、Zotero、SoMark 和 AI 会明确提示核心不可用，不会返回伪造的空结果。正式试用应保留共享核心。

## 目录说明

```text
ResearchFusion/
├── ios/
│   ├── ResearchFusion.xcodeproj/       # 可直接打开的 Xcode 工程
│   ├── ResearchFusion/
│   │   ├── Models/                    # 项目、文件树与服务数据模型
│   │   ├── Services/                  # 本地库、Keychain、核心调用与搜索
│   │   ├── Views/                     # 主页、项目、阅读器、Agent、Zotero 与设置
│   │   └── Resources/
│   │       ├── Assets.xcassets/       # AppIcon 与 AccentColor
│   │       └── Reader/                # 离线阅读器、KaTeX 与 Tabler 字体/目录
│   ├── ReaderSrc/                     # 移动入口、原生图片/PDF 桥与阅读器构建脚本
│   ├── ResearchFusionCore/
│   │   ├── build.rs                   # 构建时读取桌面七个 Rust 模块与内嵌脚本
│   │   ├── src/lib.rs                 # 移动端限制、路径白名单与 C ABI JSON 接口
│   │   └── include/                   # C 头文件与 Swift module map
│   └── scripts/build-rust.sh          # 真机＋模拟器 XCFramework 构建
└── app/                               # 仅包含 iOS 构建／重打包所需桌面源文件
    ├── src-tauri/src/                 # search/dav/davsync/zotweb/agent/engine/imaging
    ├── src-tauri/tools/pdf_emphasis.py
    ├── src/lib/                       # paper/markdownRender/fenceParse
    ├── package.json
    └── package-lock.json
```

## 复用边界

- **直接复用 Rust**：`search.rs`、`dav.rs`、`davsync.rs`、`zotweb.rs`、`agent.rs`、`engine.rs`、`imaging.rs`。`ResearchFusionCore/build.rs` 每次构建读取桌面源文件，只剥离 `#[tauri::command]` 并调整文档注释，不维护第二套算法。
- **直接复用阅读器 TS**：`paper.ts`、`markdownRender.ts`、`fenceParse.ts`；用 `mobileBridge.ts` 替换桌面图片桥并增加原生 PDF 页桥，其余分页、公式与引用逻辑保持一致。
- **保持格式约定**：六目录项目骨架、`project.md`、`.researchfusion/index.db`、Zotero slug、AI 会话 JSON 和路径越界拒绝规则。
- **原生重写**：React 侧栏与对话框不搬进 WebView；项目、文件、设置、同步、Zotero 和 Agent 交互均由 SwiftUI 实现。WKWebView 只承担论文与公式渲染。

## 已做验证

- **共享核心**：v0.6.5 未修改 Rust；沿用 v0.6.3 的 238 项测试结果（237 通过、0 失败、1 忽略），本轮没有宣称重新运行。
- **Swift 语法**：本轮修改的 2 个 Swift 文件原始源码通过 Tree-sitter 语法解析；全部 18 个 Swift 文件在兼容 Tree-sitter 尚未识别的既有 Swift 6 写法后解析通过。Linux 沙箱没有 Swift/Xcode 类型检查、签名与真机环境。
- **阅读器实测**：390px 移动宽度 Chromium 渲染得到 2 页、4 个 KaTeX 公式、2 个学术块标签、0 脚本错误和 0 横向溢出；Frontmatter、块背景、@引文桥、公式引用浮卡、目录、页面／连续、深色与减少动态效果均通过。
- **PDF 翻面**：模拟原生桥确认第 1／2 页均只在首次翻面时请求，翻回正常；PDF 请求未完成时切换深色，结果仍能挂回新卡片。真实 PDFKit 绘制需在 Xcode／真机最终确认。
- **TypeScript 与离线资源**：Reader 入口及共享依赖严格类型检查通过；离线 bundle 已重建，60 个 KaTeX 字体及 Tabler 目录、字体、许可证齐全，HTML 无远程脚本／样式／字体依赖。
- **验证边界**：未运行 Xcode、iOS Simulator、签名或真机测试；未使用真实 WebDAV、Zotero、SoMark 或 LLM 凭据做在线联调。这些项目需在 Mac 与真实服务上最终确认。

## 建议试用清单

1. **首页最近与最爱**：依次打开 6 个不同文件，再回首页；预期「最近」只显示最新 5 个文件。在桌面把某项目设为最爱并双向同步，预期 iOS「最爱」出现同一项目；反向操作也应同步回桌面。
2. **项目图标与两处标题**：在桌面给 HandNotes 指定 Tabler 图标并同步，随后打开 iOS 项目页；预期首页、封面下项目名前和顶部导航都显示该图标，不再显示「H」。
3. **嵌套文件与目录删除**：进入项目某个子目录，长按其中的嵌套目录或文件；预期出现分享／删除菜单，确认框列出完整相对路径，取消不改动，确认后目录树立即刷新。
4. **Markdown 模式与围栏**：打开含定理、定义、证明和标签的 Markdown；预期默认页面模式。底部选「阅读」时右侧为「页面／连续」，选「编辑」时右侧为「渲染／代码」；渲染显示当前草稿，代码返回源码编辑。
5. **逐页 PDF 翻面**：在有对应原 PDF 的笔记页面点右上角翻面图标；预期只翻转当前页并显示方向正确的同页 PDF，标题与正文均不再上下颠倒，再点翻回 Markdown，连续模式不显示翻面按钮。
6. **快捷搜索**：点首页底部「搜索」，聚焦输入框并连续输入、清空和提交；预期应用不卡死，结果显示所属项目和路径，点击结果在抽屉关闭后直达文件。
