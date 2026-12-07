# ResearchFusion iOS

ResearchFusion 的原生 iPhone／iPad 客户端，当前版本 **v0.4.1**。界面使用 SwiftUI，项目文件本地优先保存；搜索、WebDAV、Zotero、SoMark 转换与 AI Agent 复用桌面端 Rust 实现，论文阅读复用桌面端 TypeScript／KaTeX 管线。

## 当前版本：v0.4.1（2026-12-07）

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
│   │       └── Reader/                # 预构建离线阅读器与 60 个字体文件
│   ├── ReaderSrc/                     # 移动入口、原生图片桥与阅读器构建脚本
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
- **直接复用阅读器 TS**：`paper.ts`、`markdownRender.ts`、`fenceParse.ts`；仅用 `mobileBridge.ts` 替换桌面图片桥，其余分页、公式与引用逻辑保持一致。
- **保持格式约定**：六目录项目骨架、`project.md`、`.researchfusion/index.db`、Zotero slug、AI 会话 JSON 和路径越界拒绝规则。
- **原生重写**：React 侧栏与对话框不搬进 WebView；项目、文件、设置、同步、Zotero 和 Agent 交互均由 SwiftUI 实现。WKWebView 只承担论文与公式渲染。

## 已做验证

- **共享核心**：本版没有修改 Rust；沿用 v0.3.0 的测试结果：共 192 项测试，**191 项通过、0 项失败、1 项忽略**，覆盖桌面 Agent、引擎、图像、搜索、Zotero、WebDAV 与 iOS 接口。
- **Swift 语法**：17 个 Swift 源文件通过检查；`CoreService` 与 `SearchService` 的含核心／无核心条件编译分支分别展开后，共 19 个有效解析变体通过。
- **阅读器实测**：移动宽度浏览器渲染得到 2 页、5 个 KaTeX 公式、2 项目录、4 个交叉引用；另行验证公式／文献卡片、页码跳转、深色主题、1.2 倍缩放与单页重渲染。
- **Xcode 工程结构**：17 个 Swift 文件全部进入 Sources，Reader folder reference 进入 Resources，构建文件引用完整；版本号为 0.4.1，相机与麦克风用途声明已写入两种构建配置。
- **离线资源与源文件**：60 个 KaTeX 字体齐全，HTML 无远程依赖；七个共享 Rust 模块、`pdf_emphasis.py` 和三个阅读器 TS 依赖均纳入交付包；资源 JSON 可解析。
- **验证边界**：当前沙箱为 Linux，未运行 Xcode、iOS Simulator、签名或真机测试；未使用真实 WebDAV、Zotero、SoMark 或 LLM 凭据做在线联调。这些项目需在 Mac 与真实服务上最终确认。

## 建议试用清单

1. **图标与标题**：查看首页最近、最爱和全部项目；预期图标没有灰色底板，图标与标题均为 18 磅，每行只显示一个清晰的大标题。
2. **深浅色背景**：切换系统浅色／深色模式；预期图标直接跟随背景，没有残留浅色方块，文字与图标对比度正常。
3. **最近页面直达**：打开 Markdown 和 PDF 后返回首页；预期「最近」显示页面与项目大标题，点击页面直接回到对应文件。
4. **RF 菜单与快捷搜索**：点 RF 图标进入设置，再用左下「搜索」查找跨项目内容；预期菜单和底部抽屉均可正常操作。
5. **速记与问 AI**：保存一条文字速记，再问 AI 一个问题；预期分别打开新笔记和 Agent 对话，原有项目数据不受影响。
