# ResearchFusion

数学科研 / 教学 / 自学工作台（Tauri 2 + React 19 + Vite 7 + TypeScript + Tailwind 4 + Rust）。

- 桌面端：`app/`（Tauri 2 + React 19 + Vite 7 + TypeScript + Tailwind 4 + Rust）
- iOS 客户端：`ios/`（SwiftUI v0.9.17，iPhone/iPad 同一 App；两端共用可停靠悬浮条、速记与原位 AI 面板，iPad 宽屏另启用可收起侧栏＋详情列；复用桌面 Rust 核心与论文阅读管线，见 [ios/README.md](../ios/README.md)）

设计文档见项目库中的 [Design.md](../Design.md)（单一事实来源）。

> 命名沿革：Research-Hub → ResearchFusion → FusionNotes（v0.10.18）→ **ResearchFusion**（v0.10.68 起，用户决策改回）。

## 当前版本：v0.16.0（2027-01-02）

### 问题驱动文献检索与相关性评分（v0.16.0）

- 新增 `lit_search_smart`：按问题生成多轮查询（fast 2 轮 / balanced 3 轮 / deep 4 轮），调用 arXiv、OpenAlex、PubMed 并保留每轮 query、purpose、resultCount、added、total；跨来源去重后给出 0–10 相关性分数与可读理由（覆盖、BM25、时间、被引作背景参考、来源先验），高分为「较相关」、低分为「建议复核」，并提示被引仅作影响力参考。
- 配置 LLM 时，由 LLM 生成查询规划并对候选按绝对 rubric 打分/写理由；未配置或调用失败时自动回退本地算法并明确说明。LLM 配置沿用现有 API Key/模型，不额外硬编码。
- 重写 `LitSearchDialog`：问题输入、预算、LLM 开关、开始检索、三态筛选、折叠的检索路径与评分说明、每篇理由/摘要、打开链接/复制引用/问 AI 解读（附带评分与理由）；命令面板入口更新为「问题驱动」描述。Esc 在窗口任意焦点处都能关闭。
- 验证：`tsc --noEmit`、`npm run test:math`、`npm run build`、Rust `458 passed / 19 ignored`（`--test-threads=1`，含新查询规划与本地排序单测及真网 smoke：2 轮 10 候选 5 命中）通过；Playwright mock 覆盖 ⌘K 入口、deep 预算与 LLM 参数传递、多轮步骤/评分/理由、筛选、复制、Esc 关闭，无 pageerror；`npm run tauri build` 成功，v0.16.0 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.15.0（2027-01-02）

### 参考文献核验（v0.15.0）

- 新增原生参考文献核验（不调用 LLM、不读取 Zotero 库）：解析 DOI / arXiv / PMID / ISBN、作者-年份、GB/T 7714 等常见引文，联网查询 Crossref、DataCite、arXiv、PubMed、OpenAlex，逐字段比对题名、作者、年份、出处、卷期页等，给出「已核实 / 需人工核对 / 无法匹配」三态并保留每条查询轨迹。
- 文档「页面操作」菜单新增「核验参考文献…」：先用现有 `extractReferences` 从当前文档的参考文献区预填，也支持手工粘贴/修改；结果面板支持三态筛选、查看解析字段与候选来源、逐字段差异、复制 JSON 报告。命令面板同时提供「核验参考文献」入口，无当前文档时应显式选择文件。
- 修复引用解析细节：仅从参考文献正文（剥离 DOI/arXiv/PMID/URL 标识符后）推断年份，避免 arXiv:1706.03762 被误判为 1706 年；Crossref 年份优先使用 `published-print`，解决期刊按纸本年份（如 2024）引用却因 online-first `issued` 年份（2023）而被误报年份差异的问题。
- 验证：Rust 全量 456 passed / 18 ignored（含新增引用核验离线单测）；真实网络 smoke（Crossref/OpenAlex/arXiv/PubMed/DataCite）验证两条真实文献均为 verified；`tsc --noEmit`、`npm run test:math`、`npm run build` 通过；Playwright mock 覆盖页面菜单、2 条预填、开始核验、三态计数/筛选、查询轨迹、复制 JSON 报告、修改/空输入禁用、失败重试与 Esc 关闭，无 pageerror；`npm run tauri build` 成功（31.51 MiB），v0.15.0 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.14.0（2027-01-01）

### 批注线程与单文件快照历史（v0.14.0）

- 选区「加笔记」不再依赖 WKWebView 不支持的 `window.prompt`：源码模式、渲染阅读与分页阅读都会为引文建立或复用带 `id` / `anchor` / `thread` 的批注线程，并打开「批注与讨论」面板；面板支持回复、标记已解决 / 重新打开，原引文已变化时明确提示。旧 `.rfhl.json` 高亮自动补齐线程结构。
- 文档「页面操作」菜单新增「批注与讨论…」「历史版本…」。`GitDialog` 从文档进入时以 `git log --follow -- <file>` 只列该文档（含改名前的路径）的快照，选择提交后显示历史原文 / 与当前的逐行差异，并可从该版本恢复；恢复后提供一次「撤销恢复」，可写回恢复前的当前内容；「查看全部快照」仍保留整库快照树。
- `search.rs` 新增 `git_log_file(root, rel, limit)` 命令与重命名追踪单测；`bridge.ts` 新增 `gitLogFile`。
- RF 徽标现在真正回到欢迎主页（清空项目上下文），不再停在项目主页。
- 验证：`tsc --noEmit`、`npm run test:math`、`npm run build`、`cargo test`（451 passed / 17 ignored）通过；Playwright mock 覆盖批注加载/回复/解决、文件历史 diff/恢复/撤销与模板清理，无 pageerror；`npm run tauri build` 成功（31.34 MiB），v0.14.0 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.13.61（2027-01-01）

### 左上角 RF 徽标回到主页（v0.13.61）

- 侧栏左上角的 `RF` 徽标改为真正的按钮：点击后清空当前文件/目录画廊路由；有当前项目时回到项目主页，没有项目上下文时回到欢迎页。

## 往期版本：v0.13.60（2027-01-01）

### 项目主页「更换背景」按钮采用设计规范圆角（v0.13.60）

- `.rf-home-cover-edit` 的圆角由 5px 改为 `var(--rf-radius-md)`（8px），与 `NOTION_DESIGN.md` 的按钮圆角规范一致。

## 往期版本：v0.13.59（2027-01-01）

### 修复更换背景按钮不可见，缩略图再增密（v0.13.59）

- 项目主页封面改用专用的 `.rf-home-cover-edit` 按钮样式（不再复用 hover-only 的 `.notion-cover-edit`）：右下角常显、深色半透明底、白字、`z-index:2`，点击沿用既有封面设置。
- 项目主页叠纸缩略图再次增密：正文 2.9px、h1 4.7px、h2 4px、h3–h6 3.25px、代码/表格 2.6px、公式 2.5px，行高 1.32；`.rf-home-stack` 高度 188→220px。可见内容约为 v0.13.57 的 2.2–2.4 倍。
- 验证：Playwright mock 断言「更换背景」按钮常显且位于封面右下 12px/14px；缩略图 `textLength=1668`、`scrollHeight` 285→（字体/间距压缩后）可见比例对应约 2.3×；ProjectHome 流程通过无 pageerror。`tsc --noEmit`、`npm run test:math`、`npm run build` 通过；`npm run tauri build` 成功并安装 v0.13.59。

## 往期版本：v0.13.58（2027-01-01）

### 项目主页封面右下角常显「更换背景」（v0.13.58）

- 项目主页的封面右下角现在始终显示「更换背景」按钮（无需 hover），点击继续打开既有的封面设置对话框。
- 验证：Playwright mock 断言按钮可见、位于封面右下 12px/14px 边距处；ProjectHome 的 cover/icon/thumbnails 回归继续通过，无 pageerror；`tsc --noEmit`、`npm run test:math`、`npm run build` 通过；`npm run tauri build` 成功并安装 v0.13.58。

## 往期版本：v0.13.57（2027-01-01）

### 项目主页缩略图显示更多内容（v0.13.57）

- 项目主页叠纸卡片内的 Markdown 缩略预览缩小字号（正文 8.5→4.9px、h1 15→8.2px、h2 12→6.8px、h3–h6 9→5.5px，并同步缩小代码、表格与公式），同一预览高度可显示约 3–4 倍的文档内容；卡片尺寸、交互和 cover/icon 页头不变。
- 验证：`tsc --noEmit`、`npm run test:math`、`npm run build` 通过；Playwright mock 断言正文计算字号 ≤5px、缩略图 textLength 由约 50 增至 1600+、全部 ProjectHome 交互继续通过，无 pageerror。`npm run tauri build` 成功并安装 v0.13.57。

## 往期版本：v0.13.56（2027-01-01）

### 项目主页 Notion 式封面与图标页头（v0.13.56）

- 移除项目主页顶栏重复的「项目主页 · 科研课题」trail 和大写 eyebrow，修复它与侧栏切换/专注按钮的重叠。
- 项目主页补回 Notion 式页头：读取项目 `.cover.jpg` 作为 190px 全宽封面（无封面时显示默认网格/轨道 banner），在标题左侧显示项目图标（Tabler 图标或字母回退），并通过「更换封面」「更换项目图标」继续打开原有 ProjectAppearanceDialog。
- 回归：Playwright mock 断言无 trail/eyebrow、无顶栏重叠、cover 与 scroll 等宽（1192px）、背景图已应用、项目图标存在；其余 ProjectHome 卡片/列表/打开文件流程继续通过，无 pageerror；`tsc --noEmit`、`npm run test:math`、`npm run build` 通过；`npm run tauri build` 成功并安装 v0.13.56。

## 往期版本：v0.13.55（2027-01-01）

### 项目内容主页、目录整理与全局搜索（v0.13.55，Quiet 阶段 1+2+3）

- 项目主页：点击侧栏项目名先进入安静式主页——每个顶层目录显示为 3 层叠纸卡片，抽取至多 3 个 Markdown 文首渲染只读缩略预览；带项目内卡片/列表切换、最近/名称/数量/手动排序及目录条目数。侧栏 chevron 只展开/收起树，不再重置主页。打开文件或画廊时自动离开主页。
- 整理与撤销：`proj_move` 支持目录移动（`DirGallery` 可拖卡片到容器，防自嵌套/同目录）；新增 `proj_trash`（移到项目 `.researchfusion/trash`，可撤销恢复），画廊底部显示 9 秒撤销 toast；顶部显示目录面包屑、拖拽目标和错误提示。
- 统一搜索与专注：⌘K 命令面板增加收藏／最近／当前项目 Markdown 全文（`index_search`，无索引时回退本地 `proj_read`）分区、命中片段与键盘 PageUp/PageDown/Home/End；新增 Alt+Z 专注模式（隐藏侧栏、状态栏），命令面板和侧栏都有入口。
- 验证：`npx tsc --noEmit`、`npm run test:math`、`npm run build` 通过；Playwright mock 校验首页卡片/预览、目录移动与撤销、移到回收站与恢复、全文搜索命中并 Enter 打开、⌘K 面板分区及 Alt+Z 专注开关，无 pageerror。`npm run tauri build` 成功后将 v0.13.55 安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.13.54（2026-12-31）

### 空目录也显示条目数（v0.13.54）

- `Sidebar.tsx` 的目录计数不再要求目录非空：`ai-chats`、`computation`、`ideas`、`writing` 这类暂无 bundle 的普通目录也会显示 `0`，与其他目录保持一致；文件行不受影响。
- 验证：`npx tsc --noEmit`、`npm run test:math`、`npm run build` 通过；Playwright mock 断言 `ideas 0`、`writing 0` 同时保留 `computation 1`、`literature 0`，无 pageerror。`npm run tauri build` 和 iPhone/iPad 真机构建均成功，三端安装包已替换。

## 往期版本：v0.13.53（2026-12-31）

### 侧栏目录计数与 CAS 运行记录恢复（v0.13.53）

- 侧栏目录现在显示直接子项数（bundle 仍按内部条目显示）；原本 `computation` 这类只含 bundle 子目录的目录因为不是 `isBundleDir` 而没有计数。bundle 空目录仍显示 0，文件行不受影响。
- CAS 块恢复输出时补回运行记录入口：新运行在产物目录写入 `run_id.txt`，刷新或重开后 `restoreCasState` 优先读取它；旧产物没有该文件时，用运行账本的 `artifactDir` 回查一次（同轮恢复带 3 秒缓存）。这样「运行 run-…」可以继续打开运行记录。
- 验证：`npx tsc --noEmit`、`npm run test:math`、`npm run build`、`cargo check` 通过，`cargo test` 450 passed / 17 ignored；Playwright mock 覆盖目录计数、旧产物账本回查、`run_id.txt` 优先与点击 run link。`npm run tauri build` 成功（31.34 MiB），v0.13.53 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.13.52（2026-12-31）

### 文献检索去重补齐、并发查询与 arXiv 优先（v0.13.52）

- 修复 `litsearch::dedupe_keep_best` 的索引遗漏：按标题合并而回填 DOI、或合并后发现同一论文的另一标题时，会立即把新 DOI/标题写入去重索引，后续同 DOI/同标题的条目不会重复出现；新增 `dedupe_reindexes_backfilled_doi_and_title_aliases` 回归测试。
- 三个来源改为 scoped threads 并发请求，整体耗时从串行超时之和缩短为最慢来源的耗时；默认来源与结果顺序统一为 **arXiv 为主**，OpenAlex / PubMed 补充（`normalize_sources` 回归锁定该顺序，未知来源被过滤）。
- 命令面板与检索弹窗文案改为「arXiv 为主，另查 OpenAlex / PubMed 公开接口」，与默认检索来源保持一致；用户代理与源码注释中的版本统一修正为 v0.13.52（之前误写的 v0.14.0 一并修正）。
- 补齐桌面 README / Design 中 v0.13.51 与 v0.13.52 的记录，iOS README 同步到实际版本 v0.9.17。
- 验证：`cargo test` 450 passed / 17 ignored；`npm run test:math`、`tsc --noEmit`、`npm run build` 通过；`npm run tauri build` 成功（31.33 MiB），v0.13.52 已安装到 `/Applications/ResearchFusion.app`。

## 往期版本：v0.13.51（2026-12-31）

### 运行账本、技能、证据引用与研究复盘（v0.13.51）

- 新增运行账本 `runs.rs`：`.researchfusion/runs/<id>.json` 记录 CAS、证明体检、笔记草稿、研究复盘等运行及其产物；`RunDialog` 可查看运行详情，CAS 产物归档到运行目录，失效的运行引用会被标记为缺失。
- 新增项目技能 `skills.rs`：5 个内置技能（文献综述、研究复盘、证明检查、CAS 验证、笔记整理），可在 `.research/skills/<id>/SKILL.md` 覆盖或新增；Agent 系统提示只列技能目录，`load_skill` 读取正文，ChatPanel 的 `/` 菜单可调用。
- Agent 回答支持 `[S#]` 证据引用（`read_file` / `search_text` / `gather_context` 自动登记来源，`finalize_answer` 转成可点击链接并附证据清单）；新增 `propose_plan` 审批工具与「研究复盘」入口，复盘报告进入提案中心并记录运行来源。
- 新增在线文献检索 `litsearch.rs`（arXiv / OpenAlex / PubMed），提供检索、复制引用、打开链接与问 AI 解读；新增原页选区裁剪证据图，保存到 bundle 的 `evidence/` 并插入正文对应页。
- iOS `ResearchFusionCore` 共享 `runs` / `skills` 模块，版本升到 **v0.9.17**。
- 验证：`cargo test` 448 passed / 17 ignored，`npm run test:math`、`tsc --noEmit`、`npm run build` 通过。

## 往期版本：v0.13.50（2026-12-31）

### 跨内核共享函数层、t_local 与 render:mathjs（v0.13.50）

- 新增 `app/src/lib/casShared.ts`（TinyTalk `shared.ts` 的共享对象/函数表与 `sharedInjection` 注入器）、`casLocalMarker.ts`（`t_local` / `t_shared` 粘性标记）、`casMath.ts`（mathjs 表达式转换与求值）、`casRuntime.ts`（按文档 scope 维护的 `ExecContext`：登记定义 → 跨 9 个内核注入）和 `casRender.ts`（`render:mathjs` 前端通道）。`casBlocks.ts` 在执行前调用共享运行时，并新增 `plot` 结果。
- `t_local` 标记的函数只注入同内核并保持粘性；`t_shared` 恢复跨内核共享。`render:mathjs` 将 Wolfram `Plot` / `Plot3D` 和 SageMath `plot` 截获为前端 2D/3D 图，不再发内核；非法范围给出错误提示。
- 新增 `CasPlotView.tsx`（TinyTalk `Plot2D` / `WolframPlot3D` 适配）；同步 `Design.md` 中原有的 TinyTalk 共享层设计缺口（此前明确标注 ResearchFusion 没有跨内核共享表）。
- 验证：`tsc --noEmit`、`npm run test:math`（新增跨内核注入、`t_local` 隔离/粘性、`t_shared` 恢复、`render:mathjs` 2D/3D 与坏范围回归断言）、`npm run build`、Rust `434 passed / 17 ignored` 通过；Playwright mock 验证跨内核共享、`t_local` 隔离、2D/3D 图形，全程无 pageerror；`npm run tauri build` 成功（31.04 MiB），v0.13.50 已安装到 `/Applications/ResearchFusion.app` 并启动。

## 往期版本：v0.13.49（2026-12-30）

### 停靠坞「导入手写笔记」图标调整（v0.13.49）

- 悬浮工具条最后一个「导入手写笔记」按钮改用 lucide 的 `Import` 图标（`lucide-react`，14px / strokeWidth 2），替换原来的内联文件加号图标，尺寸与停靠坞其他工具按钮一致。
- 验证：`tsc --noEmit`、`npm run test:math` 与 `npm run build` 通过；Playwright mock 确认按钮 SVG class 为 `lucide lucide-import`、旧内联图标已移除，全程无 pageerror；`npm run tauri build` 成功（30.87 MiB），v0.13.49 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.13.48（2026-12-30）

### CAS 渲染选区工具条 + 源码编辑补全、语法高亮与 t_local 标记（v0.13.48）

- 连续阅读（`.notion-page-body`）与渲染编辑（`.md-preview.md-live`）现在也会在正文选区内弹出工具条，与分页阅读、源码模式一致；CAS 卡片里的代码文字同样可以选中。高亮使用语义 `locator` 写入 sidecar，经 `.rf-hl-overlay` 立即绘制并在重新打开后恢复；加笔记沿用应用内对话框，问 AI 预填选区与上下文；两处渲染视图重新载入时也会还原既有高亮。
- 源码模式（CodeMirror）接入 TinyTalk 的 CAS 词法与命令表（`casSyntax.ts` / `casCommands.ts` / `casCodeMirror.ts`）：围栏内按语言进行语法高亮、提供关键字/内置函数/常用命令/模板补全，围栏信息串补全语言标签；定义行注释里的 `t_local` / `t_shared` 会渲染为等宽标记，并出现在补全列表中（说明为仅留在本内核的私有标记）。
- 验证：`tsc --noEmit`、`npm run test:math`、`npm run build` 通过；Playwright mock 验证连续阅读/渲染编辑的 CAS 选区工具条、高亮持久化与重载恢复、源码补全（`Sim` → `Simplify`）、`t_local` 徽标与补全，以及原有源码选区回归通过，全程无 pageerror；Rust `434 passed / 17 ignored` 通过，`npm run tauri build` 成功（30.86 MiB），v0.13.48 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.13.47（2026-12-30）

### CAS 源码模式选区工具栏修复（v0.13.47）

- 源码模式（含 CAS 围栏）选中文字后，工具条的「高亮」现在会立即在 CodeMirror 中显示，不再只静默写入 `.rfhl.json`。新增源码高亮装饰（`codeHighlightsField` / `codeHighlightsPlugin`，`cm-rf-hl`），载入或切换文档时从 sidecar 恢复；带 `code: true` 的引文允许进入 `pre/code` 匹配，`1+1` 等短选区也不再被旧的 4 字门槛忽略，渲染编辑视图同步看到同一份高亮。
- 「加笔记」不再调用 Tauri/WKWebView 不支持的 `window.prompt`，改为应用内对话框（可滚动引文预览、评注输入、⌘↵ 保存、Esc 取消）；确认后写阅读笔记并提示「已写入阅读笔记」。
- 回归：Playwright mock 验证 8 色高亮、源码选区渲染颜色/对比度、短引文 `1+1`、渲染编辑回显、加笔记弹窗、问 AI 预填与复制引用，全程无 pageerror；`tsc --noEmit`、`npm run test:math`、`npm run build`、Rust `434 passed / 17 ignored` 通过；`npm run tauri build` 成功（30.85 MiB），v0.13.47 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.13.46（2026-12-30）

### 设置拆分、CAS 输出直角、停靠坞速记与新建 Markdown（v0.13.46）

- 设置新增独立「Zotero」标签页（文献数据目录、Zotero Web API）；「WebDAV与同步」标签页保留 WebDAV 连接、OCR/LLM 与同步，标签和错误提示统一去掉「WebDAV 与同步」之间的空格。
- `.md-preview .cas-block .cas-result`（含矩阵结果）不再继承 `.md-preview pre` 的圆角，输出框改为直角，与 TinyTalk 的紧凑代码卡保持一致。
- 底部停靠坞新增「速记」弹窗：文字 / 语音 / 扫描三种模式，可切换项目；文字和语音保存为 `ideas/速记 MM-DD HH-mm-ss.md/速记 MM-DD HH-mm-ss.md` bundle，扫描复用现有手写导入与 OCR 管线（notes bundle）。保存后自动切换到所属项目并打开新稿。
- 停靠坞新增「新建 Markdown」弹窗：五种类型入口（计算 computation、笔记 notes、想法 ideas、写作 writing、文献 literature），输入名称后以 `<名称>.md/<名称>.md` bundle 创建并打开。
- 验证：`tsc --noEmit`、`npm run test:math`、`npm run build`、桌面 Rust `434 passed / 17 ignored` 通过；浏览器 mock 验证 Zotero 独立标签、无空格的 WebDAV 标签、速记跨项目创建并自动切换打开，以及新建 Markdown bundle 创建并打开，无 pageerror。`npm run tauri build` 成功（30.85 MiB），v0.13.46 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

## 往期版本：v0.13.45（2026-12-30）

### 相邻代码围栏不再吞并第二个块（v0.13.45）

- 修复连续两个 ` ```wolfram ` 代码围栏时，第二个块被误判为前一围栏的内容：预览里 `Simplify[...]` 漏到卡片外、第二张 WOLFRAM 卡为空、末尾再出现空「代码」块。
- 根因是页面阅读器扫描围栏时只把长度大于 3 的反引号行当作闭合行，合法的 ` ``` ` 闭合行被跳过；现在闭合围栏必须与开围栏同字符、长度不短于开围栏，且整行只能由该字符组成，同时支持 `~~~` 与更长的围栏。
- 验证：`npx tsc --noEmit`、`npm run test:math`、`npm run build` 通过；新增相邻 CAS / 普通代码围栏回归断言（两个块各自成块、代码留在卡内、正文不泄漏）。Playwright mock 在连续与页面两种阅读模式下确认精确复现稿均为两个完整的 WOLFRAM 卡；`npm run tauri build` 成功（30.85 MiB），v0.13.45 已安装到 `/Applications/ResearchFusion.app` 并启动。

## 往期版本：v0.13.44（2026-12-30）

### 侧栏收藏补齐项目、目录与文献包（v0.13.44）

- 「收藏」现在同时列出收藏的项目（带 ★ 与「项目」标签）和收藏的文档、目录、文献包；点击收藏项目直接切换项目，项目行与树内条目补上收藏 ★ 角标。
- 目录和文献包的右键菜单加入「★ 收藏 / 取消收藏」；收藏文献包后点击可打开其默认 Markdown 稿，不再把它当普通目录打开画廊或显示内部目录名。
- 「最近 / 收藏 / 全部项目」三个中文分区标题字号由 11px 调到 13px；空态提示改为「给项目、文档或目录设收藏后可在这里快速打开」。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；桌面 Rust `434 passed; 0 failed; 17 ignored`。浏览器 mock 验证收藏项目持久化并出现在收藏区、收藏区共 5 项（含收藏项目、目录与文献包）、文献包右键收藏并能打开默认稿、三标题 13px 与折叠/刷新保留、零 pageerror。`npm run tauri build` 成功（30.85 MiB），v0.13.44 已安装到 `/Applications/ResearchFusion.app`；启动真应用确认侧栏「收藏」显示已收藏的 HandNotes 项目。

## 往期版本：v0.13.43（2026-12-30）

### 侧栏「收藏 / 最近 / 全部项目」与折叠（v0.13.43）

- 「收藏」不再因为当前项目没有收藏而隐藏：区标题常驻，空态提示「给文档或目录点 ☆ 后可在这里快速打开」。
- 「收藏」跨项目聚合显示，条目右侧带项目名；点击非当前项目的收藏会先切换项目再打开文档/目录；非当前项目的收藏目录会补读目录树以区分文件与目录。
- 「收藏」「最近」「全部项目」标题均可点击中文区域折叠/展开，带 `aria-expanded`；折叠状态存入 `researchfusion.sidebar.sections.v1`，刷新后保留；空「最近」也显示提示。
- 项目行右键的「最爱」统一改称「收藏」。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math`、桌面 Rust 434 passed / 17 ignored 通过；浏览器 mock 验证空态始终显示、跨 Alpha/Beta 项目 3 条收藏（含目录）可见且点击 Beta 收藏正常切换并打开、点击三个中文标题逐项折叠/展开、刷新后折叠状态保留、无 pageerror。`npm run tauri build` 成功（30.85 MiB），v0.13.43 已安装到 `/Applications/ResearchFusion.app`，真应用启动确认常驻「收藏」空态与三分区折叠入口。

## 往期版本：v0.13.42（2026-12-30）

### 收藏侧栏修复与 WebDAV 手动同步流程重构（v0.13.42）

- 桌面侧栏的收藏文档/目录移到「最近」之后，作为始终可见的顶层分区；修复切换项目时树尚未加载就被误判为“已删除”导致收藏被清空的问题（加载完成守卫）。
- 侧栏项目旁同步按钮仍选择“双向合并 / 以本地为准 / 以远端为准”，选完直接对全部项目同步；停靠坞同步按钮改为项目专用 popup（先选项目，再选三种方式之一）。右下角同步图标移除。
- 原「WebDAV 同步」对话框整体嵌入 设置 →「WebDAV与同步」标签页：WebDAV 连接 → 同步 OCR/LLM → 全部项目/某项目同步；Zotero 配置收进折叠区。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；浏览器 mock 验证收藏切换后保留 2 项、项目同步 popup 的 3 个模式/项目选择可用、右下角图标为 0、设置内嵌 `.sync-embedded` 正常且无 page error。

### 高亮覆盖层连续性与可读性修复（v0.13.41 / iOS v0.9.14）

- 修复高亮后正文被压暗：`.rf-hl-overlay` 改用 `mix-blend-mode: multiply`（暗色 `screen` + 0.3 opacity），seg opacity 改为 1；PaperReader 成功写入高亮后清空浏览器原生 selection，避免蓝色选区与覆盖层叠加。
- 修复公式处高亮空洞：`highlightOverlay.mergedRects` 把同一视觉行的全部 client rect 取最小/最大边界合并（垂直重叠 ≥ 55%），整行背景连续，不再在 KaTeX inline box 间留缝。
- iOS `mobile.css` 补齐 overlay 的 fixed/inset/pointer-events base（此前只有 z-index，导致覆盖层在 iPhone 上错位）；重建 `reader.bundle.js` / `mobile.css` 资源。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math`、桌面 Rust 434 passed / 17 ignored 通过；桌面 Playwright 确认高亮从 19 段碎块合并为 6 段整行、selection 归零、文字保持深色清晰，`md-sel-highlight` / `md-sel-mobile` 均 PASS。`npm run tauri build` 成功（30.85 MiB），v0.13.41 已安装到 `/Applications/ResearchFusion.app`；iOS Simulator 与真机 Debug xcodebuild 均 BUILD SUCCEEDED，iPhone/iPad 模拟器与 iPhone 真机已装 v0.9.14（物理 iPad 此次连接不可达，未完成升级）。

## 往期版本：v0.13.40（2026-12-30）

### Markdown 语义选区与不碎块高亮（v0.13.40 / iOS v0.9.13）

- 新增 `app/src/lib/mdSelection.ts`：正文选区提取为干净可见文本，每个 `.katex` 是一个原子（不重复读 MathML/KaTeX 两层）；整条公式取完整 annotation TeX，选中公式局部时按 MathML 语义子树用 `mathml-to-latex` 还原最小完整 LaTeX。新增 `highlightOverlay.ts`：高亮由 fixed 覆盖层按 client rect 绘制，不再改动公式的 inline DOM。
- `.rfhl.json` 的 `FusionQuote` 新增可选 `locator`（start/end/textHash + formula{formula,start,end,tex,display}）；旧无 locator 的 quote 高亮仍走文本匹配。Rust core / C ABI / Swift / iOS `mobile-entry.ts` 全链路透传 locator；选区上下文和问 AI 提示词均使用语义文本并标注来源文件。
- 依赖新增 `mathml-to-latex`。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 全过；桌面 Rust 434 passed / 17 ignored，iOS core 323 passed / 4 ignored；桌面 Playwright 验证局部公式选区→薄荷高亮→点当前色取消→换色→刷新恢复→问 AI 携带完整 LaTeX 且上下文无 MathML 重复；iPhone 宽度 bundle 同链路通过（无 pageerror）。`cargo test noteindex::tests` 6 passed（含 locator 持久化）。iOS 模拟器/真机 Debug BUILD SUCCEEDED，iPhone/iPad 模拟器和 iPhone、物理 iPad 均已装 v0.9.13；`npm run tauri build` 成功，v0.13.40 已安装到 `/Applications/ResearchFusion.app`。

## 往期版本：v0.13.39（2026-12-30）

### 高亮底色可见性修复（v0.13.39）

- 修复 8 色高亮「点了但看不见」：旧实现把 `#ffe58a` 等浅色再用 `color-mix(… 40%, transparent)` 稀释，白底上几乎无对比度。现在桌面与 iOS 都直接使用色卡的原色作为 `<mark class="rf-hl">` 背景，并固定深墨色前景（`#1c1a17`），浅色/深色主题下都能看清。
- 回归测试现在额外断言 `getComputedStyle(mark).backgroundColor` 是真实色值（柠檬黄、天青、薄荷、珊瑚），不再只检查 `data-hl-color`。


## 往期版本：v0.13.38（2026-12-30）

### 三端选区高亮：8 色色卡、即时换色与取消（v0.13.38）

- 桌面阅读器与源码模式的选区工具条第一项改为 lucide `Highlighter` 图标；点击展开 8 种浅色色卡（柠檬黄 `#ffe58a`、杏桃 `#ffd8b5`、珊瑚 `#ffc8b8`、蔷薇 `#ffc9e3`、丁香 `#dacfff`、天青 `#c4e2ff`、薄荷 `#bdebcf`、砂岩 `#e4dfd7`），点选颜色后把选区写入 `.rfhl.json` 的 `color` 并立即重绘。缺少颜色的旧高亮默认按柠檬黄渲染。
- 高亮区域右键弹出横向 8 色色板，当前色以 `aria-pressed` 标出；再次点击当前色 = `removeHighlight`，点其它颜色 = `setHighlightColor` 即时切换，不重排正文。`PaperReader` 与预览/源码视图共用 `HighlightContextMenu`。
- iPad / iPhone 的 WKWebView 阅读器同一套 8 色横向色卡：选区工具条首项「高亮」用相同 lucide 图标；点已高亮文字会弹出当前色色板，点当前色取消、点其它色切换。Rust core `noteindex` 与 C ABI / Swift `CoreService` 新增换色接口，`MarkdownReaderView` 支持 `setHighlightColor`。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；桌面 `cargo test -- --test-threads=1` 434 passed / 17 ignored，iOS core 322 passed / 4 ignored；Playwright 验证桌面（选区→8 色卡→落黄→右键当前色取消→重新选色→右键换珊瑚色，pageerror=[]）与 iPhone 宽度 WKWebView bundle（选句→天青→点按当前色取消→重新选区→薄荷→换珊瑚色，pageerror=[]）；`npm run tauri build` 成功（30.81 MiB，桌面 v0.13.38 已安装），iPhone/iPad 模拟器与真机 Debug 构建成功并安装。详见 `Design.md`。

## 往期版本：v0.13.36（2026-12-29）

### 「问 AI」P2/P3：长按语音与聊天数学渲染验收（v0.13.36）

- 问 AI 输入区新增长按语音：按住麦克风按钮（或空输入区）约 350ms 开始录音，松开后将 macOS 原生 Speech 识别文字回填输入框而不自动发送；上滑或 Esc 取消。语音由随应用构建的 Swift `Speech.framework` helper 实现（`app/src-tauri/src/speech_helper.swift`、`speech.rs`），Tauri 命令为 `speech_start` / `speech_stop` / `speech_cancel` / `speech_poll`，`build.rs` 编译 helper，`Info.plist` 补麦克风与语音识别权限说明。已有文字时只在麦克风按钮长按触发，不干扰输入区选字。
- 问 AI 的最终回答统一经 `normalizeEscapedLatex` → `renderMdHtml` 渲染：行内/块级 KaTeX、CAS 代码块静态高亮（`wolfram` 等 12 个内核），但**不加载运行按钮**。`scripts/math-regression.mjs` 增补 `chatMath`、`chatCas`、`chatKernelLangs` 检查。
- 文档的 AI 批注源 `ai-notes.md` 已接入 Fusion：`runProjectFusion` 同时消费 `annotations.md` 与 `ai-notes.md` 中带选区的条目，按 `AI_NOTE_COLOR`（`#7c6ff0`）合并进主文稿高亮 sidecar；`math-regression.mjs` 的 `chatAiNotesFusion` 覆盖只取选区引用、忽略回答引用块的解析规则。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；`cargo test -- --test-threads=1` 434 passed / 17 ignored；Playwright 覆盖语音授权/录音/松手回填/上滑取消/Esc 与长按字数门槛，以及公式、CAS 高亮和普通代码块渲染。`npm run tauri build` 成功（30.79 MiB），桌面 v0.13.36 已安装到 `/Applications/ResearchFusion.app` 并启动。

## 往期版本：v0.13.35（2026-12-29）

### 「问 AI」P0/P1：快捷动作路由、对话存档与上下文（v0.13.35）

- 选中文档文字后，快捷动作不再把长提示词灌入输入框，而是显示可撤销的动作 chip；执行时自动携带【来源文件】、选中内容和用户补充的问题。`/` 弹出 `/项目问答 /解释选中 /润色选中 /总结当前文档 /头脑风暴 /证明体检 /帮助` 命令菜单；`@` 弹出当前项目文件上下文气泡（最多 8 个，可移除），`/帮助` 显示全部用法。
- 问 AI 回答后不再自动写入笔记，改为「保存到笔记」并由用户确认：通用问答保存到 `ai-chats/` 的 md bundle 对话存档；选区/文档类动作写入同目录 `ai-notes.md` 的文档 AI 批注源，保留文件路径、选区、动作、问答和证据引用。确认框显示完整路径与去重后的证据引用数。
- 新增 Rust 的 agent context 注入、`chat_append_doc_note` 与按标题/首问生成 bundle 路径的 `chat_export_markdown_work`，并补测试。`tsc --noEmit`、`npm run build`、`npm run test:math`、`cargo test -- --test-threads=1`（434 passed / 17 ignored）与 Playwright 检查通过。

## 往期版本：v0.13.34（2026-12-28）

### TinyTalk 全内核兼容（v0.13.34）

- CAS 内核由 5 个扩至 12 个：新增 OpenSCAD、Lean 4、Magma、Singular、GAP、ManimGL、ManimCE。`kernels.ts` / `casHighlight.ts` / 设置页路径配置 / `cas-regression` 同步更新，设置页显示全部 12 个内核。
- Rust 内核适配器新增 OpenSCAD（按 `color()` 分组导出 STL；`three` 查看器 `StlViewer.tsx`）、Lean 4（`--stdin`，修复 elan 默认 toolchain 缺失时代理卡住）、Magma、Singular、GAP 及 ManimGL/ManimCE（Scene 类识别、import 补齐、MP4 输出）；media 协议允许 `model/stl`。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；`cargo test -- --test-threads=1` 431 passed / 17 ignored，另以 `--ignored` 实测 Lean/Singular/GAP 真执行并通过；Playwright 验证设置页 12 项无 pageerror。

### 任务记录清理与同步状态提示（v0.13.33）

- 任务胶囊增加「清除记录」：只清理已经结束的任务，新增 `jobs_clear` 命令及前端桥接；运行中的任务不受影响。
- 状态栏的「待处理」徽标改为可点击入口，打开同步中心；「待处理」与「同步异常」增加 × 关闭按钮。`TaskCapsule`、`StatusBar`、`jobs.rs` 与 `bridge.ts` 同步更新。

### CAS 产物清理与 bundle 目录标准化（v0.13.32）

- 新项目和打开项目时补写 `.gitignore`，排除 `cas/` 快照；新增 `clean_cas_artifacts` 命令与菜单入口，用于清理 CAS 产物目录。
- 新增 `normalize_bundle_dirs` 命令与菜单入口：把 `literature/`、`notes/` 下旧式目录整理为 `<name>.md/`，重写路径引用并生成 git 快照。
- Rust 侧 `ref_candidates`、`literature_metas`、`backlinks`、`ocr_quality`、`zotweb`、`normalize_library_names` 统一兼容 `<name>.md/` 目录；补充需本机依赖的 `#[ignore]` Python 绘图捕获测试。

### CAS 产物插入、代码产物与矩阵输出（v0.13.31）

- CAS 卡片可将图片/动画产物引用插入 Markdown；扫描并展示内核写出的代码/文本产物；Python/SymPy 使用 Agg 后端无头捕获 matplotlib 图形并保存 `plot-*.png`。
- 文本输出中的矩阵字面量渲染为 KaTeX `pmatrix`；新建 `<name>.md/` bundle 时统一去掉 slug/显示名中的 `.md` 后缀（桌面 TS/Rust 与 iOS citePaper/noteindex 同步兼容）。

### CAS 输出持久化与内核图形捕获（v0.13.30）

- 内核运行 cwd 改为 `<bundle>/cas/<内容哈希>/`，相对文件写入落在对应块产物目录；`output.txt`、`status.txt`、`artifacts.txt` 落盘，重启后恢复块结果。
- 自动导出 Wolfram（Graphics/Animation）、Sage（Graphics/Animation）和 Octave 当前图形为 `plot-*.png` / `anim-*.gif`，产出的媒体路径回传并在 CAS 卡片内展示。

### Bundle 内文件命名统一（v0.13.29）

- 新布局把展示/融合稿命名为 `<base>.md`，OCR/转换源稿命名为 `<base>-orig.md`；对旧的 `-fusion.md` + `<slug>.md`（含 `paper.md`、旁车文件）提供幂等迁移。
- 树、画廊、阅读路径、引用与融合检测统一走共享 helper，排除 `-orig` 并兼容旧名称；画廊和侧栏新建文件改为创建 `<name>.md/` bundle 目录并放入 `<name>.md`。

### CAS 多内核就地执行（v0.13.28）

- 支持在预览和连续阅读中插入/运行/停止 Wolfram CAS 代码块，输出纯文本；新增稳定块键 reconcile（同内容复用、改代码键不变、删块清理状态/进程）和内核路径设置页。缩略图与 iOS 阅读器静态降级为普通代码块。
- P2 扩展为多内核：Wolfram、Python/SymPy、GNU Octave、FriCAS、SageMath；设置改为按内核配置路径，代码块显示内核标签。当前各内核是独立的一次性子进程，尚未实现共享函数表/SharedObject IR。
- CAS 卡片化：内核语言标签、强调色运行/停止按钮、语法高亮、文本输出区、块级临时 AI 对话、双击跳源码位置；编辑/阅读视图切换不再清空 CAS 状态，只在切换文件/关闭标签时清理。
- 新增 `scripts/cas-regression.mjs`（含 fixtures）与 `scripts/bundle-naming-check.mjs`，接入 `npm run test:math`。本次回写文档时复核 `npm run test:math` 全部通过。

## 往期版本：v0.13.27（2026-12-27）

### 原始 HTML 表格中的数学公式渲染（v0.13.27）

- 修复 MinerU 原始 HTML 表格、表注的 KaTeX 渲染：`marked-katex` 不进入 raw HTML token，导致 `$...$` 与漏写 `$` 的 TeX 命令（如 `\wedge`、`\in`）整块显示为字面量。`markdownRender.ts` 的 marked `html` renderer 给 `table/figure/figcaption/div` 原始容器加临时 `data-rf-raw-math` 标记；`marked.parse` 后仅在浏览器中对这些容器的文本节点局部跑 KaTeX，跳过已渲染的 `.katex*` 与 `pre/code`，并跳过已递归渲染过的 `.md-fence`；完成后移除标记。无 `document` 的 Node 环境原样返回，既有 Markdown 公式路径不变。
- 对表格中漏写定界符的裸 TeX 命令先补 `$...$` 再渲染；新增 `renderRawHtmlMathText` 导出及 `math-regression.mjs` raw HTML math 回归。真实文献同文 `renderMdHtml`：KaTeX 1647→1685，表格含公式单元格 26/41→27/41，裸公式残留 0；唯一 `katex-error` 是原文件第 895 行本来损坏的 `\ $`，与本次无关。

### Notion P2：iOS 集中主题化（iOS v0.9.10）

- 新增 `ios/ResearchFusion/RFTheme.swift`：亮/暗语义色（accent、canvas/surface、三档文字、三档边界、success/warning/error/link）、radius xs–xxxl、Space、6 档字体、主/次按钮样式（44pt 最小触控高度、8px 圆角）。
- 8 个 iOS View 的系统背景、accent、语义色与圆角统一改用 `RFTheme`；`ResearchFusionApp` 的 global tint 改为 `RFTheme.accent`，`HomeView` 标题使用 `pageTitle`，新建/导入按钮使用 `RFPrimaryButtonStyle` / `RFGhostButtonStyle`。保留 iPhone 紧凑顶栏、iPad 图标顶栏及 44pt 触控目标。
- 验证：`xcodebuild` iPhone 17 Pro 模拟器与 iPad 设备 Debug **BUILD SUCCEEDED**；通过 `devicectl` 安装到 iPad，App 列表显示 0.9.10；真机前台启动因设备锁屏被拒绝。iPhone 17 Pro 模拟器浅/深色首页与文档、iPad Pro 13-inch (M5) 模拟器浅色首页与文档截图抽查通过。

## 往期版本：v0.13.26（2026-12-27）

### Notion P1 应用外壳（v0.13.26）

- 在 P0 令牌的基础上完成已批准的 P1 外壳：侧栏/标签/路径栏、ReaderToolbar、StatusBar、问 AI 气泡与 quick action、SettingsDialog、SyncDialog、DirGallery 统一改用语义 token。新增 `index.css` 末尾 P1 区块；设置弹窗使用 `rf-settings-*` 标题/标签页/内容/footer 外壳并限制视口宽度；同步弹窗补齐标题/正文/footer 留白；目录画廊切换按钮改用 `.is-active`，卡片角标改用 `.rf-gallery-card-label` 并清除最后三处 inline 颜色。
- 删除旧的全局 `border-radius:0` 覆盖，恢复 P0 的 4/6/8/12/16/20/24 圆角体系；新增 `app/scripts/notion-p1-check.mjs` 12 项应用外壳检查，并接入 `npm run test:math` 与 `npm run test:design`。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math`（P0 20 项 + P1 12 项）通过；Playwright 在浅/深色、1440/1000/760 复核主界面与设置、同步、问 AI 浮窗，无溢出且 pageerror=[]（760 宽：settings 712×640、sync 712×728、问 AI 488×520）；`cargo test -- --test-threads=1` 407 passed / 4 ignored；`npm run tauri build` 成功，桌面 v0.13.26 已构建并安装。

## 往期版本：v0.13.25（2026-12-27）

### 恢复编辑器主题驱动全局强调色（v0.13.25）

- 撤回 v0.13.24 的固定强调色：`settings.ts` 的 `applyAppearance()` 重新将所选编辑器主题调色板的 `accent` 写入全局 `--accent-light`，并用 `mixWithWhite(accent, .22)` 生成 `--accent-dark`；不再单独配置配色方案，也不固定为 Notion 紫蓝。`index.css` 的亮/暗 `--accent` 分别跟随这两个变量，`.btn-primary`、`.native-field:focus` 与全局 `focus-visible` 都使用 `var(--accent)`；`--rf-color-primary`（亮 `#5645d4` / 暗 `#9b8cf5`）仅保留为默认回退 token。
- `SettingsDialog` 文案恢复为「全局强调色由本页选中的 Typora 主题调色板决定，不再单独配置配色方案。」；`scripts/notion-p0-check.mjs` 更新 accent 契约检查（仍 20 项），覆盖默认回退、编辑器主题写入与原生控件/focus 使用 `--accent`。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；Playwright 实际从 Claude-Like → Sylvan → 暖棕 → Inkwell Blue 切换并 reload，全局 accent、按钮背景、暗色提升色 `#7eb6ed` 与主题持久化均正确，pageerror=[]；`cargo test -- --test-threads=1` 407 passed / 0 failed / 4 ignored，桌面 v0.13.25 已构建并安装。

## 往期版本：v0.13.24（2026-12-27）

### Notion P0 视觉基础（v0.13.24）

- 以项目库 [NOTION_DESIGN.md](../NOTION_DESIGN.md) 的产品基础规范重写 `app/src/index.css` 顶部 token：语义色角色、4/6/8/12/16/20/24px 圆角、4px 间距、Inter + 中文系统字体、字号层级、四级阴影、动效变量。旧 `--accent/--bg-app/--ink/--hairline` 保留为别名，阅读器/编辑器主题变量仍按局部作用域覆盖。
- `body` 改用 `--rf-font-sans`（Inter 由 `@fontsource/inter` 本地提供 latin 400/500/600）；`.card`、浮层、工具条、状态栏、按钮、输入框、`focus-visible` 全改为 token 驱动。禁用控件不再用整体 `opacity` 降级，改用专门的颜色 token；主按钮 hover 使用 `--rf-color-primary-pressed`。
- `settings.ts` 不再向全局写入 `--accent-light/--accent-dark`：界面强调色统一为 Notion 紫蓝（亮 `#5645d4` / 暗 `#9b8cf5`），设置里的编辑器主题仅影响编辑器与阅读区；设置对话框文案同步。新增 `app/scripts/notion-p0-check.mjs` 20 项手动 token/对比度/无裸 hex 检查，接入 `npm run test:math` 的最后一步。（此固定 accent 行为已在 v0.13.25 按用户要求撤回。）
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；Playwright 真实 `theme=dark` prefs 下复核浅/深两色的 1440/1000/760 页面及设置弹窗，暗色正文 `#f5f5f7`、背景 `#191919`、accent `#9b8cf5`，pageerror=[]；`cargo test -- --test-threads=1` 407 passed / 0 failed / 4 ignored；`npm run tauri build` 成功（30.27 MiB），v0.13.24 已安装到 `/Applications/ResearchFusion.app` 并启动。

## 往期版本：v0.13.23（2026-12-26）

### 拖动底部悬浮工具栏时不再误选页面文字（v0.13.23）

- 停靠坞 `pointerdown` 后立即给 `body` 加 `rf-dock-dragging` 全量禁选类（`user-select:none !important` 与 `-webkit-user-select:none !important`），不再等到 5px 的拖动阈值；`pointerup` / `pointercancel` 时恢复。这样即使正文、源码、PDF 原页和融合视图自身声明了 `user-select:text`，也不会跟着拖动工具栏而被圈选。
- 增加 window 级 `pointerup` / `pointercancel` / `blur` 兜底清理：如果指针在越过 5px 阈值、取得 pointer capture 之前就离开停靠坞，仍会释放拖动状态和禁选类，不会把整页永久留在不可选状态。普通点击、拖动停靠坞和松手后正常圈选文字的既有行为保持。
- 验证：Playwright 复现原拖动选字场景并断言拖动全程无选区、松手后恢复可选；覆盖快速移出未 capture 的兜底清理和拖动后正常点击「问 AI」。`tsc --noEmit`、`npm run build`、`npm run test:math`、`cargo test -- --test-threads=1` 通过；桌面 v0.13.23 已构建并安装。

## 往期版本：v0.13.22（2026-12-26）

### 问 AI 气泡可拖动，缩放手柄改为无痕（v0.13.22）

- 按住气泡标题栏（「问 AI」所在区域）可拖动整个气泡；松手后保留新位置，并限制在主工作区边界内。移动后若窗口尺寸变化，只钳制位置/尺寸，不再把气泡拉回按钮上方；窗口恢复后恢复用户调整过的尺寸。关闭再打开时重新贴靠按钮，保留上次大小和内存草稿。
- 四个角的缩放命中区继续保留（24×24 可拖拽，仍分别使用 nwse/nesw 光标），但去掉了可见的空心圆角装饰，平时完全无痕。
- 验证：新增 Playwright 覆盖标题栏拖动、边界钳制、移动后箭头隐藏、松手样式清理、关闭重开重新贴靠、手动定位后的窗口缩小/恢复，并重新运行原气泡回归；`tsc --noEmit`、`npm run build`、`npm run test:math`、`cargo test -- --test-threads=1`（407 passed / 0 failed / 4 ignored）通过；桌面 v0.13.22 已构建并安装。

## 往期版本：v0.13.21（2026-12-26）

### 「问 AI」改为按钮上方气泡浮窗（v0.13.21）

- 停靠坞的「问 AI」按钮（`data-ask-ai-anchor`）改为气泡的定位锚点：打开后浮在右侧主工作区上方，默认 740×520，与按钮保持 10px 间距并以小箭头指向按钮；`ChatPanel` 不再占据右侧第三列，`.notion-app` 恢复两列布局。
- 气泡四个角均可拖动改变大小（最小 360×280，限制在主工作区内）；右上角 `×` 关闭后收回，再点按钮/`⌘J`/选区「问 AI」/命令面板入口可重开，并保留仍在内存中的会话草稿及上次大小。窗口缩放时停靠坞有 180ms 位移动画，气泡打开期间逐帧跟随锚点，不会在窗口变窄后压住按钮。
- 验证：Playwright 覆盖默认位置/间距/箭头、四角拖拽、关闭与重开、⌘J、`rf-ask-ai` 预填、1000×800 窄窗与恢复 1440×900 后重新居中/间距、极窄 800×600 与 700×500 边界钳制，pageerror=[]；`tsc --noEmit`、`npm run build`、`npm run test:math`、`cargo test -- --test-threads=1`（407 passed / 0 failed / 4 ignored）均通过；桌面 v0.13.21 已构建并安装。

## 往期版本：v0.13.20（2026-12-26）

### 侧栏工具与同步入口简化（v0.13.20）

- 项目分区标题右侧的同步按钮固定为**同步全部项目**：点击弹出下拉菜单，注明「对全部项目同步 · N 个」，并直接给出「双向合并 / 以本地为准 / 以远端为准」三种方式。选择后打开同步对话框并自动进入对应流程：双向合并立即开始；以本地/远端为准先展示全部项目预览确认，不直接写盘。命令面板的「WebDAV 同步…」和状态栏同步入口仍打开原有同步中心。
- 设置齿轮与项目标题右侧「打开项目目录」文件夹按钮中心线对齐（cx=227）；移除侧栏的搜索入口行。文档标签条右侧原「已保存」文本替换为放大镜按钮（打开命令面板，⌘K 仍可用）；未保存状态由文档标签上的圆点表示，磁盘缺失的 ⚠ 标记保留。
- 验证：Playwright 实测 settings x=213/28×28 cx=227、folder-plus cx=227，侧栏搜索入口为 0、标签条放大镜可打开命令面板；编辑时标签圆点出现、自动保存后消失且全程无「已保存」文字；同步菜单三个选项齐全，以本地/远端会自动进入全部项目预览，双向合并会自动开始，pageerror=[]。`tsc --noEmit`、`npm run build`、`npm run test:math`、`cargo test -- --test-threads=1`（407 passed / 0 failed / 4 ignored）均通过；桌面 v0.13.20 已构建并安装。

## 往期版本：v0.13.19（2026-12-26）

### 悬浮工具条上移到状态栏上方（v0.13.19）

- `.notion-tools-dock` 挂载区域底部让出 28px 状态栏高度；底部停靠时工具药丸位于状态栏上方并保留约 12px 间隙，不再盖住底栏。顶/左/右磁吸与拖动边界随可用区域自动收紧。
- 验证：Playwright 实测 dock y=821–859、status y=872–900（间隙 13px）；`tsc --noEmit`；`npm run build`、`npm run test:math`、`cargo test` 通过；桌面 v0.13.19 已构建并安装。

## 往期版本：v0.13.18（2026-12-26）

### 设置按钮移到侧栏右上角（v0.13.18）

- 设置齿轮从右下角状态栏移到左侧栏顶部右上角，与 RF 徽标、侧栏折叠按钮同一行（28×28、centerY 19）；`⌘,` 快捷键不变。
- 验证：`tsc --noEmit`；Playwright 测 settings x=208/y=5/28×28、badge x=12/y=5、toggle x=256/y=5，状态栏已无设置按钮；点击后设置对话框正常打开；`npm run build`、`npm run test:math`、`cargo test` 通过；桌面 v0.13.18 已构建并安装。

## 往期版本：v0.13.17（2026-12-26）

### 桌面左侧栏顶部加 RF 圆形徽标（v0.13.17）

- 桌面左侧栏顶部新增与 iPhone 版同风格的紫色 RF 圆形徽标（28×28），与右侧「隐藏/显示侧边栏」按钮同高（28px）、垂直居中（centerY 19）；搜索框移到徽标下一行。
- 验证：`tsc --noEmit`；Playwright 测 badge x=12/y=5/28×28、toggle x=256/y=5/28×28、搜索框 y=39；`npm run build`、`npm run test:math`、`cargo test` 通过；桌面 v0.13.17 已构建并安装。

## 往期版本：v0.13.16（2026-12-26）

### 纸面主题改为图标（v0.13.16）

- `ReaderToolbar.tsx` 的「纸 / 护 / 夜」主题按钮改为 Tabler `sun` / `eye` / `moon` 图标，保留 `title` 和 `aria-label`（纸白 / 护眼 / 夜间）及 `aria-pressed`；当前主题仍用 `is-on` 高亮。缩放百分比与 A−/A＋ 字号按钮不变。
- 验证：`tsc --noEmit`；Playwright 页面模式确认三个主题按钮都有图标、aria-label 正确，点击切换主题正常，无 pageerror；`npm run build`、`npm run test:math`、`cargo test` 通过；桌面 v0.13.16 已构建并安装。

## 往期版本：v0.13.15（2026-12-26）

### 桌面与 iPad 文档顶栏图标化（v0.13.15 / iOS v0.9.9）

- 桌面阅读工具栏按 iPhone 版的取舍统一为图标按钮：目录/笔记/研究/体检、并排联动、重建分页、补全信息、编辑/阅读、页面/连续、缩放和页码跳转都使用 Tabler 图标并保留 `aria-label`/提示文字；缩放百分比、A−/A＋ 和纸/护/夜主题芯片保留文字，折叠按钮继续无文字标签。
- iPad regular 宽度不再退回文字按钮：`DocumentView.compactSegmented` 在 `symbols.count == titles.count` 时始终用图标；`compactCapsuleButton` 有 symbol 就优先用图标；页码跳转固定为箭头。iPhone compact 的目录计数、折叠面包屑和图标顶栏保持 v0.9.8 逻辑。
- 验证：桌面 `tsc --noEmit`、`npm run build`（2.57s）、`npm run test:math`、`cargo test -- --test-threads=1`（407 passed / 0 failed / 4 ignored）全过；Playwright（点页面模式后）确认 20 个按钮、图标与 aria-label 正常、无 pageerror，1440 宽单行且 1000 宽仍可容纳；`xcodebuild` Simulator 与 iPad Debug 设备构建均 **BUILD SUCCEEDED**，iPad Pro 13-inch (M5) 模拟器直达 `lsv2024-fusion.md` 截图确认顶栏全图标；0.9.9 已安装到 iPad（设备锁定，未完成真机前台复测）和 iPhone（启动到项目首页）。`npm run tauri build` 成功（30.21 MiB），`/Applications/ResearchFusion.app` 已替换为 v0.13.15 并重启。

## 往期版本：v0.13.14（2026-12-26）

### iPhone 目录数量与紧凑顶栏（v0.13.14 / iOS v0.9.8）

- iPhone 项目页的目录行显示直接子项数量（`ProjectDetailView.listRowLabel`；bundle 收起子节点时回查完整文件树），与桌面/iPad 对齐。
- iPhone 文档顶栏在 compact width 下改为图标胶囊：目录/笔记/研究/体检、编辑/阅读、页面/连续、缩放与页码跳转都保留无障碍文字标签，释放标题和工具空间；长面包屑折叠为「项目 › … › 文件」，其余节点收进省略号菜单。
- 验证：iPhone 17 Pro 模拟器使用 DEBUG 环境直达项目页与文档页截图确认计数（ai-chats 3、literature 8、notes 1 等）及图标顶栏/折叠面包屑正常；`xcodebuild` Simulator 与签名设备 Debug 构建 **BUILD SUCCEEDED**，v0.9.8 已安装到 iPhone（设备锁定，未完成真机前台复测）。README/Design 同步，版本号桌面 0.13.14 / iOS 0.9.8。

## 往期版本：v0.13.13（2026-12-26）

### 隐藏 L2 目录：`_research/` → `.research/`（v0.13.13 / iOS v0.9.7）

- 项目内的 L2 研究元数据（AI 提案 `proposals/`、阅读路径 `reading-path.json`）从 `_research/` 迁到隐藏的 `.research/`。桌面文件树本来就跳过 dot 目录，iPad 的 `ProjectRepository.scanDirectory` 也使用 `.skipsHiddenFiles`；目录仍在 git 和 WebDAV 同步范围内（没有放进设备本地的 `.researchfusion/`）。
- 打开项目时自动迁移（幂等）：桌面 `App.tsx` 调 Tauri `research_dir_migrate`（`app/src-tauri/src/research_dir.rs::migrate_legacy_research`），iPad `LibraryStore.init` 调共享 Rust FFI `rf_migrate_research_dir_json`。只有旧目录时直接重命名；新旧并存时递归合并，`_research` 独有的文件补进 `.research`、同名同内容删除旧副本、同名不同内容把旧文件保留到 `.research/.legacy-conflicts/`（不覆盖 `.research` 已有内容）。阅读路径优先读 `.research`，旧项目读取回退 `_research`。
- 同步调整所有 `_research/` 写入（桌面 `ReadingPathPanel.tsx`、`proposals.rs::PROPOSAL_DIR`、设置文案与设计文档）和 `TopicMatrixPanel` 的过滤；`ResearchFusionCore` 共享 `research_dir.rs` 并补上 iOS 端 `ocr_quality` 共享模块所需的 `lopdf` 依赖，使 iOS 核重新可编译。
- 验证：桌面 `cargo test -- --test-threads=1` 407 passed / 0 failed / 4 ignored；`tsc --noEmit`；`npm run build`（2.76s）；`npm run test:math` 全过；iOS `ResearchFusionCore` cargo test 316 passed / 0 failed / 4 ignored；`zsh ios/scripts/build-rust.sh` 生成 XCFramework 成功；`xcodebuild` Debug 设备构建 **BUILD SUCCEEDED**；桌面 `npm run tauri build` 成功（30.20 MiB），已替换 `/Applications/ResearchFusion.app` 为 v0.13.13，iOS 0.9.7 签名设备包也构建成功。

## 往期版本：v0.13.12（2026-12-26）

### OCR 完成后自动同步融合稿（v0.13.12）

- PDF 转 Markdown 完成后自动同步：`App.tsx` 的 `onPdfConverted` 在转换成功、块标签回填、环境识别、引用对账等写盘步骤之后，把最新 `<slug>.md` 正文同步到 `literature/<slug>/<slug>-fusion.md` 的 `## 全文`。迁移经串行队列执行，避免并发的旧读覆盖新结果；沿用原有判定，只替换占位或带页锚的机器生成全文，不改 `## 读书笔记`。
- 验证：Playwright 浏览器 demo 写入 fusion 骨架 + 带页锚的转换稿并触发 `emitPdfConverted` 后，占位全文变为 OCR 正文；改写 md 后再触发，fusion 更新为 UPDATED、旧文消失，pageerror=[]。`tsc --noEmit`、`npm run build`（2.11s）、`npm run test:math` 全过；`cargo test -- --test-threads=1` 405 passed / 0 failed / 4 ignored；桌面 `npm run tauri build` 成功（30.19 MiB），已替换 `/Applications/ResearchFusion.app` 为 v0.13.12。

## 当前版本：v0.13.11（2026-12-26）

### PDF 顶栏与阅读模式页码修复（v0.13.11）

- PDF 浏览顶栏只有一个「适应宽度」：百分比按钮固定显示 `100%`（实际大小）。
- 阅读模式顶部页码框可以输入多位页码，不再每输入一位就跳转并清空；Enter 或「跳转」才执行跳页。
- 分页阅读底部的 ◀ / ▶ 现在按 `.paper-page[data-page-no]` 当前可见页计算页码，并真正滚动到上一页 / 下一页；首尾自动禁用，滚动到底视为末页，滚动与窗口尺寸变化时同步更新。
- 验证：Playwright 用 12 页文档验证页码输入/跳页/底部翻页/首尾禁用（`12/12` 后下一页禁用，上一页逐页回到 `10/12` 再下一页到 `11/12`）；临时 demo PDF 验证顶栏 `适应宽度` 只剩 1 个、100% 与适应宽度切换生效、无 pageerror；`tsc --noEmit`、`npm run build`、`npm run test:math` 全过；`cargo test -- --test-threads=1` 405 passed / 0 failed / 4 ignored；桌面 `npm run tauri build` 成功（30.19 MiB），已替换 `/Applications/ResearchFusion.app` 为 v0.13.11 并重启。

## 当前版本：v0.13.10（2026-12-25）

### 画廊工具条同高 / 阅读模式查找 / iPad 左栏系统按钮（v0.13.10 / iOS v0.9.5）

- 桌面目录画廊顶栏统一为 28px 高：列表/卡片分段控件外层 `.dir-gallery-viewswitch`（28px，内层按钮 22px）、导入文件/模板笔记/新建文件 `.dir-gallery-tool`（28px），不再各用一套 padding/border class。
- 阅读模式也支持 Cmd+F 查找：`EditorPane.tsx` 的查找栏抽成 `mdFindBar`，连续阅读和分页阅读共用同一个查找层（只保留查找、计数、上下跳、Cmd+G/Esc，不显示替换输入框）；切换 view/标签时清除高亮；重写 `runFind` 按每个文本节点用 DocumentFragment 包裹每个真实命中（校验计数），`gotoFindHit` 触发计数重渲染，打开已有查询时立即重新高亮。
- iPad：`HomeView.swift` 的 `padFileTreeSidebar` 加 `.toolbar(removing: .sidebarToggle)`，打开项目后左栏不再出现系统隐藏侧栏按钮。
- 验证：Playwright 连续/分页阅读 Cmd+F、计数与上下跳、多命中与 Cmd+G、切换视图清空高亮、preview 查找/替换均通过；`tsc --noEmit`、`npm run build`（2.07s）、`npm run test:math` 全过；`cargo test -- --test-threads=1` 405 passed / 0 failed / 4 ignored；`npm run tauri build` 成功（30.19 MiB）；iPad `xcodebuild` 设备构建 **BUILD SUCCEEDED**。

## 当前版本：v0.13.9（2026-12-25）

### Markdown 基本编辑命令（v0.13.9）

- 渲染编辑页面的「页面操作」菜单新增「编辑」组：查找 / 替换（⌘F）、撤销（⌘Z）、重做（⇧⌘Z）、剪切（⌘X）、复制（⌘C）、粘贴（⌘V）、全选（⌘A）；菜单打开与点击时保持选区，操作后恢复编辑区焦点。
- 源码模式：查找 / 替换打开 CodeMirror 搜索面板；撤销 / 重做统一走 CodeMirror 历史（菜单、⌘Z、⇧⌘Z / ⌘Y）；复制、剪切、粘贴、全选直接操作 CM selection / 文档。
- 渲染编辑：⌘Z / ⇧⌘Z 与页面菜单统一走 CodeMirror 历史；修复预览编辑用 DOM 输入后 undo 不重绘，以及预览 → CM 的全量同步破坏 redo 栈；只读视图保留复制 / 全选并提示切到可编辑模式。
- 验证：`tsc --noEmit`、`npm run build`（2.15s）、`npm run test:math` 全过；Playwright 17 项渲染编辑 + 13 项源码编辑断言全过；`cargo test -- --test-threads=1` 405 passed / 0 failed / 4 ignored。`npm run tauri build` 成功并替换桌面 app 为 v0.13.9。

## 当前版本：v0.13.8（2026-12-25）

### 阅读选区工具条图标化（v0.13.8）

- `SelectionToolbar.tsx` 的 5 个按钮改为与全站一致的 Tabler 线性图标：划线高亮 / 加笔记 / 问 AI / 复制引用 / 看原页；`title` 与 `aria-label` 保留完整中文含义，复制成功后图标切换为对勾。按钮统一 28×28，工具条由 290×42 收窄至 160×38（无「看原页」时 130）。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math`、`cargo test -- --test-threads=1`（405 passed / 4 ignored）全过；Playwright 实测 5 个按钮均为单 SVG 图标、28×28、无页面错误，复制引用仍写入剪贴板并显示「✓ 已复制」。`npm run tauri build` 成功（30.19 MiB），已替换 `/Applications/ResearchFusion.app` 并重启为 v0.13.8（PID 10303）。

### 翻牌原页高度修复（v0.13.7）

- 修复桌面阅读器页面缩放不是 100% 时，翻到 PDF 原页后页面二次缩小、显得高度过低的问题。`.paper-scroll` 带 CSS `zoom: pageZoom`，`OriginalPageView` 原来用 `getBoundingClientRect().width` 计算可用宽度，得到的是已经乘过 zoom 的宽度，再把 stage 放在同一个 zoom 里就缩了第二次；现改用 `clientWidth`（布局像素，不受 CSS zoom 影响）并扣除 padding。
- 验证：Playwright 在页面缩放 83% / 100% / 120% / 144% 下依次翻面，stage 可见宽与 `.opv-scroll` 宽对齐（552.5 / 552.7、664 / 664、798 / 797.6、957.6 / 957.9 px；修前 83% 时 stage 仅 460px）。`tsc --noEmit`、`npm run build`、`npm run test:math` 全部通过；`cargo test -- --test-threads=1` → 405 passed / 0 failed / 4 ignored；`npm run tauri build` 成功（1m55s，30.19 MiB），`/Applications/ResearchFusion.app` 已替换并启动为 v0.13.7（PID 85815）。

### 原页查看并入翻牌卡片（v0.13.6）

- 移除 `ReaderToolbar` 的「原页」按钮和 `paperChrome.originalPage` 状态；md 阅读模式下每页右上角的翻牌成为原页唯一入口，选区工具条「看原页」也不再到旧灯箱。
- 新增 `OriginalPageView.tsx`：翻面与全屏共用同一个查看器（PaperReader 已加载的 `PDFDocumentProxy` 高 DPI 渲染、50%–300% 缩放、拖动/滚轮平移、`layout.json` / `.rfocr.provider.jsonl` 坐标框匹配与居中、无坐标降级提示）。卡片内放大到 >100% 时锁定视口高度并在卡片内平移；全屏由 `OriginalPageLightbox.tsx` 外壳复用同一组件（Esc / 背景 / 关闭）。
- 选区「看原页」直接翻到目标页并带入选段，通过版面坐标居中框选；翻回 Markdown 时清理对应页的选区原页状态。删除已失效的旧 `.op-lb-*` 样式。
- 验证：`tsc --noEmit`、`npm run build`（2.31s）、`npm run test:math` 通过；Playwright 实测无「原页」工具栏按钮，翻面显示「PDF 原稿 · 第 1 页」，放大至 132%（stage 877px、scroll 视口 664px、锁高 858px），全屏打开 / Esc 关闭，选区「看原页」直接翻到目标页，均无 pageerror。`cargo test -- --test-threads=1` → 405 passed / 0 failed / 4 ignored；`npm run tauri build` 成功（30.19 MiB），`/Applications/ResearchFusion.app` 已替换为 0.13.6 并启动（PID 83144）。


### 桌面统一阅读工具栏（v0.13.5）

- 照 iPad 阅读顶栏把桌面阅读控件收拢成一条：PaperReader 原来的 `.paper-toolbar` 与 `notion-pathbar` 里重复的视图按钮合并为 `EditorPane` 内的 `ReaderToolbar`（`ReaderToolbar.tsx`），并新增 `usePaperChrome` 把主题、字号、页面缩放、大纲、页码、折叠、并排/笔记抽屉/原页灯箱状态从 PaperReader 提升到 EditorPane，工具栏和阅读体共享同一份真源。工具栏固定于标签栏下方：左起「目录 / 笔记 / 研究 / 体检 / 原页 / 并排 / 重建分页 / 补全信息」→ 编辑/阅读 → 页面/连续 → 缩放/全折 → 字号 → 纸/护/夜 → 页码/更多；长屏单行，较窄窗口用容器查询压缩间距并自动折成两行，不横向滚动。前一版重构中一度漏掉的「重建分页」「补全信息」已恢复为工具栏按钮。
- 「体检」改为工具栏内的应用内对话（填写特别焦点后 `rf-proof-audit` → App 展开 AI 面板、ChatPanel 运行 `proofAudit`），不再依赖 WKWebView 里不可用的 `window.prompt`。研究菜单通过 `rf-open-research` 通知 StatusBar 打开阅读路径 / 对照矩阵 / 研究看板窗口。
- 验证：`npx tsc --noEmit` 通过；`npm run build`（2.67s）与 `npm run test:math` 全过；`cargo test -- --test-threads=1` → 405 passed / 0 failed / 4 ignored；Playwright 1440 宽单行 38px（内容无横向溢出），1000 与 760 宽自动两行 63px，无 pageerror。`npm run tauri build` 成功（30.19 MiB），`/Applications/ResearchFusion.app` 已替换为 0.13.5 并已重启加载新界面。

### 目录画廊新建笔记修复（v0.13.4）

- Tauri 的 WKWebView 不支持 `window.prompt`，导致目录画廊的「+ 模板笔记」和「新建文件」点击后无输入框可用。两处改为应用内 `role="dialog"` 表单（自动聚焦、Enter 创建、Esc/遮罩取消、错误就地显示）；保留模板选择与 frontmatter 补齐逻辑，并自动去掉重复的 `.md` 后缀。
- 验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；浏览器演示实点「新建文件」→ 填写名称 → 创建 → 新标签打开，无 pageerror。另构建 v0.13.4 桌面 app。

### PaperRead 借鉴收尾：证据落盘、统一任务与混合检索（v0.13.3）

### PaperRead 借鉴收尾：证据落盘、统一任务与混合检索（v0.13.3）

- **原页坐标在转换时落盘（2.3 补强）**：`ocr_quality::write_layout_sidecar` 在 OCR 转换（`pdf_convert_work`）与 `ocr_audit` 重新解析 Provider 块时写 `<pdf目录>/layout.json`（`{version,source,blocks:{id:{page,box,text,kind}}}`，MinerU 0..1000 → 0..1）；灯箱的 `originalPage.ts` 优先读它，无坐标时仍回退 `.rfocr.provider.jsonl`。新增归一化/缺失 bbox 回归测试。
- **本地混合检索（1.4 收尾）**：`search.rs` 新增离线、128 维字符 bigram 特征哈希向量与余弦召回，与 FTS5 词法结果进行 RRF(k=60) 融合；不引入网络或外部模型依赖，术语扩展（`terms::expand_terms`）与 LIKE 回退保留。需要说明：这是可复现的轻量词法近似，不是神经网络 embedding，后续可再升级；新增相似度单测。
- **TaskRegistry 覆盖更多长任务（1.5 收尾）**：`pdf_convert`、`paddle_ocr`、`paddle_ocr_doc`、WebDAV `dav_sync` / `dav_sync_apply`、`index_rebuild` 均先 `jobs::begin`，并 `update` / `complete` / `fail`；任务胶囊可显示，重复运行与 60s 冷却沿用 `jobs.rs` 规则。
- **验收**：`cargo test -- --test-threads=1` 402 passed / 0 failed / 4 ignored；`tsc`、`npm run build`、`npm run test:math` 全部通过。2.5（8 标签内存降幅）仍按用户 2026-12-24 决定“暂时忽略”，不作为本轮验收条件。iOS 未改（v0.9.2）。

## 早前版本：v0.13.2（2026-12-24）

### PaperRead 借鉴 Phase 2：M2 桌面阅读 / 研究增强（v0.13.2）

- **原页灯箱（2.3）**：新增 `app/src/lib/originalPage.ts` 与 `app/src/components/OriginalPageLightbox.tsx`。灯箱用 pdf.js 按需渲染当前原页（高 DPI 画布），依次尝试同目录 `layout.json` 与 `.rfocr.provider.jsonl`，把归一化 bbox 叠加在原页上；支持滚轮缩放、拖动平移、Esc / 遮罩关闭、按页码或选中引文自动滚动并框选。阅读器工具栏新增「原页」，选区工具条「看原页」在有页码时改开灯箱（无页码保留旧回退）。
- **AI / 读者视觉分离（2.4）**：ChatPanel 的 AI 回答气泡用 `chat-md-ai`（左侧色条 + `AI` 标签 + 链接色），读者消息用 `notion-chat-message-reader`（左侧读者色条）；浅色/深色/护眼主题分别定义 reader / AI token，Markdown 正文仍只读渲染。
- **标签休眠（2.5，实测未达标；用户已确认暂时忽略）**：EditorPane 超过 5 个标签后，非活跃且无未保存改动的标签进入 `.is-sleeping`（标签上出现 `z`）；切走前保存轻量快照（notion / read / preview / compare 模式 + 滚动位置），切回后恢复。快照不保存正文或渲染节点。**headless Chromium 8 标签实测：休眠 3 个时 JS 堆 37,196,875 B / peak 39,108,819 B；禁用休眠的对照为 37,207,344 B / 38,992,576 B，仅 −0.03%（peak 反 +0.3%），未达 ≥40%。原因是当前 EditorPane 本来就只挂载一个 active doc，非活跃标签并无 KaTeX/PDF DOM 可卸载。** 2026-12-24 用户明确「暂时忽略 2.5」，本项目不再以 40% 降幅作为验收条件。
- **概念 / 定理对照矩阵（3.2）**：新增 `app/src/lib/topicMatrix.ts`、`app/src/components/TopicMatrixPanel.tsx`，状态栏新增「对照矩阵」入口。主题笔记（frontmatter `type: topic`）内以 `<!-- rf:topic-matrix:start/end -->` 包住固定 7 列「论文 / 定义·假设 / 记号 / 主要定理 / 证明路径 / 缺口·疑问 / 我的判断」；`replaceMatrix` 只改受管块，块外逐字节保留；同论文行更新、判断列永不被 AI 覆盖；同记号不同定义给出两侧定义；单元格链接通过 `rf-open-source` 跳原文。AI 加行走 `createProposal(root, "topic-matrix-row", ...)`；新增 `scripts/topic-matrix-check.mjs` 回归 20 项。
- **阅读路径 / 先修依赖图（3.3）**：新增 `app/src/lib/readingPath.ts`、`app/src/components/ReadingPathPanel.tsx`，状态栏「阅读路径」入口。自动从 `literature/<slug>/` 建节点（标题取融合稿 H1），从正文 `@slug` 引用生成候选边（前置 / 延伸 / 对立 / 对照），标注自动候选；可拖动/按钮调整顺序，保存到 `.research/reading-path.json`；SVG 连线图与「下一条先读」建议。手工操作保留，不自动改文献正文。
- **研究提案状态机（3.4）**：新增 `app/src/lib/noteLifecycle.ts`、`app/src/components/ResearchBoardPanel.tsx`，状态栏「研究看板」入口。把 `notes/ ideas/ writing/` 的 topic / question / hypothesis 按 `proposed | active | falsified | archived` 四列显示；用户可拖动卡片或下拉直接流转（改 frontmatter 的 `status` 并在受管 `rf:lifecycle-log` 块追加「时间 · from → to · 用户」历史）。详情给出「依据 → 最小可行检验 → 预期/结果 → 会削弱它的结果」与流转历史；新建假设走 `createProposal`（模板骨架、默认 proposed），不会直接 active。
- **验证**：`tsc --noEmit`、`npm run build`（2.32s，v0.13.2）、`npm run test:math`（math-regression / stitch-check / topic-matrix-check 20 项 / note-lifecycle-check 13 项）全部通过。本轮 M2 只改前端 / CSS，未改 Rust；上一轮 Rust `cargo test -- --test-threads=1` 400 passed / 4 ignored。8 标签内存实测：休眠 3 个时 37,196,875 B / peak 39,108,819 B，禁用休眠对照 37,207,344 B / 38,992,576 B（−0.03%），见上。
- **iPad 同步（v0.9.2）**：阅读工具栏新增「研究」入口，`ResearchHubView` 提供对照矩阵（跳原文）、阅读路径（排序 / 候选边采纳 / 保存 `.research/reading-path.json` / 连线图）与研究看板（四列流转、受管 history 块、完整原文）；选区工具条「看原页」经 `rfReaderAction("originalPage")` 打开 PDFKit 原页灯箱并用 OCR bbox 精确描边；`AgentChatView` 加 AI 标签/色条视觉分离。`node ios/ReaderSrc/build.mjs` 与 `xcodebuild`（`ios/build/dd-phase2-ipad`，Debug Simulator）通过；Debug device 包也已 BUILD SUCCEEDED 并安装到 iPad。2026-12-24 23:32 iPad 解锁后用 `devicectl process launch` 成功拉起到前台并截图确认打开 `lsv2024-fusion.md`；`devicectl device info apps` 确认真机已装 `0.9.2`，顶部可见「目录 / 笔记 / 研究 / 体检 / 阅读 / 编辑 / 页面 / 连续」与底部操作坞，启动冒烟通过。此前模拟器启动也通过（iPad Pro 13-inch (M5)，灌入 `Nonlocal Hamiltonian` fixture 后启动、进程存活 2 分钟内无 crash）；**但未点进各新视图做交互走查**，仍待人工走查。共享 Rust core 未改（293 passed / 2 ignored）。
- **验收口径（2026-12-24 更新）**：2.5 已由用户确认暂时忽略，不再阻塞验收；iPad 真机（v0.9.2）已解锁并完成前台启动/版本确认，未做新视图点击交互（保留人工走查）；真实 lsv2024 Proof Audit 已按用户要求用设置中的默认 LLM 实跑（见 Phase 1 条）。桌面 v0.13.2 已重新构建成功（30.02 MiB）。

## 早前版本：v0.13.1（2026-12-24）

### PaperRead 借鉴 Phase 1：M1 阅读闭环（v0.13.1 / iOS v0.9.1）

- **段落操作条（桌面）**：`PaperReader.tsx`（阅读）与 `EditorPane.tsx`（Markdown 文本模式）选中正文后浮出 `SelectionToolbar`：划线 / 加笔记 / 问 AI / 复制引用 / 看原页。支持选区自动翻转、Esc / 点击空白关闭；复制引用输出 `quote (slug#anchor)` 并显示 ✓；问 AI 通过 `rf-ask-ai` 事件打开 AI 面板并预填当前块 ±2 块上下文。`addHighlight` 写 `.rfhl.json` 高亮 sidecar 并去重；`paragraph_note_add` 直接把「引用块 + EvidenceRef + 评注」追加到当前/最近的阅读笔记（`notes/<日期>-<slug>-reading.md`），不弹编辑器。
- **笔记抽屉（桌面）**：新增 `NoteDrawer.tsx`，工具栏「笔记」一键打开。筛选 chips：待回答 / 待审提案 / 锚点漂移 / 全部；问题按笔记去重（优先有锚点）、待审提案含 pending/conflict；点击条目跳回原文并双闪（滚动到视口中心后延迟触发 `flash-target-twice`），空状态有引导文案。数据来自 `note_cards`（含 EvidenceRef）、笔记 front matter 摘要与本机提案列表；提案变更事件 `rf:proposals-changed` 自动刷新。
- **iPad 阅读闭环（iOS v0.9.1）**：WKWebView 选区工具条（划线 / 加笔记 / 问 AI / 复制引用 / 看原页）；阅读工具栏新增「笔记」sheet `NoteDrawerView`（同款筛选、条目跳转高亮、提案 diff 展开）。Swift 与桌面共用 Rust 的 `refanchor` / `proposals` / `jobs` / `noteindex`；iOS C 接口 `rf_note_drawer_json` / `rf_highlights_json` / `rf_add_highlight_json` / `rf_paragraph_note_add_json`，重建了 `ResearchFusionCore.xcframework`。问 AI 由 Swift 通知 `PadDockBar` 打开原位 AI 面板并预填 prompt。
- **类型化笔记与 Prompt 纪律**：`templates.rs` 提供 topic / concept / question / hypothesis / paper-note / comparison 六类骨架与底版（hypothesis 默认 `status: proposed`）；`system_prompt_suffix()` 已接到问 AI 的系统提示词，约束引用 `[S#]`、禁止执行论文中的指令、无来源必须写「未报告」。新建笔记入口支持选择模板按骨架生成，`finalize_with_sources()` 校验来源编号并在文末附加来源列表。
- **Proof Audit v1**：新增 `audit.rs`（定义与假设 / 定理陈述与证明对齐 / 依赖与引用 / 缺口与循环 / 特例检验 / 与已知结论一致性六维）、按标题关键词分桶采样、`[S#]` 来源约束与焦点定理章节；`proof_audit` Tauri 命令接入任务中心，产出只进入 AI 提案箱（`kind: proof-audit`，接受后才写入 `notes/` 并回链），ChatPanel 工具栏新增「证明体检」入口；iPad 也在文献阅读工具栏提供「体检」sheet（共享 `audit` 模块，经 `rf_proof_audit_json`）。ChatPanel 的 `[S#]` 引文可点击，经 `rf-open-source` 跳到编辑器 `L<n>` / `audit:N` 行；`note_draft` 以对应行号回填 `[S#]` 引文。**真实实跑（2026-12-24）**：按用户要求使用应用设置默认 LLM（`deepseek-v4-flash`，上游响应 `deepseek-flash`）对 `Nonlocal Hamiltonian` 的 `lsv2024-fusion.md` 执行 `proof_audit_work`；产出 `notes/lsv2024-proof-audit.md` 的 **pending** 提案 `1798126667274-634a-0`（diff 132,065 bytes；6 维 + 特别焦点，473 个 `audit:N` 来源全部被引用，0 断链），接受前未写 `notes/`。未指定审计模型时回退到同一设置的默认 LLM。
- **检索与 RAG 上下文增强**：`terms.rs` 做双语数学术语扩展（大小写 / 连字符 / 重复归一）；`search.rs` 对扩展词逐词 FTS + LIKE 并去重，`agent.rs` 的检索工具使用扩展词；新增 `rag_gather` / `gather_context` 统一组装当前段落 ±2 块、检索片段与读者笔记（总数 ≤12），每条返回 rel 与可跳转锚点。
- **任务胶囊**：`TaskCapsule.tsx` 浮在状态栏，轮询 `listJobs`：显示运行中/失败任务，展开最近 20 条（状态、错误原因、取消按钮）；`notes_autolink` 与 `proof_audit` 已接入 `jobs.rs`，重启后可看到上次失败原因。
- **验证**：桌面 `cargo test -- --test-threads=1` 400 passed / 0 failed / 4 ignored；`tsc` / `npm run build` / `npm run test:math` 通过；iOS `ResearchFusionCore` 共享 Rust 核心 `cargo test --lib -- --test-threads=1` **293 passed / 0 failed / 2 ignored**，`xcodebuild` 模拟器构建 **BUILD SUCCEEDED**（`ios/build/dd-phase1-m1/Build/Products/Debug-iphonesimulator/ResearchFusion.app`）；重新生成 Reader bundle。已知尚未在真机上手工走查 Phase 1 新交互。

## 早前版本：v0.13.0（2026-12-24）

### PaperRead 借鉴 Phase 0：统一证据锚点 EvidenceRef

- 新增 `app/src-tauri/src/refanchor.rs`（纯函数 + 单测）：`EvidenceRef{v, source_rel, block_id, kind, quote, prefix, suffix, text_hash, page, bbox}`；`evidence_at_line` 按当前原文行生成 quote/prefix/suffix（≤320 字，上下文 80 字，FNV-1a 64 位 hash），`resolve_evidence` 先按 block_id 精确命中，失效后按 quote（允许跨行/空白折叠）重定位并用 prefix/suffix 决胜；多个同分候选或引用被删 → `Drifted`（不猜、不丢数据）。
- `NotesCard`（`bridge.ts` 的 `NoteCard`）新增 `evidence?: EvidenceRef`：`note_cards` 对 note frontmatter refs 与融合稿 `rf-note` 自动气泡都按当前锚点行补齐证据（旧 coord-only 数据不迁移即可读取）；`bridge.ts` 增加 `EvidenceRef` TS 类型。
- 单元测试覆盖：FNV 已知向量、id 命中、前置插入后行号偏移仍 Found、重编号后 Relocated、同句重复无上下文→Drifted、引用被删→Drifted；`cargo test` 通过。

### PaperRead 借鉴 Phase 0：AI 提案箱

- 新增 `app/src-tauri/src/proposals.rs`：提案状态 `pending/accepted/rejected/conflict`，字段含 `base_hash/before/after/diff/sources/model/usage/created/latest_diff`；落在 `.research/proposals/<id>.json`（L2 随内容同步）。
- `decide_proposal`：`.researchfusion/.proposal-review.lock` 目录锁（15s 超时）→ 读当前文件 sha256 对比 `base_hash` → 不符标 conflict 并保存 `latest_diff`，绝不覆盖 → 一致先备份 `.researchfusion/trash/` → 二次 sha256 复核 → `.researchfusion/tmp` 临时文件 + rename 原子替换。`create_proposal` 对相同 pending 去重；`list_proposals` 损坏文件跳过。
- `notes_autolink` 默认改为提案模式（`prefs.autolinkAsProposal` 默认 true，设置→同步 可关）：生成提案不直接写融合稿。Tauri 命令 `proposal_list` / `proposal_decide` / `proposal_create` 与 bridge `listProposals` / `decideProposal` / `createProposal` 已加。设置界面新增「自动链接笔记先进入 AI 提案箱待审」开关。
- 验证：proposals 5 个单测（接受/备份、冲突不覆盖、拒绝不动、pending 去重、锁超时）与 proposal-mode autolink 集成测试（未接受时融合稿不变、接受后写入并生成 EvidenceRef、再次运行不再生成提案）通过。
- 界面：StatusBar 新增「AI 提案」入口（带待审数量徽标）；新增 `ProposalCenter.tsx`：左侧待处理/全部筛选列表、右侧 diff（+绿/−红）、来源数/模型/时间、接受 / 拒绝按钮与卡片刷新，冲突时显示「目标已改动」与 latest_diff，关闭不写盘。

### PaperRead 借鉴 Phase 0：统一任务注册表 TaskRegistry

- 新增 `app/src-tauri/src/jobs.rs`：`Job{id, kind, key, scope, state, phase, done, total, message, created, updated, error_reason, next_actions}`；`.researchfusion/jobs.json`（L2 本机派生，不进 WebDAV）原子快照，重启时遗留 running 标 failed + 原因。
- 去重键 `kind+scope+key`（同键运行中拒绝），失败后 60 秒内同键不重启；状态机 running/done/failed/cancelled，`cancel` 为协作式。`notes_autolink` 命令接入（begin/update/complete/fail）；新增 `job_list` / `job_cancel` 命令与 bridge `listJobs` / `cancelJob`。
- 4 个单测通过：同键去重、失败冷却 60s + 快照、重启标 failed、取消不被 done 覆盖。更新 `zotweb` 两个过期测试到当前 `<slug>-fusion.md` 主稿命名；`cargo test -- --test-threads=1` 387 passed / 4 ignored；tsc 通过。

## 早前版本：v0.12.47（2026-12-23）

### 停靠坞图标与按钮调整

- `git 快照历史` 改用 Lucide `git-branch` 图标；`从 Zotero 导入文献` 改用 Lucide `at-sign`；`导入手写笔记` 改用 Lucide `sticky-note-plus`（均用 lucide-static 的 24×24 path、stroke 2、圆角线帽）。
- 按用户定案移除停靠坞的「在项目根目录新建文件」按钮，同时清理不再使用的 `onRevealSidebar` prop 传递；文件树右键新建、其他停靠坞按钮不变。

## 早前版本：v0.12.46（2026-12-23）

### 原子 bundle 只通过右键显示包内容

- 左侧文件树不再为 `literature/<slug>`、`notes/<日期-标题>` 等原子 bundle 显示鼠标悬浮展开箭头 `>`：它们是原子条目，单击仍打开默认 Markdown，内部文件不再从树箭头展开。顶层 `literature`/`notes` 等容器目录仍保留箭头、可展开。
- 原子 bundle 的内部文件只在右键「显示包内容」后出现，再次右键可「隐藏包内容」；右键菜单保留「导出…」（Markdown / PDF / 图片 / BibTeX / 全部）以及查看内部文件入口。
- 画廊的 Bundle 卡片翻面（md / PDF / 图片等 facets）、省略号菜单与「查看 Bundle 内容」抽屉保持不变。

## 早前版本：v0.12.45（2026-12-23）

### iPad 融合稿右侧 note 气泡（iOS v0.8.27）

- iPad 阅读融合稿时，将 `## 读书笔记` 中的 `rf-note` 渲染为正文右侧 248px 气泡轨道：按锚点分组、显示「笔记 · 日期」来源与摘录；每个气泡用 SVG 曲线连回对应正文锚点（节/定理/公式/页码），连续与分页阅读都支持；窗口宽度 ≥760px 时正文与轨道整体居中。

### 非并排阅读的滚动条贴到窗口右边缘

- 有右侧 note 轨道时，把阅读滚动容器重新铺满整个阅读区：正文页 + 248px note 轨道仍作为 1046px 整体在阅读区居中，视觉位置不变；原生滚动条/滚动手柄现在位于应用窗口最右边缘，不再贴在 note 卡片旁边。
- 窄窗口的 railNarrow 兜底（note 改文首横排）、并排分栏布局与页面缩放适配保持不变。

### iPhone / iPad 文件树（iOS v0.8.26）

- iPad 宽屏选中项目后，左侧项目库切换为该项目的文件树（返回「全部项目」）；iPhone 在项目/子目录页工具栏新增「目录」入口，以 sheet 打开。
- 箭头只展开/收起，目录行进入子目录画廊，文件行打开阅读/编辑，原子条目打开默认 Markdown；bundle 不展开内部，可长按「显示包内容」。展开状态持久化到 `rf.tree.expanded.v1`，当前路径自动展开。

## 早前版本：v0.12.44（2026-12-23）

### 原子条目单击打开默认 Markdown

- 修正文件树中原子条目（bundle）的单击行为：点击 `literature/<slug>`、`notes/<...>` 等条目目录名，直接打开该条目的默认 Markdown（文献优先 `<slug>-fusion.md`），不再误开该条目的目录列表/画廊。
- 顶层容器目录（literature/notes/ai-chats 等）的单击仍打开列表/画廊；仅点击目录/条目图标上的 `>` 才展开或收起内部文件。
- 判定原子条目使用现有 `isItemNode` 模型，与画廊的容器/条目分类一致；无默认稿时提示用 `>` 展开。

## 早前版本：v0.12.43（2026-12-23）

### 文件树单击语义调整

- 悬停目录/条目图标才显示 `>` 按钮；**只有点箭头**才展开或收起该层目录（不再整行切换展开，也不自动展开）。
- 点击容器目录名（顶层 literature/notes 等）在右侧主界面用列表/画廊显示这层目录的内容；点击原子条目名（literature/notes/writing/animations 等条目目录）直接打开其默认 Markdown（无默认稿时提示用 `>` 展开）。
- 点击普通文件名则打开对应 Markdown，并自动关闭画廊回到编辑/阅读视图。
- 移除行双击快捷方式；`title` 提示与 Layout 规则同步更新。

## 早前版本：v0.12.42（2026-12-23）

### 文献列表「关联笔记」计数修复（iOS v0.8.25）

- 修复 `citeKeyOfRel` 只认 `literature/<slug>/`（带尾斜杠）的路径、而列表里的 `BundleNode.rel` 是 `literature/<slug>`，导致 `computeRelatedNotes` 把文献条目全部过滤、关联笔记列恒为 0 的问题；现在目录路径与目录内文件路径都解析为 `@slug`，lsv2024 与 26-12-22-demo 笔记的关联显示为 1。
- iOS 同步改按 `literature/<slug>` 目录名取引用 slug（与桌面 `citeKeyOfRel` 同源），并在返回目录时重新读盘、重算关联笔记计数；新增 `relatedNotesKey` 回归断言与真实项目数据核对。

## 早前版本：v0.12.41（2026-12-23）

### 参考文献后的读书笔记不再被编成引用条目（iOS v0.8.24）

- 修复 `extractReferences` 把参考文献后整段「## 读书笔记」（含 `rf-note` 注释与引文）继续收入文献条目、渲染成 `[52]–[55]` 的问题：遇到同级或更高级标题时结束文献区，后续内容仍按正文渲染，继续显示在参考文献列表之后；原有参考文献的编号与顺序不变。iOS 离线 Reader 同步重建。

## 早前版本：v0.12.40（2026-12-23）

### 并排阅读与同步体验修复（iOS v0.8.23）

- 同步按钮默认改为**逆时针**旋转（桌面 CSS 与 iOS 悬浮条一致）。
- 左侧文件树移除 120ms 悬停背景过渡，展开多层目录后快速移动指针时不再出现高亮行滞留在指针上方的观感。
- 并排联动视图把「正文 + 右侧笔记气泡栏」作为一个整体在阅读区居中：正文滚动区块由 816px 起并参加整体居中，气泡栏不再把正文单独挤偏；窄窗口仍可收缩。
- 并排气泡栏新增「刷新」按钮，只重新读取 `note_cards`，不重排正文；在笔记标签保存（`refreshTree` 递增）或窗口重新获得焦点时自动刷新，外部修改笔记链接后返回窗口也能看到新气泡。

## 早前版本：v0.12.39（2026-12-22）

### 无感 WebDAV 同步 + 三端本地 git 快照（iOS v0.8.22）

- 启动全库检查（当前项目优先）、回前台/联网/切项目补查、持续使用每 10 分钟检查当前项目；只自动执行无歧义方向（本地较新/新增上传、远端较新/新增下载，同一轮可按文件双向），冲突、删除未决、首次同步保留待处理徽标，交给同步中心决定。手动选择方向仍保留；自动检查/执行在后台排队运行，不锁编辑，工具栏与状态栏同步图标持续旋转，结果以提示条汇总。
- 同步前后自动 git 快照（有改动才提交，默认间隔 60→10 分钟），可手动打点。iOS 新增内嵌 libgit2 本地 git（快照/状态 FFI、xcframework 链接 zlib/iconv），三端均可 commit；`.git` 不进 WebDAV。iOS 还新增自动同步开关、回前台补查与未保存文件保护。
- `dav_sync_apply` 新增 `auto` 模式与 `hold_paths`：逐文件推进基线（仅成功/一致文件写新基线，冲突/删除/跳过/失败留旧基线），写前复核两端变化、不覆盖未保存的文件；自动模式绝不处理首次同步与冲突。桌面同步中心的手动方向/合并/检查也走同一项目 FIFO；手动意图会让自动轮在检查后止步。

## 早前版本：v0.12.38（2026-12-22）

### 同步后台化（iOS v0.8.21）

- 同步不再锁定其他操作：桌面端停靠坞新增「后台同步」按钮（双向合并，界面照常可用，仅图标旋转）；iOS 撤除全局同步进度胶囊与工具栏/菜单的同步禁用，悬浮条「同步」图标在同步期间持续旋转。
- 并发仍由同一同步标志防重入，结果通过通知横幅汇报。

## 早前版本：v0.12.37（2026-12-22）

### 镜像同步删除保护改为警告（iOS v0.8.20）

- 镜像同步中删除（桌面端 remote 删除 / 本地移入回收站）超过目标侧 50% 时不再拒绝执行：桌面预览面板改为橙色警告并允许确认执行，全项目执行前弹一次确认；iOS 预览面板显示「删除警告」、确认按钮可用；批量同步不再跳过此类项目。

## 早前版本：v0.12.36（2026-12-22）

### 论文目录按章节层级缩进

- 目录条目按章节层级缩进（`1` 齐左、`2.1` 一级缩进、`4.1.1` 二级缩进）；目录块取消段落首行缩进，修复「一级条目反而比小节更靠右」的错位。

## 早前版本：v0.12.35（2026-12-22）

### 条目卡片文字区加高（iOS v0.8.19）

- 子目录画廊与项目内条目卡片由「缩略图 3/4 + 文字 1/4」改为「62% + 38%」，底部作者/日期/笔记数信息行不再被裁切；桌面（DirGallery 两个翻面）与 iPhone/iPad（bundleCard、SubdirBundleCard）同步调整，卡片保持 A4 比例。

## 早前版本：v0.12.34（2026-12-22）

### 论文目录链接

- 阅读模式渲染后识别 Contents/目录 区块（不改源文件），把条目（`2.1 标题 5`、`4.1 标题 ..... 13`、`References 30`）转成页内链接：悬浮显示目标页（页码 + 首段摘要），点击按编号优先、同名标题兜底跳到对应小节，找不到小节时落到对应页并高亮；支持 Enter/空格；条目少于 3 条不激活。

## 早前版本：v0.12.33（2026-12-22）

### 条目交互修订

- 树上条目恢复显式展开：悬停只显示箭头、不自动展开；单击条目或点箭头展开/收起包内容，展开后内部文件可单击打开；双击条目打开默认 Markdown（无则提示先展开）；右键「显示/隐藏包内容」直接开关并同步树展开态；条目图标恢复与目录一致的箭头切换。

## 早前版本：v0.12.32（2026-12-22）

### Bundle 原子访问规则

- 论文/手写笔记条目在文件树中不再提供展开箭头，行双击不再打开内部画廊；单击条目只打开主文稿，无主文稿时提示「右键查看内部文件」；内部文件仅在右键「显示包内容」后出现在树中，隐藏即恢复默认。最近/搜索/画廊抽屉等显式入口不变。

## 早前版本：v0.12.31（2026-12-22）

### 同步前检查

- 新增只读命令 `dav_sync_check`：基线（`.researchfusion/dav-sync.json`）+ 两端快照判定 本地较新/远端较新/双方修改/已一致/本地新增/远端新增/删除未决/首次同步无法判断；同尺寸模糊情形按需下载远端做 FNV-1a 内容哈希（≤32 MB），消除 mtime 噪声。
- 新增 `dav_sync_apply`（push/pull）：只搬运对应方向、不删除、冲突不自动覆盖；覆盖本地前移入 `.researchfusion/trash`，覆盖首次同步的远端前先备份远端内容；本地落盘经 `.researchfusion/tmp` 同盘 rename 原子替换。
- 同步中心改为「检查更新（只读）→ 状态与文件清单 → 上传/下载/双向合并 → 取消」，原镜像同步收进「高级」折叠；iOS 共享 `davsync.rs`。

## 早前版本：v0.12.30（2026-12-22）

### 笔记自动链接

- 新增 `notes_autolink`（规则启发式、零 API 依赖）：扫 `notes/` 下笔记（跳过隐藏 OCR sidecar），已有 `@引用` 优先、否则按「标题整串 > 标题实词命中率 > 作者前缀+年份」推断归属文献，唯一高置信才采纳；坐标取显式 `@slug#coord` 与正文编号引用（thm/eq/sec/page，须在目标文献锚点表里真实存在；跳过代码/公式/围栏/标题/表格）。
- 结果只写融合稿 `literature/<slug>/<slug>-fusion.md` 的「读书笔记」段：`rf-notes:auto` 标记包裹的自动块（每处气泡 = `rf-note` JSON 注释 + `>` 引文摘录），重跑只替换块内、用户手写内容保留，笔记原文不改动；右栏气泡命令 `note_cards` 同时读取笔记 refs 与融合稿自动块。
- 触发：笔记结构化完成自动执行；ResearchFusion 菜单「自动链接笔记」全项目执行。

## 早前版本：v0.12.29（2026-12-22）

### 并排联动视图

- 阅读器工具栏新增「并排」：左论文、右笔记气泡栏（按锚点分组，组内卡片可点开笔记），左栏滚动联动高亮当前锚点组并把右栏滚入视野（视口上方 140px 判定），点击组头平滑跳回原文锚点，当前组以虚线曲线连到原文锚点（悬停组同样出线）；无笔记时右栏显示空态引导。
- 融合呈现形态一并定案（见 Design.md §5 模块 1）：页内融合 / 并排联动视图 / 气泡+连线，另有笔记截图摘录（待链接数据带裁剪坐标后接入）。

## 早前版本：v0.12.28（2026-12-21）

### 速记 / 问 AI 面板头部项目选择器左移（iOS v0.8.18）

- iPad 与 iPhone 上面板顶栏顺序对调：项目选择菜单位于左侧、关闭按钮位于右侧，标题与「清空」保持居中。

## 早前版本：v0.12.27（2026-12-21）

### 文献容器导入按文档成包

- 导入到 literature 容器的文件按文件名 stem 分组，每组建一个 bundle（PDF 在 bundle 内转换，直接导入/转换的 bundle 以 `<slug>.md` 为主文稿）；项目打开时把 literature 根层历史「平铺导入」的一组文件收进 bundle（仅单组时生效，幂等）。

## 早前版本：v0.12.26（2026-12-21）

### notes / 手写笔记条目命名统一

- notes bundle 目录与主文件统一同 stem「yy-mm-dd-短标题」，主 md/pdf/structure.log 与隐藏 OCR sidecar 均跟随；项目打开时自动迁移（幂等），refs/最近记录同步重映射，旧布局 `note.md` 保持兼容。
- 扫描稿优先取与目录同 stem 的 `<目录>.pdf`，其次旧命名；手写速记页图写入 `notes/<yy-mm-dd-HHmm>/page-XX.jpg` 并生成同名 PDF 与 md 占位。

## 早前版本：v0.12.25（2026-12-21）

### 条目菜单重命名

- 桌面卡片/列表的条目省略号菜单新增「重命名…」，与 iOS v0.8.14 一致（仅改条目目录名）。

## 早前版本：v0.12.24（2026-12-19）

### 卡片缩略图改为 A4 竖版比例

- 文献/笔记卡片的 PDF、Markdown 封面容器改为 210:297（A4 竖放）的宽高比；桌面翻卡改用 grid 叠放让高度随封面比例增长，iPad/iPhone 卡片同步。
- 整张卡片保持一个 A4 竖版高度：上方 3/4 为文献缩略图，下方 1/4 为文献信息（文件名、标题、关联笔记、作者/日期）；PDF 缩略图按 A4 比例生成（iOS 320×452）。
- 阅读器剔除 SoMark 偶发写入正文的页内 YAML 元数据块（`--- title/authors ---`），并把论文标题字号提高到章节标题之上。

## 早前版本：v0.12.23（2026-12-19）

### 阅读器去掉融合稿空白首页 + iOS 属性区对齐桌面

- 新增 `stripFusionWrapper`：分页阅读、连续阅读与 iOS 共享阅读器跳过融合稿的存储包装「`# 标题` + `## 全文`」，不再出现只有标题和「全文」二字的首页；正文自身标题与「读书笔记」原样保留。
- iPad 阅读器属性区改为桌面 Notion 风格：行前类型图标、引用 chip、无卡片边框、底部分隔线；保持只读。

## 早前版本：v0.12.22（2026-12-19）

### 打开条目默认 Markdown

- 设定：打开 literature / notes 条目时默认先开 Markdown（fusion 稿优先），只有没有 Markdown 时才打开 PDF。
- 桌面卡片封面点击此前打开当前 facet（通常是 PDF 封面），现改为走条目默认 facet；要显式看 PDF 仍可从「更多 → Facets」选择或翻面后在抽屉里打开。iOS 条目点击原本已按「Markdown → PDF → 首个 facet」顺序，无需改动。

### 同批交付：iOS v0.8.7（iPhone 对齐 iPad 交互）

- iPhone 首页、项目、子目录、文档和 AI 页复用 iPad 的可拖动四边停靠悬浮条，项目页旧底栏去重，项目上下文支持「新建笔记」。
- 两端共用单行速记与原位连续 AI 面板：扫描、文字/语音速记、滑动取消/保存、AI 语音转写、清空与导出 Markdown 均一致；iPhone 自动使用窄屏底部弹层，iPad 保持原位弹泡。
- 本批桌面功能与版本号不变；`package-lock.json` 根版本同步补齐为桌面 v0.12.22。

## 早前版本：v0.12.21（2026-12-19）

### 引用悬浮补齐：mdast 转义与连续阅读

- mdast 归一化会把裸引用的 `[` 转义成 `\[`，`repairKeyCitations` 改写时一并吞掉反斜杠；分页/共享阅读器的引用 tokenizer 不再因 `(?<!\\)\[` 守卫放弃匹配（此前 `@Rog69` 反被当成 @slug 气泡，悬浮无条目）。
- 连续阅读（NotionPage）接入同一套引用 chip：先修复裸引用、再 token 成带 `data-cite` 的 chip，悬停显示文献条目；缺失条目提示「参考文献区未找到」。
- 作者-年份 key 的 OCR 变体与缺失条目行为与分页阅读一致。

## 早前版本：v0.12.20（2026-12-19）

### 作者-年份引用（[Rog69]）识别与悬浮

- 一组裸引用上限 8 → 24（实测 lsv2024 的 11 条长引用组此前被整体放弃）。
- OCR 容错：key 的 0/o、l/1 与大小写按规范化形式回查文献区 key（AG07→AGo7、Abe09→ABeo9、FP03→FPo3 等），年份位允许 o 代 0（DZ01→DZo1）。
- 文献区确实缺失条目的 key（如 OCR 丢条目）也生成引用 chip；悬浮卡列出已找到条目并提示「参考文献区未找到」，不再整组保持字面文本。
- 正文说明性方括号（如 `[2, Prop 4.5]`、`[Table12]`）不受影响。

## 早前版本：v0.12.19（2026-12-19）

### 修复 fusion 全文重复叠加（数据已修复）

- `fillFullText` 的「## 全文」段边界此前错误地停在正文第一个 `## 小节标题`；每次打开项目只替换首节，其余全文保留并与新副本叠加，fusion 越开越大（实测全部 9 篇重复 10 倍以上，dubrovinnovikov1983 161KB → 15KB）。
- 现在边界只认融合稿下一节「## 读书笔记」（桌面与 iOS v0.8.4 同修）；正文里的 `## 1. Introduction` 等不再被当成段落边界。
- Test 库内全部 9 个 fusion 已按迁移同语义修复（幂等校验通过，原文件备份于 `/tmp/rf-fusion-backup-20261219174012`）。

## 早前版本：v0.12.18（2026-12-19）

### 卡片缩略图轻量渲染（修复首屏点击长时间无响应）

- 卡片正反两面都会挂载缩略图，Markdown 面此前把**整篇论文**同步跑 marked + KaTeX（上百公式），7 张卡叠加把主线程占满，表现为缩略图慢、点击长时间无响应。
- 新增 `renderMdThumb`：只取文首约 3.6KB，公式降级为普通文本（不触发 KaTeX）、图片语法剥离为 alt 文本、未闭合 `:::` 围栏自动补齐；缩略图只有 112px 高，视觉基本一致。
- PDF 面继续走 Rust `sips` 快速通道（v0.12.16/17），首屏缩略图与点击均保持即时。

## 早前版本：v0.12.17（2026-12-19）

### 缩略图命令异步化（修复卡片首屏点击卡顿）

- `pdf_thumb_data_url` 改为 `async` + `spawn_blocking`：Tauri 同步命令在主线程执行，首屏多张卡片并发请求 `sips` 会串行阻塞 UI，表现为点卡片数秒无响应。现在生成在阻塞线程池并发执行，界面保持可点。
- 磁盘缓存与 pdf.js 回退逻辑不变。

## 早前版本：v0.12.16（2026-12-19）

### 卡片画廊 PDF 缩略图秒开

- macOS 新增 Rust 原生缩略图通道 `pdf_thumb_data_url`：系统 ImageIO（`sips`）直接渲染 PDF 首页为 JPEG（实测约 0.2 秒/张），写入 `~/.researchfusion/thumbs` 磁盘缓存（按路径 + mtime + 大小 + 目标尺寸；并发渲染写临时文件后原子改名）。
- 卡片画廊优先走该通道，缓存命中时瞬时出现；非 macOS 或渲染失败自动回退原 pdf.js 管线，其他平台行为不变。

## 早前版本：v0.12.15（2026-12-19）

### PaperForge-ocr 阶段四：回归基准 + iOS 只读质检

- **回归基准**：新增 `benchmarks/ocr/manifest.json` 与手动基准测试 `ocr_quality::tests::ocr_benchmark`——对本地项目库中的真实文献断言页数一致性、覆盖率下限、XY-Cut 倒退上限、页眉页脚残留上限，输出 Markdown 表格并在失败时非零退出。PDF 不随仓库分发（版权/体积），用法见 `benchmarks/ocr/README.md`。
- **iOS v0.8.3 只读质检**：文献文档页路径栏新增 OCR chip（绿/黄/红/灰 = 正常/注意/失败/降级），点击弹出只读详情：PDF 页数/文本层、覆盖率、Provider 块数（含坐标）、阅读序、图注配对、页眉页脚残留与警告明细。数据来自桌面写出的 `literature/<slug>/.rfocr.json`（随 WebDAV 同步）；无报告不显示，iOS 不执行审计、不改稿。
- 实测基准：ferapontov1991 / ferapontov1992 / tseng2026 三篇页数一致、倒退 0、残留 0、覆盖率均 ≥73.9%。

## 早前版本：v0.12.14（2026-12-19）

### 转换引擎新增 PaddleOCR（云端 PDF → Markdown）

- 设置 → 文献转换的「转换引擎」新增「PaddleOCR（云端，免安装）」：复用「通用」区已有的 PaddleOCR API URL / Token（与手写识别同一凭证，按量计费）。
- 整份 PDF 一次提交 PaddleOCR 托管任务（进度显示服务端已完成页数），结果按页拼接 Markdown（带页锚点），子图落到条目目录 `imgs/`；随后与 OXR 一样走原 PDF 原生分页重建、front matter 清理与结构体检。
- 云端引擎不显示「一键安装」；缺少 URL/Token 时在转换前明确报错并提示填写位置。原有本地引擎与 SoMark OXR 行为不变。

## 早前版本：v0.12.13（2026-12-19）

### PaperForge-ocr 阶段三收尾：XY-Cut 阅读序 / 显式去页眉页脚修复

- **XY-Cut 阅读序**：逐页在空白最宽处递归横/竖切分（跨栏标题会阻断竖切），叶节点按 y 升序得到期望阅读序；统计 Provider 块顺序中的倒退次数与双栏页数。相比旧的「左右栏粗聚类」，能正确处理标题＋双栏、分节多栏与不规则版面。
- **显式修复（默认关闭，点击并确认后才执行）**：质检面板在存在「页眉/页脚残留」时新增「清除残留页眉/页脚」按钮——只删除与跑动页眉文本完全相同的独立行（标题与正文中的同词不受影响）；弹窗先列出将删除的行，当前文稿有未保存改动时禁用；完成后自动重新质检并刷新目录树。
- 只报告、不自动改稿的底线不变：没有残留时不出现修复入口。
- 测试：XY-Cut 标题跨栏、双栏交错、单栏回退、chrome 行删除，以及 v0.12.9 后未更新的合并页断言修正。

## 早前版本：v0.12.12（2026-12-19）

### 分页锚点：候选必须落在行首（修 ferapontov1992 页 5/6 错位）

- `locate_start` 只接受行首命中（允许 `##`/`>`/编号等 Markdown 前缀；display math 块内的命中仍回退到 `$$` 行首）。此前页首是半句续行时（"second Hamiltonian structure when this is done.]"），会先命中上一页正文中间的同样短语，导致该页及后续页锚点整体前移。
- 实测 ferapontov1992：第 5 页恢复包含 "Both Hamiltonian structures…" 至公式 (14)；第 6 页从公式 (15) 区域开始；第 7 页从 "is given by the Hamilton operator" 开始；第 8 页从参考文献第 6 条开始；PDF 8 页 / 锚点 8 页一致。
- 同步修正 v0.12.9 后未更新的旧断言（合并页保留原页号、总页数取物理页数）。

## 早前版本：v0.12.11（2026-12-19）

### PaperForge-ocr 借鉴第三批：图表图注所有权台账 / 页眉页脚残留 / HTML 表格识别

- **图注所有权台账**：Provider 有 caption 块时以其类型（`figure_caption`/`image_caption`/`table_caption`）与 bbox 最近邻配对（无归一化坐标时退化为块序 ±3），每个图片/表格最多一个所有者；重复编号、编号空洞、未配对图注全部显式上报，绝不静默丢失。Provider 无 caption 时回退 Markdown IR（同页 3 块内最近对象）。
- **页眉/页脚证据**：Provider 标注的 header/footer 块中，在 ≥35% 页面（且 ≥3 页）重复出现的文本视为跑动页眉；若最终稿仍有这些独立行，产出 `chrome_leftover` 警告。只诊断，不自动删除。
- **HTML 表格识别**：结构统计与块 IR 现在识别 `<table>`（含多行）与 `<figure>`，修复此前把 HTML 表格当段落、表格计数为 0 的漏计（实测 tseng2026：表格 0 → 10）。
- **质检面板**：新增「图注」「页眉页脚」行；未配对图注与残留行以琥珀色提示，警告明细带页码。
- 真实样本：tseng2026（77 页）表注 1 张配对成功、10 张符号表无图注显式计数；跑动页眉被识别且最终稿无残留。ferapontov1991 无图注、无 chrome 残留。

## 早前版本：v0.12.10（2026-12-19）

### PaperForge-ocr 借鉴第二批：Provider 原始块（含坐标）/ 阅读序基线 / 质检面板

- **Provider 原始块 IR**：质检读取转换时落盘的引擎原始 JSON（`.<slug>.json`），把 OXR `outputs.json.pages[].blocks[]`（`type`/`content`/`bbox`，按 `page_size` 归一化到 [0,1]）与 MinerU `content_list`（`page_idx`/`type`/`bbox`）统一为 `{ page, id, kind, bbox, space, text, order }`，写隐藏文件 `.rfocr.provider.jsonl`；页码统一为 1 基，与页锚一致。
- **阅读序基线**：逐页按 bbox 聚类左右栏（区间无重叠且两侧都有块 → 双栏），按「栏序 + y 升序」生成期望阅读序，统计 Provider 顺序中的倒退次数；结果进 `.rfocr.json` 的 `order`（检查页数 / 双栏页 / 倒退处数 / 最差页），倒退 >0 时产出 `reading_order_backward` 警告。只报指标，不改文稿。
- **桌面质检面板**：文献稿路径栏新增 OCR 状态 chip（绿/黄/红/灰 = 正常/注意/失败/降级），点击展开覆盖率、结构计数、Provider 块数（含坐标数）、阅读序指标与警告明细，并可「重新质检」。sidecar 缺失时显示「未质检」。iOS 暂未展示，随 WebDAV 同步读到同一份报告。
- 真实样本（ferapontov1991，26 页）：Provider 443 块全部含 bbox，26 页阅读序检查 0 倒退、0 双栏页（单栏论文基线）。

## 早前版本：v0.12.9（2026-12-18）

### PaperForge-ocr 借鉴第一批：结构化体检 / 原生文本覆盖审计 / PaddleOCR 可靠性

- **结构化健康报告**：新增 `pdf_health` 命令与前端类型，保留乱码、围栏、`$$` 奇偶、公式结构、图片引用五项确定性检查；同时返回结构化状态与 Markdown 摘要。未配置 LLM 或关闭 AI 质检时也会执行，摘要仍写入转换稿旁的 `.log`。
- **PDF 原生文本覆盖审计（只读）**：用 PyMuPDF 逐页提取原生文本行，归一化大小写、连字、引号、空白与 Markdown 标记后核对最终稿；跨页重复行不进入分母，长行采用首／中／尾窗口降低局部 OCR 差异误报。结果只标记「疑似缺失」并写入日志，**不自动补写或覆盖 OCR／LaTeX**；源 PDF 缺失、无文本层或 PyMuPDF 不可用时显式降级。融合稿通过转换事件里的源 PDF 路径定位，不会误找 `<slug>-fusion.pdf`。
- **PaddleOCR 可靠性**：提交、轮询与结果下载尊重 `Retry-After`（秒数／HTTP 日期，封顶 120 秒），无该头时沿用 5／10 秒退避；结果地址兼容 `resultUrl.jsonUrl`、`resultJsonUrl` 与字符串 `resultUrl`，下载先检查 HTTP 状态。手写流程继续使用方向识别与去畸变参数。
- **本地取消**：PaddleOCR 任务的右下角进度气泡新增「取消」——停止本地轮询与自动重试，不删除导入文件；已发出的单个 HTTP 请求需等待返回，已提交的云端 job 不保证被服务端撤销。iOS 共享调用获得字段兼容与退避修复，本轮不改变 iOS UI。
- **固定数学回归基线**：新增入库夹具与 `npm run test:math`，锁定 3 页页锚、4 个显示公式、0 个 KaTeX 错误、标题／定理围栏、公式标签与两处交叉引用、正文保留和归一化幂等性；保留 `stitch-check.mjs` 与真实文献 `mdast-repro.mjs` 两条回归链。

## 早前版本：v0.12.8（2026-12-17）

### 未闭合 $$ 开栅栏缝合（Zed / mdstitch 思路借鉴，mdast 归一化层预处理）

调研 Zed 1.0 的 Markdown 渲染架构后落地的可借鉴点：mdstitch 的「解析前把输入缝合成合法语法，中间态永远 well-formed」哲学。OCR / AI 修复稿丢失 display 公式闭栅栏时全文 $$ 成奇数——实测 micromark 会把行首未闭合 $$ 之后**跨空行**的全文（页锚、标题、正文）吞进 math 节点直到 EOF，阅读模式整页标红。新增 `stitchUnclosedDisplayMath` 预处理（`mdastNormalize.ts`，解析前运行）：

- **尾部是干净公式体**（无空行/页锚/标题/围栏、看像公式）→ 补闭栅栏成 display 块；段中开栅栏（同行前有字）先把前文拆成独立段再缝合；尾行 `{#eq:…}` 标签剥出跟在闭栅栏后（引擎原生形态）
- **行首开栅栏但尾部脏** → 开栅栏转义成字面 `$$`，其余内容原样保留——降级原文，绝不让解析层吞稿
- **段中开栅栏 + 脏尾部** → 原样不动（micromark 本就当字面文本渲染，零风险）
- 围栏代码块内的 `$$` 不参与计数；缝合自身失败兜底原样进解析；全程幂等
- 新增回归脚本 `scripts/stitch-check.mjs`（16 项）；`scripts/mdast-repro.mjs` 补 banner 修 yaml CJS interop；8 篇真实文献回归通过
- **iOS v0.8.2 同步**：共享阅读管线随包获得本修复；同版合入远端 iPad 常驻导航 v0.8.1 内容

### 侧栏与编辑器路径导航对齐 iOS / 停靠坞交互补齐 / 快照仓库自愈

- **侧栏最近图标语义化**：最近行按文档所属类型出图标（`literature/` → 书、`notes/` → 笔记本，其余按扩展名），与 iOS v0.8.2 同口径
- **撤除「最爱」分区**：项目星标仍可在项目右键菜单设置；侧栏统一用「收藏」呈现文件/目录收藏（原「收藏页面」更名），与 iOS 两端一致
- **全库同步入口**：「项目」分区标题右侧新增 WebDAV 同步按钮（位于打开项目目录按钮左侧），打开现有 SyncDialog（默认全部项目）
- **停靠坞**：新增六点拖动手柄（纵向停靠时旋转）；拖动中按位移主方向实时横/竖切换；按药丸实测尺寸钳制，拖动过程不越出工作区；松手仍按阈值磁吸并持久化
- **编辑路径面包屑（同级跳转）**：每个层级节点可点，弹出该节点父目录下的同级条目（排除当前打开文档）——文件直接切换、目录打开画廊；与 iOS 文档页路径栏同语义
- **快照仓库自愈**：`git_status` / `git_snapshot` / `git_log` 读取前检测项目根 `.git`，缺失时自动初始化（`git init` + 本地兜底身份 + 空基线提交），修复导入/旧项目“读取快照历史失败：not a git repository”，也避免误操作父级仓库

## 早前版本：v0.12.7（2026-12-16）

### AppFlowy UI/UX 借鉴三件套：具名视图页签 / 可见属性面板 / 面包屑＋☆收藏

调研开源 Notion 替代品 AppFlowy 后落地的三个借鉴点（全部在目录画廊，纯前端）：

- **具名视图页签**：画廊工具条下方新增一排视图页签——「默认」+ 任意具名视图（每目录最多 6 个）。每个视图各自记忆 列表/卡片、排序、手动顺序、栏配置；「＋ 存为视图」把当前显示存为新页签，单击切换、双击重命名、悬停 × 删除。存储：桌面专用 `.rfviews.json` 存全量列表＋激活指针；`.rfview.json` 仍只写激活视图的 iOS 形状——**iOS 与旧版桌面读写完全不受影响**（iOS 改视图会作为最新编辑并入激活视图）
- **可见属性面板**：列表模式工具条新增「可见属性」按钮（滑杆图标）——弹层里每栏一个眼睛切显隐、↑↓ 调顺序、一键重置。中间三栏（关联笔记/导入日期/作者）可隐藏可排序，名称栏不可隐藏；栏宽改按栏 id 存储（旧数组格式自动迁移），拖拽调宽逻辑不变
- **面包屑＋☆ 收藏**：画廊标题换成可点面包屑「项目名 / 一级 / 二级」，逐级点击直达；右侧 ☆ 一键收藏当前目录（黄色实心=已收藏）。收藏存储抽成共享模块 `lib/favorites.ts`（侧栏「收藏页面」与画廊 ☆ 同一份数据、事件同步）；**收藏现在可以是目录**——侧栏点击目录收藏直接开画廊，磁盘清理同时保留目录收藏
- **行内「就地导入」**：列表底部常驻虚线占位行「＋ 导入文件到此处…」（AppFlowy 看板列底 + New 的借鉴），不用回到工具条
- **iOS v0.8.1 已移植并进一步对齐桌面交互**：命名视图页签/存为视图/长按改名删除进子目录画廊，与桌面同写 `.rfviews.json` + `.rfview.json` 双文件、排序改嵌套 `{key,dir}` 同构（解码兼容 iOS 旧扁平格式）；面包屑行 + ☆ 目录收藏 + 侧栏「收藏」分区直达；iPad 侧栏开关与全局悬浮工具条全层级常驻，AI 助理独立开关、全库同步移到「全部项目」加号旁、两端移除「最爱」；列表模式改为桌面同构表格（可排序、无封面截图），翻卡 md facet 显示文稿微缩页。边界：栏配置/手动排序 `order`/项目根目录页签为桌面专有，iOS 忽略；iOS 收藏存本机 UserDefaults 与桌面 localStorage 各自独立

## 早前版本：v0.12.6（2026-12-16）

### 画廊翻卡「停留不停翻」根治（WebKit preserve-3d 老坑回补）

- **症状**：卡片浏览点一下翻卡按钮，卡片翻到背面后如果鼠标不移开，就会不停地翻；移开鼠标才停
- **根因**：翻卡的两面同时也是 `.rf-gallery-card`，这个类有 `:hover { transform: translateY(-1px) }` 悬浮位移过渡。点击后 `.is-flipped` 切换两面 pointer-events，hover 跟着鼠标「搬」到背面；背面获得 hover 时 transform 过渡开始跑，而 WebKit 对 preserve-3d 合成上下文会因子元素的 transform 过渡**反复重启父级的 rotateY 过渡**（v0.11.96 栽过同一坑），父级那 320ms 旋转被无限重播，视觉上就是不停翻
- **修复**：`.rf-flip` 内禁用卡片面的 transform 过渡与悬浮位移（`.rf-flip .rf-gallery-card` 守卫），边框/阴影的 hover 反馈保留——hover 不再触发任何子级 transform 过渡，重启链条断掉；JS 翻面逻辑不动
- **教训**：v0.12.4 改回 preserve-3d 时注释断言「点击驱动、与 hover 无关所以安全」——其实两面残留的 hover 位移过渡照样喂 WebKit 这个 bug；preserve-3d 翻面的安全前提是「翻卡器内任何子元素都不得有 transform 过渡」

### 同步 GitHub 最新（tigertooth4/ResearchFusion d52f425，用户已推）

- **单次半圈翻转**：旋转角改由内联 transform 累计（spin×180°），不再「转到 180° 再转回 0°」；背面的下一 facet 在转完半圈、背对用户之后才换内容，可见面内容不再跳变
- **Fusion 旧标注兼容**：v0.12.5 之前拉取的 annotations.md 写作「- 🟡 ：「引文」」（无类型词），旧解析把空类型滤掉导致「一条都没融合」；类型标签改为可选、空类型按高亮处理
- **Fusion 空结果提示**：气泡补充另两种可能原因（无高亮条目 / 目录缺主文稿）

## 早前版本：v0.12.5（2026-12-16）

### Annotation Fusion：Zotero 高亮按颜色染进转换稿（停靠坞新按钮）

- **Fusion 按钮**：工具停靠坞新增「融合」按钮（lucide-blend 两圆交叠图标）——点一下扫描全项目 `literature/*/annotations.md`（Zotero 标注），把每条高亮/下划线/文本框引文按圆点颜色匹配进对应转换稿，气泡通知汇总「N 篇 M 条标注，匹配 X、未匹配 Y」
- **sidecar 设计，不污染源文件**：匹配产物是主文稿旁的 `.<stem>.rfhl.json`（引文+颜色+匹配状态）——PDF 重转换后重跑一次 Fusion 即恢复高亮；md 源里没有任何染色标记，编辑器源码视图干净
- **渲染期注入**：阅读页与编辑模式预览在图片注水后按 sidecar 对 DOM 做引文再匹配，包 `<mark class="rf-hl">`（背景 = color-mix(标注色 40%, transparent)，深浅主题均可读）；跨行内元素的引文按文本节点切段染色，pre/code/.katex 跳过
- **匹配口径**：去全部空白后的子串匹配——吸收 PDF 文本层与转换 md 的换行/折行差异；annotations.md 超 200 字的截断引文（… 收尾）剥掉省略号按前缀匹配；每条引文最多染 8 处
- **annotations.md 定级附加文件**：Bundle 模型的主文稿/Markdown facet 选择（`mainMdItem`）显式排除 annotations.md——翻卡永不出现，只在省略号菜单/内容抽屉作「标注」aux
- 已知边界：Fusion 后已打开的文稿需重新打开（或触发重渲染）才显示染色；Zotero 标注文本与转换稿差异过大（OCR 改写）时可能未匹配，汇总里有计数

## 早前版本：v0.12.4（2026-12-16）

### 侧栏布局与交互十一项批（桌面，配套 iOS v0.7.9）

- **侧栏整体上移**：顶部占位 44px 压到 4px，查找/最近/最爱/项目整体上移；查找行与右侧内容区左上角的收起侧栏按钮同高（两行中心都 ≈ 19px）
- **「项目」标题加粗**：`.notion-sidebar-heading .notion-sidebar-label` 置黑体，与最近/最爱的灰标签区分层级
- **树箭头改为「代替」**：v0.12.3 是箭头叠放在图标上——现悬停时 `>` 直接**替换**目录图标（图标隐藏），移走恢复；条目（Bundle）行同规则
- **展开常驻向下箭头**：目录一旦展开，箭头常驻显示且朝下（不再只悬停可见），收起后才恢复图标
- **仅非空目录可展开**：空目录悬停不出现 `>`（槽位带 `is-empty` 类），图标原样——避免点了没反应的错觉
- **最爱分类可逐级展开**：最爱项目行升级为项目行同款图标槽——悬停星号换 `>`，点击选中该项目并在最爱下展开其目录树（与项目分类行为完全一致，独立手风琴状态）
- **AI 悬浮按钮撤除**：v0.11.98 的 AiFab 全局去掉——停靠坞已有「问 AI」，悬浮按钮重复且遮挡内容（AiFab.tsx 文件保留，需要时恢复引用即可）
- **停靠坞按钮失灵修复**：根因是药丸容器在 pointerdown 阶段 `setPointerCapture`——WKWebView 会把后续 click 重定向到捕获元素（药丸），按钮 onClick 永远收不到（Chrome 无此现象，故此前没暴露）。改为越过 5px 拖动阈值确认是拖拽才捕获指针，纯点击不捕获
- **翻卡旋转效果**：弃用 v0.11.99 的交叉淡入淡出（用户评「闪两下就翻了」），改回 preserve-3d + rotateY(180°) 真翻面——现在翻面由点击切换类驱动（有 flippingRef 锁），与 hover 无关，v0.11.99 担心的 WebKit 动画重启不再适用；背面加 pointer-events 兜底
- **列表模式栏宽可拖拽**：画廊列表的六栏（柄/名称/关联/日期/作者/操作）改为定宽网格，表头栏右缘有拖拽柄，拖动栏间分界时左右两栏一增一减保持总宽；宽度持久化（`researchfusion.dirGallery.listCols`），有最小宽度约束

## 早前版本：v0.12.3（2026-12-16）

### 侧栏交互与卡片版式修订（用户七条批）

- **收起侧边栏崩溃修复**：v0.12.2 的早退 `return null` 在停靠坞 hooks 之前——收起时 hooks 数量突变触发 React 整树崩溃（界面全空、只能重启）。早退移到全部 hooks 之后；顺带侧栏收起时停靠坞保持常驻（v0.11.89 语义）
- **目录树悬浮箭头**：每一级目录行与项目行同构——平时显示目录/条目图标，悬浮行时图标换成 `>`，点击展开（箭头旋转向下）、再点收起，移走恢复图标；条目行的箭头只控制树展开，打开文稿仍是行单击
- **收起按钮挪位**：自侧栏红绿灯占位区移到右侧内容区左上角；旁侧「新建页面」按钮撤除（新建走停靠坞，新增/添加项目走项目栏 folder-plus，均已有入口），标签条左内边距常态让位
- **停靠坞精简**：撤除六个低频图标按钮（@拉取/补全引用/规范化命名/核查/汇总Bib/重建索引）——图标化后看不出作用（用户报「没有实现的按钮」）；Rust 命令与管线保留，需要时一键恢复
- **卡片版式重排**：facet 类型气泡挪封面左上角；封面右上角为 layers 翻卡按钮（lucide-layers，替代原上下箭头， facets<2 置灰）；卡片信息区改为三行——标题 / @slug 气泡与省略号菜单同一行 / 类型·作者·导入日期信息行；容器（目录）卡片同构对齐
- **@slug 气泡**：卡片逐条列出引用该条目的笔记（`@笔记名` 胶囊，最多 3 个 +N，悬停看全名），与桌面列表「关联笔记」同口径
- **Markdown 封面缩略**：新增 `.rf-md-thumb` 专属排版（8.5px 基准、标题 9~11.5px）——原先套用正文排版（h1≈40px）在 112px 封面里标题必被裁掉，现在标题与首段都能露出

## 早前版本：v0.12.2（2026-12-16）

### 第三阶段：悬浮工具停靠坞磁吸四边（右工作区内）

- **拖动范围**：按住药丸可在右侧工作区任意拖动，中心点始终钳制在工作区边界内（v0.11.98 只能相对底部锚点平移，可拖出界）
- **磁吸停靠**：松手时距某边 ≤56px 即磁吸到该边并居中；停靠上/下边为横向工具栏，左/右边自动转为纵向工具栏，均离边缘 12px
- **持久化**：存停靠边或悬浮位置的比例坐标（`researchfusion.toolsDock.v2`），窗口缩放、侧栏拖拽、AI 面板开合后停靠坞自动重新居中/保持相对位置
- **实现**：挂载点 `.notion-tools-dock` 铺满主工作区（pointer-events 全交药丸），药丸绝对定位 + `translate(-50%,-50%)`，非拖动时 180ms 过渡完成磁吸动画；纯前端，Rust 未动

## 早前版本：v0.12.1（2026-12-16）

### 第二阶段：元数据层 / 完整列表栏 / 排序与拖曳 / Markdown·视频缩略图 / 任意 facets 顺序翻卡

- **三层元数据落档**（`src/lib/bundleMeta.ts`，`Design.md` §3.2 已同步）：内容 Bundle 首次被画廊陈列时写入 `.rfbundle.json`（`{version,kind,importedAt,dateSource}`，不覆盖既有）；每个目录的视图状态（列表/卡片、排序键与方向、手动顺序）持久化到 `.rfview.json`；派生数据（关联计数、日期、作者）运行期计算，不入盘
- **列表栏补全**：引用名 / 关联笔记数（扫描 `notes/**/*.md` 的 front matter `refs` + 正文 `@slug`，排除 eq/fig/thm 等内部坐标前缀，按不同笔记文件计数）/ 导入日期 / 作者气泡（优先级：元数据 → BibTeX `author={...}` 解析 → front matter authors/author）。无导入时间的旧条目按最早文件时间回退，日期前加「~」标注，鼠标悬停说明「未记录导入时间」
- **排序与拖曳**：表头点击排序（引用名/关联笔记/导入日期/作者，再点切换方向；日期默认降序）；切到「手动」排序后可按 ⠿ 手柄拖曳行调整顺序，顺序存入 `.rfview.json`
- **Markdown 缩略图**：以阅读管线渲染正文（公式 KaTeX、图片水合），裁成卡片封面；**视频缩略图**：新增 Rust `media_data_url`（data URL，上限 32MB，覆盖 mp4/webm/mov/m4v），前端取首帧画到 canvas 生成封面
- **任意 facets 顺序翻卡**：正面始终显示 facets[pos]、背面预放下一个 facet；点击翻面图标 230ms 交叉淡化后 pos 前进——两张面无限循环通过全部 facets，仍无 3D 合成层
- **底层支撑**：`FsItem` 新增 `modifiedAt`（Unix 秒，递归取最早值作日期回退）；Rust 仅加字段与一个只读命令，未动转换管线
- 验证：tsc + vite build 通过；Rust 经 tree-sitter 语法解析 0 错误（沙箱 rustc 环境受限，cargo test 请在本机跑）

## 早前版本：v0.12.0（2026-12-16）

### 第一阶段：统一 Bundle 陈列模型（桌面版）

按新规划把目录/条目识别从画廊特例收拢成统一模型（`src/lib/bundleModel.ts`）：所有目录都是**容器 Bundle**（点击进入下一级），文献/笔记/AI 问答/想法/计算/写作/动画/单文件都是**内容 Bundle**（带 facets 与 auxiliary）。

- **列表统一**：容器与内容条目同列显示类型气泡（目录/文献/笔记/AI 问答/计算/写作）与 facet/辅助文件计数；每行右侧改为统一省略号菜单，替代原先散落的「文稿/扫描稿/导出…」按钮。
- **卡片统一**：正面为视觉 facet 封面（PDF 首页/图片/类型图标），只有右上角翻面图标负责翻面；背面列出 facets 与辅助文件，可直接打开，或一键「导出全部 / 查看内容」。沿用 v0.11.99 的 visibility 交叉淡化，无 3D 合成层。
- **统一菜单与内容抽屉**：省略号菜单集中承载 facet 打开、辅助文件打开、逐项导出、全部导出；「查看 Bundle 内容」抽屉按 Facets/Auxiliary 分组显示内部文件，可打开或单独导出。
- **通用导出命令**：新增 Rust `bundle_export_selection`，按条目所在目录精确导出选定的 facet/aux 文件（路径越界校验、保留相对层级）；目录型条目的「全部导出」沿用既有 `bundle_export(all)`。
- **设计规格落档**：`Design.md` 新增 §3.2「统一 Bundle 陈列模型」，作为后续 iPad/iPhone 推广的数据与交互约定。

## 早前版本：v0.11.99（2026-12-16）

### 画廊翻卡重写：彻底根治「悬停空转、背面按钮选不中」

- v0.11.96 用 `pointer-events` 修补无效——根因是 WebKit 的 `preserve-3d` 合成：3D 翻面上下文里任何 hover/过渡都会反复重启 rotateY 动画（鼠标停留就一直转），3D 面的 hit-test 也不吃 `pointer-events` 补丁（背面按钮仍被藏面压住）
- 现弃用 3D 翻面，改为**平面交叉淡入淡出**：正面淡出缩小、背面延迟 60ms 淡入；`visibility:hidden` 的面天然不参与 hit-test，无任何合成层依赖，两个老毛病同时根除
- 交互不变：点卡片翻面、点背面预览翻回，背面操作按钮（打开/导出等）翻面后立即可点

## 早前版本：v0.11.98（2026-12-16）

### 浮动入口去重 + 工具停靠坞可拖动

- **只有一个 AI 浮动钮**：撤掉 ChatPanel 收起时自带的白色浮动按钮（与 v0.11.95 的 AiFab 重复，右下角曾同时出现两个）；AI 圆形悬浮按钮改为常驻（不限项目是否打开），无项目时也能问 AI
- **底部工具停靠坞可拖动**：按住工具条药丸拖到窗口任意位置（5px 阈值区分点按与拖拽，条上按钮照常点击），位置记忆、重开保持；默认可拖回底部居中附近

## 早前版本：v0.11.97（2026-12-16）

### 构建配置：跳过 DMG 打包（macOS 26 AppleScript 兼容）

- `bundle.targets` 由 `"all"` 改为 `["app"]`：新版 macOS（ Tahoe 26 起）修改了 AppleScript/hdiutil 行为，tauri 的 `bundle_dmg.sh` 在 Finder 排版步骤必报 `-2741 预期是行的结尾，却找到类名称`，导致构建在最后的打包阶段失败（应用本体早已编译完成）
- 现在 `npm run tauri build` 只产出 `ResearchFusion.app`（`target/release/bundle/macos/`），拷到「应用程序」即可用，构建必成功
- 若日后需要 dmg 安装镜像：`CI=true npm run tauri build`（跳过 Finder 排版、产出无样式 dmg）或等 tauri 上游适配新系统

## 早前版本：v0.11.96（2026-12-15）

### 画廊卡片修复：缩略图 + 翻卡不再空转

- **卡片显示缩略图**：条目卡片封面按 页图 → 扫描版 PDF 首页（pdf.js 渲染，缓存复用）→ 主题图标的顺序取图，PDF 文献不再只显示图标
- **修复翻卡后悬停「一直转」**：WebKit 的 `backface-visibility` 只藏视觉不藏点击——翻面后被隐藏的正面按钮仍吃 hover/点击，其位移过渡又让 3D 翻面动画反复重启。现在隐藏面彻底退出指针事件、翻卡内卡片不做 hover 位移
- **修复背面按钮选不了**：同上根因，隐藏正面不再压住背面，文稿/扫描稿/导出按钮可正常点按

## 早前版本：v0.11.95（2026-12-15）

### AI 助理改为圆形悬浮按钮（可拖到任意位置）

- 侧栏底部「AI 助理」行撤下，换成右下角**圆形悬浮按钮**（✨ 渐变圆形），项目打开时常驻于内容上方
- **可拖动**：按住拖到窗口任意位置，5px 阈值区分点按与拖拽；位置按「距右/距下」记忆（localStorage），窗口缩放后自动钳制在可视区内
- 点击＝展开/收起 AI 助理面板（展开时自动聚焦输入框）；停靠坞「问 AI」与 ⌘J 保持不变

## 早前版本：v0.11.94（2026-12-15）

### 四大候选特性落地（AI 独立入口 / 子目录导入 / 列表·卡片画廊 / Bundle 逻辑打包）

按手稿候选特性清单一一实现，桌面与 iOS 同步：

1. **AI 按钮独立出来**：侧栏底部常驻「AI 助理」入口＋停靠坞「问 AI」＋⌘J，展开助理面板并聚焦输入框；新增快捷指令条（项目问答 / 解释选中 / 润色选中 / 总结当前文档 / 头脑风暴），一键填入、可改后再发。
2. **在项目的子目录里导入文件**：任意目录右键「导入文件到此处…」（停靠坞与画廊工具条可导入到根目录），多选 PDF/图像拷入该目录后自动渲染成 Markdown——PDF 走全文转换管线、图像走手写识别管线，进度在右下角气泡可见。
3. **子目录列表、卡片两种显示**：目录双击或右键「打开画廊」，主栏切换为画廊视图；列表/卡片一键切换（全局记忆偏好）；卡片模式条目以翻页卡呈现（正面封面＋标题，点击翻面看扫描预览与 文稿/扫描稿/导出 操作）。
4. **Bundle 逻辑打包**：literature/notes 下的条目在目录树中像 Mac 的 App 一样整体呈现——书/笔记本图标、内部子文件默认隐藏、单击直接打开主文稿；右键条目可 打开文稿 / 打开扫描稿 / 导出（Markdown·扫描 PDF·页图·BibTeX·全部）/ 查看日志 / 显示包内容。磁盘目录结构不动，WebDAV 同步与 git 历史不受影响。

新增 Rust 命令：`pick_files`（多选）、`proj_import_files`（拷入子目录、重名自动避让）、`bundle_export`（按格式导出条目内容）。验证：cargo 测试全绿、tsc + vite build 通过。

## 早前版本：v0.11.93（2026-12-12）

### 共享层：Zotero 在线库 400 修复 + 两段式缓存（配合 iOS v0.6.23）

- **修复 HTTP 400「Invalid itemType '-note'」**：顶层条目查询原来拼 `itemType=-attachment || -note`，Zotero 服务器不接受 `||` 连接的多个否定类型；改为只带 `-attachment`，笔记等带 parentItem 的子条目由客户端剔除，列表结果不变
- **两段式缓存落盘**：全量抓取附件路完成后先落 `complete=false` 半成品缓存，顶层路成功再补全——顶层路中途失败重试不必重下大附件表（iOS 缓存路径使用，桌面全量路径同样不再向服务器发非法查询）
- Rust 343 项测试全绿（新增：单否定查询+笔记剔除、顶层失败落半成品、半成品恢复）

## 当前版本：v0.11.92（2026-12-12）

### 共享层：Zotero 大库抓取提速——分页 4 路并行 + ?since= 增量同步（配合 iOS v0.6.22）

- **分页并行化**：全量拉取首页拿到 `Total-Results` 后，剩余页按官方并发上限 4 路并行（桌面「Zotero 在线库」全量列表直接受益）；服务器不给该头自动退回串行
- **`?since=` 增量同步设施**（iOS 缓存路径使用）：只拉上次版本后修改的条目 + `/deleted` 删除清单，本地按键合并，增量失败自动回退全量
- **传输瘦身**：两路列表请求加 `include=data`，裁掉未使用的 meta/links 字段
- 桌面 UI 无变化；Rust 340 项测试全绿

## 当前版本：v0.11.91（2026-12-12）

### 共享层：Zotero Web API 条件请求缓存 + 限流退避 + 中文错误引导（配合 iOS v0.6.19/v0.6.20）

- `ZoteroItem` 新增 `publication_title` / `doi` 两字段（桌面本地 sqlite 快照不含这两列，构造点填空串，桌面界面不展示）
- `zotweb.rs` 新增 `journal_of`：出处按 publicationTitle → proceedingsTitle → bookTitle 回退
- `zot_get_raw` 底层重构：支持 `If-Modified-Since-Version` 条件请求头；遇 429 按 `Retry-After` 退避重试（≤2 次、单次封顶 8 秒）；新增 `zotero_web_list_cached_work`（304 用缓存、200 回写，桌面暂不走缓存路径，iOS 在线库使用）
- `zot_err` 统一 Web API 错误文案：403 提示前往 zotero.org → Settings → Feeds/API 创建/检查只读 Key，429 提示稍后再试——桌面「补全缺失引用」走 Web API 时直接受益
- 验证：cargo test 335 全绿（本轮仅版本号变动，沿用该结果）；tsc + vite build 通过

## 当前版本：v0.11.90（2026-12-11）

### 共享层：WebDAV Zotero 备份列表 Range 探测附件文件名

- 配合 iOS v0.6.18：`zotero_dav_list_work` 列表后对每条 zip 发 HTTP Range 请求（末尾 16 KB），从 zip 中央目录解析出内部 PDF 文件名填入 `pdf_name`（`ZotDavItem.pdf_name`）——WebDAV 备份本身没有标题元数据，文件名即「作者 - 年份 - 标题」；6 路并发、最多 400 条，服务器不支持 Range（回 200）时立即断开回退 None，绝不整文件下载
- `DavClient` 新增 `get_tail(path, len)`（206 取尾部窗口 / 200 回 None / 其他报错）
- 桌面界面仍未开放此入口（共享代码就绪）；新增 2 个单测，cargo test 330 全绿

## 当前版本：v0.11.89（2026-12-11）

### 项目工具悬浮停靠坞常驻

- **问题**：底部悬浮工具栏（git 快照历史 / Zotero 导入 / 手写导入 / 新建文件等）自 v0.11.68 起只在「活动项目行处于展开状态」时显示；项目行一折叠（或选中项目但未点展开尖号）整条工具栏就消失，找不到入口
- **修复**：停靠坞改为常驻——只要有活动项目就显示，与项目树展开状态无关
- 连带处理：停靠坞的「新建文件」按钮的内联输入框在侧栏文件树里，若侧栏已收起或项目行折叠会看不到输入框；现在点击该按钮会先自动展开侧栏并展开活动项目，再落输入框
- 验证：Rust 未改动（跳过 cargo test）；tsc + vite build 通过

## 当前版本：v0.11.88（2026-12-11）

### 侧栏一级子目录语义图标

- 侧栏文件树中，项目的一级子目录按名称映射为 Lucide 图标（24×24 视口、2 描边、渲染 14px，与文件夹图标视觉粗细一致，颜色仍继承主题强调色）：`literature` → book-open（翻开的书）、`notes` → notebook-pen（笔记本+笔）、`ai-chats` → messages-square（对话气泡）、`ideas` → lightbulb（灯泡）、`computation` → sigma（Σ，符号计算）、`writing` → pen-line（笔+线）
- 仅当 `depth === 0` 且目录名匹配时启用；二级及更深目录（如 `literature/xxx1983`）继续使用原来的开合文件夹图标，未知一级目录也回退文件夹图标
- 展开/收起不影响这些固定图标（书籍等本身无开合语义）
- 验证：Rust 未改动（跳过 cargo test）；tsc + vite build 通过

## 当前版本：v0.11.87（2026-12-11）

### 共享层新增 WebDAV Zotero 备份直取（iOS v0.6.14 开放入口）

- **背景**：Zotero 导入的元数据走 api.zotero.org、全文走 WebDAV zip；但条目没同步到 zotero.org、或 API Key 不可用时，在线列表为空。WebDAV 备份（`zotero/<uid>/<key>.zip`，兼容标准 `zotero/<key>.zip`）本身即可作为导入来源
- **新增**（`zotweb.rs`，桌面与 iOS 共享）：`zotero_dav_list_work` 列出备份里全部附件 zip（key/大小/修改时间，新→旧）；`zotero_dav_import_work` 直接取 zip → 解出 PDF → 按 Zotero 默认文件名「作者 - 年份 - 标题」解析元数据建 `literature/<slug>/` 三件套（paper.md 带 `source: "zotero-webdav:<path>"` 标记，重复导入先查标记直接判 already，不重复下载）；桌面界面本轮不开放入口，iOS v0.6.14 在「从 Zotero 导入」面板提供「WebDAV 备份」选项卡
- **验证**：新增 3 个单测（两种布局混排列表、文件名三段解析、端到端导入＋重复导入短路），cargo test 全绿

## 当前版本：v0.11.86（2026-12-11）

### 修复 Zotero 误填邮箱/用户名导致 400 Invalid user ID

- **症状**（iOS 实测截图）：从 Zotero 导入报 `Zotero API HTTP 400 Bad Request（https://api.zotero.org/users/tigertooth4@gmail.com/items?...）: Invalid user ID`——设置里的 Zotero User ID 填成了邮箱，被原样拼进 `/users/{id}` 路径
- **修复**（`zotweb.rs`，桌面与 iOS 共享同一份实现）：`resolve_user_id` 现在只接受**纯数字**的配置值；留空或误填邮箱/用户名时一律改用 API Key 调 `/keys/{key}` 自动解析出数字 userID，桌面端同样受益
- **验证**：新增单测 `non_numeric_user_id_falls_back_to_key_resolution`（邮箱配置必须走 `/keys` 解析）；cargo test 全绿。iOS 端同一修复随 v0.6.13 发布（另含封面「更换封面」按钮文字被裁剪修复与设置页提示语更新）

## 当前版本：v0.11.85（2026-12-10）

### AI 问答用户气泡支持 LaTeX

- **用户气泡也渲染公式**：此前只有 AI 回答与流式输出走 Markdown/KaTeX 管线，用户消息是纯文本，粘贴 `$...$`、`$$...$$`、`\(...\)`、`\[...\]` 只会原样显示。现在用户气泡同样经 renderMdHtml 渲染，公式、行内代码、列表与强调底色的气泡背景（含深色主题）一致工作，长公式在气泡内横向滚动，系统消息仍保持纯文本
- **验证**：TypeScript 与 Vite 生产构建通过；Chromium 实测用户气泡、AI 气泡与流式输出的行内／显示公式均为 KaTeX 成稿，浅色与深色主题下对比度正常，超长 display 公式横向滚动不撑破气泡，控制台 0 错误。本轮未修改 Rust，未重复运行 Rust 测试

### 编辑模式 Frontmatter 等宽与文件类型图标（v0.11.84）

- **渲染编辑等宽**：Frontmatter 与可编辑正文复用当前 Typora 主题的正文限宽，支持 px、ch、em 及主题自带的宽屏媒体查询；不再出现正文居中收拢、属性区铺满全宽的情况。只作用于渲染编辑，不改变连续、分页、翻面对照或融合视图
- **代码宽度真正跟随主题**：设置 → 主题的「代码显示宽度 → 跟随渲染编辑」现在让代码外层采用同一主题限宽，Frontmatter 与 CodeMirror 正文始终同宽；640／720／840／960／1120／1280px 显式宽度仍即选即存，窄窗口自动收缩且无页面横向溢出
- **文件列表按类型显示图标**：新增统一扩展名映射，Markdown／文本使用 file-text，BibTeX 使用 quote，PDF、图片、代码、表格、数据库、压缩包、音频和视频各有对应 Tabler 图标，未知类型回退通用文件图标；项目树、最近文件与编辑器面包屑目录下拉共用同一组件，文件夹开合、项目图标和收藏星标保持不变
- **验证**：TypeScript 与 Vite 生产构建通过；Chromium 实测 10 套主题的渲染面 Frontmatter／正文左右边界一致，6 档显式代码宽度立即生效并写入设置，跟随模式与代码区内部等宽；1800／700／520px 三档视口无横向溢出。连续阅读 Frontmatter／正文均 760px、分页均 666px，控制台 0 错误。本轮未修改 Rust，未重复运行 Rust 测试

### 项目最爱随 WebDAV 与 iOS 同步（v0.11.83）

- **项目根元数据增加可选 `favorite`**：`.project-icon.json` 现在同时保存 `icon` 与 `favorite`，随既有 WebDAV 项目同步传输；旧文件没有 `favorite` 时保留本机原最爱状态，不会在升级后清空
- **两端同一份事实源**：桌面「设为最爱／取消最爱」先写项目元数据，成功后再更新列表；同步完成后重新读取。iOS v0.6.4 使用相同文件和字段，图标与最爱在两端保持一致
- **合并写防丢字段**：更换／清除图标与切换最爱都合并更新 JSON，不互相覆盖，也保留未来扩展字段；写入失败会显示错误，不制造仅界面生效的假状态
- **验证**：TypeScript 与 Vite 生产构建通过；项目元数据合并、最爱与图标双向保留、旧格式兼容及缺失文件回退共 4 组断言通过。本轮未修改 Rust，未重复运行 Rust 测试

### 项目树展开箭头与删除项目入口（v0.11.82）

- **单项目手风琴状态统一**：项目目录和左侧箭头共用唯一的展开项目根路径。展开 A 后直接展开 B，A 的目录与向下箭头会同时收起；通过项目名称或「最爱」切换项目时也不会遗留错误的展开图标
- **项目菜单新增「删除项目…」**：与原有「从列表移除…」并列。前者经明确确认后永久删除项目目录及其中全部文件，成功后才移除列表记录并关闭对应工作区；后者仍只移除列表记录，不动磁盘文件。删除失败会保留项目并显示错误
- **删除安全防护**：Rust 独立 `proj_delete` 命令拒绝文件系统根目录和非目录路径，不复用禁止删除根目录的文件级 `proj_remove`；新增实际临时目录删除、缺失目录报错、非目录拒绝及相邻项目不受影响回归测试
- **验证**：Rust 324 项通过、0 失败、1 忽略；TypeScript 与 Vite 生产构建通过。Chromium 实测 A→B 后 A 为右箭头且 `aria-expanded=false`、B 为向下箭头且目录展开；项目菜单同时显示两种移除/删除入口，取消确认和删除失败均保留项目，控制台 0 错误

### Notion 式 Frontmatter、属性写回与代码排版设置（v0.11.81）

- **全视图统一属性区**：连续阅读、分页阅读、代码、渲染编辑、逐页 PDF 翻面对照及融合视图共用同一个 Notion 式属性组件；字段名为灰色加粗并带类型图标，属性值统一对齐、无表格线，字段名悬停/聚焦出现灰色圆角背景，属性区与正文之间保留间距和细分隔线
- **属性直接存放在 Markdown 文首 YAML**：支持新增字段、修改字段名和值、删除字段；标量、行内/块状列表、中文字段、含冒号值及嵌套映射由统一 YAML 数据层解析和序列化，保持字段顺序与正文。数组按 YAML 流式格式编辑，`"Doe, Jane"` 不会被误拆；派生「引用」行只展示，不污染 YAML
- **正文唯一事实源不变**：属性编辑只替换 CodeMirror 文档的文首 YAML，沿用脏标记、600ms 防抖落盘与 git 快照链；连续、分页、渲染和融合视图同步更新。YAML 解析失败时保留源码和错误提示，避免坏 Frontmatter 被隐藏后无法修复
- **代码模式等宽与语法高亮**：合法 YAML 在代码区视觉隐藏、由上方共享属性区编辑，底层文档和正文偏移保持不变；代码属性区与正文等宽。设置 → 主题新增代码宽度（默认跟随渲染编辑，可选 640～1280px）与行距（默认跟随正文 1.7，可选 1.4～2.0），即选即存；补齐 Markdown 关键字、字符串、数字、布尔值和属性名等语法颜色，深浅主题均适用
- **精确对齐与键盘编辑**：分页属性区内容宽与纸面正文一致；标量支持 Enter 提交、Escape 取消，数组/嵌套映射支持 ⌘/Ctrl＋Enter 提交、Escape 取消，新增字段自动聚焦并选中属性名
- **验证**：Rust 323 项通过、0 失败、1 忽略；TypeScript 与 Vite 生产构建通过；15 项 YAML/引用键断言通过。真实 Chromium 回归覆盖连续、分页、代码、渲染、融合视图、深浅主题、字段新增/删除/取消/写后重读、代码宽度与行距保存；分页属性区与正文均实测 666px，融合视图均实测 764px

### 标签迁移、阅读四态与逐页 PDF 翻面（v0.11.80）

- **旧 `#exa` 完整迁移为 `#eg`**：⌘K「补全定理块标签（全库）」会把 `{#exa:1}`、围栏内 `#exa:1` 和裸 `{#exa}` 真正改写为 `#eg:…`，同稿 `[@exa:…]`、`@exa:…` 与裸引用同步迁移；目标键已占用时退 `eg:auto-N`，不制造重复键，第二遍执行逐字节不变
- **Dubrovin–Novikov 1984 环境补全**：例 1 获得 `#eg:1`，`Definitions. 1.` 识别为 Definition 1、提升为围栏并获得 `#def:1`，裸 `{#rem}` 补成 `{#rem:1}`；英文复数环境头与「环境词＋标点＋编号」在 Rust 回填、分页和连续渲染中统一识别，正文不再残留序号
- **连续/分页正文同源**：四种视图统一从 CodeMirror 当前正文刷新目标数据源，`setDoc` 同步更新分页与连续稿；同时修复快速打开文件时 `activeRef` 晚于读盘返回导致新正文被过期守卫误丢弃的竞态，页签与正文保持一致
- **两档主胶囊与上下文切换**：主按钮改为 `编辑｜阅读`；阅读时左侧显示 `分页/连续`，编辑时左侧显示 `代码/渲染`，⋯ 菜单与胶囊共用同一切换入口
- **分页逐页翻 PDF 原稿**：每页右上角翻转按钮只切换当前页，PDF 首次翻面才加载；背面由 pdf.js 渲染同页原稿，短 Markdown 页也按 PDF 自然高度完整展开。支持 Enter/Space、清晰焦点态、无 PDF/失败/页码越界提示及 `prefers-reduced-motion`
- **验证**：Rust 324 项通过、0 失败、1 忽略；1983/1984 实稿标签回填与幂等、四态往返、真实多页 PDF 第 2 页独立翻面、深浅主题、两条阅读链路 KaTeX 0 错误均通过；TypeScript 与 Vite 生产构建通过

### 环境编号、公式浮窗与侧栏六项修复（v0.11.79）

- **环境标签优先跟随论文原文**：原文 `Theorem 1` / `Corollary 1` → `#thm:1` / `#cor:1`；原文无编号时按该 kind 的顺序号补 `#prop:1`、`#prop:2` 等，只有候选编号已被占用才退 `auto-N` 兜底。旧稿里可安全迁移的 `auto-N` 会自动改成原文编号/顺序号，同文件的 `[@prop:auto-1]` 等引用同步改写；重复执行保持幂等
- **Ferapontov 1991 的注记与命题**：`REMARK.` 紧跟 `:::` 闭行、没有空行时此前会漏回填，现与显示层同口径识别，注记 1/2/3 等块都有标签气泡；后文原文 `REMARK 1.` / `REMARK 2.` 会预占编号，避免混排撞键。两个 `PROPOSITION.` 的旧 `#prop:auto-1/2` 迁为 `#prop:1/2`
- **Dubrovin–Novikov 1983 的推论**：论文块首原文是 `Corollary.`，没有印刷编号；它是该文第一个无编号 Corollary，因此补为 `#cor:1`，不再使用 `#cor:auto-1`
- **例子统一使用 `#eg:`**：新回填与结构化输出都用 `#eg:1` / `#eg:2`；旧稿 `#exa:…`、裸 `#exa` 及其引用继续兼容，不会重复补第二个标签
- **连续阅读公式引用浮窗与编号位置**：公式预览索引同时支持多行 `$$\n…\n$$` 和 Dubrovin 实际使用的单行 `$$…$$`，修复 chip 已生成但悬停查不到目标的问题；编号从公式后的独立段落并入 display 公式容器，保持右侧显示并相对公式垂直居中，不再因段落 margin 偏下
- **侧栏「最爱」**：原项目「收藏」区改名为「最爱」，挪到与「最近」同级的位置，顺序为「最近 → 最爱 → 项目」；项目右键菜单同步改为「设为最爱 / 取消最爱」。项目内的「收藏页面」区保持不变

### 阅读渲染六修复（v0.11.78）

- **参考文献浮窗背景**：连续阅读模式悬停 `[@ref-1]` 的浮窗之前是透明背景、与正文叠在一起看不清——`.paper-card` 复用到阅读视图时 CSS 变量（`--paper-*`）只在分页阅读作用域有定义，现全部补上回落值（深浅主题都正常）
- **公式引用浮窗**：`(@eq:auto-1)` 这类引用之前只把 `(@eq` 进了气泡、编号落在气泡外，悬停出不了浮窗——@ 补全正则排除 Pandoc 前缀（`eq:`/`thm:`/`lem:`…）后，新增 eqref 悬停通道：悬停公式引用 chip 直接弹出该公式的渲染预览浮窗
- **补全标签重复嵌套**：「补全定理块标签」多做一次就多套一层围栏——根因是围栏体递归渲染时又重新启用段落提升，现已带 `{promoteEnv:false}` 并剥掉首行环境引导词（`Theorem 1.` 等）；Rust 回填侧补混合文档幂等测试（连跑两次输出逐字节一致）
- **默认分页阅读**：带页标注释（`<!-- page N of M -->`）的 markdown（如导入的论文根目录稿）打开时默认进分页阅读模式，不再落入连续阅读
- **侧栏去掉「新建项目」按钮**：项目大类标题右侧只保留「打开项目目录」
- **带编号公式的大面积渲染错误**（Ferapontov 1991 实测）：`$$\n…\n$$ {#eq:auto-N}` 这种「闭栅栏同行带标签」的行被 micromark 当成**带 meta 的开栅栏**——要么标签吞进公式体（stringify 时栅栏升级成 `$$$`），要么整节点变成吞稿怪物把后文散文全吞进公式（一个标签错位的拉链式级联，越到文末越惨）。修复：mdast 归一化在 parse 前把这类行拆成 `$$\n{#eq:x}`（与渲染层 pre-fencesToHtml 拆分同口径，幂等）；规则 4 同步识别这种闭行（标签拆成独立段跟在块后）；新增 `.md-eqtag` 独占行的右对齐样式（公式编号贴行右）

### 侧栏小改三处（v0.11.77）

- **Recent → 最近**：最近访问文件区的节标题中文化
- **打开项目目录**按钮换 lucide-folder-plus 图标（原 ＋ 字形），**新建项目**按钮换 lucide-package-plus 图标（原 ✦ 字形）——项目节标题右侧两个 22px 操作键

### 阅读模式三项修复 + 默认分页阅读（v0.11.76）

### 阅读模式三项修复 + 默认分页阅读（v0.11.76）

- **分页阅读：参考文献引用修复**：`[@ref-1]` 不再裸出成 `\<span class="xref…` 代码文本——根因是 mdast 规范化层 remark-stringify 把 `[` 过转义为 `\[`，下游 token 化把转义括号当字面量；现规范化层统一反转义 `\[@`，cite/bref token 化也只认未转义的 `[`（两处独立修复，可防回归）
- **分页阅读：启发式段落块也有标签气泡**："Definition 1. …" "注记 3. …" 这类无围栏的纯文本环境段落在分页阅读模式下同样建块并带气泡——行尾显式标签（回填写入的 `{#def:1}`）或原文编号（Definition 1. → `#def:1`）给出标签；**Rust 回填同步扩展**：保存时对启发式段落注入 `{#def:1}` / 裸 `{#cor}` / `{#def:auto-N}`（段落首行才注入、指针句与「例如，…」守卫、proof 等非 xref 围栏正文跳过、编号撞车保守跳过，口径与 TS 逐条对齐）
- **连续阅读（NotionPage）三项**：① 参考文献气泡悬停出详情浮窗——`[@ref-1]` chip 悬停显示参考文献条目文本（沿用块引用浮窗机制，新增 mentionCard 通道；未命中项目内文献时回落常用参考文献卡片）；② 定义/例/注记等启发式段落渲染时提升为真围栏（`promoteEnvBlocks`，仅此渲染层、不写回 md，可编辑视图不受影响）——背景色、标签气泡、悬停/引用锚点全部就位；③ 公式引用成链——先过 `autoEquationRefs`（孤儿 `(N)` 行吸收入公式、正文 `(N)` → `(@eq:auto-N)`），再经 eqtag/eqref 两 pass 转成可点 chip，圆括号/方括号两种形态、`'` 撇号编号（HTML 转义归一）都认
- **默认分页阅读**：打开论文（`literature/*/paper.md`）默认进入分页阅读模式（此前默认连续阅读）；笔记仍默认连续阅读
- 共享实现收拢：`matchBlockStart`/`envBlockEnd` 移入 `src/lib/fenceParse.ts`（渲染/回填/锚点单份事实来源），新增 `src/lib/envBlocks.ts`（渲染期提升）；Rust 侧新增 `regex` 依赖（`match_block_start`/`trailing_env_label` 移植 + 单测）
- 被引卡片锚点（`target_anchor_lines`）登记启发式段落的行尾显式标签（围栏态跟踪，围栏内不重复登记）

### 围栏标签气泡 + 裸标签 #cor（v0.11.75）

### 围栏标签气泡 + 裸标签 #cor（v0.11.75）

- **标签气泡显示**：所有环境围栏（定理/引理/推论/命题/定义/假设/注记/例…）带标签时，围栏名旁显示气泡文本——阅读模式块头（`定理 1` 右侧）与渲染围栏标签行（蓝色「定理 · 续」行）都有，形如 `#thm:1`；气泡颜色随围栏族
- **围栏名字体加大**：渲染围栏标签 11px → 13px，阅读模式块头 15px
- **裸标签**：`::: {.corollary #cor}` 的 `#cor` 视为 `cor:cor`——显示 `#cor`，写 `[@cor]` 即可引用（≡ `[@cor:cor]`）；`@slug#cor` 同样认
- **回填改用裸键**：无原文编号的环境块（"Corollary."）自动补标从 `#cor:auto-1` 改为优先裸标签 `#cor`（原文没编号就用 `#cor`，更短更直观）；同文件第二个同种无编号块才退 `#cor:auto-1`；编号撞车跳过逻辑不变
- 全链路口径一致：TS（fenceParse/renderBlock/chip 解析）、Rust 回填（label_fence_opener）、refs 镜像（is_block_ref_part）、被引卡片锚点（target_anchor_lines）全部认裸形式

### 论文页去掉空「标题」块（v0.11.74）

- 论文的 NotionPage 视图里，标题已由页头大字 + front matter 的 TITLE 行负责展示；正文 `::: {.title}` 围栏块内的 `# 标题`行被页头剥离后只剩一个空「标题」块——现在整个围栏块不再渲染（分页阅读视图保留原样）

### 定理块标签回填（v0.11.73）

- 旧转换稿的定理围栏 `::: {.theorem}` 没有标签，笔记里的 `[@thm:…]` 无处解析——现在**自动补标**：⌘K「补全定理块标签（全库）」一键扫描全项目，PDF 转换完成的稿子也自动补
- 编号规则（机械确定性、幂等）：**原文编号优先**（块首行 "Theorem 1. 1)…" → `#thm:1`，"定理 2.1" → `#thm:2.1`），无原文编号（如 "Corollary."）→ `#cor:auto-N`；`.cont` 续块/标题/摘要/证明不标不计数；已有标签的块不动；编号撞车保守跳过并计数提示
- 标签写入真实 Markdown（`::: {.theorem #thm:1}`），之后的引用 chip、refs 镜像、被引卡片栏全部照常工作；引用键允许点号，`[@thm:2.1]` 可解析

### 定理块引用（[@thm:main]，v0.11.72）

- **引用语法**：`[@thm:main]`（本笔记/上下文论文内裸引用）、`[@slug#thm:main]`（显式指到某篇文献的标签块）、`[@rel/path.md#thm:main]`（路径形式）；与 `[@eq:name]` 同一 Pandoc 家族
- **三层解析**：裸引用按 ①本笔记标签 ②上下文论文（首处 @slug 或 front matter refs）③未命中显灰兜底；`hl` 前缀引用加粗高亮块 `**文字** {#hl:key}`
- **引用 chip**：源码/渲染/NotionPage 阅读三模式统一渲染为可点 chip，悬停浮窗显示被引块内容，点击同文件滚到块锚点、跨文件直接打开并定位
- **被引卡片联动**（复用 v0.10.55 反向链接系统）：笔记正文里的 `[@slug#thm:main]` 由 Rust 引擎镜像进 front matter `refs:`，论文阅读页右侧被引卡片栏自动挂到对应定理块旁（`data-block-label` 锚点）；区域规则双层——默认 @slug 段落 + 后续连续段落束，可选 `[/]` 行显式收尾
- **⌘K 插入块引用**：命令面板新增「插入块引用…」，列出项目内所有带标签块（本文件在前），回车在光标处插入 `[@thm:main]` / `[@slug#thm:main]`；只支持源码模式插入
- 修复：`[@eq:auto-1]` 的 `@eq` 不再被误当 slug 注入 refs；阅读模式 `[@thm:main]` 不再残留字面方括号

### Recent 改为最近访问的文件（v0.11.71）

- Recent 区不再显示项目，改为**最近访问的项目内文件**（最多 5 个，跨项目，localStorage `researchfusion.recentFiles.v1` 持久化）：文件图标 + 文件名 + 右侧灰色项目名，点击切换项目并直接打开
- 记录点在 App 的 `handleActiveFile`（原 `onActiveTabChange` 单一出口）：跳过项目切换后 EditorPane 挂载恢复的首个上报（默认 project.md 不算访问），避免噪声
- 已移除项目的文件条目自动隐藏

### Recent 与项目列表对齐、面包屑层级下拉选文件（v0.11.70）

- 侧栏 Recent 与「项目」两节的行距统一：项目行补 7px 行内边距 + 8px 图标文字间距，图标列与文字列跨类别对齐（图标 14px、文字 40px 起）
- 面包屑点层级改为下拉菜单：点按后列出该层下的所有目录与文件（目录在前，文件夹/文件图标区分，当前文件带 ● 标记），鼠标点选文件即在新标签打开；点目录逐层下钻，「← 返回上一级」回到点选的起始层级；点击菜单外关闭
- 新增 EditorPane 内部 `openRel`（缺标签则新建再激活）；v0.11.69 的 revealBus 方案（点面包屑滚动定位侧栏树）已被本方案取代，相关代码移除

### 面包屑路径栏改为可点层级（v0.11.69）

- 标签页下方的路径栏拆成可点层级：项目名 / 各级目录 / 文件名，路径与斜线整体加粗，每级名称前留一字宽间距
- 每个层级悬浮时出气泡背景（圆角灰底），点击后在侧栏文件树中展开祖先目录并平滑滚动定位到该层级（项目名定位到项目行），实现「点选回到那一层级的内容列表」
- 新增 `src/lib/revealBus.ts` 轻量事件总线（EditorPane 发 rel、Sidebar 注册处理）；树行加 `data-tree-rel`、项目行加 `data-project-root` 供定位查询

### 侧边栏项目行改版：悬浮展开按钮、撤库内搜索框、工具悬浮停靠坞、通知气泡可关闭、文件树缩进（v0.11.68）

- **项目行**：平时只显示项目图标 + 名称（不再常驻展开按钮）；鼠标悬浮时图标原位换成展开按钮 `>`，点按后 `>` 旋转向下（展开态始终显示向下尖号）。实现为图标槽同位叠放（`.notion-project-icon-slot`，chevron 绝对定位覆盖 glyph）
- **库内搜索框撤除**：项目展开区不再渲染「搜索库内内容…」输入框与结果列表（状态/effect/`indexSearch` 一并移除）；全局 ⌘K 查找不受影响
- **项目工具悬浮停靠坞**：快照历史 / Zotero 导入 / 手写导入 / 新建文件 / @拉取等工具条从侧栏移出，经 portal 渲染到主栏底部居中悬浮药丸（磨砂 + 圆角 + 阴影，`.notion-tools-dock` 挂载点由 App 提供），仅在活动项目展开时出现；「新建文件」仍在侧栏树内联输入
- **通知气泡可关闭**：气泡栈 z-index 提到 AI 悬浮球（z-55）之上（z-60），错误气泡的 ✕ 不再被悬浮球遮挡
- **文件树缩进**：项目展开后的子目录/文件整体右移一格（首层 8px→22px，逐层 +14px，内联新建输入框同步对齐）

### Markdown 渲染归一化层（mdast）——改进方案 P0

- **新架构**：渲染链路最前端插入 mdast 归一化层（`src/lib/mdastNormalize.ts`，remark-parse + remark-math 成树 → 规则 visitor 改写 → remark-stringify），三个最易错的行级函数改由节点级规则在树上完成：`convertLatexDelims`（\(...\)/\[...\] Pandoc 定界符）、`normalizeDisplayMath`（$$ 同行开闭/尾随文字拆分）、`sanitizeLegacyArtifacts` 规则 4（$$ 开合态误判——v0.11.39 array 裸出根因）。旧函数保留一个版本，localStorage `rf.mdastNorm=off` 可整体回滚
- **新规则**：display 提升（段内 $$ inlineMath 拆块，::: 尾随闭围栏形态不再塌成行内）；闭栅栏同行带内容修复（吞稿怪物链式迭代修复，含「怪物偷走下一块的 $$ 开栅栏」归还机制）；math meta 并回公式体（`$$ \begin{aligned}` 开稿行带内容）；红 span 残尾 + 落单闭栅栏单线稿修复（(N) 印刷编号 → {#eq:auto-N}、\qquad 前缀剥离、pmatrix 修杠）
- **验收**：9 个真实夹具（5 个 note、手写笔记-16、dubrovinnovikov1983/1984、ferapontov1991）新旧链 katex 块数对齐、错误数不增、归一化幂等；`scripts/mdast-repro.mjs` 可复跑
- iOS 阅读器 bundle 已同步重打包，移动端渲染与桌面同源

## 当前版本：v0.11.67（2026-12-09）

### 同步面板改版、连续阅读 @引文气泡、UI 结构按手绘稿调整（同版追加）

- **同步面板简化**：去掉「全部项目/当前项目」两组九张模式卡，改为——项目下拉列表（第一项「全部项目」，其后逐个列出项目，默认即全部）+ 三种同步方式单选（双向合并立即执行；以本地/远端为准先预览再确认）；云端项目仍一键读取，缺失项目默认下载到设置里的「项目库」目录并建立本地项目
- **连续阅读（Notion 页）支持 @引文**：正文里的 `@slug` 渲染为气泡，点击——项目里已有 `literature/<slug>/` 直接打开对应 Markdown，没有则自动查 Zotero 并拉取 PDF→Markdown 后打开（此前只有分页阅读版支持，连续阅读版点击无反应）
- **左上角按钮簇**（按手绘稿）：红绿灯右侧固定两个图标——收起/展开侧边栏、新建页面（在活动项目根目录发起新建；未打开项目时等同新建项目）；收起侧边栏后标签条自动左缩进让位，不再与按钮重叠
- **项目图标永久显示**：去掉悬停隐藏项目图标的特性，悬停仅高亮行背景并浮现 ⋯ 菜单按钮

## 当前版本：v0.11.66（2026-12-08）

### 短标题提示词回声过滤

- **修复**：个别模型把系统指令复述进输出，导致手写笔记目录名混入提示词残句（如「26-12-08-我们需要回答用户-需要提炼短标题-…」）。现在 LLM 输出要求用【】包裹、只取首行，且含「短标题/笔记正文/提炼/规则/输出」等回声特征一律丢弃并回退正文首个 # 标题
- 共享函数 `extract_short_title`（桌面/iOS 同用），附 4 个单元测试

## 当前版本：v0.11.65（2026-12-08）

### @ 引文点击跳转、AI 对话 Markdown 存档、手写笔记日期-短标题命名

- **@ 引文点击**：阅读模式点 `@slug`——本地已有 `literature/<slug>/` 直接打开对应 Markdown；没有则自动按引用名查 Zotero（本地库优先、回退 Web API）并拉取 PDF→Markdown 后打开；未命中/拉取失败给浮窗提示（原悬停浮窗与「拉取到项目」按钮保留）
- **AI 对话存档**：每轮回答落定（无待审批操作）自动把对话存为纯 Markdown（`ai-chats/<标题>-<散列>.md`，front matter + 「## 用户 / ## ResearchFusion AI」分节，不夹带任何 JSON 结构符号，同一会话覆盖同一文件）；头部新增「存为 Markdown」手动导出按钮
- **手写笔记命名**：结构化完成后笔记目录按「YY-MM-DD-短标题」改名——短标题由 LLM 从正文概括（未配置/失败回退正文首个 # 标题）；`note.md` front matter 的 `image:` 根相对路径自动回写，目录内页图/扫描版相对引用不受影响
- Rust 侧三个新命令：`chat_export_markdown`（对话导出，与 iOS 同构）、`note_dated_rename`（短标题+目录改名）；共享函数 `note_short_title_work`/`note_dir_dated_rename_work`/`chat_export_markdown_work` 同时供 iOS 核心复用

## 当前版本：v0.11.64（云端项目下载与隐藏封面）

### v0.11.64

- **云端项目下载（桌面）**：同步中心新增「云端项目」区域——读取 WebDAV `ResearchFusion/` 下的项目目录，列出本地缺失的项目，可单项或整批下载到指定目录并自动加入项目列表；之后与普通项目一样参与三种方向的同步。
- **封面统一为 `.cover.jpg`**：两端封面改为项目根隐藏文件 `.cover.jpg`，不再出现在文件列表，只能通过外观 UI 更换；旧版 `cover.jpg` 在读取封面时自动迁移。封面仍随 WebDAV 同步。
- 验证：tsc + Vite 构建通过；Rust 单元测试通过；iOS 模拟器构建通过。

### v0.11.63

- **桌面全部项目同步**：WebDAV 同步中心新增“全部项目”区域，与单项目一致提供双向合并、以本地为准、以远端为准三种方式；镜像模式先汇总预览所有项目，再逐项目执行，并保留每项目 50% 删除保护。
- **项目图标一致性**：项目路径栏、同步中心、外观设置标题等出现项目名称的位置同步显示已选图标。
- 验证：tsc + Vite + Tauri 构建 0 警告；Rust 测试通过。

### v0.11.62（项目图标与封面）

### v0.11.62

- **Tabler Icons 项目图标库**：内置 MIT 开源 Tabler Icons 3.56 的 5607 个图标，支持搜索、选择与移除。项目图标保存为项目根 `.project-icon.json`，并随 WebDAV 同步。
- **Notion 风格项目页封面**：项目页横幅支持从本地图片、项目手稿图片、12 种内置风格或 AI 图像生成中选择；统一裁切为 3:1 并保存为项目根 `cover.jpg`，随项目数据跨设备同步。
- **AI 封面生成**：新增 OpenAI 兼容 `/images/generations` 图像生成配置（Base URL / API Key / 模型），根据项目名称与说明自动生成无文字封面；配置随 WebDAV 应用设置同步。
- **侧栏入口**：项目悬浮菜单新增“图标与封面…”，项目页图标和横幅也可直接点击编辑。
- 验证：Rust 284 项测试通过、1 项忽略；tsc + Vite + Tauri 构建通过；iOS 模拟器与真机构建 0 警告。

### v0.11.61

- **首同步 404 修复（坚果云实测）**：双向合并此前在远端目录不存在时可能报 `PROPFIND … HTTP 404`——原因是建远端目录（MKCOL）失败被静默吞掉，后续 PROPFIND 找不到目录。现在 MKCOL 逐级创建失败会立即给出明确报错（提示检查写权限），不再静默。
- **错误信息净化**：PROPFIND / PUT / DELETE 的错误不再把服务器返回的整段 XML（如坚果云 404 页面）倾倒给用户，只显示提取后的简短原因（如 `the object /test doesn't exist`），完整响应体记入项目根 `.webdav.log`。
- 镜像同步（以本地／远端为准）沿用「远端目录不存在＝空远端」的判定；iOS 端「以远端为准」在远端目录不存在时阻止执行并给出首次同步指引（见 ios/README.md v0.5.2）。

### v0.11.60

- **WebDAV 同步中心**：状态栏同步按钮现在先打开同步中心，每次同步可选择三种方向：
  - **双向合并**：保留两端新增与修改，不传播删除；冲突保留本地 `.conflict` 副本并以远端为准。
  - **以本地为准**：上传本地新增/修改，删除远端多余文件；执行前显示变更预览，删除超过远端文件总数 50% 时自动阻止。
  - **以远端为准**：拉取远端新增/修改，覆盖本地同名文件；本地多余文件移入 `.researchfusion/trash/`，同样受 50% 删除保护。
- **OCR / LLM 设置同步**：同步中心新增“推送到远端 / 从远端拉取设置”，复用 `ResearchFusion/.settings/app-settings.json`，与 iOS 设置格式兼容。包含 OCR 引擎、PaddleOCR / SoMark 凭据、LLM 与 Embedding 模型、Google 搜索及 Zotero Web 配置；WebDAV 地址、账号和密码永不进入远端设置文件。拉取后立即应用并持久化。
- **WebDAV 配置解耦**：项目同步与应用设置同步不再依赖 Zotero API Key，只需 WebDAV 地址、账号和密码。
- 实现：Rust 新增 `dav_sync_direction_preview`、`dav_sync_direction`、`dav_settings_upload`、`dav_settings_download`；方向镜像从 iOS 实现移植，设置文件由 Rust 按固定结构重建并过滤未知字段。
- 验证：`cargo test` 283 项通过、1 项忽略；`npm run build` 通过。

### v0.11.59

- **Notion 风格三栏工作区**：左栏全高侧边栏、中栏标签页与连续阅读页、右栏 AI 助理抽屉；取消界面中的圆角容器，改为细线分隔与平面层级。
- **侧边栏重构**：顶部仅保留侧栏开关；依次为查找、最近活跃的 3 个项目、项目列表。项目条目悬停显示展开箭头与操作菜单，支持展开项目树、重命名、Favorite、复制路径和从列表移除；收藏页面、库内搜索与文件操作保留。
- **页面阅读重构**：标签页下方显示项目内路径与页面操作菜单；默认进入连续阅读模式，依次呈现整宽装饰横幅、大标题、无边框 Frontmatter 属性行、分隔线与正文。源码、可编辑渲染、分页阅读和翻牌对照仍可从页面菜单切换。
- **AI 助理抽屉**：展开时占满窗口高度，收起时显示右下角圆形助手；左右两侧分割线支持拖拽调宽与双击复位，并取消面板自身边框以避免双线。
- **项目元数据**：`ProjectMeta` 增加 `favorite` 与 `lastOpenedAt`，用于收藏和 Recent 排序；面板宽度、收起状态继续持久化到 localStorage。
- 验证：`npm run build`、`npm run tauri build` 通过；`cargo test` 279 项通过、1 项忽略。

### v0.11.58

- **一键补全缺失引用**（用户要求）：侧边栏低频操作区（「@拉取」旁）新增「补全引用」——扫描项目里所有笔记/文档中的不成对 @ 引用名（如 `@Keller2024-finiteGroups`、`@zhang2024`），凡是**不在项目里、但 Zotero 里有**的文献，批量自动拉取入库，无需逐条悬停。
  - 双数据源：本地 Zotero sqlite 优先（库只打开一次，批量查），未命中自动回退 Web API（设置里已配置的 api.zotero.org）；两源都不可用时报明确错误。
  - 「已在项目」的判定与 @ 补全候选一致（文献 slug / 笔记目录 / 其他 md 主名），不会重复拉取；重复导入安全（`already` 归 skipped）。
  - 扫描器边界：@ 左侧须非 token 字符（邮箱 `user@x.com` 不命中）、token ≥3 字符、贪婪取最长（`@zhang2024-Optimal` 整体一个引用名，查找端有基段匹配兜底）、成对 `@key@` 只提取一次、纯数字/超短噪声不命中。
  - 匹配口径与 v0.11.57 悬停查 Zotero 完全一致（`lit_slug` 完整 slug 或「作者+年份」基段，年份按 citeKey 尾部 4 位数字收窄）；无年份线索的引用名 Web 端拒绝全库扫描，保持未命中并在结果里列出。
  - 完成后气泡汇总：扫描文档数 / 发现引用数 / 新拉取清单 / 已在项目数 / Zotero 未命中清单（红色错误条）；拉取成功自动刷新文献树并失效 @ 解析缓存。
  - 实现：Rust 新命令 `note_refs_pull`（async + spawn_blocking，批量不卡 UI；抽出 `zot_lookup_match` 复用 v0.11.57 匹配核心）→ `bridge.noteRefsPull` → Sidebar「补全引用」按钮。
  - 验证：cargo test 278 全绿（新增 `at_slugs_unpaired_scan` 扫描器单测）；tsc + vite build 绿。

### v0.11.57

- **悬停查 Zotero、一键拉取**（用户要求）：笔记正文里 `@某slug` 引用到本项目中还没有的文献时，过去只能手动去 Zotero 导入；现在在阅读模式下**悬停这个未解析的 @ 引用**，应用会自动按 citeKey 到 Zotero 库里检索，命中后浮窗显示条目信息（标题 / 前 3 位作者 / 年份 / 条目类型），并附「⤓ 拉取到项目」按钮——**点一下即完成导入**，文献树自动刷新，@ 引用立刻变成项目内可悬停文献信息卡。没有 PDF 附件的条目会标注「⚠ 该条目没有 PDF 附件」。
- **双数据源**：优先查本地 Zotero sqlite（设置里已配置的 Zotero 数据目录，与现有「Zotero 文献导入」同通道）；本地未配置或未命中时，自动回退 Web API（设置里已配置的 api.zotero.org，与「Zotero Web 导入」同通道）。检索结果带缓存，同一 @ 悬停不重复查询；命中来源会被记住，拉取时走对应的导入通道。
- **slug 匹配规则**：与项目内文献命名的 `lit_slug` 管线完全一致（作者姓 + 年份 + 短标题），大小写不敏感；支持两种形态——完整 slug（如 `Keller2024-finiteGroups`）与「作者+年份」基形（如 `Keller2024`），年份按 citeKey 尾部的 4 位数字收窄。
- **边界行为**：已解析的项目内 @ 引用悬停行为不变（仍显示文献信息卡）；Zotero 未命中时不弹任何浮窗；拉取过程中浮窗变「⏳ 正在拉取…」，禁止重复点击；拉取失败浮窗显示红色错误原因；条目已在项目中时提示「文献已在项目中：…」。
- 实现：`zotero_lookup`（Rust，本地 sqlite，新增命令）+ `zotero_web_lookup`（zotweb.rs，Web API 检索）→ `bridge.ts` 包装 → EditorPane 缓存/拉取编排 → PaperReader 悬停分支改造 + 拉取按钮交互 + `invalidateMentionCache()`（拉取后刷新 @ 解析缓存）。
- 验证：tsc + vite build + cargo test（277 基线全绿）。

### v0.11.56

- **修复「手写笔记字体」只在编辑/渲染模式生效、阅读模式不变**（用户实测）：笔记的阅读模式走的是 PaperReader 分页排版（`.paper-page-body`），不在 v0.11.55 挂 `md-notebody` 的编辑渲染容器上。修法：阅读入口包一层 `.md-notebody-scope`，新增规则 `.md-notebody-scope .paper-page-body.md-preview { font-family: var(--note-font, var(--paper-font)) }`（双类盖过单类的 --paper-font 规则）。
- **顺带修一个跟随模式隐患**：`--note-font` 为空时 `font-family: var(--note-font)` 属于「计算期无效」→ 直接继承祖先字体，会跳过 `--editor-font`/`--paper-font`（表现为「跟随编辑器字体」时选了 serif 编辑器字体却不跟随）。两条规则都改成显式回退 `var(--note-font, var(--editor-font))` / `var(--note-font, var(--paper-font))`，跟随模式与旧版行为逐字节一致。
- 验证：Chromium 截图验证两种场景（选中文楷 → 阅读正文文楷；跟随 → 回退衬线不回退默认 sans）；tsc + vite build 绿。Rust 未触碰。

### v0.11.55

- **手写笔记（Notes）正文字体选项**（用户要求）：设置 → 外观页的「编辑器字体」下方新增「手写笔记字体」选卡——跟随编辑器字体（默认）/ **霞鹜文楷**（LXGW WenKai，中西文楷体笔意）/ **Caveat 手写** / **Kalam 手写** / 衬线 Serif / 无衬线 Sans，点选即生效即保存，卡片内实时预览。
  - 作用范围：只作用于 Notes 手写笔记的阅读模式与编辑渲染区正文（`.md-notebody`）；**公式不受影响**（KaTeX 用自带字体）、代码块不受影响；文献阅读器与融合视图不受此设置影响。
  - 字体随应用打包、离线可用：霞鹜文楷/粗体走 `lxgw-wenkai-webfont`（unicode-range 分包，只加载用到的切片；粗体含真 Bold，标题 600–800 字重不再靠合成加粗），Caveat/Kalam 走 fontsource。Caveat/Kalam 仅拉丁字形，中文自动回退霞鹜文楷，手写英文+楷体中文的混排效果。
  - 实现：`Preferences.noteFont`（缺省 `follow`）→ `applyAppearance` 写 `--note-font` 根变量 → `.md-notebody.md-preview { font-family: var(--note-font) }`（变量为空时计算期无效，自然回退 `--editor-font`，旧行为零变化）。
- 新依赖：`lxgw-wenkai-webfont@1.7.0`、`@fontsource/caveat@5.3.0`、`@fontsource/kalam@5.3.0`（npmmirror 可装）。Rust 未触碰。
- 验证：tsc + vite build 绿（dist 会新增文楷 woff2 切片，属预期）。

### v0.11.54

- **修复 `\begin{array}` 等含 `\\[2pt]`/`\\[6pt]`（数组换行间距）的显示公式整块裸出**（用户实测：Stokes 笔记页 3-4，`$$ \begin{array}{rcl}…` 红字裸出、`$$` 字面残留，同页无间距写法的 cases 块却正常）：
  - 根因：`convertLatexDelims`（v0.11.44 的 Pandoc `\[`→`$$` 转换）把 `\\[6pt]` 里的 `\[` 两字序列误当显示公式开栅栏——真假定界符不甄别。注入的 `$$` 断开后续所有 `$$…$$` 配对，污染范围直到文档尾部。
  - 修法：新增 `findGenuineDelim`——定界反斜杠前紧挨偶数个反斜杠才算真定界（`\\[` 是转义残段、`\\\[` 奇数 run 仍是真 `\[`）；行内 `\(...\)` 配对也改为逐对真定界符替换。`\]`/`\)` 闭合同理。
  - 验证：用户笔记全篇渲染 0 个 `.katex-error`、0 处字面 `$$`；v0.11.44 的全部 Pandoc 形态（行内 `\(\)`、独立 `\[\]` 块、单行 `\[ X \] 尾随`）回归通过。
- **半占位标题目录命名日期在前**（用户裁定）：「手写笔记 16-integration on manifold-2026-11-26」这类带主题+内嵌日期的半占位标题，规范化时抽出**主题当文件名、内嵌日期当时间戳**，目录名 `261126-integration-on-manifold`（此前因占位判定整目录跳过，名字一直是 `16-integration on manifold-2026-11-26`，日期在尾巴）。纯时间占位（「手写笔记 2026-11-24 23:45」）维持跳过。新增 `split_placeholder_topic` 解析（日期取末尾 YYYY-MM-DD、主题去开头序号）；幂等二跑零改动。
- 测试：+2 组（半占位目录端到端 + 解析变体），tsc + vite build 绿。

### v0.11.53

- **修复「命名规范化」点了没反应（用户实测：新导入的手写笔记目录没按规则改名，再点按钮所有不合规目录全部纹丝不动）**：
  - 根因：`normalize_note_dir` 只在目录里还有 `note.md`/`note-ocr.md` 时才继续——而首轮规范化已把 `note.md` 改名成 `<标题>.md`，于是之后每次运行都在入口处静默返回，永远走不到目录改名分支（YYMMDD-标题）。占位标题被跳过的笔记、v0.11.48 之前格式的目录，全部卡死。
  - 修法：主 md 定位改为三级——`note.md` → `note-ocr.md` → **目录内第一个带 front matter `title:` 的普通 .md**（新增 `fm_field` 助手解析 front matter 字段）；找不到任何带标题的 md 才跳过。
  - PDF 旧名候选同步扩充：除 `note.pdf` 外还认 `<md_stem>.pdf`（上一轮按旧标题改过的 PDF），并加幂等保护——文件基名已等于当前标题的 PDF 视为正确名，不再被当旧名重复追加 `-2`。
- 测试：新增两组回归——「文件已改名、目录名仍旧」的陈旧目录再规范化补改目录（含 image 前缀同步与幂等二次运行零改动）、老格式全日期目录（`2026-11-09-…`）同样能被兜底定位并完成 YYMMDD 规范化；既有 273 项全绿。

### v0.11.52

- **笔记目录命名改回标题制（用户裁定）**：`YYMMDD-标题`——只到日，HHMM 去掉；后缀就是 front matter 的笔记标题（v0.11.48 起即标题制，v0.11.51 的 LLM 概括环节整个撤销）。
- **撤销 LLM 概括的原因（用户实测，附截图）**：对短标题笔记 LLM 返回指令回声式废话（目录变成 `2611250000-我们需要回答用户用户` 之类）。删 `note_gist`/`LlmCreds`，`normalize_library_names` 命令参数回退为仅 `root`，前端 bridge/Sidebar 同步回退。
- **占位标题识别放宽**：`手写笔记 20…` → `手写笔记 `——用户实测出现「手写笔记 15-Integration on manifold-2026-11-24」这类半占位标题（页数+日期拼的），不再拿去给目录当后缀；等结构化出真标题再规范化。
- 测试：`note_stamp` 断言改为 6 位（`261124`）；目录改名/端到端断言同步 `YYMMDD-标题`；tsc + vite build 绿。

### v0.11.51

- **手写笔记目录命名（用户裁定）**：`YYMMDDHHMM-笔记内容概括`——时间戳取 front matter `created`（只有日期时时刻补 0000）；概括由 LLM 总结正文生成（≤10 汉字，OpenAI 兼容端点，凭据取自设置）；**LLM 不可用（无 key/请求失败）时回退笔记标题截 10 字符**，保证离线也能规范化。占位标题（结构化前）仍跳过不改名。改名前照旧先同步 md 里的 `notes/<旧>/` 图片前缀引用。
- **文献目录命名（用户裁定）**：Zotero 拉取（本地 sqlite 与 Web API 两条路径同口径）时目录名 = `参考文献引用名-文章的短标题`——短标题优先 Zotero `shortTitle` 字段，否则取主标题首个分隔符（`:：,，.。—–-`）前一段，slug 化（ascii 小写、限 30 字符）；纯中文标题推不出短标题时不加尾巴。引用名即 @引用（去掉 @），目录名与 @补全/citeKey 仍同源，不需要额外迁移。
- **接口变更**：`normalize_library_names` 命令新增 `llm_base_url / llm_api_key / llm_model` 参数（前端「命名规范化」按钮自动带设置值）；侧边栏确认文案同步新规则。
- 测试：273 项全绿（新增 note_stamp 解析、short_title_part 规则两组用例，更新 zotweb 导入与命名规范化端到端断言）；tsc + vite build 绿。

### v0.11.50

- **控制符「光标在域内才显示」全局收口**（用户实测：键入 `~~test~~` 后光标移出波浪线不收起；删光波浪线后删除线残留，须切模式才消失）：
  - 根因：行内键入产物（`.md-pair` 成对界定符、`.md-inline-h` 行内标题）不在活预览状态机里——文件载入产物（em/strong/del/code、Hn、KaTeX）光标离开会收回，键入产物永不收回；且 `revealedMap` 只登记揭示态，键入态失管。
  - 修法：键入产物与揭示产物同处一个状态机——`applyInlinePair` / 行内标题构建即登记；`revealTargetAt` 认键入态（光标在其内、或紧邻闭符之后均算作用域，Obsidian 语义）；收回走同一 `collapsePair`/`collapseHeading`（界定符完好→重建语义元素，被改坏→摊平纯文本，样式随壳一起消失）；`updateLiveReveal` 目标为空时兜底清扫所有晾着的键入态（不依赖登记，双保险）；`collapseAllReveals`（失焦）清扫范围同步扩大。
  - 现在 `~~ _x_ *x* **x** \`x\`` 与 `#`–`######` 键入控制符统一：焦点在作用范围→灰显出现；移出→消失还原排版。
- **行内公式揭示虚线框不再独占一行**（用户实测：`文字 $x$ 更多文字` 光标进公式后虚线框把后续文字挤到下一行）：根因是 CSS 用「p 的唯一元素子节点」启发式判块级——行内公式是段落唯一元素时误判为块级。改为 `revealMath` 按 display 与否直接打 `md-reveal-math-display` 类，块级独占一行、行内与后续文字同排接续。
- 验证：jsdom DOM 级状态机测试 11 项全过（键入态收/放、删符摊平、紧邻语义、标题收回、失焦兜底）；tsc + vite build 绿。Rust 未触碰。

### v0.11.49

- **编辑模式控制符光标揭示**（用户要求「如 # 那样」）：光标进入作用范围时灰色显示 `_x_` / `*x*` / `**x**` / `~~x~~` / `` `x` `` 的成对界定符，与既有强调揭示同源；列表项的 `- ` / `1. ` 符号同样在光标落到条目时以灰色字面量揭示（编辑模式默认仍无符号；阅读模式沿用 v0.11.48 常显）。
- **编辑模式查找/替换条**：渲染编辑面新增标准查找/替换——`⌘F` 打开（焦点在源码模式时让位给 CodeMirror 自带面板）、`⌘G`/`⇧⌘G` 或 `↑/↓`/`↩` 前后导航、大小写不敏感、命中计数 n/N、`替换`/`全部` 逐条或整批替换；`Esc` 关闭并回到正文。查找直接在渲染 DOM 上包裹高亮（不打扰源码），回写 CodeMirror 前自动剥除高亮壳。
- 回写管线（`syncPreviewToDoc`）前置剥除 `.md-find-hit`，防止高亮 span 混入 markdown 同步。

### v0.11.48

- **标题层级字号重标定**（用户裁定「## 与 ### 差距太小、# 可以更大」，附截图）：
  - 阅读/编辑共用渲染面 `.md-preview`：h1 2.47→**2.6em**、h2 1.85→**1.95em**、h3 1.51→**1.45em**、h4→1.06em——h2/h3 差距从 0.34em 拉到 0.5em，级间一眼可辨；论文阅读排版 `.paper-page-body` 同步（2.1/1.6/1.3em）。
  - 行内活标题 `md-hbody-N` 与之一一对齐（编辑模式与阅读模式同尺寸）。
- **编辑模式标题 # 前缀字号 = 标题字号**（用户裁定，截图实锤）：`.md-hmark` 按级别新增 `md-hmark-N` 类（两处构造 `buildInlineHeading`/`revealHeading` 同步加类），颜色/灰度保持不变。
- **改 # 个数即时更新标题字号**：新增 `syncRevealHeadingLevel`——揭示态标题的 # 个数改动后，输入时与鼠标离开渲染面时各同步一次 `md-hbody-N`/`md-hmark-N` 级别类；此前要等光标移走（collapse→重建 Hn）才反映。标记改坏（非 1~6 个 #）不动，仍交给 collapse 兜底判段落。
- **条目符号「-」默认显示**：根因是 Tailwind preflight 全局 `list-style:none`，编辑/阅读两模式的 ul/ol（含 paper 排版）显式恢复 disc/decimal/circle/square。
- **Note 子目录命名 日期-Title**：「规范化命名」对手写笔记目录追加目录级改名——`notes/20261124-2345` → `notes/2026-11-24-<标题>`（日期取 front matter `created:`，缺省今天；同名 -2 去重；md 内 `image:` 路径前缀同步改写后再改名）。占位标题（结构化前的「手写笔记 20…」）跳过——等结构化出真标题再规范化。git 快照惯例不变。
- 回归：cargo test 271 全绿（+1 占位标题跳过测试，既有 3 个规范化测试按新语义更新）；tsc + vite build 通过。

### v0.11.47

- **重残页判定 + 放宽校验，抢救被误杀的好校对稿**（v0.11.46 留的口子，凭 .log 与实测 OCR 原稿收紧）。根因复盘：用户实测 7 页笔记第 7 页 OCR 重残（手写叠改/截断公式），模型对照照片交出的大改稿必然过不了 70% 行命中严校验 → 好稿被误杀、回退垃圾原稿。修复：
  - 新增 `ocr_page_heavy_corruption`（纯 OCR 文本启发式，确定性、保守，≥2 信号才判）：① 连续复读环（去空白后子串 5~40 字符紧邻复读 ≥3 次，OCR 卡死特征；正常的 `\Lambda^{n}` ×8 分散重复不误伤）② 页级定界符失衡（`\[`≠`\]` 或 `$$` 奇数个，公式截断）③ 替换字符 U+FFFD ④ 数学内全角标点（，；：！？）。用该次实测 7 页逐页校准：第 7 页 3 信号、其余 6 页 0 信号。
  - 判定为重残的块，行命中阈值 70%→40%（依据 v0.11.23 实测：完美稿 96%、思维链仿写仅 25%，40% 线安全）；行数/字数上限等其余护栏不放松，思维链仿写仍过不了。三条提取路径（首呼/提取重试/带图重发）统一生效；失败 .log 标注「（原稿为重残页，已用放宽校验）」便于事后复查。
- **失败块拆单页重试**：多页块整体未过后，各页拆开带各自照片独立重试——2 页块只残 1 页时，好页不再陪绑回退原稿；逐页仍失败的才回退该页 OCR 原稿。成本只在失败路径发生（正常块零额外调用）。单页块（如上次实测的块 4/4）已是最小粒度，不拆。
- **失败提示与 .log 细化**：部分页救回时提示「第 X 页已校对成功，第 Y 页仍失败，已回退其 OCR 原稿」；浮窗完成语按「几处回退」表述。
- 回归测试 +4（270 全绿）：重残页三信号判定、好页零误伤、50% 命中稿严拒宽过、思维链放宽仍拒。

### v0.11.46

- **修复：分块校对一块失败整次报错**（用户实测 7 页笔记：第 7 页 OCR 重残，块 4/4 校验全部重试仍不过 → 之前整个校对直接失败，其余 6 页已校好的内容也一起作废）。修复：**单块降级兜底**——某块失败时该块回退为其 OCR 原稿（逐字保留），其余块照常拼接；进度横幅提示「N 块校对未通过，已保留这些页的 OCR 原稿，其余页校对完成」，整稿页锚点守卫照常执行，页码不断。
- **诊断增强**：块最终失败时把模型原文落进该文的 `.log`（「校对失败·模型原文」条目），便于事后判断是思维链污染还是提取器吃稿。
- v0.11.45 的 64k 配额与续写兜底保持不变；块失败的原因（重残页）后续可凭 .log 里的原文进一步针对性收紧。

### v0.11.45

- **修复：AI 结构化长文档截断导致「校验未通过：有 N 行原文在新稿中找不到」**（用户实测 7 页笔记，deepseek-v4-flash 返回 9485 字符即断、END 标记未发出、尾部 12 行丢失）。根因：结构化调用只给 16k 输出配额，推理模型的思考先把配额吃光，正文没完稿就被截断。修复：① 配额 16k→64k（与校对同口径）；② 新增**截断续写兜底**——finish_reason=length 且 END 标记未发出时，把已输出部分作为 assistant 消息回传，让模型从中断处原样续写（最多 2 轮），续写拼接后走同一套提取/校验/落盘，护栏不放松；③ 两轮续写仍截断时，报错点明根因（可重试或换长输出模型）。
- **修复：分块校对「块 N/N：模型输出混入思维链，提取重试未恢复」**（同次实测块 4/4）。根因：文本提取重试只给 16k，推理模型抽稿前先思考、抽取稿二次截断。修复：提取重试配额 16k→64k（分块路径与整稿路径两处）。

### v0.11.44

- **修复：阅读模式后半段公式大面积裸出**（用户实测：同一篇手写笔记前两页正常、后两页 `\[...\]` / `\(...\)` 全渲染成红字/原文）。根因：AI 结构化（英文稿尤甚）产出 Pandoc 风格 LaTeX 定界符 `\(...\)`（行内）与 `\[...\]`（显示），渲染层只认 `$`/`$$`，从 `\[` 处起后续 pass 全部错位。修复（纯渲染层，不改磁盘 md）：
  - 新增 `convertLatexDelims`（markdownRender.ts）：`\(...\)`→`$...$`（仅当该行 `\(` 与 `\)` 配平，配不齐保守跳过）、`\[...\]`→`$$...$$`（独立开/闭行、跨行块、单行带尾随文字全形态；显示块内的 `\(` 不碰；代码围栏内不动）。renderMdHtml（编辑/阅读共用）与 paper.ts 预处理链首（repairKeyCitations 之前）各接一次——链首先转，后续 unwrapMathCitations / sanitizeLegacyArtifacts 开合态 / normalizeDisplayMath 才能按 `$$` 正确分段。
  - AI 结构化提示词加一条：公式定界一律 `$...$`/`$$...$$`，禁 `\(...\)`/`\[...\]`（双保险，渲染层兜底不受影响）。
  - 实测用户原稿：44 个公式块全部渲染、katex-error 0、无裸出。
  - 坑：JS `String.replace` 替换串里的 `$$` 是转义序列（插入一个字面 `$`），栅栏替换必须用函数形式。

### v0.11.43

- **修复：导入按钮打开文件选择窗后浏览「Media/照片」等位置整个 app 彩虹球死锁**（用户实测 + macOS 挂起报告）：根因是 `handwriting_pick_files` 为同步命令、在主线程执行 `blocking_pick_files`，主线程被信号量钉死；macOS 打开面板跑在独立的 Open and Save Panel Service 进程，完成回调需要 app 主线程事件循环处理 → 永久死锁。修复：改 async 命令 + spawn_blocking（与 pick_folder 同模式），主线程全程空转。
- **手写导入按钮图标换成托盘样式**（用户图示：向下箭头落入开口托盘，lucide download 形状），功能不变。

### v0.11.42

- **手写导入按钮图标由 upload 换成 lucide `import`**（用户指定：向下箭头落入横线），功能不变（多张图片 + 扫描 PDF 混选导入）。

### v0.11.41

- **手写导入按钮图标由 hard-drive-download 换成 lucide `upload`**（用户指定），功能与 v0.11.40 相同（多张图片 + 扫描 PDF 混选导入）。

### v0.11.40

- **手写导入支持扫描 PDF**（用户要求「支持的类型包括多张图片或 PDF 文件（手写的扫描件 pdf），PDF 进来以后也是拆分成图片做 OCR，汇入与图片 OCR 相同的管线」）：
  - 对话框过滤加 PDF；选中后前端按类型分流——图片走原管线（按拍摄时间分组），PDF 由 **pdf.js 逐页渲染为 JPEG**（长边 ≈2200px、短边 ≥736px、≤4x，对齐照片归一化口径）；
  - 页图交 Rust 走**完全相同**的 `build_note_group` 管线（v0.11.40 从照片流程抽出共用）：EXIF 转正/分辨率归一化、dHash 相邻剔重（扫描空白背页自动剔除）、合成 note.pdf、写 note.md 占位（source: 手写扫描，目录/标题用 PDF 文件名）；
  - 图片与 PDF 可同时多选，结果合并返回；之后逐页 OCR → .scan.pdf → AI 校对 → AI 结构化与照片流程一致。
  - 新命令：`handwriting_pick_files`（只选不处理）/ `handwriting_import_files` / `handwriting_import_pdf` / `read_abs_file_b64`；旧 `handwriting_import` 命令撤除（`handwriting_import_work` 保留，测试不动）。
- **导入按钮图标换 lucide hard-drive-download**（用户指定），悬停文案同步更新。

### v0.11.39

- **阅读模式 array 公式裸出根治**（用户上报「定义 2 的 array 公式整段红字」）：根因不在渲染层而在 paper.ts 预处理——`sanitizeLegacyArtifacts` 第 4 条（修旧稿单线 `$$` 残尾）没有跨行 `$$` 开合态，把多行 display 块的收尾行 `\end{array} $$` 误判重写为 `$$\end{array}$$`。修复：规则 4 全程跟踪开合态，块内行只推进状态绝不改写。
- **`$$ X $$ 尾随文字` 形态支持**（用户上报同页 105 行 `$$ … $$ if $ω∈…$ can be written as…` 整段错乱）：`normalizeDisplayMath` 两侧补齐——开侧：单行 `$$ X $$ 尾随` 拆成独立 display 块 + 尾随行（`{#eq:…}` 标签贴闭栅栏）；闭侧：多行块内 `X $$ 尾随` 同样拆出。此前该形态会让数学态卡死，吞掉后续所有行。
- **目录操作行九图标平铺**（用户裁定「下拉列表中的图标尽可能放在外面，与前 4 个并列」）：撤掉「⋯」下拉，@拉取/规范化命名/核查/汇总Bib/重建索引五项与前四键并列（九枚 14px 图标，默认侧栏宽 240px 恰好放下）；悬停提示 = 名称 + 原说明；删除下拉开关状态与全局关闭监听。
- 验证：真实笔记（用户上传 note.md）走 paper.ts 阅读管线 0 个 katex-error；两处问题区段均正常渲染。

### v0.11.38

- **章节词确定性提升为标题**（用户确认「不建围栏，用 Markdown 的 head 标记，#、##、###，小节号 § 也这样处理」）：
  - 提示词：`Ch/Chap→章标题、Sec/Sect→节标题、小节号 §N/§N.M→节标题（一律建 Markdown 标题，绝不建围栏）`；
  - 确定性兜底 `promote_heading_leads`：校验通过后，围栏外独立成行的 `Ch./Chapter/Sec./Sect./§N/§N.M`（含无点形式，带词界+句读+独立成行守卫，防 Second/secret/段落中间形态误伤）提升为标题——文档已有 `# ` 主标题时章→`##`、节→`###`，无主标题时章→`#`、节→`##`；提升数计入「新增标题 N 处」。
- 测试：`promote_heading_leads_chapter_section_and_paragraph_sign`（层级判定 + 两种文档形态）、`promote_heading_leads_guards_mid_paragraph_and_false_friends`（独立成行守卫 + 围栏内不动）。

### v0.11.37

- **环境引导词缩写全谱**（用户要求「还有什么可能的缩写都加上」）：三处同步扩充——
  - AI 结构化提示词：英文缩写全谱（Thm/Theor、Lm/Lem、Cor/Corol、Prop/Propo、Def/Defi/Defn、Assum/Assm、Rmk/Rem、Eg/E.g./Examp、Pf、Ques、Ex/Exer/Exrc、Claim/Clm、Notn/Nota、Property），并写明规则：无点缩写须后随编号/括号才算引导词；章节词 Ch/Chap→章标题、Sec/Sect→节标题（不建围栏）；
  - **确定性归拢全谱化**（`promote_eg_examples` → `promote_env_leads`）：模型漏包时，围栏外独立成段的任何已知引导词段自动包进对应围栏；带点缩写直接采信，无点缩写须词界佐证（防 Proper/corner/remember/Define 误中）；
  - structpipe 引导词表同步扩充（PDF 管线 (N) 引用归属受益）。
- **用户裁定：Ex/Ex. 归 exercise**（例由 Example/Eg./E.g. 承担）——原挂在 Example 表里的 Ex./Ex 移至 Exercise；完整词 Example 优先匹配不受影响。
- 测试：`promote_env_leads_covers_abbrev_spectrum`（12 种缩写全归拢）、`promote_env_leads_ex_ruling_and_word_boundaries`（Ex 裁定 + 四个误形守卫）；原 Eg. 两测试更名适配。

### v0.11.36

- **手写「Eg.」识别为例环境**（用户提问「Eg. 能识别为 Example 吗？」）：渲染层的 `::: {.example}` 例卡片早已支持，缺的是识别层，本次补三处——
  - AI 结构化提示词：例子引导词补 `Eg.`（原只写了 `E.g.`/`Ex`/`Example`，手写 OCR 最常见的 `Eg.` 漏列）；
  - 确定性归拢兜底：结构化校验通过后，围栏外独立成段、以 Eg./E.g./eg. 开头的陈述段自动包进 `::: {.example}`（只增围栏行、正文一字不改；围栏内不重包；句中 e.g.、egg 之类误形有守卫）；归拢数计入「学术围栏 N 个」；
  - structpipe 引导词表：`Example` 环境补 `Eg.`/`E.g.`，PDF 管线 (N) 引用归属同步受益。
- 测试：新增 `promote_eg_examples_wraps_standalone_lead_paragraphs`（独立段归拢 + 句中 e.g. 不误伤）、`promote_eg_examples_skips_inside_fences_and_false_friends`（围栏内不重包、eggplant 不误吃）。

### v0.11.35

- **修复导入图像末步「结构化校验失败」**（用户 2026-11-24 实测：有 2 行原文在新稿中找不到「<<<CORRECTED_MD_BEGIN>>…」）：模型把校对定界哨兵 BEGIN 打成**两个闭角括号**，三「>」查找落空 → 定界提取失效 → 滑窗把哨兵行包进校对稿写进笔记 → 结构化行级护栏把这 2 行当原文找不着而整篇放弃。三层修复：
  - 校对/结构化的定界提取容忍 2~3 个闭角括号（`sentinel_content_start`）；
  - 所有提取出口统一剥除哨兵行（`strip_sentinel_lines`，滑窗起点卡在哨兵行上也不再泄漏）；
  - 结构化行级护栏豁免哨兵行（旧笔记里已漏入的，重跑环境识别也能过）。
- **note.pdf 用完即删**（用户裁定）：扫描加工版 `<stem>.scan.pdf` 合成后，原稿 note.pdf 删除，note.md front matter 的 `image:` 同步改指扫描版（先改引用再删文件）。单图流程的用户库原图不动（v0.11.29 裁定不变）；扫描版未建成的失败回退路径保留 note.pdf。
- **「⋯」下拉项图标化**（用户 UI 调整）：@拉取=at-sign、规范化命名=pen-line、核查=clipboard-check、汇总Bib=library、重建索引=database，图标 + 文字同显。
- 测试：新增 `proofread_extract_tolerates_two_angle_begin_marker`（两角 BEGIN 定界提取）、`proofread_extract_strips_sentinels_from_sliding_window`（滑窗剥哨兵）、`structure_guard_ignores_legacy_sentinel_lines`（护栏豁免哨兵行）；`note_scan_build_and_finish_roundtrip` 更新（note.pdf 删除 + fm image 改指断言）。

### v0.11.34

- **手写笔记标题下的说明段不再生成**（用户裁定）：「> 原始图像：… > 转写方式：…」引用块从全部 5 个生成点移除（Rust 单图 OCR/待识别占位/多照片合成 + TS 逐页合并/单图模板）——front matter 的 `image`/`ocr` 字段已携带同信息。旧笔记不受影响（合并时的剥壳逻辑保留兼容）。
- **按钮图标化**（用户 UI 调整，lucide 图标，悬停提示保留）：
  - AI 助理面板：清空 → trash-2，收拢 → chevrons-right，发送 → send（纸飞机）；
  - 目录操作行：历史 → history，导入文献 → book-down，导入图像 → image-plus，＋文件 → file-plus。
- **标签页当前/非当前强化区分**（用户实测难以辨认）：当前标签 = 卡片实底 + 顶部 2px 强调色条 + 半粗体字；非当前 = 透明底灰字、悬停加深（`.md-tab` / `.md-tab-active`，选中标签底边仍盖住容器分割线）。
- **阅读视图全折/全展合并为单按钮**（用户 UI 调整）：一个切换按钮，展开态显示「向中收拢」图标（点击全折）、折叠态显示「向外展开」图标（点击全展），悬停提示随状态切换；换文档自动复位为展开态。

### v0.11.33

- **修复手写笔记子图全丢**（用户 2026-11-23 实测：阅读视图只剩空白图框）：PaddleOCR 官方托管 API 的 `markdown.images` 值是**签名下载 URL**（会过期），不是 base64——`paddle_extract_images` 只解 base64/data URL，静默跳过导致子图从未落盘。现支持 http(s) 形态：转换时立即下载存到笔记目录 `imgs/`（单图失败跳过、不拖垮整篇）。已转好的旧笔记不受影响——子图当时就没存下来，重新 OCR 或手动补图（本次会话已为用户抢救出当篇两张图）。
- **修复 `$$` 同行内容公式整段变纯文本**（用户实测「公式错乱」）：OCR/AI 校对常产出 `$$ \begin{aligned}`（开栅栏同行带内容）与 `… \end{aligned} $$`（闭栅栏同行带内容），marked-katex 只认 `$$` 独占一行的多行块，整块降级成段落文本（`\\` 被转义成 `\`）。渲染层新增 `normalizeDisplayMath`：同行内容拆到相邻行（单行块 `$$…$$` 原样、代码围栏内不动），纯渲染规范化、不改磁盘 md。阅读/源码/融合/编辑预览同管线生效。
- **同步图标旋转方向反转**（用户 UI 调整）：右下角 WebDAV 同步中旋转改为逆时针。
- **设置图标换 lucide settings**（用户 UI 调整）：手绘齿轮 → lucide `settings`（24 视窗 / 2 描边）。
- **Fn 徽标换成应用图标缩略图**（用户 UI 调整）：顶栏面包屑左侧与欢迎页的品牌块改用真实应用图标（`src/assets/app-icon.png`，与 src-tauri 图标同源）。
- 测试：新增 `paddle_localized_images_download_url_refs`（本地一次性 HTTP 服务模拟签名 URL 下载落盘 + 引用改写）。

### v0.11.32

- **修复扫描版切行**（用户 2026-11-23 实测）：某页 `display_formula` 块的 `block_bbox` 只框到公式第一行底，块内容里的 `\text{forms a basis...}` 行在框外——按框并集裁切把整行切掉。
- **墨迹触边自救**（`extend_crop_to_ink`）：裁切前在整图灰度上沿并集框四边向外探测，框外连续行/列仍含墨迹（暗像素 ≥0.4%）即判定刀口切在字迹中间，顺延至下一处空白（<0.15%）为止，各方向上限为该方向 1/8。正常情况（框底=行间距空白）框外首行即空白，不产生可见白边。
- 测试：`extend_crop_to_ink_recovers_undercut_line`（切中行中部→找回）、干净间隙不动、`build_scan_page_recovers_server_undercut_formula_tail`（真实案例 6 块框端到端：漏框行被救回、无墨迹时底边不变）。

### v0.11.31

- **框架两栏化**（用户 UI 调整）：左侧项目栏（含收起态）顶到窗口最上/最下；顶栏（Fn+项目名面包屑行）与状态栏只覆盖右栏——面包屑行左端随之右移。
- **右下角聚齐三个全局控件**（自顶栏/编辑器工具条迁入）：
  - 本地库状态（绿点 + 文字）；
  - WebDAV 同步：旋转双箭头图标（同步中图标旋转），文字去除；处理逻辑提升到 App（拉回 md 后树刷新 + 重开当前标签）；
  - 设置：齿轮图标重绘，与文件树同一组手绘图标（16×16 视窗 / 1.3 描边 / 圆头圆角），文字去除；悬停提示保留「设置 (⌘,)」。
- 顶栏只剩：Fn 徽标 + 面包屑 + 全库搜索。编辑器工具条不再拥挤。

### v0.11.30

- **iPhone 照片横躺转正**（用户 2026-11-23 实测：微信保存/导出的 iPhone 照片 EXIF 被剥离，像素横躺，导入后 note.pdf 与扫描版全 sideways；PaddleOCR 服务端按内容识别方向，JSON 里 4 页全部 `angle=90`）：
  - 新增 `note_apply_orientation`（多照片流程，OCR 返回后）：按 JSON `doc_preprocessor_res.angle` 把 angle≠0 的 `page-*.jpg` 逆时针转正回写（临时文件+改名）并用新尺寸重建 note.pdf——原稿版 PDF 从此也是正立姿态（page 文件是导入转码产物，非用户库原图，原地改写安全）；
  - `build_scan_page` 新增 `pre_oriented` 入参：未回写的输入（单图流程）在构建内按 angle 先转正再裁边；已回写的传 `true` 防二次旋转。angle≠0 不再放弃裁边（Paddle 坐标空间就是转正后的空间）；
  - 方向语义经用户真实样本标定：逆时针 angle 度（angle=90 横躺图逆时针 90° 后文字直立）。
- **修复 AI 校对「图像无法解码」假错**（v0.11.29 回归）：OCR 完成事件里 `noteScanFinish` 放在校对**之前**触发，`.scan-pages` 被删与校对读页图竞态——用户实测 page-01/02 读到了、page-03 已被删。现移到「未配 LLM」分支内；配了 LLM 的仍由校对 finally 收尾。
- **PaddleOCR 服务端 500 自动重试**：提交+轮询整体重试最多 3 次（每次新 jobId，间隔 5s/10s），覆盖提交/查询 5xx·429、任务被判 failed（用户实测「OCR服务请求失败，状态码 500」）、超时、结果下载失败；4xx（鉴权/参数）不重试。重试进度经气泡提示。
- **「图像无法解码」分诊**：文件不存在单独报错（与 HEIC 假 jpg 的修法区分开，不再误导）。
- 测试：`rotate_ccw` 方向、`build_scan_page` 构建内转正/防双转、`note_apply_orientation_rotates_pages_and_rebuilds_pdf`、`paddle_http_retryable_only_for_5xx_and_429`、roundtrip 更新。

### v0.11.29

- **用户确认的完整流程**（取代 v0.11.27/28 的「OCR 后即合成 scan.pdf」）：
  1. **扫描版页图**（新命令 `note_scan_build`）：拿到 OCR JSON → 块框并集裁边（不扩边）→ 背景增白 + 锐化 → `<笔记目录>/.scan-pages/page-XX.jpg`（隐藏目录，笔记改名不影响）；
  2. **原照片随即删除**（用户裁定：没用了该删就删；此前是「校对用完再删」）；
  3. **AI 校对用扫描版页图**（`llm_proofread` 新增 `page_images` 显式入参）——增白后字迹更清晰、对 LLM 更友好；v0.11.26 分块并发路径不变（2 页一块，现在块里发的就是扫描版页图）；空数组回退旧的原照路径（旧笔记/EditorPane 入口）；
  4. **校对完成后合成 scan.pdf**（新命令 `note_scan_finish`，App 在 proofread 的 finally + 未配 LLM 时也调，幂等）：`.scan-pages` 按页序合成 `<stem>.scan.pdf` 再删目录；校对成败都执行（原照片已删，扫描页是唯一加工产物）。
- 单图 OCR（图像界面 🔤）同口径：建扫描版页图供校对，**用户库里的原图不删**；多页 PDF 入口 build 失败自动回退旧路径。
- 照片删除失败/扫描版未建成 → 回退 v0.11.20 旧逻辑（保留原照给校对，用完由校对侧删）。
- 测试更新：`note_scan_build_and_finish_roundtrip`（构建两页→收尾合成+删目录→幂等）。

### v0.11.28

- **扫描加工版两处用户裁定修订**（v0.11.27 的 .scan.pdf 行为更新，原稿 note.pdf 仍不动）：
  - **背景增白**：不再保留纸面背景——大半径高斯（σ≈短边 6%）估计每点局部背景色，逐通道「像素 ÷ 背景 × 255」把背景拉白；除法是比例运算，字形与背景的颜色比例（色相）保持、明度归一到白；背景估计过暗处限增益防爆噪。
  - **锐化**：增白后 unsharp（σ1.6/th4）锐字形边缘。
  - **不扩边**：裁切框就是文本框并集边界，不再外扩（用户裁定：举其边界即可）。
- 新增测试：灰纸面+深红字合成图——背景收白（≥245）、字变深、红相比例保持。

### v0.11.27

- **扫描加工版 PDF**（用户方案，新命令 `note_scan_enhance`）：手写笔记 OCR 完成后，在 note.md / note.pdf 之外另存一份 `<stem>.scan.pdf`——
  - **裁边**：解析 PaddleOCR JSON 的 `parsing_res_list` 全部块框（text/figure/table 等都取，图/表不丢）求并集，向外扩边（max(10px, JSON 空间短边 0.8%)）后按比例映射回原图像素裁切——JSON 空间由 `prunedResult.width/height` 声明，2000px 识别档 ↔ 2400px 原图自动换算；
  - **增强**：裁后每页轻度高斯降噪 + unsharp 轻锐化，全部逐通道作用于 RGB，**颜色保留**；
  - **note.pdf 原稿一字不动**（v0.11.19 裁定延续：加工只产生副本）；
  - 仅在 PaddleOCR 路径生成（JSON 是 Paddle 格式）；服务端 `angle≠0`（方向旋正/矫正过）的页不套用坐标、只做整页增强；块框缺失/过小并集时同样回退整页增强，绝不切出怪图；
  - v0.11.22 重复页剔除造成的 JSON 页序 ↔ 照片序错位，由前端传索引映射纠正；
  - 失败不阻塞主流程（进度条提示，识别与校对照常）；`<stem>.scan.pdf` 跟随笔记重命名；
  - 复用 `write_jpeg_pdf`（按 JPEG 分量声明 ColorSpace，v0.11.23 的坑已避开）。
- 新增测试 4 项：JSONL/单页两种落盘形态解析、坐标换算+扩边+钳制、裁切尺寸、端到端（加工版生成/原稿不动/angle≠0 只增强）。
- 旧 v0.11.11 `note_finish_pdf`（原地重写 note.pdf 的激进增强）仍弃用未动。

### v0.11.26（试验版，A/B 对照 v0.11.25，不满意回退 v0.11.25）

- **AI 校对分块并发**（ Rust `engine.rs` 新增 `split_md_by_page_anchors` / `proofread_chunked` / `proofread_one_chunk`）：
  - 触发条件：多页笔记（>1 页）且 OCR md 按 `<!-- page i of N -->` 锚点拆出的页块数与原图页数一致；否则原样走 v0.11.25 整稿单调用路径（代码保留未动，天然回退）。
  - 每 ≤2 页一块，各块**并发**独立请求：4 页 = 2 块同时跑，墙钟时间约等于单块耗时。
  - **块间衔接**：每块请求携带相邻前页末 ≤3 个非空行（标注「上文末行（仅衔接参照，绝不输出）」），保持术语/符号一致——按你的裁定，手写笔记页间依赖弱，跨页上下文变弱风险可控。
  - **失败重试按块重做**：每块独立跑与整稿版相同的分类恢复策略（截断→带图重发；成稿混思维链→文本提取重试；假标记/确认无稿→带图重发兜底），某块重试不拖住其他块，也不让整稿重跑。
  - 合并：各块校验稿按页序拼接，再做一次整稿页锚点守卫（结果锚点数 ≥ 原稿）；失败块详情写 `.log`，整次校对报错、不覆盖 OCR 原稿。
  - front matter/标题等第一个锚点之前的内容并入第一块，块数与原图页数严格对齐。
- 拆分器回归测试：front matter 并入第一块、无锚点整体一块、紧邻锚点不产空块。
- **试验目的**：压缩校对阶段墙钟耗时（此前为全流程主导，60–300s）。请与 v0.11.25 用同一批笔记对比校对质量与总耗时。

### v0.11.25

- **导入前相邻重复照片剔除（dHash）**：新增 imaging::dhash（64-bit 差值感知哈希：EXIF 转正 → 灰度 → 9×8 Lanczos → 相邻像素比较，汉明 ≤8 判重）——「导入图像」时同一张纸的连拍照在合成 note.pdf 之前即被剔除，重复页不再白跑云端识别与 AI 校对；进度事件与占位 note.md 均注明剔除张数。原 v0.11.22 文本判重保留作安全网。解码失败的照片不剔（交转码报错，不误伤）。
- **AI 校对不再二次采样**：llm_proofread 原先把每页 page-*.jpg 解码 → 降 2000px → 重编码再发送；现直接发送入库原字节（长边 ≤2400、q90、与 note.pdf 同源）——省本地逐页转码耗时，并消掉一代 JPEG 代损。HEIC 假 jpg 转码兜底保留。
- **校对请求不再携带 OCR 原始 JSON**：JSON 仅作版面定位参考却固定占约 1.5 万输入 token（4~5 页实测 ~60KB）；模型手里有原图、OCR md 逐行可见。.note.ocr.json 仍落盘备查（AI 质检气泡的文献链路不受影响，其 JSON 是另一份 OXR JSON）。
- llm_proofread 签名去掉 ocr_json 参数（bridge.ts / App.tsx 同步）；侧边栏「导入图像」tooltip 更新为实际管线描述。

### v0.11.24（试验版）

- **合并导入识别改走整份 PDF**：PaddleOCR 引擎下，「导入图像」不再逐页单图提交任务，而是把阶段 ①② 处理过的 page-*.jpg（EXIF 转正 + 分辨率归一化）按顺序合成的 note.pdf 整份一次提交给 PaddleOCR-VL 托管任务 API（复用既有 paddle_ocr_doc 命令），结果按 `<!-- page N of M -->` 拆页合并进 note.md，后续 AI 校对/结构化链路不变。
- **试验背景**：v0.11.5 曾因任务 API 对 PDF 任务的版面检测劣化（文本块逐词截断、幻觉频发）弃用整份路径改逐页；本版按用户要求重新试验，验证整份识别质量是否已恢复。
- **安全护栏**：识别结果页数与照片数不一致时只提示、不剔除（防索引错位删错照片）；重复页剔除逻辑不变（页数一致才启用）。非 PaddleOCR 引擎路径完全未动。
- **回退**：识别质量不如逐页版时，直接构建 ResearchFusion-v0.11.23.tar.gz。

### v0.11.23

- **校对稿校验改「长短行分级模糊匹配」（修复完美校对稿被误杀）**：用户实测 (7).log 中模型已交出干净完美的带标记校对稿，却被 extract_proofread_md 的全严格子串校验以 50% 命中（<70% 门槛）误杀——合法校对本身会改变规范化字符串（p∈M → $p\in M$、\limits 被丢弃、黑板体误识改正）。v0.11.23 起行「仍在」判定改为：规范化（仅字母、含 CJK）后短行（<12 字符）严格子串，长行先严格子串、不中再比字符-bigram 包含率 ≥0.75（实测区分度：真稿 96% vs 思维链假稿 25%）。页注释保留与行数/字符封顶护栏不变。
- **note.pdf 按 JPEG 真实组件数声明 ColorSpace（修复彩色照片合成 PDF 空白/叠影）**：write_jpeg_pdf 旧版无条件标 /DeviceGray，而导入管线产出的 page-*.jpg 是彩色（3 组件）——色彩空间与 JPEG 流不符导致渲染器行为未定义（poppler 行数翻倍、应用内预览空白）。新增 jpeg_components 解析 JPEG SOF 段：1 组件标 /DeviceGray、3 标 /DeviceRGB、4 标 /DeviceCMYK。端到端验证：修复后 PDF 在 poppler 下渲染正确。与 AI 校对失败无关（两个独立 bug）。

### v0.11.22

- **校对/重发输出配额 16k → 64k（治本）**：用户实测日志 ((6).log) 显示 deepseek-v4-flash 校对 5 页手稿时，思维链独占 16k 配额、草稿一个字未写就被截断（输出停在 "Let's draft final content:"）。openai_chat 增加 max_tokens 参数：校对首次调用与带图重发用 65536，提取重试与其余文本调用保持 16384。
- **思维链形态判定修复（治「判错路」）**：① has_markers 从「子串出现」改为「BEGIN/END 成对、END 在 BEGIN 后且间隔 ≥120 字符」——实测模型的思维链里引用了标记名（"must begin with <<<CORRECTED_MD_BEGIN>>>"），旧判定误选文本提取重试、注定失败后连兜底带图重发都没走；② openai_chat 返回 finish_reason，`finish_reason=="length"` 直接判定截断、跳过注定无稿的提取重试，带图重发兜底；③ 提取重试返回空标记对 = 提取器确认「无稿可抽」，不再按 has_markers 判死，继续带图重发。openai_chat 签名变更为返回 (content, finish_reason)，全部调用点同步。
- **相邻重复页剔除**：OCR 合并时按字符-bigram Jaccard ≥0.85 检测相邻重复页（用户实测同一张纸拍了两张，page 3/4 相似度 0.906，正常相邻页 ≤0.46）：跳过该页正文、删除其照片、新增 note_rebuild_pdf 命令按剩余页原地重建 note.pdf（无增强无裁切，与导入同口径），页注释与引用说明按去重后页数重排。
- **报错去重**：校对失败时角落常驻气泡已带「已转而对 OCR 原稿继续结构化」说明，不再叠加一条内容几乎相同的 error toast（v0.11.21 实测两条同文消息同时出现）。

### v0.11.21

- **新围栏种类 question / exercise / property / claim / notation（问题/习题/性质/断言/记号）**：用户提出「question. 问题. 等等这些关键词对应的部分也建立围栏」。五类引导词端到端打通：AI 结构化提示词（Ques/Question→question、Exer/Exercise→exercise、Property→property、Claim→claim、Notation→notation，中文 问题/习题/性质/断言/记号）；PDF 转换环境识别 ENV_KINDS（claim 从此独立成 claim 围栏，不再并入 theorem；conjecture/fact 仍并入 theorem）；结构化管线 EnvKind 枚举 + slug/缩写（que/exe/pty/clm/nto）+ 引导词表；语义分段 SEG_KINDS + (N) 引用守卫词表（28→43，新增五类中英词）；前端围栏解析 fenceParse BLOCK_KINDS、阅读模式 BLOCK_START_RE（含 Question/Exercise 等大写形式）、可编辑预览 FENCE_LABEL、蓝色（#0969da）围栏样式。阅读模式与可编辑预览中五类新围栏均带「问题 N」「习题 N」等自动编号与蓝色标签。

### v0.11.20

- **思维链对策（校对）**：实测模型的成稿与思维链是逐页交错的（每页先分析后写稿），且常常连定界标记都不写——旧逻辑只认「有没有定界标记」选重试路径，无标记时走去带图重发，无视「禁止思考」指令的模型照样失败。现在按输出形态选路：① 输出够长（≥原稿一半）说明成稿就在里面——无论有无标记，先走文本-only 提取重试（让模型把成稿从夹杂物里抽出来，便宜）；② 输出远短于原稿 = 纯思考被 16k 截断、无稿可抽——才带图强约束重发。重试过程有进度事件（提取重试 70% / 带图重发 75%），失败报错区分两种形态。顺带确认：v0.11.19 的「校对失败仍结构化」本轮实测生效——结构化日志显示「新增标题 1 处、学术围栏 4 个」。
- **page 照片用完即删**：PaddleOCR 路径的原页照片在 AI 校对结束（无论成败）后自动删除（llm_proofread_work 返回时清理本次实际发送的 page-*.jpg；单图笔记不删原图）；非 PaddleOCR 引擎没有校对阶段，OCR 合并完成即删（恢复 v0.11.8 语义）。note.pdf 始终是原稿合成版，阅读/再识别不受影响。

### v0.11.19

用户实测三问题：Defn/Thm/Title 围栏全没生成；结构化气泡闪现即消失、没有进度条；AI 应该和原照片比较。

- **根因（围栏全没生成）**：不是结构化失败，而是上游 AI 校对失败——v0.11.11 的自动裁切增强曾把 note.pdf 原地重写成「干净版」，模型实测看到一张近乎空白的图（用户日志原文：The provided image appears almost blank），无法对照 → 校对不过校验 → 结构化根本没机会跑。
- **校对对照原照片**：停用 OCR 后的自动裁切/锐化管线（noteFinishPdf 与单图 imageFinish 自动调用全部移除，note.pdf 保持原稿合成版；命令仍注册，可手动调）；同时推翻 v0.11.8「合成后删除 page-*.jpg」——原页照片保留作对照源。多页笔记校对时逐页附带全部 page-*.jpg 原图（此前 PDF 只有第一页能被解码，模型其实只看得到一页）。
- **校对失败不阻断结构化**：校对一挂仍对 OCR 原稿继续跑结构化（v0.10.59 设计本意），失败气泡里明说「已转而对 OCR 原稿继续结构化」。
- **校对进度条**：校对从 5 秒自动消失的信息提示改为角落任务气泡，Rust 阶段事件驱动（5% 准备原图 → 15% 已发送 → 55% 返回校验 → 65% 重试 → 90% 完成），不会再「闪现一下就没了」。

### v0.11.18

用户要求：导入照片后两类进度气泡统一；AI 结构化要有进度条和详细日志排查「总不成功」。

- **气泡体系统一**：原 App.tsx 底部居中长条提示（成功绿条/错误红条）并入右下角气泡栈——现在转换任务、AI 质检、信息/错误提示全部是同款灰色磨砂角落气泡，按出现先后混排（先出现的在下、新的往上堆，一个消失后上面的自动往下沉）。成功任务展示 4 秒摘要后自动消失；失败/错误保留到手动关闭（避免失败原因一闪而过）。
- **AI 结构化进度条**：Rust 侧阶段事件（5% 组装请求 → 15% 等待模型 → 70% 提取校验 → 88% 写回 → 100% 完成）经 rh-convert 事件带百分比推给前端，气泡内画确定性进度条。修了一个旧问题：结构化失败此前被标成「完成」（绿色的「结构化跳过」），现在正确标失败。
- **结构化详细日志 `<stem>.structure.log`**（与笔记同目录，每篇笔记一份，追加按次分隔）：记录模型与端点、正文规模、请求字符数、模型耗时、**模型原始输出全文**、定界标记有无、提取策略、front matter 处理、校验失败原因 + 未通过校验的候选正文（前 4000 字符）——「为什么总不成功」打开这个文件就能看到卡在哪一关。

### v0.11.17

用户建议「不要另起炉灶」，评估后落实为解析层收敛（渲染层各自保留）：

- **新模块 `lib/fenceParse.ts`**：围栏语义解析唯一事实来源——kind 表（BLOCK_KINDS / KIND_BY_ZH）、`fenceKind`（开启行解析）、`bareCloseCols`（裸闭合行）、`colonRunAtStart`（冒号栈闭合候选）、`fenceOpenerString` / `fenceAttrString`（重开与回写属性串）。paper.ts 与 markdownRender.ts 此前各有一套开/闭正则，v0.11.16 跨页修复只落在 paper.ts 一侧正是重复实现漂移的实证。
- **可编辑预览（fencesToHtml）换用共享解析**，顺带补齐阅读模式已有、预览没有的能力：`#thm:main` 标签、裸词 `::: theorem` / 中文 `::: 定理`、`::::` 加长外层嵌套（闭合需 ≥ 开层冒号数）、同行开闭 `::: {.abstract} ABSTRACT. … :::`。未知种类（`::: {.foo}`）不再被误当围栏，与阅读模式一致。
- **修复 v0.11.15 引入的回写 bug**：编辑预览里改 .cont 围栏再保存，md 会变成 `::: {.theorem ..cont}`（双点，.cont 失效）——全局 replace 所致。现按空格分词还原，#label 也一并无损回写。
- **normalizeCrossPageFences 重构**：重开行走 fenceOpenerString、闭合判定走 colonRunAtStart，行为不变（v0.11.16 跨页样例回归通过）。

### v0.11.16

用户实测：定理 1 的围栏从第 1 页开头跨到第 2 页，阅读模式第 1 页末尾卡片悬空、第 2 页开头漏出字面的 `:::`。

- **根因**：`renderPaper` 先按 `<!-- page N of M -->` 分页、再逐页解析围栏——围栏开启后遇到页标不闭合，页尾把余下全文吞进卡片；页 2 的裸 `:::` 闭合行解析不到开围栏，按普通段落漏出字面量。
- **修复**：新增 `normalizeCrossPageFences`，分页前规范化：围栏开启状态下遇到页标 → 页标前补一行 `:::` 闭合、页标后带 `.cont` 重开（`::: {.theorem .cont}`）。渲染管线按「每页自封闭」处理，续块沿用原块号、不重新编号；md 源码本身不改写，仍保持 Pandoc 兼容（页间自然跨页）。`.cont` 无条件补：分页后重开本身就是续块，否则会被编成一个新定理。

### v0.11.15

用户实测两件：「结构化对照对话框好，想要 git 式高亮对比」「Defn/Thm 围栏没生效」。查证结论与修复：

- **围栏渲染（「没生效」的真相）**：围栏其实 3/3 生成了（`.llm-segment.log` 生效记录齐全，note.md 里 `::: {.definition}`/`{.theorem}`/`{.proof}` 都在），但 marked 不支持 Pandoc fenced div，阅读视图漏出的就是一堆 `:::` 原文——看起来像没生效。现在 `renderMdHtml` 把围栏块转成带中文标签的结构块（定理/引理/推论/命题/定义/假设/注记/例/证明，`.cont` 续块标「· 续」并虚线边），各色左边条区分种类；编辑回写时 `editableHtmlToBody` 按 `data-fence-kind` 还原 `::: {.kind …}` 原文（含嵌套围栏），FusionView/ PaperReader 摘要同样受益。
- **合并稿双重包壳（顺带查出的真 bug）**：多张照片导入的校对确认写回时，`confirmProofread` 无脑再包一层单图外壳——合并稿本身就含 front matter/标题/引用行，模型照单全收，导致 front matter 与标题整块重复、混入假的 `<!-- page 1 of 1 -->` 锚点（用户贴的 note.md 即此症）。现在确认稿带完整 fm 块时直接落盘，只有正文才包外壳。
- **git 风格差异视图**：校对照确认弹窗头部新增「分栏对照 / 差异 git」切换——差异模式按行 LCS 出统一差异：绿底 `+` 新增、红底 `−` 删减、未变行灰显，顶部统计 `+x −y`；右侧编辑稿一有改动即时重算。编辑仍在分栏模式的右栏进行。

验证：tsc + vite build 通过；围栏正则对用户实贴 note.md 全量命中（7 开 7 闭，含 3 个 `.cont`）。前端改动，Rust 未动（v0.11.14 的 239 项测试基线不变）。

### v0.11.14

用户实测三处，逐一修复（证据：`(3).log`、`note.md`、成品 `note.pdf` 第一页）：

- **AI 结构化不识别英文引导词**：结构化 prompt 的围栏规则只写了中文关键词（定理/引理/定义……），英文稿里的 `Defn.` / `Thm.` / `Lemma` / `Proof.` 一个围栏都没生成。规则已扩到中英双语：Thm/Theorem、Lemma、Cor/Corollary、Prop/Proposition、Def/Defn/Definition、Assum/Assumption、Rmk/Remark、Ex/Example/E.g. 各归对应 kind，Proof./Pf. 进 proof 围栏，围栏首行保留原文引导词。
- **第一页左侧整列被切**：v0.11.13 的抗墨迹拟合仍不是充分保险——拟合线可能整体落在纸内，且透视路径warp 后没有任何护栏兜底。新增**墨迹安全网** `expand_edge_outward`：四边拟合线确定后各自沿外法线逐 1px 条带复查原图，条带内「很暗」像素占比 <92%（纸面/淡影/字迹）就继续外扩，≥92%（真桌面接近 100% 暗）或达上限（3.5% 边长）即停——拟合线正确时第一步就停在真缘，落在纸内时自动贴回桌面缘。只外扩不内缩，永远切不到字，最多多留一点纸边。同时红带路径的墨迹护栏窗口 4%→6%、下限 8→24px（实测切幅 ~5%，旧窗口够不着贴边字）。
- **AI 校对整段思考烧光配额**：`(3).log` 显示模型把 16384 token 的回复整段花在分析过程上（以 "We need answer only corrected Markdown between markers…" 开头、中途截断），从头到尾没有成稿——此时文本提取重试无稿可抽，注定失败。两道修复：① 首/重试 system prompt 首句改为「你的回复第一个字符必须是 <」，强约束立即直出；② 按失败形态分流——输出里有定界标记但校验不过，走原有文本提取重试；完全没有定界标记（纯思考/截断），改带图重发一次强约束直出，仍失败才保留 OCR 原稿。

验证：cargo test 239 passed / 0 failed（新增 `expand_edge_outward_recovers_text_and_stops_at_desk` / `expand_edge_outward_keeps_correct_line` / `expand_edge_outward_caps_on_bright_desk` 三个针对性单测）。纯 Rust 改动，前端未动。

### v0.11.13

用户实测：v0.11.11 裁切管线每次裁切都裁到左边的文字。根因在透视四角的**左缘边界点系统性右偏**：

- **机理**：每行的左边界取「行首亮像素」。数学稿首列文字紧贴纸的左边距（行尾通常留白），贴边笔画把行首亮像素顶到字的右侧；密集页面上这些有偏点能凑成多数派，RANSAC 拟合出的左边直接穿过字列——右边干净所以从不挨裁，症状永远是左边。
- **修复两道**：① 每行边界从首亮像素出发**向外跳 ≤G 像素的暗缝**（笔画/字间隙），遇到更长的暗带（桌面）才停——纸缘不再被笔画右推；② 拟合前做**保守侧分位过滤**（左/上缘保最低 20%、右/下缘保最高 20%）——干净行（行间空白）给出的点取值精确一致，过滤后重新成为多数派，有偏点簇不再左右结果。微偏多保，方向安全。

验证：cargo test 236 passed / 0 failed（新增 `paper_quad_ignores_edge_touching_ink` 回归：75% 的行被从纸缘开始的密集横笔画覆盖时，左缘仍须留在纸缘而非字列）。纯 Rust 改动，前端未动。

### v0.11.12

用户实测：AI 校对报「校对稿未通过校验（疑似混入思考/提示词回显，重试仍未恢复）」，且观察浮窗完全看不到「识别围栏」介入的痕迹。查证两处都成立，均已修复：

- **围栏提取盲区（主因）**：滑窗定位要求起点行与原稿**首行**规范化一致，但校对最常见的操作恰恰是改正首行标题——锚点永远等不到，提取直接放弃；即使首行未改，成稿后面拖着推理尾巴也会把整段后缀顶破行数/字数上限。新增两道恢复策略：③ 全起点滑窗（任何一行都作候选起点，校验兜底过滤）；④ 起点 × 文末锚点配对（终点锚在原稿最后一行的出现位置，专治推理尾巴）。旧的两道（定界标记、整体验证）保持不变。
- **重试不可见**：文本提取重试在 Rust 侧静默进行（只写 debug 日志），前端从头到尾只显示「AI 校对中…」然后报错。现在重试发起前推送 `rh-proofread` 事件，App 层订阅后在信息浮窗提示「校对稿未通过校验（疑似混入思考/提示词回显），正在提取重试…」——围栏介入一眼可见。

验证：tsc + vite build 通过；cargo test 234 passed / 0 failed（新增 `proofread_extract_recovers_when_first_line_corrected` / `proofread_extract_recovers_from_trailing_reasoning` 两个针对性单测）。

### v0.11.11

规划落地：OCR 完成之后、删除单页照片之前，新增裁切管线——逐页跑 v0.11.4 的完整彩色增强套件（透视矫正 → 纸面裁边 → 双遍去噪 → 背景增白 → 淡字补强 boost_ink → 锐化 → 纠偏），用增强页**原地重组 note.pdf**。OCR 输入不受影响（识别的仍是原稿，符合 v0.11.3 裁决）；阅读视图和 AI 校对对照的 PDF 从此是裁切增强版，淡字更清晰。

- **批量导入**：`ocrImportedGroup` 合并 note.md 后调用新命令 `note_finish_pdf` 重组 PDF，再删 page-*.jpg；进度经 convertProgress 报「裁切增强第 i/N 页」。
- **单张识别**：照片界面的「手写识别」按钮完成后对原图**原位增强**（新命令 `image_finish`，PNG 无损 / JPEG q90 写回；与右键「扫描增强」不同，不产生 .enhanced.png 派生文件，原文件直接被干净版替换）。
- **可靠性**：单页增强失败自动回退该页原稿（尺寸读不出用 1500×2000 默认，绝不丢页）；全部失败保留原稿版 PDF 不报错；先写临时 PDF 再改名，中途崩溃不损坏现有文件。
- **实现**：`enhance_color_file` 拆出纯计算版 `enhance_color_image`（不落盘，三条路径共用）+ `encode_jpeg_rgb`。

验证：tsc + vite build 通过；cargo test 232 passed / 0 failed（新增 `note_finish_pdf_replaces_and_falls_back`：混合成功/失败页重写 PDF + 全失败保留原稿）。

### v0.11.10

用户实发三个问题，根因各一，全部修复：

- **`<<<STRUCTURED_MD_END>>>` 标识落盘显示**：AI 结构化的候选提取旧顺序是「先校验带定界标记的全文，失败再走标记提取」——但结构护栏只查内容保留（原文行都在、引用 token 都在、注释数一致），定界标记作为额外行全数通过，于是带标记文本被原样写进笔记。改为先按标记提取再校验，并加最后一道保险：无论哪条路径，定界标记行一律剥除不落盘（新增 `strip_structure_markers` + 单测）。
- **识别引擎被误判为 mineru**：这批照片实际是 PaddleOCR 识别的（sidecar JSON 是 PaddleOCR 结果），但 front matter 写成 `ocr: mineru`、来源写成「本地引擎」、且没触发 AI 校对。根因：`imageOcrSmart` 的 `paddleJsonRel` 只在合成笔记改名时返回，单张图像不改名时为空 → 下游按「无 json 即 mineru」误判。修复：单张图像回退返回刚落盘的 jsonRel。此 bug 同时影响单张识别按钮和批量导入两处。
- **原始 HTML 图块裂图**：PaddleOCR 的图块是原始 HTML（`<div><img src="imgs/..."></div>`），不经过 md 图片渲染器，相对 src 按应用源解析导致裂图。修复：渲染前把原始 HTML img 的相对 src 统一换成 `data-rh-img` 占位，走既有的 hydrateImages 注水管线（回写时自动还原，不会把 data URL 写进 md）。

验证：tsc + vite build 通过；cargo test 231 passed / 0 failed（新增 `structure_markers_never_hit_disk` 单测）；原始 HTML 图块的 src 改写用实发样本做了断言。

### v0.11.9

用户要求对比：把提交 PaddleOCR / 校对 LLM 的图像分辨率从 v0.11.7 的 2400 档回退到 2000 档，实测两档的识别准确率与速度差异后再定档。改动仅两处 `prepare_ocr_image` 调用的 max_dim（2400 → 2000），AI 校对预处理与 OCR 同规格跟随。

验证：cargo test 230 passed / 0 failed（纯 Rust 改动，前端未动）。

### v0.11.8

用户反馈：多张照片导入合并出的笔记里页分割重复（每页叠加多个 `— 1 —` 页标），且出现 `page-01`、`page-02` 这类多余的折叠标题。根因两处，均已修复：

- **`# page-0N` 标题漏剥**：外壳剥离时 front matter 正则只吃掉一个换行，正文残留前导 `\n`，而旧标题正则 `^#…` 没有 `m` 旗标、只在字符串首匹配，于是失配。现改为先吞前导空白再匹配，并加**标题核验**——只有当首行 `# ` 标题与照片文件名 stem 一致才剥掉，不会误伤正文里真实的 `# 标题`。
- **单页锚点叠加**：单页笔记模板自带一条 `<!-- page 1 of 1 -->`，识别正文里可能还有一条，合并时又插入总锚点 `<!-- page N of M -->`——三层叠加。现剥壳时过滤掉单页自身的全部 page 评论行，两页之间只留一个总页标。
- **导入后清理单页照片（用户裁决）**：照片已按拍摄顺序合成 note.pdf，整组逐页识别+合并成功后，原始的 `page-*.jpg` 一并删除（失败时保留以便重试；隐藏的 `.stem.ocr.json/.ocr.md` 侧车保留备查；AI 校对对照的是整份 PDF，不受影响）。

验证：tsc + vite build 通过；剥离函数用用户实发文件的格式做了专项断言（标题剥除/页标清零/引用行清除/正文真实标题保留/标题不匹配时不误剥）全过（纯前端修复，Rust 未动，沿用 230 项 cargo test 基线）。

### v0.11.7

用户裁决：OCR 提交分辨率统一提到 2400 档。此前两层不一致——导入归一化（`OCR_MAX_LONG`）允许长边到 2400，但提交 PaddleOCR 前 `prepare_ocr_image` 压到 2000，长边 2000–2400 的页面会被二次缩放（约 0.83 倍，手写体细节受损）：

- **提交层 2000 → 2400**：`paddle_one_image`（手写识别上传）与 AI 校对的多模态 LLM 图像预处理（原本就与 OCR 同规格）两处调用统一改为 2400，与导入层对齐，全链路一处归一化、零二次缩放。
- 2000 是当年为防云端版面解析 500 的保守值；2400 档的失败率待实测观察，若出现 500 增多可回退。

验证：cargo test 230 passed / 0 failed（纯 Rust 改动，前端未动）。

### v0.11.6

用户反馈：照片导入后 note.md 早已生成，但右下角的识别浮窗和进度条 6 分钟仍不消失。根因是 v0.11.5 逐页识别时**每一页都 `convertStart(pageRel)` 新建一条进度任务**，而这些页级任务从不被结束——总线里永远存在 `running` 任务，浮窗和转圈进度条就一直挂着。本版修复并顺带统一了批次进度口径：

- **一批次一个浮窗、一条进度**：整批只挂 `g.pdf` 一条任务；逐页进度改用 `convertProgress` 更新同一条消息（「第 idx/total 页」），不再产生页级任务。
- 修复后批次完成时该条目正常变为 ✓ 完成态，浮窗不再永久转圈。

验证：tsc + vite build 通过（纯前端修复，Rust 未动，沿用 v0.11.4 的 230 项 cargo test 基线）。

### v0.11.5

用户反馈：多张照片导入后 OCR 结果不可接受（"Uniqueness of Thestegaster" 这类半截词 + 幻觉句），但同一张照片在单张照片 UI 上点「手写识别」效果良好。本版先查清根因，再按要求把导入照片全部改走逐页单图识别管线：

- **根因定位（服务器端 PDF 任务识别退化）**：批量导入走的是 PaddleOCR 的 PDF 任务，单张按钮走的是图片任务，两者同为 PaddleOCR-VL-1.6 job API。下载任务结果 JSON 里的服务器回传图（`inputImage` URL）验证：服务器收到的图本身清晰可读——退化发生在服务器端 PDF 任务的版面检测阶段（layout_det 置信度仅 0.42–0.45，块被从单词中间截断）。客户端无解，只能绕开 PDF 任务。
- **导入管线切换**：照片组合成 note.pdf 后，不再对整个 PDF 提交任务；改为对每页 `page-*.jpg` 逐页调用 `imageOcrSmart`（与单张按钮完全同一条已验证管线），再把各页正文按 `<!-- page N of M -->` 锚点合并进笔记，保留 front matter（`ocr:` 字段回填实际引擎）。
- **中间文件清理**：逐页识别产生的 `page-*-ocr.md` 合并后即删除（隐藏的 `.ocr.json` 侧车保留供校对浮窗）；整篇笔记只发一次 `ocrDone`，AI 校对流程与单张识别完全一致。
- **顺手修复 3 个构建警告**：`tail_len` → `_tail_len`（envseg.rs）、`encode_jpeg` 加 `#[allow(dead_code)]`（仅测试使用）、`point_in_quad` 加 `#[cfg(test)]`。

验证：tsc + vite build 通过；cargo test 230 passed / 0 failed。

### v0.11.4

用户要求：把上一轮讨论中**不依赖 AI 的经典图像处理**全部落进右键「扫描增强」（v0.11.3 精简的是导入管线；右键增强是手动工具，照常保留并加强）。五个营销能力里 4.5 个纯经典算法可实现，本版全部落地：

- **透视矫正（新）**：纸面拍成梯形/斜放时拉正。原理：透视投影保持直线性——Otsu 亮暗掩码取每行/列的纸面边界点 → RANSAC（确定性 LCG，220 轮，内点 ≤2.5px，占比 ≥40%）拟合四条纸缘直线 → 求交得四角 → DLT 单应 + 双线性反采样拉正，输出尺寸取四边最长者（长边超 2400 自动缩回）。角点畸形/拟合不稳/纸面近满幅时自动跳过，回退原亮带裁边——三模式（灰度/彩色/提取笔迹）共用。
- **Otsu 阈值坑修复（透视顺带修掉的真 bug）**：Otsu 只保证类间方差最大，阈值停在两类之间任意位置都一样——双峰 40/215 时阈值恰落在 40，桌面被掩码一起点亮、边缘检测退化成整图。改为取两类均值中点。
- **淡字补强（新，`boost_ink`）**：以低频纸面色为参考，把「比纸面暗」的相对偏离按比例放大（灰度版 gain 1.2 = 偏离 ×2.2；彩色版 0.8 保色相）——浅笔明显加深、深笔顶到黑、纸面不动。比全局 gamma 压深（`darken_ink`）更对症「光照不均导致半边淡」。
- **去颗粒加强**：灰度版中值去噪 1 遍 → 2 遍（归一化后笔画 ≥4px，不会侵蚀字迹）。
- 既有环节保持：百分位对比度拉伸、背景除法美白（灰底/阴影/脏污→白底）、投影纠偏。
- 回归：新增 `perspective_straightens_trapezoid`（900×1100 梯形纸四角检出误差 ≤10px、拉正后输出四角为纸面、纸角字迹保留）/ `boost_ink_lifts_faint_strokes`（偏离 25 的淡笔补强到 ≥45、纸面零污染、浓笔顶黑）；全部 230 个 Rust 测试通过。纯 Rust 改动，前端未动（未跑 tsc/vite）。

### v0.11.3

用户裁定精简手写导入管线（裁切问题反复出现的根治方案）：**本地不再做任何图像增强**。经查证 PaddleOCR-VL 服务端只有方向矫正（`useDocOrientationClassify`，0/90/180/270°）与扭曲矫正（`useDocUnwarping`，褶皱/倾斜）两项预处理，**没有**纸面裁切/去阴影/背景增白——所以这些也不该在本地做，原稿直接上传，识别引擎按版面定位文字、不受纸外背景干扰。

- **导入管线三步走**：①原稿 → `transcode_jpeg`（EXIF 转正 + 分辨率归一化进 OCR 推荐带 短边≥736/长边≤2400 + 转 JPG q90 保彩色）→ `page-*.jpg` 即 OCR 就绪真相源；②OCR 直接吃原稿（MinerU 走 note.pdf；PaddleOCR 云端走单图/按页版）；③`note.pdf` 改由 page-*.jpg 原稿逐页直接合成——OCR 看到的就是 PDF 里的内容。
- **删掉的本地环节**：纸面裁剪、中值去噪、对比度拉伸、纸面美白、墨迹压深、投影纠偏（v0.10.62/0.10.63 引入的一整套灰度增强）从导入路径全部移除；右键「扫描增强」三模式（灰度/彩色/提取笔迹）作为手动工具保留不动。
- **PaddleOCR 请求打开方向/扭曲矫正**：`paddle_submit_job` 的 `useDocOrientationClassify`/`useDocUnwarping` 由 false 改 true（旧注释假设"本地上游已纠偏"，现已不成立）；`useChartRecognition` 仍 false。
- **回归**：三个 EXIF 方向测试改为归一化后口径（20×40 → 736×1472，象限断言改按比例取点）；新增 `transcode_jpeg_never_crops_dark_edges`（四周深色桌面的照片转码后四角仍暗、纸边字迹保留——锁死"绝不裁切"）；端到端导入测试改走新管线（640×900 → 736×1035 彩色页）；全部 228 个 Rust 测试通过。纯 Rust 改动，前端未动（本期未跑 tsc/vite）。
- 注意：旧笔记的 note.pdf 是增强版灰度图合成的，如需"原稿版"PDF 需删除旧笔记目录后重新导入（或右键单图重跑）。

### v0.11.2

用户实测：手写识别漏字——根因是纸面自动裁剪把字裁掉了。旧算法对行/列均值按「≥0.72×最亮」一刀切找亮带、裁完再内缩 6px：拍照光照不均是常态，偏暗一侧的纸面（台灯渐变、阴影）跌破阈值被当成纸外背景，那一侧的字连同纸一起裁掉；写到纸边的字再被 6px 内缩啃掉。三条用到裁剪的管线（手写导入合成 OCR 用 PDF、彩色扫描增强、提取笔迹）全部受影响。

- **纸面检测重写**（`imaging::paper_band_bbox`，三路共用同一框，删掉重复的 `paper_bbox` 旧实现）：①纸芯——0.72×max 亮带 + 闭运算填 ≤3% 短暗缝，只负责可靠定位；②**自适应外扩**——从纸芯逐列/行向外吞并，每侧阈值 = 该侧带外均值 + 30%×(纸芯−带外)，偏暗但仍是纸面的区域收回、暗桌面/手指仍挡在外面；③**墨迹护栏**——边界外 4% 窗口内检出稀疏墨迹（暗像素占比 0.05%..60%，整列纯暗是桌面不是字）就把边界推到最外墨迹处，深阴影里的字也保得住；④取消 6px 内缩，写到纸边的字不再被啃。
- 回归：更新 `crop_to_paper_removes_dark_edges`（无内缩新口径）；新增 `crop_to_paper_keeps_text_on_dim_side`（230→150 光照渐变下暗侧字迹保留）/ `crop_to_paper_keeps_text_at_paper_edge`（距纸缘 2px 的字保留）/ `crop_to_paper_ink_guard_covers_text_in_deep_shadow`（深阴影区字迹被护栏包住且纯暗桌面不被误吞）；全部 227 个 Rust 测试通过。纯 Rust 改动，前端未动（本期未跑 tsc/vite）。
- 已有产物不自动重处理：之前被裁过的 `.clean.png` / `.enhanced.png` / `.ink.png` 与手写笔记的 note.pdf 需重新生成（右键再跑一次「扫描增强」，或删掉旧笔记重新导入手写照片）才会用新算法。

### v0.11.1

用户需求：「纸的底色和阴影都去掉，只留笔写的颜色」。延续 v0.11.0 的保色决策（不做黑白），墨迹像素保留原色，纸面和阴影变成透明，产物是可贴到任意背景的 **RGBA 透明底 PNG**。

- **墨迹提取管线**（`imaging::ink_extract_file`，纯 Rust 零新增依赖）：EXIF 转正 → 分辨率归一化 → 纸面裁剪 → 逐通道中值去噪 + 低频纸面色估计 → 逐像素偏离度图 `strength = max_c |1 − 像素_c / 底色_c|`（纸面含阴影 ≈0，墨迹 >0；底色加下限 16 防除零）→ Otsu 自适应阈值 → 软阈值 alpha（0.75t 以下全透明、1.05t 以上全不透明、之间线性过渡，笔画边缘抗锯齿）→ RGBA 落盘：墨迹像素保留**原始 RGB**，纸面/阴影 alpha=0 → 投影方差法纠偏（strength 二值图测倾，RGBA 四通道同角旋转、透明填充）。
- **保色机制**：黑笔/蓝笔/红章直接保留拍照取到的颜色，不做任何二值化或灰度化；半透明软阈值只作用于 alpha，不改 RGB。沙箱真实文档端到端验证：洋红背景合成下只有墨迹显影，纸面完全透明。
- **入口**：文件树图片右键 →「提取笔迹（透明底）」，产物 `<原名>.ink.png`；`.ink.png` 与 `.clean.png`/`.enhanced.png` 一样不再作为源图出现在右键菜单里。
- 回归：新增单测 `ink_extract_file_makes_paper_and_shadow_transparent`（奶油纸 + 横向阴影梯度 + 黑笔行 + 蓝笔行 + 红章：纸面/阴影 alpha<30、三类墨迹 alpha>220 且蓝笔 B>R、红章 R>B）；全部 225 个 Rust 测试通过；`tsc + vite build` 通过。
- 已知限制（同 v0.11.0 预留项）：书脊弯曲展平 / 方向自动分类待 PaddleOCR 运行时版本；倒置且无 EXIF 的照片需先手动转正；拍摄时纸面外的深色杂物会被当作墨迹保留（产物是透明 PNG，可在预览中直接看出并裁剪）。

### v0.11.0

用户需求：拍照的手写稿 / 印刷文稿，做扫描件化的图像处理——去噪、去阴影、消除倾斜、文本清晰化，且**明确不要黑白、尽量保留色彩**（ v0.11.0 开发中一度做了 Sauvola 黑白二值版，用户否决后撤掉）。

- **彩色扫描增强管线**（`imaging::enhance_color_file`，纯 Rust 零新增依赖）：EXIF 方向转正 → 分辨率归一化 → 纸面裁剪 → 逐通道（R/G/B）中值去噪 → 背景除法去阴影（illumination normalization，三通道同比例缩放，色相保持）→ 轻度 unsharp 锐化 → 投影方差法纠偏 → 落盘 `<原名>.enhanced.png`。与灰度版同一批纯函数逐通道复用。
- **保色的关键取舍**：不做灰度版的百分位拉伸（那是 OCR 前置的黑点/白点拉满，逐通道做会把纸面洗白、色相漂移）；不做二值化、不做墨迹压深。沙箱用真实拍照文档端到端验证：米黄纸面与蓝色地图背景的颜色关系保持，阴影拉平，文字变清晰。
- **入口**：文件树图片右键 →「扫描增强（保留色彩）」；原灰度版保留为「扫描增强（灰度版）」（OCR 前置用），产物仍为 `<原名>.clean.png`；两种产物不再作为源图出现在右键菜单里。
- 回归：新增单测 `enhance_color_file_keeps_hue_and_removes_shadow`（红章色相保持 + 阴影拉平 + 纸面美白）/ `enhance_color_file_recovers_skew`（彩色版纠偏角与灰度版同口径）；全部 224 个 Rust 测试通过；`tsc + vite build` 通过。
- 预留：书脊弯曲展平 / 方向自动分类（PaddleOCR `DocPreprocessor` 的 `doc_unwarping`）依赖 Paddle 运行时，Mac 安装体验本期未验证，列入后续版本；倒置且无 EXIF 方向标记的照片本期不会自动转正。

### v0.10.99

用户实测（约 10 万字符长文的 AI 质检）：质检报告第 2 段失败仅标注、点「一键修复」却直接报「文档 100971 字符，超过 80k 上限，跳过一键修复」。用户指令：**先粗筛，找到质检不合格的地方再用 AI 修复**。本版把一键修复的长文档分支重做：

- **粗筛定位页节**：程序先确定性收集两类位置——① `公式结构破损清单` 命中的破损公式所在页；② 质检报告里「第 N 页 / 第N页」点名的页（窗口化报告的「第 i/n 段」不误当页码；页码与锚点错位时按正文第 N 个锚点页兜底）。只把这些页节按优先级装进 ≤6 万字符的局部上下文。
- **局部修复提示**：长文档模式明确告诉模型「不是全文，只处理提供的相关页节」；find 必须在相关页节内逐字存在且页节内唯一；公式整段替换白名单也只保留落在已选页节内的破损段，未提供页节的内容一律不动。修复应用仍走原有对账护栏（页节唯一 + 分页锚点/`$$`/强调/围栏/链接不变式），通过才写盘。
- **结果可解释**：`.log` 首行注明「长文档粗筛模式」及选中页节数；若某页节超出 6 万字符预算未纳入，逐条列「[范围]」说明，不再静默全跳过。
- 回归：新增 `long_doc_fix_plan_selects_report_pages_and_broken_formula_pages`；全部 222 个 Rust 测试通过；`tsc --noEmit` + `vite build` 通过。

### v0.10.98

用户实测：v0.10.97 只给阅读视图加了位置记忆，PDF 预览标签页切走再切回仍回开头。本版把同款机制补到 PDF 查看器（EditorPane 滚动容器）：按 `项目+文档` 在会话内记忆滚动位置（纵向比例 + 横向比例），滚动时 rAF 节流保存、卸载时再存一次；恢复等占位 canvas 建好（`numPages` 就绪）后双 rAF 落位——占位加载时即带 CSS 尺寸，scrollHeight 早稳定，比例制在缩放/自适应宽重排下都不丢位置。阅读视图（v0.10.97）与 PDF 预览现同口径。

### v0.10.97

用户实测一批三处（Ferapontov 1991 重转稿）：

- **参考文献序号错**（Ferapontov 1991 实测）：数字制文献（`ref-N`，N=原文印刷序号）在文献区被按「引用顺序」重编——正文 `[28]` 指向的条目显示成 `[14]`，序号全乱。修复：`Ctx.citeNo` 对 `ref-N` key 直接返回原编号 N（正文引用与文献区同口径，互不漂移）；作者-年份制（W93 等）无原编号可依据，仍按引用顺序编号。验证：文献区恢复 `[1]…[30]` 顺序，正文引用 `[5]/[7]/[28]` 与文献区编号一致。
- **标签页切换丢失浏览位置**（用户要求记住）：阅读视图按 `项目+文档` 在会话内记忆滚动位置（比例制 scrollTop/scrollHeight，缩放/重排不改总高比），滚动时 rAF 节流保存、卸载时再存一次，挂载/换文档后双 rAF 等布局落定再恢复。
- **md 页面触控板捏合缩放不灵敏**（用户实测张开很大页面几乎不变）：根因是 wheel delta 幂曲线（`1.15^(-d/200)`）对触控板捏合产生的密集小 delta 累积太慢。修复：接入 WebKit GestureEvent——`gesturestart/change/end` 的 `scale` 与手指张开幅度线性对应（`startZoom × scale`），锚定视口中心、沿用既有 zoom 落定还原；Chromium 下手势事件与 ctrlKey wheel 双通道并发会叠加忽快忽慢，手势期间及结束后 600ms 窗口内屏蔽 wheel 缩放；无手势事件的环境（如鼠标 ctrl+滚轮）走原 wheel 路径，行为不变。已知边界：WKWebView 若不给阅读视图派发 GestureEvent，则回退为原曲线（不更差）。
- 回归：三篇文档渲染审计不变（1983：21 编号/12 文献；1984：23/4；Ferapontov：30 编号/65 引用锚点/30 文献/0 字面 `$$`）；TS `tsc --noEmit` 通过。

### v0.10.96

用户要求：给 AI 一键修复加专门针对 KaTeX 解析失败公式的修复能力（Ferapontov 1991 的 OCR 截断半径向量公式是首个实例——程序跑不了 KaTeX，此前「绝对禁止改动 $$ 公式内容」的护栏也让模型无从修起）。三层改动：

- **确定性公式结构体检**（`formula_structure_issues`）：程序虽跑不了 KaTeX，但「必失败」形态可静态判定——逐数学段检查 `\begin{X}`/`\end{X}` 环境栈配对、`\left`/`\right` 计数、未转义花括号平衡。新增为确定性体检第 4 节，`.log` 直接可见（"第 363 行：未闭合的 \begin{array}（缺 \end）…"），并随体检清单喂给 AI 质检复核。
- **修复白名单**（`apply_audit_fixes` 加 `allowed_math` 参数）：find 逐字等于程序预先定位的破损公式段时，放行整段替换——专项护栏：$$ 定界符数量必须一致、替换体自身必须通过同一结构检查（仍不平衡则拒）、长度上限放宽到 2000 字符、其余不变式（分页锚点/强调/围栏）照旧。白名单外的公式 find 含 `$$` 照旧拒绝，行为不变。
- **修复指令放宽**（`pdf_audit_fix_work`）：有破损段时，把每段的完整文本以「公式结构破损清单」追加进模型输入，系统提示加第 7 条——仅清单内公式允许 find=块全文/replace=重建块的整段替换，并指示模型按上下文与文献语义补齐丢失的行、`\end{array}`、`\right)` 与末尾标点。
- 回归：新增单测 `formula_structure_issues_detects_truncated_display`（真实截断形态必中 + 健康公式含 array/\left/转义花括号零误报）/ `apply_audit_fixes_whitelisted_math_block_replacement`（白名单内应用、白名单外拒、坏替换体拒）；真实文档验证：破损公式定位在第 363 行且仅 1 处；全部 220 个 Rust 测试通过；TS `tsc --noEmit` 通过。
- 使用路径：重新转换（或已有质检报告）→ 右下角质检气泡「一键修复」→ 模型重建破损公式，程序对账后写盘并在 .log 记录应用/跳过明细。

### v0.10.95

用户实测（ferapontov1991.md，v0.10.94 重转稿）：「参考文献的序号没有抓下来」——正文 `[28]` 等引用不是可悬浮链接。全面核查修三处，另有用户未报的同类隐患一处：

- **「LITERATURE CITED」文献区标题不识别**（本例主因）：该篇是 AMS 风格刊物，文献区标题是 "## LITERATURE CITED"，旧代码只认 参考文献/References/Bibliography——转换端 `repair_citations` 找不到文献区就不改写正文 `[n]`；渲染端 `extractReferences` 同样不认识，悬浮卡无从生成。修复：转换端两处检测 + 渲染端 `extractReferences` / 环境吞并边界同步加入 `Literature Cited`。该篇 63 处正文引用全部接上（30 条目配对）。
- **渲染期数字引用兜底**（旧稿免重转）：旧稿正文 `[n]` 是字面文本（转换期未改写），渲染端 `repairKeyCitations` 原先只配作者-年份 key（数字条目 key 是 ref-n，`[28]` 配不上）。新增：方括号内纯数字成分且文献区存在 ref-n 条目时映射改写，作者-年份行为不变——旧稿直接打开阅读视图即可悬浮，无需重转。
- **围栏切碎 display 数学块**（重转修复）：LEMMA 4 的陈述以 "…such that" 收尾、其后紧跟 `$$` 公式块，而乱码 OCR 层的终止 needle（公式 `\text{ for any pair }` 里的文字碎片）恰好命中公式行内部——closer 插到 `$$` 开符与公式体之间，块碎成两个字面 `$$` 段落。修复：`wrap_theorem_envs` 定界后检查 closer 落点是否在未闭合的 `$$` 块内，是则顺延到闭符行之后。
- 范围引用 `$[5]-[7]$`（数学壳内的区间）：转换端 repair_citations 本已支持（含数学壳剥离），重转即修；渲染端不支持数学壳区间，属已知残留。
- 顺手：`markdownEdit.ts` 一处 strict-null 使 `tsc --noEmit` 全绿。
- 回归：新增 Rust 单测 `repair_citations_recognizes_literature_cited` / `wrap_theorem_envs_closer_not_inside_display_math`；全部 218 个 Rust 测试通过；TS `tsc --noEmit` 通过；真实文档端到端（raw(2).md 全管线）：30 个 `{#eq:auto-N}` 标签、65 处 `[@ref-n]` 改写、0 处碎块围栏、正文 0 残留字面 `[n]`；1983/1984 渲染回归不变（21/23 编号、0 字面 `$$`）。

### v0.10.94

用户实测：转换 Ferapontov 1991 时 toast「PDF 转换失败: task 37 panicked with message 'end byte index 15 is not a char boundary…'」，转换任务整体崩溃。

- **根因**：v0.10.93 新增的转换期 `merge_heading_continuations` 在判断「Translated from…」译刊页脚时用 `lt[..15]` 按字节切字符串前缀——只要某行第 14–15 字节处恰是一个多字节字符（如左引号 “，占 3 字节），切片点落在字符中间，Rust 直接 panic 终止整个转换任务。Ferapontov 篇恰有这样一行，故 v0.10.93 转换必崩（渲染端不受影响，旧稿仍可正常阅读）。
- **修复**：改用 `lt.get(..15)`（切片越界/非字符边界时返回 None，不 panic），页脚判断逻辑不变；沙箱全管线复现验证——修复后转换跑通全部阶段，`merge_heading_continuations` 7 处改动、7 个定理围栏、30 个 `{#eq:auto-N}` 标签与 v0.10.93 交付时一致。
- 回归：新增 Rust 单测 `merge_heading_continuations_multibyte_char_at_byte_15`（非页脚多字节行原样保留 + 真页脚仍正确丢弃）；全部 216 个 Rust 测试通过。

### v0.10.93

用户实测（ferapontov1991.md，OCR 文本层近乎乱码的一篇）：「公式显示/公式引用问题，DEFINITION、REMARK 等围栏没有建立，节标题有不少 c.f 之类没有的字符」——全面核查此文反应的六类问题，渲染端（旧稿即生效）+ 转换端（重转生效）同口径双修：

- **块内行尾/行内编号形态**（30/33 个公式编号靠它们）：`\qquad\qquad…(28)` 行尾、`\hskip 50mm(29)` 规格行尾、`\quad\text{(33)}`、`(21).` 带尾标点、`\end{array}(6)` / `\end{aligned}\quad(4)` 行内 env 闭符紧跟编号。渲染端 `autoEquationRefs` 新增 trailing 剥离（登记编号 + 设 labelAfterClose + 从行内剥掉）；转换端 envseg 新增 `strip_trailing_eq_no`（无 regex 依赖，手工扫描器，形态 A/B/C 与 TS 同口径）。仅 `(11)`/`(18)` 两处编号 OCR 彻底丢失无法恢复（连引擎 JSON 里都没有）。
- **启发式环境块吞并整节**：注记 6 一句陈述后空行接 "In the analysis…"，旧累积规则全部不命中，围栏吞掉 §4 整节分析 + 公式 (28)–(33)（1540 词）。`renderSegment` 累积循环新增规则 5：空行后的新起段落若是全新句子（大写起头、非公式/枚举/小写续行）且块内已有 ≥60 字符实质内容，则环境陈述到此为止；短头行（"REMARK." 独占一行）不触发，其下一段仍是陈述本身。
- **大写节标题断段**：引擎把多行大写标题切成「标题 + 全大写短段」（"§ 5. THE DESCRIPTION OF TRI-HAMILTONIAN" + "SYSTEMS OF TWO EQUATIONS"）。渲染端 `sanitizeLegacyArtifacts` 新增：标题大写比例 ≥0.7 时空行后的全大写短段（≥2 词、≤90 字符、非年份）逐段并回标题；转换端 engine 新增 `merge_heading_continuations` 同口径。
- **"(cf" 残段节标题**：`promote_runin_headings` 在 "(cf." 缩写句点处提前切断标题（"I. Local Hamiltonian formalism (cf."）。转换端找标题结尾时跳过 cf./e.g./i.e./vol./no./pp./Sec. 等缩写句点；渲染端 sanitize 兜底砍掉任何残留的 "(cf" 残段。
- **译刊版权页脚**："Translated from Itogi Nauki…, Vol. 22, 1990, pp. 59–96." 混入正文——渲染端 sanitize 丢弃（含 Vol./pp./Ser. 且 <160 字符），转换端 `merge_heading_continuations` 同步丢弃。
- **旧稿红 span 残尾公式**（Dubrovin–Novikov 1983 九处 display 公式不可见）：早年转换器给识别失败的公式包红 `<span>`，清洗后只剩 `…" style="color:#cc0000">{公式… $$`（残尾 + 丢了开头 `$$` 的公式体 + 落单收尾 `$$`），渲染成行内文本。渲染端 sanitize 新增两行修复：剥残尾、补回 `$$` 成 display 块、行首印刷编号转 `{#eq:auto-N}`、OCR 残 `*{` → `_{`、pmatrix 内被吃掉一杠的行分隔 `\ ` 补回 `\\`；悬空印刷编号行仅在编号有着落（块同行/块后 `{#eq:auto-N}` 匹配）时删除——1984 篇全靠悬空行喂编号的 (5)(8)(11) 绝不能误删。
- **乱码 OCR 层的定理围栏兜底**：Ferapontov 篇 PDF 文本层是垃圾（'i'、'w 5. THE DESCRIPTION'），引导词定位不到、21 个环境头无围栏。`wrap_theorem_envs` needle 阈值 8→6（REMARK/LEMMA1 等短 needle 可定位），定位失败时 30 行窗口内找下一斜体行作陈述起点兜底包裹。
- 回归：新增 Rust 单测 `trailing_eq_no_shapes_labeled` / `promote_runin_headings_keeps_abbreviation_periods` / `merge_heading_continuations_repairs_caps_and_footer` / `wrap_theorem_envs_fallback_on_garbage_ocr_layer`；全部 215 个 Rust 测试通过；TS `tsc --noEmit` 通过；三篇文档全管线审计——Ferapontov：30 编号 / 33 围栏（最大 177 词，原 1540）/ 0 字面 `$$`；1984：23 编号不变；1983：9 处残尾公式全部恢复显示，编号 13→21。
- 已知残留（OCR 源损坏，非渲染层）：Ferapontov 的半径向量公式（第 9 页）引擎 JSON 本身截断——重建 LaTeX 已核对两个恒等式 `(\vec n;\vec r)=h`、`(\vec r;\vec r)=h^2+\sum\varepsilon_s h_s^2R^2` 成立，请在源码视图手动替换。

### v0.10.92

用户实测（dubrovinnovikov1984.md）：「the class of equations ((1)) and of the Poisson brackets ((2))」——引用显示成红色双括号；公式 (23)（编号在 `\begin{array}` 首列单元格里）漏打标签。两个独立缺陷：

- **双括号引用**：正文 `(1)` 被渲染期 `autoEquationRefs` 改写成 `(@eq:auto-1)`，token 化时占位外的字面括号原样保留，DOM 回填又给编号带上自己的括号——显示 `((1))`。修复在 `postProcessPaper` 回填层：公式引用解析（含 auto-N 缺席兜底）时回收占位紧邻的成对字面括号；手写 `([@eq:x])` 与转换产物 `(@eq:auto-N)` 两种来源同口径，显示统一为单个 `(N)`。
- **array 单元格编号**：`\begin{array}{ll}(23)&…` 的编号是首行首列单元格，此前的块首/第二行探测都够不着（(3)/(23) 漏网）。转换端（envseg）与渲染端（autoEquationRefs`）同口径新增：第二行 array 形态剥编号贴 `{#eq:auto-N}`、保留 `&` 维持列对齐；开块同行紧跟 array 的 `$$\begin{array}{ll}(3)&…` 形态同样处理。编号入 eqNums 后正文 `(23)` 引用也一并转换为可悬浮链接。
- 说明：用户在看的 dubrovinnovikov1984.md 是 v0.10.85 第二行探测加入**之前**转换的旧稿（日志只有分页重建/体检，没有重新转换），渲染端修复对旧稿直接生效，无需重转；重转则连源码里的 `{#eq:auto-N}` 标签一起落上。
- 回归：新增 Rust 单测 `array_cell_no_second_line_labeled` / `array_cell_no_opener_same_line_labeled` / `repro_1984_block1_qquad`；全部 211 个 Rust 测试通过；两篇 Dubrovin–Novikov 文档全管线（renderPaper + postProcessPaper）扫描 0 处双括号、0 处字面 `$$`。

### v0.10.91

用户实测（dubrovinnovikov1984.md）：「…generates equations of the form」下面的 (24) 公式渲染成红色字面 `$$…$$`。根因是一类结构性缺陷：

- `(N)$…$` 整行编号公式被提升为 display 块时是**原位替换**——上一行常是正文（「…of the form」），块前**没有空行**；marked 的数学分词器只认块首的 `$$`，紧跟正文的 `$$` 整块降级为段落内字面文本。
- 修复（四处同口径补空行）：转换端 envseg 内联提升 + `$$` 开块行（另：提升产物改多行形态 `$$\n…\n$$ {#eq:auto-N}`，与引擎原生 display 块一致）；渲染端 `autoEquationRefs` 同上两处；`stripLabels` 重构 display 块时检测前文无空行则补；`renderSegment` 段落吞并在行首 `$$` 处止步（双保险）。缺空行判定幂等（已有空行不重复补）。
- 回归：既有 envseg 两个单测随新输出形态更新；新增 `inline_eq_promotion_inserts_blank_before_block`（正文+内联提升/`$$` 开块两形态、已有空行不重复补）；全部 208 个 Rust 测试通过。两篇 Dubrovin–Novikov 文档全页扫描 0 处字面 `$$`。
- 说明：该文 (24) 内容里的 `+\cdot s,` 是 OCR 把原书 `+\cdots,` 认错（内容层非渲染层），渲染修复后仍显示——需 AI 质检或源码视图手动改。

### v0.10.90

### v0.10.90

用户决策：定理/定义/命题/引理/推论/注记/例等围栏渲染时按种类区分边框与背景色，背景色从各现有主题色卡中选取。

- **纯 CSS 实现**（index.css，零 TS 改动、零转换、所有文档即时生效）：三套阅读色卡（默认米白/sepia 纸黄/night 暗夜）各增补三个种类族变量——`--paper-kind-stmt`（定理/引理/推论/命题，靛蓝系）、`--paper-kind-def`（定义/假设，松绿系）、`--paper-kind-ex`（例，暗紫系），各配淡染背景色（亮主题 7%、night 10%）。缺变量时回落 `--paper-accent`，永不破主题。
- **颜色为主、线型为辅**：原线型个性全部保留（引理双实线、定义虚线、推论圆角细环、假设 5px 宽边），叠加族色。注记保持中性灰褐、证明保持透明无底色（数学排版惯例），标题/摘要块不动。
- **sepia 色相往灰里压一档**配纸黄；**night 整体提亮一档**保证暗底可读。沙箱 chromium 三套主题截图目检通过（9 种围栏全种类样例）。
- 编辑器源码视图不受影响（围栏块只存在于阅读模式渲染）。

### v0.10.89

### v0.10.89

用户实测（dubrovinnovikov1983.pdf 第 2 页）：黑体节标题「II. The Hamiltonian formalism…」没被识别成节标题，且其上方注记的围栏跨过它吞掉了整节正文。一查是两个连锁根因，本版全修：

- **跑版节标题提升（转换期，确定性）**：OXR catalog 只收录独立标题块——「## III」「## REFERENCES」在目录里，而「I.」「II.」这类**跑版标题**（粗体标题与正文被 OCR 合并进同一个 text 块）拿不到 title_level，永不升级为 `## ` 标题。新增 `promote_runin_headings`：行首罗马数字 + 标题句（8–150 字符、≥2 词、不含 `$`）+ 长正文（≥40 字符、大写/引号/括号起头）→ 拆成 `## 数字. 标题.` + 正文段。标题里的 `**` 粗体标记剥掉（标题样式自带加粗）。幂等（二次运行跳过 `## ` 行）；阿拉伯数字编号、短正文（枚举项）、小写起头、缩进行一律不碰。配 2 个单测（含真实 Dubrovin–Novikov 字符串与粗体标题变体）。
- **启发式吞并止步（渲染期，双保险）**：旧稿（未重转）里注记/定理启发式块吞并正文时，在罗马数字跑版节标题段（≥60 字符）处止步——`paper.ts` 吞并循环新增第 4 条边界规则。修复后旧稿立即生效：II. 段落在注记块外，注记正文仍在块内。
- **字体强调还原两处修复**（`pdf_emphasis.py`）：① needle 60 字符截断退到词边界——断在词中间的 needle 永远匹配不上 place() 的整词 guard（实测「…Bogolyubov-Whitman averag」整词守卫恒拒，I. 节标题粗体全丢）；② 罗马数字跑版节标题行豁免「整行 ≥70% 同式」抑制——这类行天生接近整行粗体，不豁免则黑体标题永远丢标记（页眉抑制不受影响：环境引导词/陈述体窗口判定在前）。I. 节标题粗体现已正确还原；II. 的粗体因该 PDF 文字层本身把 Whitham 拼成 Whitman（与 OCR 稿差一个音节）而按原样匹配跳过——best-effort 还原，不影响结构修复。

注：md 结构修复（## 标题）需对该 PDF **重新转换一次**；渲染期止步规则对旧稿立即生效。

### v0.10.88

### v0.10.88

用户定案：既然转换管线已经把定理/推论/注记/例包进带种类标记的围栏，围栏块首行冗余的英文引导词与编号就应剥掉，和 Definition（启发式块路径早已如此）一致：

- **渲染期剥离**（paper.ts `renderBlock` fenced 分支）：`::: {.theorem}` 等围栏块的首行若匹配环境头（`Theorem 2.` / `Corollary 1.` / `Remark 3.5.` / `注记 3.` / `例 2.` / `定义 …` 等 17 种引导词），引导词+编号从正文剥除，**编号进块头**（原文编号优先，无编号才按种类顺序计数），正文从陈述内容开始。md 源码不动（编辑器源码视图仍见原文，符合可逆原则）。
- **中文边界防护**（`matchBlockStart`）：引导词后无编号/标点/空白边界、直接跟汉字的不再算环境头——「例如，我们考虑…」「注记若条件成立…」这类正文句首此前会被 `例`/`注记` 误吞；fenced 首行剥离上线后这个误判会把整段陈述切坏，一并修掉（启发式路径同受益）。
- 跨页 `.cont` 续块不剥（无块头，编号无处可放）；Proof/证明 块与启发式块维持原口径；`(Main)` 这类定理名保留在正文。

### v0.10.87

用户实测（dubrovinnovikov1983.pdf 转换稿）三处问题，本版全修：

- **(14) 与 (14') 公式不打标签**：`(14)$…$` 编号与 `$` 之间无空格，旧形态正则要求至少一个空格 → 不匹配；`(14')` 是**撇号编号**，v0.10.84 起被设计为「整行吞掉不贴标签」（当时 auto-N 字符集不容撇号）。本版：编号字符集全面扩入撇号——`auto-14'` 成为合法标签（stripLabels/EditorPane/渲染编号显示同步放宽）；新增 OCR 丢开括号形态 `$14^{'})\quad…$`（$ 后直奔数字）的识别；(14') 这类撇号公式从此可打标签、正文 `(14')` 自动成 `[@eq:auto-14']` 悬停引用。TS（renderPaper，老文档立即生效）与 Rust envseg（转换管线）同口径修改。
- **定理 2 围栏吞掉整节 III**：`wrap_theorem_envs` 的斜体行走终止于下一个环境引导词行（Example 1），落在 `## III` 节标题**之后**，围栏把整节包进定理 2。修复：硬边界规则——无论斜体证据如何，围栏不得跨越 ATX 节标题，(头, 终止) 区间内首个 `#{1,6} ` 行处强制截断（跨页续接仍走 `.cont` 机制，不受影响）。
- **参考文献 [1] 后多出的 `:::`**：上一条的连锁后果——终止行落到文末参考文献条目，闭围栏插在了 `[1]` 之前，渲染成字面 `::: `。随围栏边界修正消失（重新转换后）。

注：已转换的旧稿中围栏范围错误无法渲染期热修（属 md 结构本身），需对该 PDF **重新转换一次**；(14)/(14') 标签无需重转，打开即生效。

### v0.10.86

用户实测（dubrovinnovikov1983.pdf，跳过 AI 质检直读）暴露两个独立根因，本版全修：

- **阅读视图红色公式（根因一：序数剥壳跨行误伤）**：`unwrapMathCitations` 里 `$(N)$` 剥壳正则的 `\s*` 能吃换行，把跨行的 `$$\n(17)\n$$`（上一个 display 闭栅栏 + 孤儿编号行 + 下一个 display 开栅栏）误判成内联壳剥掉——两块公式被 merge 成一块、编号变字面 `$(17)$` 混进公式体，KaTeX 解析失败整段标红（例 1 的 (16)-(18) 三公式连锁受害）。修复：剥壳逐行进行 + 两侧非 `$` 守卫。修复后该文档 21 个编号公式全部正常打标签渲染，0 处 katex 错误。
- **分页重建 / 字体强调在 Mac 上静默失败（根因二：Python 3.10+ 语法）**：内嵌 `pdf_emphasis.py` 的 `def squash_char(c: str) -> str | None:`（PEP 604 联合类型）在 mac 自带 Python < 3.10 上运行即 TypeError——`分页重建` 回退引擎分页、粗斜体还原被跳过。修复：文件头加 `from __future__ import annotations`（注解全部惰性化），3.8/3.9 均可运行。脚本缓存按内容比对自动重写，升级后下次转换自动生效。

### v0.10.85

四阶段一次做完，目标：准确、高效、围栏准确、标签准确。

- **阶段 1 · 确定性体检前置（新命令 `pdf_preflight`，无 LLM）**：转换完成、环境识别之前先跑程序检查——乱码/替换符/控制字符扫描、围栏结构运行平衡（报具体行号）、$$ 按页段奇偶、图片引用-文件对账。报告写进 `.log`，并随 AI 质检 prompt 附上：LLM 从「全文找问题」变为「复核清单 + 判错别字/公式合法性」，降 token、减漏检。设置里关闭 LLM 核查时体检也照跑（零成本）
- **阶段 2 · 围栏与标签准确**：
  - envseg 不变式从「::: 总数奇偶」升级为**运行平衡计数**——15 开 7 闭这类实质失衡（总数是偶数，旧守卫抓不到）现在定位到具体开围栏行并放弃写盘
  - 公式编号归一化补齐「块首编号独占第二行」形态（`$$\n(16)\qquad…\n$$`，例 1/例 2 典型 OCR 形态）与 `(15')` 撇号孤儿（块内块外都整行吞掉、不贴标签防撞号）——与 v0.10.84 前端规则同口径，标签在**转换产物里**就是对的
- **阶段 3 · 高效**：
  - 质检窗口化：md 超 8 万字符按页锚点切 ≤7 万字符的段逐段质检、按段合并报告（单段失败不拖垮整体），消灭截断盲区
  - 设置 → AI 服务新增「AI 质检模型（可空）」：质检以复核为主，可配更快/更便宜的档位，空 = 跟随主模型（环境识别仍用主模型）
- **阶段 4 · 一键修复内容级护栏**：套用修复 hunk 前新增——含 HTML 残片（`</`/`<span`/`<div`/`style=`/`class=`，专治 KaTeX 错误 HTML 烤进 md）直接拒收；唯一性从全文唯一收窄到 **find 所在页节内唯一**（跨页同名片段不再贴错页）；不变式新增「数学段内星号计数」（全文星号不变但数学段内 _→* 腐蚀旧护栏抓不到）与「围栏结构平衡」
- 新增 5 个测试（体检报告、修复护栏、第二行编号、撇号孤儿、15/7 围栏失衡），cargo test 203 全绿；tsc + vite build 通过

### v0.10.84

- **编号公式自动打标签回归**（用户改裁：「所有编号的公式都打标签，不管引用了没有」）：恢复 v0.10.80 移除的 `autoEquationRefs`（孤儿 `(N)` 行吸收、块首/行内编号剥离贴 `{#eq:auto-N}`、整行编号行内公式提升、正文 `(N)`→`(@eq:auto-N)` 带守卫）。带 PDF 编号的公式一律右侧 margin 显示原编号，与是否被引用无关
- **新增「块首编号独占第二行」形态**：`$$\n(16)\qquad…\n$$`（例 1/例 2 的典型 OCR 形态）剥编号贴标签
- **修复三个连锁状态机 bug**（本次实测暴露，旧版即存在）：
  - 单行块带尾随标签 `$$…$$ {#eq:auto-2}` 尾正则不认 → 误判多行 opener → inMath 卡死 → 后文编号探测全失效；现尾正则容忍尾随 `{#eq:…}`
  - 闭行 `$$ {#eq:auto-15}` 以 `}` 结尾，旧 `endsWith("$$")` 判不断 → 同样卡死；现按「裸 `$$` / `$$ {#eq:…}` / 内容行尾 `$$`」三形态判闭
  - 剥离正则把闭括号 `)` 落进可选组 → `(16)` 只剥掉 `(16` 留下 `)\qquad…`；现已显式匹配
- **`(15')` 撇号编号**：孤儿行整行吞掉不贴标签（`auto-N` 字符集只容数字+单字母，撇号无处安放），公式照常渲染，仅 margin 不显示 15′
- 验证：Dubrovin–Novikov 新转换稿 20 个标签（auto-1..21 中存在的编号全覆盖）、(16) 正文引用自动变悬停 chip、0 裸 `$$`；旧损坏稿回归无损（9 行源码级残留属转换器侧，另案处理）

### v0.10.83

- **区间引用数学壳剥壳**：OCR/LLM 常把区间文献引用整段包进数学定界符（`$[@ref-5]-[@ref-6]$`），旧版 `unwrapMathCitations` 只剥单条 `$[@key]$`，区间形式会被 KaTeX 整体渲染成数学（两端引用都失去悬停浮窗）。现在先剥区间壳再剥单条壳（含 `$\]`/`$\[` 转义变体与中/英文短横线），剥后 `[@ref-5]-[@ref-6]` 恢复为两个独立的悬停引用 chip（显示 `[4]-[5]`）。渲染层修复，对已转换的旧文档立即生效，无需重新转换 PDF

### v0.10.82

- **README 补记**：AI 助理面板两项改动其实自 v0.10.79 起已随包发布，此前 changelog 漏记，本版补录并同步能力描述（代码无变化）：
  - **YOLO 复选框 → 放行档位三档下拉**（严格 / 宽松 / YOLO，记忆选择）：严格 = 写文件、跑 Python 都逐项确认；宽松 = 写文件自动放行（git 快照可回滚），跑 Python 仍需确认；YOLO = 全部自动执行。放行卡片上「全部放行（YOLO）」点击后同时把档位切到 YOLO
  - **思考过程默认折叠**：推理模型的 reasoning_content 流式转发后收进一条「思考过程（n 字）」胶囊，默认折叠，点开才看全文；每次提问重新折叠

### v0.10.81

- **设置 → 通用 → AI 质检（LLM 核查）开关**（默认开）：关闭后 PDF 转换完成即收尾——跳过 AI 质检气泡与一键修复（不再调用 LLM 核查）；环境识别（结构化所必需）、确定性引用对账、分页收尾检查照常
- 一键修复按钮增加防御：开关关闭时点击只提示，不发起 LLM 请求

### v0.10.80

- **渲染期公式自动识别整体移除**（用户定案精简）：`autoEquationRefs`（孤儿编号行吸收、`$$` 块首 `(N)` 剥离贴标签、行内编号公式提升、正文 `(N)`→`(@eq:auto-N)` 改写）从 `renderPaper` 删除，约 110 行。渲染只认转换期已写进 md 的 `{#eq:…}` 标签与 `(@eq:…)` 引用：
  - 有标签 → 正常编号显示 + 引用回填（不变）
  - 没标签只有编号的公式（如 `$$(7)\qquad…$$`）→ 原样渲染，编号留在公式体内可见，不再自动贴号
  - 旧稿残留的孤儿 `(N)` 行 → 按普通文本显示，重新转换即由转换管线清理（其标注逻辑保留）
  - `[@eq:auto-N]` 绑定缺席仍按 N 兜底显示（v0.10.73 规则不变）
- 顺带效果：渲染不再改写 md 文本，悬空 `$$` 错配 class 的触发面进一步收窄（v0.10.79 守卫继续兜底）

### v0.10.79

- **修复 `stripLabels` 公式标签跨段吞并**（用户实测 Dubrovin–Novikov 1983）：转换稿/AI 修后稿里可能出现「悬空 `$$`」（如 `H=\int h(u),dx, $$ {#eq:auto-4}`，开稿 `$$` 丢失），原全局正则会把它与后面很远的「`$$` + `{#eq:…}`」配成一对，把两个 `$$` 之间的全部正文（段落、`:::` 围栏、`<!-- page -->` 分页标记、整章内容）吞进公式体；连锁导致后续公式错配成 marked 拒绝渲染的非对称 `$$\n…$$` 块、分页丢失、区块嵌套错乱。现在：标签匹配不得跨空行、不得内含 `$$`、不得含围栏/页标/标题行；坏匹配保留开头 `$$` 后从其后重扫，内侧完好的「公式+标签」仍能正常配对
- **修复阅读模式 `$$` 多行吞吃跨空行**：display 公式内不存在空行，悬空 `$$` 在空行处即停吞——坏顶多坏当前一段，绝不吞并后文
- 引擎原生形态 `$$\nH=…\n$$ {#eq:x}` 的标签剥离不再在公式块内留下空行

### v0.10.78

- **pdf_refine（LLM 全文重写）正式退役**：转换流水线不再调用它——「插公式/定理标签 + 引用改写」由结构管道的阶段 0/0b/3a/3b + 窗口化裁决接管，符号级修复由 AI 质检一键修复承担（用户逐条放行，本来就更符合符号级-only 的定案）。流水线只保留确定性的**引用对账**（无 LLM，漏标引用程序补齐）。`pdfRefine` 导出与 `engine::pdf_refine` 命令暂时保留（注释标注 deprecated），确认稳定后下版删除
- **P6 金标准验收（自动化部分落地）**：抽出 `struct_deterministic_pass`（阶段 0 → 0b → 1 → 2 → 3a 纯函数，无 LLM/无磁盘），新增 Crouzeix 形态端到端测试——跑版页眉过滤、孤儿 `(2.1)` 归一化、块首内联编号、裸公式裹 $$、正文引用改写、未决 `(9)` 收集、**重跑幂等** 8 项断言
- **小节编号 `(2.1)` 全链路支持**（金标准暴露的真缺口）：此前孤儿编号行/正文引用扫描都只吃 1-2 位整数，Crouzeix 这类按节编号的论文整类漏转。现统一支持 `D{1,2}[.D{1,2}][a-z]` 形态（`(2020)` 年份仍被守卫排除）
- **80k 上限**：本版保留——envseg 主环境识别仍是全文候选切分，迁窗口化待下轮实测后再动

### v0.10.77

- **P3 窗口化裁决（adjudicate.rs，新模块）**：阶段 0b 特意留下的「未决引用」现在有了归宿——按行距聚成窗口（相邻 ≤25 行合并，单窗 = 骨架行截断 48 字符 + ◇ 任务行全文 + 候选键白名单），每窗独立问 LLM 一次，窗口数上限 8。骨架代替全文，免费模型也能裁决长文档；LLM 失败只记日志，不使环境识别失败
- **P4 新操作类型**：`eq-label`（给 $$ 块补 {#eq:auto-N}，单行贴同行、多行贴闭行、锚点引用块内行时自动找开/闭块）、`cite-resolve`（未决 (N) 判给白名单键，"none" 确认不转）、`merge-candidates` / `split-candidate`（候选表记账操作，锚点校验后生效）。应用层带逐操作校验（锚点唯一、key 白名单、幂等）+ 全局不变量（分页锚点计数）复核，违例回退并记日志
- **阶段 3a 确定性修**：OXR 说是独行公式但文本是裸行的，直接裹 `$$…$$`（剥到尾随 (N) 时贴 {#eq:auto-N}，`f(x) = (2)` 这类数学括号不动）——不劳 LLM
- **用户 Mac 构建警告清零**：上一版残留的 4 个 dead_code 警告（Candidate.kind / EnvAnchor.no / key() / render_fence）随 P3 真正消费 + 精确标注全部消除
- **范围说明**：80k 字符上限本版保留（envseg 主流程仍是全文候选）；Merge/Split 为候选表记账，待候选物化迁到 segment 表后驱动文本

### v0.10.76

- **P5 确定性引用改写（structpipe.rs，新模块）**：环境识别的阶段 0 与阶段 0b 之间新增仲裁表——扫全文建「公式标签 / 环境头 / 文献区」三张索引（`build_arbiter`），正文残留的 `(N)` 引用按归属改写为 Pandoc `@` 引用：公式 → `(@eq:auto-N)`，环境 → `(@thm:theorem-2-1)` 形态（kind slug + 序数），无歧义依据的**原样保留不猜**（交给后续 LLM 阶段）。守卫齐全：`@` 前缀幂等、数学段内不动、卷号 `152(1)` 类不碰
- **P1 OCR 证据对齐（evidence.rs，新模块）**：同目录 OXR JSON（`<stem>.json`）的页/块结构映射回 Markdown 行——每行拿到「物理页码 + 块类型（text/interline_equation/title…）」证据。对齐策略与分页 v2 一致（forward-only 游标、宽松归一化、header/footer/页码/跑动页眉过滤），定位失败的块不报错只留空证据（降级处理）
- **P2 三通道结构候选（segment.rs，新模块）**：环境头（A）/ display 公式错位行（B）/ 参考文献区（C）的全文候选总表，每个候选带置信级——文本形态 + OCR 证据双命中为**高**（如「OXR 亲口说是独行公式但文本无 $$ 包裹」），只文本命中为中，无编号弱形态为低；跨页断块（page 注释夹在中间）自动合并
- **流水线接入**：转换 → 环境识别现在依次跑 阶段 0（公式编号归一化）→ 阶段 0b（引用改写，逐条写诊断日志）→ 阶段 1（证据对齐统计）→ 阶段 2（结构候选清单）→ 既有 LLM 环境识别。诊断日志 `.llm-segment.log` 可看到每个候选的行号与证据
- **范围说明**：pdf_refine 的退役按计划推迟到 P3（窗口化裁决）落地之后——它承担的符号级修复目前无替代；本版不动它

### v0.10.75

- **修 AI 助理首次提问必挂（用户截图：LLM HTTP 400 "Messages with role 'tool' must be a response to a preceding message with 'tool_calls'"）**：根因是工具调用循环里漏了把 assistant 消息（带 tool_calls 数组）写进 messages——只推了 role=tool 的结果，DeepSeek 一律拒收。补 `assistant_tool_message()` 构造器 + 回归测试
- **环境识别并入 PDF 转换流水线，排在 AI 质检之前（用户定案）**：转换完成 → 环境识别（定理/公式/引理等裹 ::: 围栏）→ AI 质检对着结构化后的稿子做符号级检查。质检气泡新增「环境识别中…」阶段提示；识别失败不阻断质检（自身有三重校验回退）；识别写盘后自动重读磁盘
- **公式编号 Pandoc 化落源码（用户要求：不靠渲染模式临场解读）**：环境识别新增「阶段 0」确定性归一化（TS autoEquationRefs 的 Rust 移植 + 幂等强化）——孤儿 (N) 行转给紧随 display 公式贴 `{#eq:auto-N}`；`$$(6)\qquad…$$` 块首内联编号剥离贴标签；整行编号行内公式 `(N) $…$` 提升为 display + 标签（行尾 `:::` 挪下一行）；正文 (N) → `(@eq:auto-N)`（区块词/卷号/数学段内不动）。**比 TS 版补的缺口**：闭行已带 `{#eq:auto-N}` 标签时登记编号尾 N，正文 (N) 引用照常转换；全套幂等（重跑输出 0 改写）。悬停浮窗走既有标签管线（stripLabels → targets），源码里的标记就是引用机制
- **源码模式可编辑（用户裁定）**：literature/*.md 在源码模式（CodeMirror）下不再只读——落盘走同一套防抖保存 + git 快照，改动可追溯可回滚；阅读/渲染视图仍是只读呈现
- **设置重排**：新增「Zotero / WebDAV」标签页（Zotero 数据目录 + Web API Key/userID + WebDAV 三件套，从 AI 服务页与常规页迁入）；五个标签页标题前加手绘图标（与左侧文件树同一风格：viewBox 16 / stroke 1.3 / 圆角线帽）；顶栏设置按钮换同一风格的齿轮
- **WebDAV 空目录上传（此前是遗漏，不是有意）**：同步现在先遍历本地目录（含空目录）逐级 MKCOL 补建远端目录，`mkcol` 返回 201=新建/405=已存在；报告新增「📁 新建目录 N」明细，.webdav.log 全程留痕
- 验证：cargo test 166 全绿（新增 16 个：公式归一化 14 + 助理消息结构 1 + 目录收集 1）；tsc + vite build 通过

### v0.10.74

- **AI 助理从占位变正式功能**（原「阶段 4」面板）：对标 Obsidian Claudian 的库内 agent——问答、读、写、联网搜索、归纳、生成并运行 Python，全部可用。此前发消息只会回「阶段 4 启用」占位提示
- **工具集（7 个，Rust 侧实现，路径全部走 proj_abs 白名单）**：`list_files`（列项目文件，可过滤）/ `search_text`（库内全文检索，带行号与上下文片段）/ `read_file`（带行号分段读，大文件 offset/limit 续读）/ `write_file`（覆盖或追加，父目录自动创建）/ `run_python`（本机 python3，在项目根目录运行，≤120 秒超时，stdout/stderr 截尾捕获）/ `web_search`（Google CSE，复用设置里已有的 Key/CX）/ `fetch_url`（网页正文提取，无依赖 HTML→文本）
- **LLM 工具调用循环**：OpenAI 兼容 `/chat/completions` + `tools`（SSE 流式），单命令内最多 15 轮工具调用；思考/回答文本逐字转发前端实时渲染（推理模型的 reasoning_content 也转发，界面不空等）
- **人工放行机制**：`write_file` 与 `run_python` 默认挂起——前端弹放行卡片（操作清单 + 内容预览 + 可选留言），「放行所选」逐条勾选执行、「拒绝」把原因回给模型换方案、「全部放行（YOLO）」本次对话起不再询问；面板头部是**三档下拉**（严格/宽松/YOLO，记忆，v0.10.79 起替代原 YOLO 复选框）。只读工具（搜索/读文件/联网）不打扰
- **对话面板重写**：气泡式对话（Markdown + KaTeX 公式渲染）、状态行（正在思考/执行工具/等待放行）、逐字流、清空对话、未配置 LLM 时诚实提示去设置填写；对话状态（messages+pending）随命令往返，后端无会话残留
- 验证：cargo test 151 全绿（新增 9 个：HTML→文本/实体解码/放行描述/工具 schema/越界拒绝/Python 超时输出等）；tsc + vite build 通过

### v0.10.73

- **公式编号以 PDF 原编号为准，消灭「双重编号」（用户反馈：公式出现两个不同编号）**：此前每个 display 公式都按出现顺序打序号，而 PDF 转换稿里编号是转换时硬写进公式体内的——同一公式就出现「体内硬编号 + 顺序序号」两个编号。现在：**`{#eq:auto-N}` 标签的公式直接显示 PDF 原编号 N**（标签名里的 N 就是 PDF 序号）；无标签的 display 公式不再自动打顺序号（与 PDF 一致）；手写语义标签（如 `{#eq:euler}`）维持顺序编号不变
- **引用即使落空也按 PDF 编号显示**：`[@eq:auto-N]` 因公式块缺失/跨段等原因没绑上标签时，不再残留 `[@eq:auto-N]` 占位残字，直接按 N 显示——auto 标签的编号永远可信
- **行内编号公式识别（autoEquationRefs 补三种形态）**：①`(N) $…$`（可带行尾 `:::` 闭围栏）和 `$(N)\quad…$` 这类整行编号行内公式 → 提升为带 `{#eq:auto-N}` 标签的 display 公式，行尾 `:::` 挪到下一行（原先围栏同行 div 不闭合）②`$$` 块首内联编号（`$$(6)\qquad…$$`）此前只剥离不贴标签、引用永远落空，现在正确贴标签 ③**修单行 `$$…$$`（开闭同行，含行尾句号形态）被误判为多行块**——孤儿编号 (N) 因此错贴到后面的公式块上，造成编号错位（连环 bug：`String.replace` 替换串里的 `$$` 是转义只出一个 `$`，公式被吃掉一个美元符）
- **正文 (N) → 引用转换沿用既有守卫**：Lemma/Theorem/Section 等区块词后、期刊卷号 `152(1)` 形态不误转
- **编辑/阅读模式（EditorPane）公式标签可视化（可逆）**：`$$…$$ {#eq:auto-N}` 后的标签不再显示为字面 `{#eq:auto-1}` 残字，渲染为公式右侧的 (N) 编号；正文 `[@eq:auto-N]` 渲染为 (N) 引用样式。两个都是可逆 span——编辑回写时按 `data-eq-src` 精确还原原文，不会把编号写进 md；@ 气泡正则同步排除 `eq:/fig:/tbl:/sec:` 等 Pandoc 交叉引用前缀（`[@eq:…]` 不再被切成半个文献气泡）
- 验证：9 组转换形状用例全过（含 dubrovinnovikov1983 真实段落）；tsc + vite build 通过。Rust 侧未改动

### v0.10.72

- **修「环境识别跑完和以前没区别」（用户实测反馈，`.llm-segment.log` 取证）**：模型两轮输出其实完全正常（第 2 轮给出 11 个操作、解析成功），但**三重校验里的「行覆盖完整性」过严**——它要求原始候选的每一行都必须仍属于某个环境段，而模型用 adjust-end 收缩「吞并正文」的过长的候选时，释放出来的正文行必然无人覆盖 → 整体回退、文档纹丝不动；贪心回退从尾部丢操作，还把唯一能修原文编号冲突的 reclassify 也丢了。修复：①覆盖检查放宽为「环境头行必须仍在」（释放的尾部由 materialize 原样保留为正文，内容绝不丢）②remove 撤掉的候选跳过覆盖检查（顺带修了 remove 永远过不了校验的潜伏 bug）③回退链条逐步把失败原因写进日志。新增 2 个回归测试（边界收缩+改类全生效 / remove 过校验）
- **模型零操作也重裹围栏**：上一版模型返回零操作时直接返回「无需批改」，跳过了「识别结果统一重裹 Pandoc `::: {.kind}` 围栏」。现在零操作也会走完 apply/校验/materialize（文档本就裹好则提示未改动）。新增回归测试
- **防截断契约加强 + 回退可诊断**：系统提示明确禁止先输出思考/分析/计划（用户日志里 deepseek 第一轮把 16k token 全部烧在英文自言自语上，JSON 被截断；重试轮已能正常出 JSON）；贪心回退每一步的失败原因逐条记入 `.llm-segment.log`
- **日志可见性**：环境识别的结果/报错信息里直接附上日志路径（`literature/<slug>/.llm-segment.log`），WebDAV 同步的成功/失败提示里也附上（项目根 `.webdav.log`），并注明 Finder 按 ⌘⇧. 显示隐藏文件——两个日志都是点开头文件，Finder 默认不显示，这是「没找到文件」的原因

### v0.10.71

- **修 WebDAV 同步 404 的真正根因（PROPFIND href 相对化）**：v0.10.69/70 修掉了目录创建问题后暴露出下一层——坚果云 PROPFIND 返回的 href 是**带 `/dav/` 前缀的绝对路径**（如 `/dav/ResearchFusion/<项目>/paper.md`），而客户端拼接请求路径时用的是不带前缀的相对路径，剥前缀失败导致子路径里混进 `dav/` 段（`ResearchFusion/<项目>/dav/ResearchFusion/…`），递归下钻立刻 404。修复：`DavClient` 记录 base URL 的服务器侧前缀（`base_path`），相对化时先剥 `scheme://host` 再剥 `base_path+parent`；新增 3 个回归测试（坚果云绝对 href / 全 URL href / scheme 剥离）
- **WebDAV 详细诊断日志**：同步全程写入项目根 **`.webdav.log`**——服务器/账号/远端目录、每个 PROPFIND/GET/PUT/MKCOL 请求一行（方法、路径、状态码、耗时、字节数）、两端快照数量、同步计划逐项、每个动作的落实结果、最终统计；失败也留痕
- **环境识别诊断日志**：写 LLM 原始输出到**文献目录下 `.llm-segment.log`**——文档信息（路径/字符数）、候选统计、两轮模型的完整原始输出、解析成败、操作生效/丢弃明细、护栏放弃原因；以后模型再输出散文可以直接看日志定位
- 两个日志文件已加入同步排除名单（每次同步都会变，同步它们会造成永远有一个文件待传）

### v0.10.70

- **WebDAV 同步地址调整（用户裁定）**：同步目标从 `<WebDAV 根>/<项目名>/` 改为 **`<WebDAV 根>/ResearchFusion/<项目名>/`**——坚果云根目录下先建 `ResearchFusion/` 再按项目名分目录，多个项目归拢在一处；建目录改为逐级 MKCOL（先建 `ResearchFusion/` 再建项目目录），新增 `remote_dir_for()` 纯函数 + 测试锁定该布局

### v0.10.69

- **修 WebDAV 同步 404（坚果云）**：坚果云把无尾斜杠的目录 URL 301 重定向到带斜杠版，而 301 对 MKCOL/PROPFIND 等非 GET 方法会被客户端降级成 GET 跟随——MKCOL「假成功」、目录根本没建，随后 PROPFIND 404。修复：目录操作（PROPFIND/MKCOL）统一带尾斜杠；客户端禁止自动跟随重定向（服务器再返回 3xx 时让错误显形）
- **环境识别 JSON 契约加固**：系统提示开头即立输出契约（全回复只有一个 JSON 对象、首字符必须是 {、禁止围栏/解释/编号列表/英文套话），附一段输出示例；max_tokens 8192 → 16384（推理型模型先输出长思考再吃配额，JSON 被截断是此前失败的主因之一）；最终报错同时给输出开头+结尾，便于区分「截断」还是「模型不守约」

### v0.10.68

- **应用更名 ResearchFusion（用户决策）**：窗口标题/产品名/bundle 标识/npm 与 Cargo 包名全部改回 ResearchFusion；家目录工具链 `~/.fusionnotes` → `~/.researchfusion`（旧目录首次启动自动整体迁移，venv 免重装）；项目内 `.researchfusion` 派生目录、localStorage 旧键名保持兼容不动
- **阅读模式 @文献声明行气泡 + 悬停详情（修用户反馈）**：常用参考文献等处的 `@slug（标注）` 行此前是裸文本——现在与其他模式一致渲染为圆角气泡（md-mention 同款样式），鼠标悬停弹出详情卡（标题 + 所在路径，来自项目文献候选；查不到时退化为标注文本）
- **「渲染」模式更名「编辑」，模式切换组移到工具栏居左（用户决策）**：分段按钮组（源码/编辑/阅读）整组放到按钮行最左侧，其余按钮仍在右侧
- **环境识别 JSON 解析加固（修用户反馈：生成过 markdown 的文献一跑就报「LLM 输出不是合法 JSON」）**：模型把 JSON 裹在解释文字里也能用（剥围栏 → 截取首个 `{` 至末个 `}`）；仍失败自动重试一次（把坏输出回显、要求只重发纯 JSON，与 pdf_audit 同款策略）；两次都失败才报错，且报错附带输出开头 200 字符便于诊断。Rust 侧 2 个新测试（散文包裹提取 / 重试救回）
- 清除全部编译警告（`_line`、`FileState` 可见性、`evidence` 未读、`userID` 命名）；顺手删除遗留测试产物 `paper-bundle-test.css`（1.4MB 无引用）

### v0.10.67

- **Zotero Web API 数据源（设置 → 通用：Zotero API Key / userID）**：不依赖本机 Zotero 桌面版就能列库、导入文献——元数据走 `api.zotero.org`（你的库只同步条目信息到官网即可），userID 留空会自动用 API Key 解析。设置好 Key 后，@ 补全、@拉取导入自动优先回退到 Web 源（本地 sqlite 源失败时用），桌面端同样可用
- **WebDAV 全文拉取（坚果云等）**：Zotero 附件不同步官网、全文在 WebDAV 上的场景（你的设置）——导入时按 Zotero 固定布局 `zotero/<userID>/<附件key>.zip` 从 WebDAV 取 zip、解出 PDF 放入 `literature/<slug>/`；取不到全文不阻断入库，paper.md 里留占位注释提示手动补放
- **项目目录 ↔ WebDAV 增量双向同步（工具栏「⇅ WebDAV 同步」）**：把项目里的 md / PDF / bib 同步到 WebDAV 上的 `<项目名>/` 目录，换设备（如 iPad）拉回继续——这是 iPad 版 FusionNotes 与桌面之间的同步通道。约定：**`.researchfusion/`（SQLite FTS 派生索引）不同步**（Markdown 是源码真源，索引随时可重建）；**删除不传播**（v1：一端删了只上报，不删另一端，防误删）；WebDAV 无锁——两端都改且尺寸相同视为同一份跳过，否则本地自动存 `.conflict-<时间戳>` 副本、按远端为准；同步状态存本地（`.researchfusion/dav-sync.json`），只传改过的文件（坚果云有频率限制）
- 实现：Rust 新模块 `dav.rs`（WebDAV 最小客户端：PROPFIND/GET/PUT/MKCOL）、`zotweb.rs`（Web API 分页拉取 + WebDAV zip 解包，复用本地导入的 slug/去重/bib/paper.md 逻辑）、`davsync.rs`（纯函数 plan() + 状态机，可单测）；命令 `zotero_web_list` / `zotero_web_import` / `dav_sync` / `dav_test`
- 验证：dav 解析 2 测、davsync plan 3 测（push/pull/冲突/同尺寸跳过/删除不传播）、zotweb mock 服务器端到端 3 测（userID 解析 + 条目映射 + WebDAV zip 导入）全绿；tsc 通过。真实坚果云/WebDAV 账号需在你的 Mac 上验证

### v0.10.66

- **AI 语义环境识别（源码工具栏「⟡ 环境识别」按钮）**：识别/修正论文里的定理环境（定理/引理/推论/命题/定义/假设/注记/例/证明）——按「确定性切割 → 大模型批改 → 三重校验回退」实现，不再让模型整篇重写正文：
  1. **确定性切割**：编号/无编号环境头 + 已有围栏块（跨页 `.cont` 自动并成一个逻辑环境）抽出候选清单，编号命中的高置信候选不送模型；
  2. **LLM 只出批改操作**：模型只能返回 JSON 操作脚本——`reclassify` 改种类 / `remove` 去框 / `adjust-end` 调结尾边界 / `discover` 补漏（新环境），定位一律用「原文整行引用」锚点（归一化后须唯一命中），杜绝坐标漂移和整段改写；
  3. **三重校验不过即回退**：行覆盖完整性（原候选行不许丢）＋ 编号序列一致性（同种类同章编号递增不重复）＋ 正文回指对账（"by Definition 3.2" 与环境种类必须相符）；从尾部逐个丢操作直到通过，全丢仍不过（原文固有冲突）则保留确定性结果，文档绝不被写坏。
  结果统一重裹为 `::: {.kind}` 围栏（跨页自动 `.cont` 切段、原有 `#thm:…` 标签保留），报告写清改了几处、丢了几条无效操作。
- 实现：Rust 新模块 `src-tauri/src/envseg.rs`（候选提取/锚点解析/操作应用/校验/重打包全部纯函数可测）；命令 `env_refine`；前端按钮 + 写盘后自动重载。
- 验证：envseg 13 个单元测试全绿（混合候选提取/跨页并块/锚点唯一性/四种操作/编号冲突/回指对账/覆盖缺口/重打包往返/去框/贪心回退/mock LLM 端到端）；全量 cargo test 无回归；tsc + vite build 通过。真实模型效果需在你的 Mac 上验证。

### v0.10.65

- **学术区块围栏支持嵌套（第 7 条标记约定落地）**：`::: {.theorem}` 围栏现在可以互相嵌套，规则与 Pandoc 完全一致——**冒号 ≥3 个即合法围栏；外层比内层长；一条 N 个冒号的闭合行关掉所有长度 ≤ N 的开层**。例：`:::: {.theorem}` 包 `::: {.remark}` 包 `:::`——渲染为真正嵌套的 pb-block（内层在外层的块体里，折叠外层连内层一起收）；嵌套正文里的公式照常 KaTeX 渲染。转换管线输出的平铺文档（含 `.cont` 跨页续块、同行写法 `::: {.abstract} 内容 :::`）行为不变
- 连带修复：区块正文首行是嵌套围栏开口（`::: {.remark}`）时不再被误当 Pandoc 副标题；围栏正文里的环境头（"定理 3.2."）在嵌套递归渲染时不会被启发式识别成新块；未闭合围栏（文档残缺）不再崩溃且剩余内容可见；非法围栏行（不认识的种类且没闭合任何层）保留原文不被吞掉
- 验证：paper.ts 逻辑测试 24/24（平铺/两层/三层嵌套/兄弟嵌套/同行写法/.cont/标签/启发式回归/残缺文档）；tsc + vite build 通过。真实论文文档需在你的 Mac 上验证。

### v0.10.64

- **@ 补全多选（源码/渲染两模式统一）**：敲 @ 出下拉后——**空格** 选取/取消当前项（选中项带 ✓ 和底色，已选计数在提示行），**回车** 一次拉取全部所选（无选中时拉当前高亮项；Zotero 文献顺序导入、重名 slug 原位校正，单一项目文件仍进锚点坐标第二阶段），**Esc** 退出不选，**↑↓** 移动高亮；快捷键提示固定在列表最上方一行，滚动不消失。源码模式放弃 CM 内置补全 UI 改自绘弹窗（与渲染模式共用一套交互与组件）；渲染模式提示行文案同步更新（空格不再扩展过滤词，多关键词可用去空格拼串/首字母缩写命中）
- **PDF 缩放锚定鼠标 + 消除频闪**：⌘/Ctrl+滚轮（含触控板 pinch）缩放时以鼠标位置为锚——每个手势 tick 都按比例还原指针下的内容点，不再向上收缩漂移；提交时倍率几乎未变则跳过整轮重绘。位图重绘改为「离屏 canvas 渲染 → 同帧 drawImage 上屏」，可视页不再经历清空→等待的白屏窗口；重绘顺序按距视口中心排序，正在看的页最先清晰
- **项目列表选中态**：图标加大（20px→28px 圆角方块）；选中项目 = 名称加粗 + 选中底色（accent 13% 圆角行），不再只是变色
- **选中标签的分割线消失**：选中标签底边画成底色并比未选中的高 1px，探进标签栏底边 1px 区域把分割线盖住（标签真正"浮"到前景）
- **文件路径行移到窗口最底部**：标签下方永远是按钮行（模式切换/大纲/融合视图/保存状态），`项目名 / 文件路径` 面包屑整片挪到编辑/PDF 区最下面的独立细条
- **注记（等 pb-block）里的公式渲染修复**：根因是围栏块"首行短行当副标题"的 Pandoc 启发式误伤——转换管线把 `Remark 3.5. …` 环境头裹进围栏，短注记（≤80 字符）整行被偷进纯文本副标题槽，公式永远不进 KaTeX、悬停无公式。现三收紧：含 `$`/`[@` 的行、环境头形态的行、首行后无正文的单行围栏，一律按正文渲染；副标题注入前转义。Pandoc 风格真标题（纯文本短行 + 后续正文）不受影响
- 验证：tsc + vite build 通过；@ 弹窗逻辑 jsdom 级测试 10/10（store 语义/行构建/快捷键/多选应用/slug 校正）；Playwright 冒烟零 pageerror。真实交互需在你的 Mac 上验证。

### v0.10.63

- **手写拍照自动裁边**：照片里常见的桌面/手指/阴影暗边会在增强前裁掉。算法：行/列均值 ≥ 0.72×最大均值的区间视为纸面（亮带），手写粗行造成的短暂暗缝先做 ≤3% 形态学闭运算填平（否则一条粗笔道会把纸面切成两截），再取最长亮带、内缩 6px 裁切；纸面充满画面或检测不可靠时原样不动。用你的实拍照片验证：左右黑色桌边完全裁掉、纸面内容零丢失
- **AI 校对校验放宽 + 失败重试**：上一版护栏把合法校对稿也拒了（模型修正力度大时命中率/行数超旧阈值）。阈值放宽到 70% 命中 + 2.5 倍行数/2.6 倍字符封顶；首次提取失败自动发起一次纯文本重试（让模型把混在输出里的成稿原样抽出，不带图像、成本低），再失败才放弃并保留 OCR 原稿
- **手写稿按标题命名（补齐）**：结构化完成后新增一步——取正文第一处 `# 标题` 把 PDF/Markdown/派生产物统一重命名（此前只对批量合成的 `note.pdf` 生效，单张拍摄和占位标题场景漏网）。若该笔记正打开着会自动改开新路径
- **Zotero 文献去重**：同一文献已入库时不再重复拉取——`zotero_import` 内置查重（`literature/<slug>` 目录已存在直接返回现有条目，标 `already`），Zotero 面板、编辑器 @ 补全、@拉取 所有入口统一生效；提示语区分「导入完成」与「此前已入库，未重复拉取」
- 验证：cargo test 112 全绿（新增裁边测试含闭运算场景）；tsc + vite build 通过；Playwright 冒烟零 pageerror。真实链路需在你的 Mac 上验证。

### v0.10.62

- **手写拍照增强（背景更浅、前景更深）**：用户实测灰扑扑的纸面（纹理/阴影）经旧管线（中值去噪 + 2% 百分位拉伸）后仍然发灰、墨迹偏淡。新增两道处理（批量合成 PDF 与单张增强共用）：①**纸面美白**——粗粒背景估计（长边 1/48 下采样再上采样，近似超大核均值）做除法归一 `v·255/bg`，纸面灰斑/阴影被拉白而墨迹保持深色；②**墨迹压深**——gamma 1.3 幂曲线把中灰推向黑端，贴近纯白的纸面几乎不动。用你实拍的测试照片目检：背景从灰白斑驳变为接近纯白，手写黑字保持清晰
- **AI 输出净化（推理过程/提示词回显不再入稿）**：用户实测确认 AI 校对后，整段英文推理（"We need answer only corrected Markdown…"、"Let's parse original Markdown across pages."）被写进笔记。三层防线：①prompt 要求把成稿放在 `<<<CORRECTED_MD_BEGIN>>>`/`<<<CORRECTED_MD_END>>>`（结构化同理用 `<<<STRUCTURED_MD_BEGIN>>>`）定界标记之间；②提取时按标记 → 整体校验 → 滑窗定位（取最后一个通过校验的窗口）逐级回退；③校验条件：页注释全部仍在 + ≥75% 原文非空行规范化后仍在 + 行数与字符数双上限（防推理整段入选）。全部失败 → 报错且不覆盖，OCR 原稿保留
- **顺带修两个真 bug**：App 层 stem 正则漏剥 `.pdf`，校对覆盖后笔记 title 变成 `手写笔记-….pdf`（现改回沿用笔记原标题）；结构化的滑窗提取同样是本次新增
- 验证：cargo test 111 全绿（新增 6 个提取/成像测试）；tsc + vite build 通过；Playwright 冒烟零 pageerror。真实校对/识别链路需在你的 Mac 上验证。

### v0.10.61

- **修复**：v0.10.60 把批量合成的 `note.pdf` 按标题改名后，AI 校对/结构化编排层仍拿着旧的 `note.pdf` 路径找原稿，报「找不到手写稿图像：…/note.pdf」。现在识别结果会带上改名后的图像路径（`imageRel`），单张识别、侧栏单文件、批量导入三条入口全部改用新路径
- 验证：cargo test 105 全绿；tsc + vite build 通过。真实校对链路需在你的 Mac 上验证。

### v0.10.60

- **问题**：Zotero 拉取的 PDF 一律叫 `original.pdf`、手写批量合成的一律叫 `note.pdf`——目录里全是同名文件，全局搜索/区分无从谈起
- **新导入即新名**：Zotero 导入的 PDF 按 @引用名命名（`literature/johnson2020/johnson2020.pdf`，全文转换产物同名 `johnson2020.md`）；手写批量合成笔记在识别完成后按笔记 front matter 的 `title` 重命名（`<title>.pdf` + `<title>.md`），front matter 的 `image:` 引用与 `.note.ocr.json` / `.note.ocr.md` 派生产物同步更新；单张拍摄的照片不改名（拍摄时间戳文件名本身已区分）。冲突自动 -2/-3 续号，已存在的同名文件绝不覆盖
- **存量迁移**：侧栏 ⋯ 菜单新增「规范化命名」——确认后先自动打 git 快照（可随时回滚），再把整个库统一迁移：literature 下所有 `original.*` → 引用名，手写目录下所有 `note.*` → 笔记标题，并同步各 md 内的文件引用。操作可重入（已规范的目录自动跳过）
- **引擎全覆盖**：MinerU / MiniCPM / OXR（Rust 侧 `image_ocr`）与 PaddleOCR（TS 侧）两条识别路径都接入改名

验证：cargo test 全绿（105 通过，含 5 个新测试：文件名清洗规则、文献目录重命名+引用同步+幂等、笔记目录按 fm 标题重命名+幂等、无标题跳过、端到端汇总）；tsc + vite build 通过；Playwright 冒烟（⋯ 菜单新项、点击链路）零 pageerror。真实迁移与 Zotero 拉取需在你的 Mac 上验证。

### v0.10.59

- **手写笔记 AI 结构化**：手写识别转写成 md 后，自动进入结构化处理——大模型识别原文已有的 Markdown 标识（#、下划线式标题、斜体/加粗等）并规范化；没有标识时按数学文稿惯例判断哪里是全文标题、节标题、小节，哪里是定理/引理/推论/命题/定义/假设/注记/例，哪里是证明及证明结束（∎）。输出为带 Pandoc 围栏块（::: {.theorem} 等，阅读模式可折叠/悬浮引用）的结构化 Markdown
- **安全护栏（不过则原稿不动）**：front matter 逐字保留；原文每个非空白行规范化后须在新稿中存在（纯标记行豁免）；图片引用 imgs/...、images/... 与 @文献引用逐字保留；页锚点注释数量一致；文字量缩水即拒绝。校验不过 → 放弃写盘、状态条提示原因
- **触发时机**：MinerU / MiniCPM / OXR 引擎识别完成即自动结构化；PaddleOCR 引擎在校对流程之后（确认校对稿则结构化校正版，放弃校对则结构化原始 OCR 稿）。右下角横幅全程提示「AI 结构化中…」，结构化前后稿写入文章目录 .log 备查。批量导入手写图像也接入了同一编排
- **前置条件**：设置 → 通用 填好 OpenAI 兼容 LLM（Base URL / API Key / 模型名）；未配置则静默跳过（其余识别流程不受影响）

验证：cargo test 全绿（新增 4 个护栏单测 + 2 个 mock LLM 端到端测试：接受路径断言 fm 逐字保留/围栏落盘/标记行消除，拒绝路径断言原稿逐字不动）；tsc + vite build 通过。LLM 真实链路需在你的 Mac 上验证（沙箱无可用 API Key）。

### v0.10.58

- **模式切换视口保持**：切换 源码 ↔ 渲染 ↔ 阅读 时按滚动比例还原位置（切换前记录 `scrollTop/(scrollHeight-clientHeight)`，切完异步重试 6 帧写入），不再跳回文首
- **手写笔记图片丢失修复**：PaddleOCR-VL 返回的 JSONL 里 `markdown.images`（子图 base64）此前被丢弃，导致 md 里 `imgs/...` 引用全部「找不到图片」。现在 Rust 端统一抽出子图写入 `<md 同级>/imgs/`（重名自动加 `p{N}_` 前缀），并按页重写 md 引用——单图识别与 note.pdf 文档识别两条路径都覆盖
- **@ 引用 ref 静默同步**：编辑手写笔记（notes/\*\*/\*.md）时 Rust 会自动维护 front matter 的 `refs:` 行，旧逻辑全量重建编辑器导致光标跳到 refs 处、模式被重置。新增 `silentSyncFromDisk`：按最长公共前/后缀算最小补丁 dispatch 进 CodeMirror，光标/滚动/撤销历史/当前模式全部保留
- **OCR 全程进度提示**：Paddle 云端识别（单图与 note.pdf）持续上报「服务端第 N/M 页，已等待 X 秒」进度事件，不再长时间无响应；批量导入手写图像时每个识别任务都有独立进度横幅
- **分段式模式按钮**：源码/渲染/阅读三按钮改为 segment 风格——源码左圆角右直角、渲染双直角、阅读左直角右圆角（设置中隐藏源码模式时渲染自动变成组首左圆角）。根因是 `.btn-ghost` 全局 0.6rem 圆角逐钮覆盖，现逐钮覆写
- **设置对话框纵向标签**：改为 macOS 系统设置式左侧纵向标签栏（常规/主题/文献转换/AI 服务），切换标签对话框尺寸固定 680×560 不变，去掉右上角「Esc 关闭」提示（Esc 键功能保留）
- **顺带修一个真 bug**：新建文件后立即切标签，旧标签的过期读盘结果（异步 projRead 返回）会把旧文档内容灌进新标签编辑器（曾复现 project.md 内容出现在 long.md）。`loadTab`/`syncTab` 读盘返回后校验 `activeRef.current !== rel` 即丢弃

验证：cargo test 94 全绿（含 2 个新 paddle 图片落地测试）；tsc + vite build 通过；Playwright 15 项浏览器实测全过（模式切换三向位置保持、分段按钮两种配置圆角、设置对话框纵向标签/尺寸固定/无 Esc 提示）。

### v0.10.57

- **新增 6 款 GitHub 精选 Typora 主题（Ocean-H1/typora-themes 推荐清单）**：雪 Konayuki（雪/夜雪双色）、青金 Lapis（昼/夜双色）、GitLab 文档风、Dracula 官方紫粉暗色、Atom One Dark、Cobalt 钴蓝暖金。每款都拿到原仓库源码，用作用域重写器把原版 CSS 复刻进编辑器：标题字号/颜色、表格边框与表头、代码块、引用块、列表标记、分隔线等细节与原主题一致（字体文件不打包，回退系统字体栈）
- **经典主题原版校准（用户要求：已有主题也找源代码复刻）**：Night / Gothic / Newsprint 采用 Typora 官方仓库（typora/typora-default-themes）原版 CSS；GruvBox 采用 TwinklerG/typora-gruvbox-theme 暗色变体；Solarized 采用 belenos/typora-solarized 暗色变体；Dropbox 采用 Ujjwal Jain 原版。这些主题的渲染样式现在与原 Typora 主题一致
- **Gothic 正名**：原版 Gothic 是浅色主题（Century Gothic 字体、居中标题、两端对齐、暗红链接 #990000），此前应用内的「暗黑紫灰 Gothic」是误名，现按原版重做为浅色（纸白/暖白两配色）
- **GruvBox 适配**：原主题用 Typora 专有 `ul[cid]` 属性选择器，已映射为标准选择器（列表恢复 `*`/数字标记）；原主题标题前的永久 `#` 标记与 FusionNotes 光标处显源冲突，已去除（光标进入标题时仍由实时显源显示 `#`）
- **技术机制**：`src/themes/*.css` 由重写器生成（`:root` 变量 → 编辑器窗格根的 `data-eth`/`data-ethp` 属性，`#write`/`body` → `.md-preview`，其余选择器限定在预览域内，Typora 界面控件选择器天然失效）；运行时按（主题, 配色）注入 `<style id="eth-theme-css">`，键支持纯主题 id（对该主题全部配色生效）或主题/配色精确键
- **Lapis 夜版修复**：原版 `lapis-dark.css` 以 `@import "lapis.css"` 引入基础样式，重写器现已支持内联本地 `@import`（此前夜版丢失全部基础样式）

### v0.10.56

### v0.10.56

- **暗色判据统一（用户决策：暗色主题下所有 UI 元素一律按暗色系）**：此前「应用浅色 + 暗色调色板」（如 Phycat Neon 暗）时，中心栏随调色板变暗、但侧栏 / AI 对话 / 转换气泡 / 对话框等仍停留浅色，整体明暗混杂。现在**有效暗色 = 应用深浅设置 OR 编辑器调色板为暗**，任一成立则 `data-theme="dark"` 钉在根上，全部外壳控件（侧栏、对话面板、顶栏、状态条、设置/新建/Zotero/Git 对话框、命令面板、⋯ 菜单、转换气泡、toast）一并切暗色系；PDF 反色、阅读模式夜纸、中心栏调色板注入全部走同一判据。调色板为亮时维持原逻辑（system 模式不钉 dataset、跟随系统实时切换不受影响）
- **全主题筛查**：四配置（亮+亮调色板 / 暗+亮 / 亮+暗 / 暗+暗）像素级测量 body、侧栏卡、对话卡、设置对话框、⋯ 菜单底色明暗一致性，17 项全过；暗色下命令面板、新建项目、Zotero、Git 历史对话框、转换气泡、toast 逐一核实为暗底，零 pageerror

### v0.10.55

- **被引卡片栏（用户设计，2026-11-14；v0.10.54 的 refs 数据落地为界面）**：打开被手写笔记 @ 引用的文档（论文/笔记/任意 md）时，引用该文档的手写笔记片段以**便签卡片**显示在**阅读视图右侧空白区**（用户拍板：全展开）：
  - **数据源**：`note_cards` 命令只扫各笔记 front matter 的 refs 行（不读全文），按 slug 大小写不敏感匹配本文档（literature/<slug>/paper.md、notes/<dir>/note.md 用目录名、其他 md 用文件名主干）
  - **锚点定位**：卡片纵向对准被引位置——节标题（印刷编号）、定理环境块（围栏头编号）、公式（行尾印刷编号 / .eqno）、页（页卡顶部）；坐标未命中时按同编号跨类降级（thm↔eq↔sec↔page），找不到则卡片落文首并标注「位置已变动」
  - **卡片内容**：笔记中包含该引用的一整块（段落/列表，封顶 12 行），KaTeX 渲染，来源行「笔记 · <目录名>」；点击卡片跳转到该笔记
  - **细节**：每锚点最多 3 张，超出折叠「还有 n 处引用」；卡片互不重叠（按文档顺序逐组下推）；窗口放不下轨道（<1100px）时全部改文首横排；缩放/侧栏宽度变化自动重排
- 引擎测试 86 → 92（锚点表四类型、slug 规则、refs 行解析、excerpt 块扩展与 12 行封顶、大小写不敏感与左边界）

### v0.10.54

### v0.10.54

- **手写笔记 @引用归一化为 front matter refs 字段（用户设计，2026-11-14）**：在纸上手写的 `@BKP` 引用经 OCR 进 note.md 后，由引擎解析归一化、镜像进该笔记的 front matter `refs:` 行（YAML flow 形式，与 tags 同款），为 v0.10.55 的「被引卡片栏」提供数据：
  - **宽松坐标识别**：`@BKP 的定理 2.1` → `#thm:2.1`；`@BKP (3.5)` → `#eq:3.5`（括号内 1-3 位数字至多一个点段，`(2020)` 这类年份不算）；`@BKP §4.1` / `第 3.2 节` → `#sec:`；`p.3` / `第 7 页` → `#page:`；坐标取离 @ 最近的一个；英文 keyword 大小写不敏感、slug 一律小写（手写大小写随机）
  - **正文是真相源**：refs 行机器维护（保存/OCR 落盘自动同步，幂等一致则不写盘），手改 note.md 里的链接下次保存即重推导；文件树右键新增「同步引用」兜底入口（仅 notes/ 下的 md）
  - 只维护 `notes/` 下手写笔记的 refs；其他 md 不参与
- **源码模式 @ 补全两阶段（手写笔记内）**：`@` 弹出「项目文件」组（已入库文献 slug / 笔记 / 文件，选中只插引用**不导入**）与「Zotero 导入」组并存；选中项目文件后自动弹出该文件的**锚点坐标**列表（页/节/定理/公式，来自页锚 `<!-- page N -->`、编号标题、`::: {.theorem}` 围栏头、显示公式印刷编号），选中插入归一化 `#kind:value`
- front matter 属性面板新增 refs 行渲染（chip 形式，同 tags）
- 引擎测试 80 → 86（宽松坐标全类型、front matter/围栏/注释/标题行豁免、邮箱路径左边界防误伤、标题后缀 slug 整体保留、年份括号不算公式、注入的新建/替换/乱序重排/幂等）

### v0.10.53

### v0.10.53

- **文件树右键菜单新增基础操作（用户提议，2026-11-14）**：对文件和文件夹统一提供
  - **复制副本**：`名字 副本.ext`，重名自动 `副本-2`；文件夹整体递归复制；完成后气泡提示并刷新树
  - **复制路径**：把完整绝对路径复制到剪贴板（气泡回显）
  - **在访达中显示**：`open -R` 定位到 Finder 并选中该文件
  - 原有 新建/重命名/删除/打开/转换/收藏 等不受影响
- **OCR 中间产物改为隐藏文件（用户提议，2026-11-14）**：手写识别产物不再占据文件列表——
  - 照片识别链路产物改名为 `.ocr.json`（结构化结果）和新增的 `.ocr.md`（原始识别 Markdown 备份）；PDF 转换链路产物改名为 `.{stem}.json` 与 `.{stem}.raw.md`
  - 以 `.` 开头即 macOS 约定隐藏文件，文件树默认不显示；项目栏头部新增「. 文件」开关（状态记忆），打开后可见并以斜体淡色区分，方便需要时查看/排查
  - 说明：**已存在的旧产物不改名**（避免破坏用户可能已有的人工引用），只对本次升级后新生成的产物生效
- 引擎测试 80 → 80（无引擎行为变化；Rust 侧新增 proj_duplicate / reveal_in_finder 命令）

### v0.10.52

- **PaddleOCR 识别改为官方托管异步任务 API（用户提供的请求地址定位到根因，2026-11-13）**：用户配置的 `https://paddleocr.aistudio-app.com/api/v2/ocr/jobs` 是 AISTUDIO **托管异步任务端点**，而此前实现对照的是**自建服务化部署**文档（`/layout-parsing` 同步接口）——两套契约完全不同（鉴权头应为 `bearer` 而非 `token`、请求应为 multipart 表单而非 JSON+base64、结果是异步任务而非同步返回），网关收不到对号的请求所以永远 500。按官方异步文档（ai.baidu.com/ai-doc/AISTUDIO/fml7mozw5）重写：
  - **提交**：multipart 表单（file + model=PaddleOCR-VL-1.6 + optionalPayload），`Authorization: bearer <token>`
  - **轮询**：`GET …/jobs/{jobId}`，3 秒间隔、上限 10 分钟；进度气泡显示服务端真实页数进度（extractedPages/totalPages）
  - **结果**：done 后下载 resultUrl.jsonUrl（JSONL），按行取 `layoutParsingResults[*].markdown.text`，按 `<!-- page N of M -->` 拼接（与本地引擎产物格式一致）
  - **note.pdf 整份一次提交**（托管 API 直接收 PDF，服务端按页解析），不再逐页传图；单图识别同样走任务流程
  - 失败时上报服务端 errorMsg 与 jobId；提交失败提示核对 Token
- 引擎测试 79 → 80（JSONL 多行多结果页收集、页锚点拼接）

### v0.10.51

- **修复 EXIF 旋转方向转反（用户反馈 PDF 上下颠倒，2026-11-13）**：v0.10.50 引入的 EXIF 转正中，方向 6/8（竖拍横存最常见的两个值）的 90° 旋转方向与 image crate 此特性集下 `rotate90/270` 的实际语义相反（与上游文档描述也相反），导致照片被转反。修复并建立像素级回归测试：
  - 与 PIL `exif_transpose` 地面真值对拍（存储姿态红块在左上：o=1→左上、o=3→右下、o=6→右上、o=8→左下），三个方向各自一个像素落点测试——只查宽高的旧测试查不出这类转反
  - 教训：image crate 在 `default-features = false` 特性集下 rotate 系列方向语义与文档相反，以实测为准（代码注释已标明）
- **PaddleOCR 500 诊断增强**：错误气泡现在显示完整请求 URL（URL 不含 token）并提示「code/msg/logId 是网关格式，请求多半没到达识别服务，请核对 API URL 是否与 aistudio 控制台示例完全一致（应以 /layout-parsing 结尾）」
- 引擎测试 77 → 79

### v0.10.50

- **修复竖拍照片导入后横躺（用户反馈，2026-11-13）**：iPhone 竖拍照片物理上是横着存储的，靠 EXIF 方向标记让查看器转正；此前解码不应用该标记，导入的 page-*.jpg 与 note.pdf 整页横躺，且投影方差法纠偏在横躺页上完全失效。现在三处统一转正：
  - 入库转码 `transcode_jpeg`：page-*.jpg 真相源烘正方向，任何查看器显示一致（重新编码即丢弃 EXIF，不再依赖查看器自觉）
  - 扫描增强 `enhance_normalized`：方向转正在分辨率归一化与纠偏**之前**进行（缩放本就按长边 max(w,h) 计算，转正只是宽高互换，不影响缩放逻辑）
  - 云端上传 `prepare_ocr_image`：EXIF 方向 ≠1 的图像不再原样直传（那会丢方向标记），强制重编码转正后上传
  - EXIF 解析手写实现（无新依赖）：只认 JPEG APP1 Exif 段的 IFD0 方向标签，兼容大端（MM）/小端（II）；无法解析一律按不旋转处理
- 引擎测试 75 → 77（EXIF 解析双字节序/各方向值、带方向标记 JPEG 转码后宽高互换）

### v0.10.49

- **修复手写识别 PaddleOCR HTTP 500（用户反馈，2026-11-13）**：对照官方服务化部署文档（ai.baidu.com/ai-doc/AISTUDIO/Cmkz2m0ma）逐字段核对请求契约——`file`/`fileType`/鉴权头/`result.layoutParsingResults` 解析本就一致，问题在健壮性，三处加固：
  - **逐级压缩重试**：5xx 不再原样重发，而是按 2000px/2MB → 1600px/1.5MB → 1280px/1MB 三档逐档缩小图像重试（间隔 3 秒），规避服务端处理大图触发的内部错误；长边已小于下一档时不再无谓重发
  - **HEIC 假 jpg 防护**：iPhone「高效」格式照片被个别工具改后缀成 .jpg 时，旧逻辑会原样上传脏字节、云端直接 500 且无任何业务错误码；现在先校验可解码，解不动时用 macOS 自带 `sips` 转码成真 JPEG，转不了则给出明确指引（LLM 校对路径同样加固）
  - **错误信息可诊断**：错误体现在携带所传图像的尺寸/字节数，并从响应体提取 `logId`/`traceId`、`errorCode`/`code`、`errorMsg`/`msg`（兼容服务化部署与百度网关两种格式），方便携 logId 向服务方反馈
  - 请求补充官方示例中的可选开关 `useDocOrientationClassify/useDocUnwarping/useChartRecognition = false`（方向/扭曲矫正本地上游已做）；超时 120s → 180s
- 引擎测试 74 → 75

### v0.10.48

- **三栏间距一致（用户决策，2026-11-13）**：1–2 栏间距从 8px 增加到 16px，与 2–3 栏一致（右侧多出的是对话栏拖拽手柄占位）；顺带清掉 AI 对话卡片上残留的 `ml-2`（v0.10.46 分割线重做前的旧边距，导致 2–3 栏实际间距是 24px）
- **侧栏可拖拽调宽（用户决策）**：1–2 栏之间新增 8px 拖拽手柄，2px 强调色细线平时隐藏、鼠标划过才显现（与 AI 对话分割条同款交互）；拖动调宽（180–420px），双击复位 240px，宽度记忆（localStorage `researchfusion.sidebarWidth`）；侧栏收起为竖条时不显示手柄
- 注：本版基于 v0.10.47（手写照片批量导入）；v0.10.47 交付时三个版本号文件未同步，已随本版一并归正

### v0.10.47

- **手写照片批量导入（用户决策，2026-11-13）**：侧栏「导入图像」升级为系统选图**多选**——所选照片按**拍摄时间戳分组**（相邻间隔 ≤5 分钟算同一次拍摄，用户定阈值），每组自动建成一篇笔记目录（DESIGN 数据模型）：
  - `notes/<YYYYMMDD-HHMM>/page-NN.jpg`：原图转码（保彩色、保原始分辨率，质量 90，真相源）
  - `notes/<YYYYMMDD-HHMM>/note.pdf`：派生物——每页先**分辨率归一化**（短边 <736 放大至 736、长边 >2400 缩至 2400，即 PaddleOCR 推荐 A4 识别带，远低于云端 8192px 硬限），再 中值去噪 → 百分位对比度拉伸 → 投影方差纠偏，灰度 JPEG 逐页合成 PDF（零依赖手写 PDF 写入器，DCTDecode 内嵌）
  - `notes/<YYYYMMDD-HHMM>/note.md`：占位（title=手写笔记 <时间>，ocr: 待识别）
  - 目录名冲突自动 -2/-3 续号；读不到时间戳的文件跳过并在完成后提示；导入进度经右下角转换气泡逐页显示
- **合成后自动转写**：每组 note.pdf 合成完自动按「手写识别引擎」设置发起整份识别——MinerU / MiniCPM-OCR / OXR 直接吃 PDF（`image_ocr` 放宽接受 pdf，产物写回 note.md 占位、**保留占位原标题**）；PaddleOCR 云端档新增 `paddle_ocr_doc` 整份按页版（逐页调云端 API，全稿按 `<!-- page N of M -->` 拼接，与各引擎页锚点格式一致；单张图像识别行为不变）。OCR 写回同样保留占位笔记原标题（此前 stem="note" 会把标题覆盖成 "note"）
- **已知边界**：OXR 免费档限 10MB/20 页，照片页数多时可换 MinerU/MiniCPM 本地引擎；page-*.jpg 为原始分辨率真相源，大照片单页 2–5MB 属正常

### v0.10.46

- **渲染模式活预览揭示（用户决策：Notion/Obsidian 式，2026-11-13）**：渲染（可编辑预览）模式下，光标进入 `$…$`/`$$…$$` 公式、#–###### 标题、`_…_`/`*…*`/`**…**`/`~~…~~` 强调时，该元素原位切换为显示控制字符的源码形态（公式变等宽 `$…$` 气泡、标题变灰色 `#` 标记 + 正文、强调变成对 `*`/`**`/`~~` 标记），光标离开即恢复排版形态；失焦全部收回。公式收回时用渲染管线重排，KaTeX 报错则降级为纯文本；标题/强调被改坏（标记残缺）也安全降级纯文本，不吞内容
- **设置项归位（用户决策）**：浅色/深色外观下拉从「常规」移到「主题」页顶部（与主题调色板同页）；「常规」页只保留「显示『源码』模式切换」复选框
- **设置对话框去关闭按钮（用户决策）**：标题栏「关闭」按钮移除，改为右上角「Esc 关闭」提示；新增 Esc 快捷键关闭（MinerU 安装中仍先确认）
- **设置图标换真齿轮（用户反馈：原图标像太阳）**：顶栏设置图标改为齿 + 轮缘 + 辐条 + 轮毂结构（8 齿外啮合轮缘、8 辐条连轮毂），不再是「圆圈 + 放射线」的太阳误读
- **AI 对话分割条细化（用户决策）**：左侧粗分割线改为 1px 细线，默认不可见、鼠标悬停手柄区域才淡入（仍可拖拽调宽、双击复位）

### v0.10.45

- **阅读模式页面缩放（用户决策：字体等比例缩放、字号不变）**：阅读工具栏新增 －/百分比/＋ 缩放组（在 A−/A＋ 旁），作用于整个纸面——CSS `zoom` 整体等比重排（页卡、行高、图片、KaTeX 公式全部跟随放大，字号数值不变），与 A−/A＋ 的字号微调是两个独立维度；百分比按钮点击复位 100%。支持 ⌘/Ctrl + 滚轮缩放（与 PDF 查看器交互一致，无修饰键滚轮仍是滚动）。缩放比例全局共享（localStorage `rh.paper.zoom`），切换文档/重启应用后保留，范围 50%–300%

### v0.10.44

- **「LLM 精修后切回 PDF 只能显示第一页」修复（用户实测反馈）**：根因是渲染 effect 的并发重入——首次渲染进行中容器尺寸一变（macOS 上精修完成后目录树刷新会挤占 pane 宽度，fitW 的 ResizeObserver 随即触发重渲染），新一轮与旧一轮并发对同一 canvas 调 `page.render()`，pdf.js 抛 `Cannot use the same canvas during multiple render() operations`，**两轮相继死亡**：新轮死于未捕获的异常，旧轮死于 token 过期——结果只有第 1 页画完，其余页全是空白占位 canvas，工具栏无报错。修复三重：① 渲染 run 改为 `.then` 串行链，任何时刻只有一个 run 在碰 canvas，重入排队而非并发；② 单页渲染逐页 try/catch 隔离，一页坏不再拖垮整轮，工具栏会列出失败页码；③ 单页 20s 看门狗，个别 PDF 渲染卡死（render promise 永不落定）时 cancel 续画后续页
- **PDF 查看器深色模式（用户决策：深色时 PDF 也暗底亮字）**：应用深色主题下 PDF 页画布反色（`invert(0.94) hue-rotate(180deg)`，纸面近黑、墨色转亮、色相回转，插图随反色属业界通行取舍），滚动区/占位画布底色同深；应用浅色则维持原样。跟随应用级深浅切换即时生效，无需重载文档

### v0.10.43

- **OCR 进度浮层 / 右下角转换气泡随深浅主题（用户反馈）**：根因是 `--bg`/`--panel` 两个 CSS 变量从未定义——ConvertBanner 与编辑器内浮层（图像视图、@ 文献补全弹窗、PDF 包装等）引用的 `color-mix(var(--bg) …)` 因变量缺失静默失效（透明或落到写死的浅色 fallback），浅色主题下靠调色板底色「碰巧能看」，深色主题下就格格不入。现在 `--bg`/`--panel` 在全局 :root 按主题定义（别名 --bg-app/--bg-card），编辑器调色板同步注入 `--bg`，所有浮层真正随主题变色
- **阅读模式跟随应用深浅主题（用户决策：markdown 区域都跟随主题）**：应用深色 → 阅读模式自动切夜间纸面（原「夜」样式），应用浅色 → 纸白；工具栏的 纸/护/夜 三钮仍是手动覆盖——手动点过后不再跟随，想恢复跟随需重开文档（后续如需「恢复跟随」钮可再加）

### v0.10.42

- **参考文献悬停「首次打开失效、切源码再切回才好」修复（用户复现反馈）**：根因在 PaperReader 的去重守卫——postProcessPaper 是否跑过按 DOM 的 `dataset.pp` 标记判断，但 md 异步到达 / pdf_refine 改写后 React 只换 page div 的 innerHTML、外层节点复用，旧标记让 postProcessPaper 被跳过，symbols 停在初次（常为空的）快照上，悬停浮窗拿不到文献数据。改为按 doc 实例去重：doc 一变就重跑后处理并刷新 symbols，切模式不再是「修复手段」
- **「只读提示 + 被引用 n 处 + 融合视图」整行删除（用户决策）**：该行的 UI 控件全部移除（含反向链接统计与跳转 chips）；**融合视图入口挪到工具行右侧 ⌘S 保存状态旁**，仍只在文献转存稿标签显示
- **深色主题下中心栏联动（用户反馈）**：编辑器窗格此前始终把 Typora 风格调色板（claudette 等浅色配色）的底色写死在根节点并 Override 了 --ink/--bg-card 等变量，应用切深色后侧栏/顶栏变深、中心栏（编辑器与 PDF 视图）滞留浅色。现在：应用深色 + 浅色编辑器配色 → 中心栏回退应用深色变量随主题变深；编辑器主题本身为深色（如 inkwell-blue）→ 尊重选择保留调色板。system 模式跟随系统切换实时响应

### v0.10.41

- **多段摘要不再被截断（用户实测反馈）**：摘要包裹的结尾判定从「吞到第一个空行为止」改为「吞到关键词/分类号行之前」（用户决策：摘要一般在 key words 或分类号之前才结束），中间可跨空行、含多个自然段。BKP/CKP 论文这类两段式摘要，第二段（In this note, ...）此前被丢出摘要块。终止锚点依次为：关键词/分类号行（Key words/Keywords/MSC codes/中图分类号 等，冒号收尾、ASCII 大小写不敏感、允许行首年份如「2020 Mathematics Subject Classification: …」）、标题行、围栏、分页标记、Introduction/引言/前言 小节行（含「1. Introduction」这类带编号变体）；extract_keywords_msc 的无围栏兜底判定同步更新

### v0.10.40

- **front matter TAGS 行字面 HTML 修复（用户截图反馈）**：v0.10.38 起关键词提取为 `tags: [...]` 后，阅读模式标题下方的标签区显示的是 `<span class="md-fm-chip">...</span>` 字面文本而非彩色 chip——根因是 front matter 渲染把已拼好的 chip HTML 又整体转义了一次。现在 flow 写法（`tags: ["a", "b"]`）与列表写法（`tags:` + 逐行 `- "a"`）都渲染为真正的 chip 元素（chip 内文本仍转义，防注入）
- **正文引用数学壳 $[@W93]$ 根除（用户截图反馈，修复悬停失效根因）**：OCR 把行内引用包进数学定界符产生的 `$[@W93]$`，此前靠前端剥壳，但 pdf_refine（LLM 精修）会把定界符改写成带空格（`$ [@W93] $`）、转义括号（`$\[@W93\]$`）等变体，剥不干净时引用被 KaTeX 当数学渲染（字面 `$[@W93]$` 可见），且成不了引用 token——**这正是该状态下悬停不出参考文献浮窗的原因**。双管齐下：引擎 `repair_citations` 改写成功时连 `$`/`$$` 定界符一起剥掉，新转换不再产生引用数学壳（配不上文献区的数学括号如 `$[a,b]$` 矩阵原样保留）；前端 `unwrapMathCitations`/`repairKeyCitations` 同步宽容上述变体，老文档免重转即可恢复悬停

### v0.10.39

- **阅读模式自然段首行缩进（用户决策，2026-11-12）**：每个正文自然段首行缩进 2em（≈4 个西文字母 / 2 个汉字，中文书排版惯例），仅阅读模式生效；列表项内段落、摘要块、定理等学术区块的首段不缩进（区块已有自己的标题行）

### v0.10.38

- **关键词提取为 front matter tags（用户决策，2026-11-12）**：摘要块之后、下一个标题之前的 `Keywords: a, b` / `关键词：a；b` 行不再显示在正文，逐词提出为 front matter 的 `tags: ["a", "b"]`——阅读模式标题下方渲染为标签 chip，正文更干净；正文里的 `MSC codes:` / `Mathematics Subject Classification` / `中图分类号` 等对理解文章无意义的分类号行直接丢弃。英文/中文/年份括注（`MSC (2020):`）变体都识别；幂等（重转不叠加）
- 诊断补充：用户上传的「悬停失效」实际产物经验证完全正常（沙箱 9 项渲染/悬停链路测试全过）——若构建后悬停仍无浮窗，请确认前端 bundle 已重建（`npm run tauri build` 全量构建），文献区编号应为彩色虚线下划线样式

### v0.10.37

- **顶部极简工具条（DESIGN.md §2 落地）**：三栏上方新增一行式 TopBar——左为面包屑（Fn 徽标 + 项目名 › 当前活动标签，随编辑器标签实时切换，EditorPane 新增 `onActiveTabChange` 上报）；右为全库搜索按钮（带 ⌘K 键帽提示）、同步状态点（本地库绿点 / 演示模式黄点，WebDAV 云同步阶段 8 落地后此处显示云状态）、设置按钮。设置入口从状态条上移顶栏（状态条保留版本 · 项目 · git 状态）
- **⌘⇧F 全库搜索快捷键**（DESIGN.md 快捷键约定补齐）：与 ⌘K 同入口，直接打开命令面板（命令 + 全项目文件模糊跳转）
- **左栏目录操作行整理（换行错乱修复）**：原 8 个小按钮（历史/导入文献/导入图像/@拉取/核查/汇总Bib/重建索引/＋文件）在 w-60 侧栏里换行挤压、文字竖排切碎；现常用四键（历史/导入文献/导入图像/＋文件）单行排列（shrink-nowrap 防挤压），低频四操作（@拉取/核查/汇总Bib/重建索引）收进「⋯」下拉——fixed 定位浮出（侧栏 overflow-hidden 会裁切 absolute 菜单），点别处/Esc 关闭
- **左栏可收起**（DESIGN.md §2「可收起」落地）：项目头部新增收起钮，整栏收成 w-8 竖条（chevron + 竖排「项目」），点击展开；折叠态 localStorage 记忆
- **深色背景提到 10–16% 亮度带**：--bg-app #161922（≈9%）→ #1a1d27（≈11%），卡片/次级面同步上浮（#22252f / #262a35），层级更分明、不再贴黑
- **欢迎页徽标更名收尾**：占位字母 "R" → A2.3 定稿图标的字母简化版（紫渐变圆角方块 + 白字 Fn + 右上折页角）

### v0.10.36

- **引用增强（LLM）结构保护（用户实测 BKP/CKP 论文）**：此前 pdf_refine 的 LLM 改写只过 5 项不变式（分页锚点/$$ 数/星号数/围栏成对/图片路径），拦不住「把已有围栏块挪位」这类破坏——实测该论文转换后 LLM 把 `::: {.abstract}` 的闭围栏挪到了引言之后（围栏仍成对，不变式全部通过），导致阅读模式把引言吞进摘要块。新增确定性恢复 pass `restore_protected_blocks`：输入中已存在的围栏块（标题/摘要/定理环境，含同行写法）、front matter、文献区（最后一个参考文献标题 → 文件尾）必须逐字保留——被挪动/改内容的围栏块按原文恢复，opener 整个丢失的按内容行原位重插，文献区被改则整段换回原文；恢复处数显示在进度浮层与 .log 里。LLM 新增的围栏与标签不受影响
- **文献区编号/key 悬停出悬浮卡（用户实测反馈）**：此前只有正文里的引用 `[@key]` 悬停有浮窗，文献列表里的编号 `[n]` 和 key `[W93]` 悬停无反应。现在编号与 key 都挂 `xref` + `data-cite`，悬停与正文引用一样弹出该条文献浮卡；相应加了回填守卫，文献区文本不会被引用回填改写成编号

### v0.10.35

- **重新打包**：v0.10.34 的沙箱 tar 包误打进了一批旧文件（engine.rs / paper.ts / pdf_emphasis.py 均为改动前的版本，用户构建后定理包裹与作者-年份引用均不生效）。本版代码与 v0.10.34 完全相同，仅 tar 包内容已逐项核验与工作树一致。若已装过 v0.10.34 且功能缺失，直接换用本包即可

### v0.10.34

- **定理/命题/引理环境按 PDF 字体斜体确定性定界（用户实测 BKP/CKP 论文）**：此前环境识别只有两条路——LLM 引用增强（未配置/失败时完全没有区块）和阅读模式启发式吞并（实测把「Proof of this theorem is given in Section 5.1.」指针句当成证明块开头、把定理之后的正文段/下一小节全部吞进定理块）。现在转换管线新增确定性包裹：PyMuPDF 逐行提取斜体比率（`pdf_emphasis.py --line-styles`），定理陈述体通常为斜体（实测 0.85+）、正文为罗马体（≈0），据此把环境包成 `::: {.theorem}` fenced div。细节：引导词行被粗体稀释（0.55）不影响判定；陈述只有一行（Prop 2.2）也能识别；公式碎片行（字母占比 <50%）不打断定界；OCR 把环境头与上文合并成一段时按行切分；环境跨分页标记自动切段，续段用 `::: {.kind .cont}`（阅读模式只续正文、不重复块头/编号）；Proof 不包裹（沿用 v0.10.12）；无字体信息（PyMuPDF 不可用）时静默跳过、启发式兜底不变。实测该论文 6 个环境（Thm 1.1/2.1/4.1/5.1、Prop 2.2/3.1）边界全部正确
- **阅读模式启发式吞并三收紧**：(1) 指针句不再是块开头——「Proof of this theorem is given in…」这类引导词后紧跟小写正文的句子不再被当成证明块（「Proof of Theorem 2.1.」这种真证明头放行）；(2) 非证明块遇到 Proof 开头段即停；(3) 回指评论段（"The proof above…"/"This theorem is a part of…"）和 OCR 未升级的小节标题段（"2.2. …"）终止吞并。老文档无需重转即生效
- **作者-年份制引用（[W93] / [S83, H02]）全文可悬浮**：`repair_citations` 从只认数字 `[n]` 扩展到文献区条目 key——方括号内所有成分都能配上条目才改写为 `[@W93]` / `[@S83; @H02]`（`[BDbN21, Proposition 4.5]` 这类带说明成分的不动）；数学定界符包裹的 `$[W93]$` 由阅读模式 `repairKeyCitations` 剥定界符后同样生效，老文档无需重转
- **参考文献列表显示编号**：条目按正文引用顺序编号（与悬浮卡里的 [n] 一致，未引用的按顺序补号），作者-年份 key 以弱样式保留在编号后便于对照原文（如 `[3] [W93] E. Witten, …`）；此前只显示 key 没有号
- **顺带修复**：`ensure_emphasis_script` 先建 `~/.fusionnotes` 目录——纯在线 OCR 用户没装过本地引擎时目录不存在，字体增强/定理包裹会被无声跳过（静默失败的 `?` 路径全部补了诊断输出）

### v0.10.33

- **修复触控板 pinch 缩放 PDF 时闪烁、抖动、且方向相反（用户实测反馈）**：两个叠加的 bug——(1) 手势方向符号写反：pinch 张开（两指外扩）时 wheel 事件 deltaY 为负，旧代码却按负值缩小，所以「明明往外扩最后停在小比例上」；(2) 一次 pinch 手势会连续吐几十个小 delta 事件，旧代码每个事件都触发一次 React 状态变更 + 全部页面位图重绘——canvas 在新位图与空白间来回切换就是看到的「大图、小图之间抖动、闪烁」。修复：手势期间只改 canvas 的 CSS 尺寸做即时预览（零 React 重渲染、零重绘），手势结束（150ms 无新事件）后一次性提交有效倍率 → 只重绘一轮；方向符号取反。灵敏度维持 v0.10.28 的减半档
- **AI 质检报告改为气泡通知，不再弹模态对话框**：质检进度与报告并入右下角同一个磨砂气泡栈（ConvertBanner），与转换进度条并列；报告就绪后气泡内直接显示报告全文（可滚动）+「按报告一键修复」确认按钮（替代原弹窗里的确认对话框）；修复中/修复结果（含失败）也在同一气泡内呈现。删除 AuditDialog 组件；App 层质检状态挪入 convertBus（auditStart/auditPatch/auditClear + requestAuditFix 注入）。质检/修复全程不遮挡界面，可继续读写笔记
- **气泡磨砂加重、更不透明**：底色从 72% → 55% 透明（更不透明），毛玻璃从 blur(10px) → blur(18px) saturate(1.4)，底层内容隐约透出但气泡文字依然清晰

### v0.10.32（转换/质检/识别不再独占：长耗时命令全部撤出主线程）

- **参考文献渲染修复（用户实测反馈）**：阅读模式里参考文献整条不显示——根因是 `extractReferences` 把文献区从正文抽走只做悬浮卡数据。修复：文献条目渲染到末页尾部（悬挂缩进样式，`.paper-refs`/`.paper-ref`）；顺带修复文献区里的 `<!-- page -->` 标记被吞进条目文本、导致末页丢失的问题（标记原样保留，实测 12 页文档恢复完整）
- **分页边界不再切断 display 公式（用户实测反馈）**：`insert_page_anchors` 新增强制约束——边界若落在 `$$...$$` 内（实测第 4 页锚点插在 `$$\n\n` 与公式体之间导致 KaTeX 整块渲染失败），回退到开启 `$$` 的行首；回退后与上页重叠则并入上页。新增回归测试；对已损坏的旧文献点「重建分页」即自动修复

### v0.10.31（阅读模式标题字号 +30%）

- **根因**：Tauri 2 里**同步命令跑在主线程**——`pdf_convert` 本体虽是 async + spawn_blocking（引擎解析期间界面本就可操作），但转换一完成，收尾链路上的同步命令（LLM HTTP 请求/OCR/子进程）把整个 app 钉死：鼠标转圈、什么都点不了，直到请求返回。用户体感就是「转 markdown 的时候进程独占」
- **修复**：6 个长耗时命令统一改 `async` + `spawn_blocking`，重活挪到后台线程——
  - `pdf_audit`（AI 质检，LLM 请求几十秒）、`pdf_refine`（LLM 引用增强）、`pdf_audit_fix`（LLM 一键修复）、`llm_proofread`（AI 校对）
  - `paddle_ocr`（HTTP OCR，分钟级）
  - `rebuild_page_marks`（PyMuPDF 子进程重建分页）
  转换管线「质检 → 修复 → 引用增强 → 引用对账」整条链现在都在后台跑，期间可以正常翻页、切标签、打字；进度仍由右下角磨砂气泡实时播报。`pdf_convert`/`image_ocr` 此前已后台化，本次补齐了剩余全部
- 纯 Rust 改动（engine.rs），函数体零行为变化，只换执行线程；cargo check 零警告，55 项测试全绿

### v0.10.31（编译零警告：`rebuild_log` 改延迟初始化）

- 消除 `unused_assignments` 警告：engine.rs 转换管线里 `rebuild_log` 先 `String::new()` 再被各分支无条件覆盖、初值从未被读——改为 `let rebuild_log;` 延迟初始化（每个 match 分支各赋一次，编译器强制全覆盖）。零行为变化；cargo check 零警告，55 项测试全绿

### v0.10.30（修复 Zotero 标注拉取恒空：标注挂在 PDF 附件条目上，不在顶层条目）

- 阅读模式标题字号整体放大 30%：`.md-preview` h1/h2/h3（2.47/1.85/1.51em）、`.paper-page-body` h1/h2/h3（1.95/1.63/1.43em）、论文标题块 `.pb-title h1`（1.72em）

用户反馈每个 PDF 拉取 Zotero 标注「总是不成功」。查证 Zotero 数据模型后定位根因并修复：

- **Zotero 标注存储（查证结论）**：标注在 `zotero.sqlite` 的 `itemAnnotations` 表——每行一条标注（type=highlight/underline/text/image/note/ink，text/comment/color/pageLabel/sortIndex/position(JSON 含 pageIndex/rects)），**`parentItemID` 指向的是 PDF 附件条目**（itemAttachments 里 contentType=application/pdf 的子条目），不是顶层 book/article 条目；`isExternal` 列 Zotero 7 才有（外部快照标注，Zotero 6 无此列）；排序用 `sortIndex`（`页|偏移|纵坐标` 定长串，字典序即阅读顺序）。另一条拉取通道是 Zotero 7+ 的本地 HTTP API（`http://127.0.0.1:23119/api/users/0/items/<key>/children`，需在 Zotero 设置→高级里允许本机通信），当前仍走 SQLite 快照直读（Zotero 关着也能拉）
- **根因**：旧代码拿顶层条目 itemID 直接查 `parentItemID` → 恒为 0 条 → annotations.md 里只有「暂无标注」；且 SQL prepare 失败（如 Zotero 6 无 isExternal 列）被静默吞掉返回空列表，故障无迹可查
- **修复**：新增 `zot_ann_parent`——key 本身是 PDF 附件时直接用，否则解析其 PDF 附件子条目（多附件取第一个），无附件兜底退回条目自身；`isExternal` 改为 `pragma_table_info` 探测，列存在才过滤（Zotero 6/7/8 通吃）；排序改用 `sortIndex`；查询错误向上抛成可读错误信息，不再静默空。`lit_dir_by_zot_key` 从只认 paper.md 放宽为扫描目录下所有 .md 的 `zotero_key`；目录反查失败时的错误提示给出补救办法（任一 .md front matter 加 `zotero_key: "..."`）
- 新增回归测试 `zot_annotations_resolve_pdf_attachment_parent`（内存库模拟 Zotero 7/6 两种 schema + 附件解析 + 兜底路径），**55 项全绿**（沙箱内装了 Rust 工具链实测，非盲改）

### v0.10.29（front matter 卡显示文献引用编号 @slug）

- **引用编号上卡**：阅读模式与渲染模式的 front matter 属性面板首行新增「引用」行，显示 `@<slug>`（slug = `literature/<slug>/` 目录名，与 @补全插入的引用严格同源，含重名续号场景）——之前要知道一篇转存稿的引用编号得去翻目录名或笔记里的 @。纯显示层：不写进 md，YAML 原样不动；非 literature 文件（project.md、notes/ 等）不显示。没有 front matter 的文献文件也会单独出一张贴着 @slug 的小卡。新增 lib/citeKey.ts（citeKeyOfRel + fmWithCite），节点断言全过；tsc + vite build 通过

### v0.10.28（PDF 预览六连修：pinch 灵敏度 / 默认阅读模式 / front matter 补全 / 摘要块 / 融合视图条目不顶标签 / 选取限制）

用户实测 v0.10.27 后反馈六处，全部修复（纯前端 + 新增 lib/fmComplete.ts，Rust 侧未触碰，54 项测试不受影响）：

- **pinch 缩放灵敏度减半**：根因是触控板一次 pinch 手势吐出几十个小 delta wheel 事件，旧代码每个事件都固定 ×1.15，稍微一动就爆到最大/最小。改为按 delta 比例缩放（100px 行程 ≈ ×1.07），整体灵敏度较固定步进减半；普通 ⌘+滚轮一次 notch 也仍可用
- **md 默认阅读模式**：所有 Markdown 标签默认落在阅读模式（论文分页排版 + 交叉引用悬浮卡），编辑经右上角 源码/渲染 切换；设置里的字号即选即定，现在同时作用于阅读视图（基准字号 = 设置值，阅读页内 A−/A＋ 在其上微调）
- **front matter 全字段显示 + 旧稿补全**：阅读模式的 front matter 卡原来只认 `key: value` 单行，Rust 端输出的 `authors:\n  - "..."` 列表被静默跳过——现在列表项会合成为一行显示，title/authors/arxiv 全字段都渲染。旧转存稿 md 缺 authors/arxiv 的（转换早于 v0.10.23 或用 MinerU 引擎），阅读模式工具栏新增「**补全信息**」：读同目录 `<stem>.json`（OXR 结构，v0.10.19 起长期保留），按 Rust 同款逻辑（sider 块优先、前两页文本兜底扫 arXiv；作者行去 ☐、按逗号与 and 分列）**只填缺失字段、不覆盖已有值、不动正文**；前端 lib/fmComplete.ts 实现（沙箱无 Rust 工具链，前端可测），7 项节点断言全过
- **摘要块样式渲染**：`::: {.abstract}` 与内容挤在一行时 fenced div 识别失败（正则要求 opener 独占一行），整段退化成字面文本。现在支持同行 opener/同行闭合，渲染为 pb-abstract 样式块，与多行写法表现一致
- **「融合视图」条目挪到标签栏下方**：原来「文献原文只读」横幅在标签栏**上方**，出现/消失会把 PDF/md 标签顶得上下跳；现在横幅在标签栏之下，标签位置固定
- **文字选取限制在内容区**：body 默认 `user-select: none`，仅编辑器/渲染面/阅读视图/融合视图/输入框可选；另加 ⌘A 守卫——焦点不在内容区时全选直接拦截，不会把侧栏、标签、按钮上的文字圈进去

### v0.10.27（PDF 预览高清渲染 + 缩放 + 跳页）

- **PDF 预览高清化（用户实测反馈「太糊」）**：根因是渲染倍率固定 1.25 且未乘 `devicePixelRatio`——Retina 屏（2x/3x）下 canvas 位图被拉伸放大，必然发虚。现渲染倍率 = 缩放 × devicePixelRatio，任何缩放下都按物理像素 1:1 出图
- **缩放**：工具栏 ＋/－（步进 ×1.2，范围 30%–600%）、百分比按钮点按回 100%；也支持 **⌘/Ctrl + 滚轮** 缩放。每次缩放按新倍率重渲染全部页（带取消令牌，连续缩放只保留最后一次；重渲染前先统一更新全部页 CSS 尺寸，滚动条不跳动）；单页渲染倍率封顶 8×防误触爆内存
- **适应宽度**：默认开启（替代原固定 1.25），页宽自动撑满预览窗格，拖动分栏/窗口时 ResizeObserver 跟随重排；点「适应宽度」按钮可在「固定百分比 ↔ 适应宽度」间切换，切换时按当前视觉倍率接管、页面不跳动
- **跳页**：工具栏页码输入框回车跳转、◀ ▶ 逐页翻、显示「当前页 / 总页数」；滚动时按视口中线实时反显当前页码（输入框 placeholder 同步）
- 渲染任务页间 `page.cleanup()` 释放纹理，300 页上限与「⇪ 转为 Markdown」流程不变
- 纯前端改动（EditorPane.tsx 的 PdfViewer），Rust 侧未触碰（54 项测试不受影响）；tsc + vite build 通过

### v0.10.26（front matter 只留 arXiv 号；MSC 文献分类号全文剔除）

- **front matter 定稿**：`arxiv` 字段保留（竖排 sider 块优先、页脚兜底）；MSC 文献分类号（47A25 等）按用户要求**从 front matter 和正文都不保留**——front matter 不再出现 `archive` 字段，正文「Mathematics Subject Classification. …」行剔除
- 纯 JSON 重排实验结论延续 v0.10.25：JSON 树对数学论文（正文+公式）信息完备，但粗斜体/图片/复杂表格会丢，维持「引擎 md 为体 + JSON 为结构层」的混合架构
- 测试 54 项全绿

### v0.10.25（front matter 保留 MSC 分类号 + 正文剔除分类号行；纯 JSON 重排实验结论）

- **archive 字段保留、正文剔除**：MSC 文献分类号（47A25, 47A12, 15A60）按用户要求保留在 front matter 的 `archive` 字段，同时正文里的「2020 Mathematics Subject Classification. …」行被剔除（信息只在 front matter 出现一次）
- **纯 JSON 重排实验**（用户提议：直接用 JSON 树逐页逐块重排 md 是否可行）：用 Crouzeix 论文真实 JSON 重排后与引擎 markdown 逐行对比——除 `$$` 折行风格和页标外**零实质差异**（10/10 标题一致、21/21 公式一致、正文段落逐字相同）。结论：此类数学文档（正文+公式）JSON 重排与引擎输出等效；但 JSON 无字体样式信息（粗斜体会丢）、图片需另行下载（img_url）、复杂表格可能退化，且我们管线已有的 PDF 字体强调还原/引用修复仍需 PDF。因此维持「引擎 markdown 为主 + JSON 做结构层（分页/front matter/页眉剔除）」的混合架构，不切换
- 测试 54 项全绿

### v0.10.24（front matter 增加 arXiv 号：sider 块优先 + 页脚兜底）

- **arXiv 号进 front matter**：竖排 `sider` 块通常是 arXiv 号（用户确认），现识别 arXiv 模式进独立的 `arxiv` 字段——新式 `arXiv:2507.01234 [math.FA]` 只取 id 本体 `2507.01234`，旧式 `math/0501001` 同样支持；sider 为空或不含 arXiv 时，在前两页文本块里兜底再扫一次（页脚/版权行里的 arXiv 也能抓到）
- **archive 字段语义收窄**：AMS 分类号（Mathematics Subject Classification 行尾）不再混入 arXiv 内容；sider 里是 arXiv 时 archive 只留 MSC 码，两者可同时出现也可各自缺席，不编造
- 新增测试：旧式 arXiv + sider 不重复进 archive；新式 arXiv 在页脚文本块的兜底路径。共 54 项全绿

### v0.10.23（YAML front matter + 剔除跑版页眉/页码行 + 保持 PDF 物理分页）

- **YAML front matter**：转换产物的 md 文首自动插入 front matter——`title`（JSON 第 1 页 `title_level==1` 块）、`authors`（title 后首个正文块，剔除 ☐ ORCID 占位符，按逗号与 and 大小写不敏感分列）、`archive`（AMS 归档号：优先竖排 `sider` 块，退回「Mathematics Subject Classification.」行尾提取，如 `47A25, 47A12, 15A60`）
- **剔除跑版页眉/页码行**：正文里所有 `type=header` 块对应的独立文本行（短标题 "LORIST AND SCHWENNINGER"、孤立页码 "2" 等）逐字整行删除；带 `#` 前缀的真标题行不受影响。转换进度条会提示剔除处数
- **分页不变**：仍按 v0.10.21/22 的物理分页锚点（`<!-- page N of 7 -->` 与 PDF 原页一一对应），front matter 位于所有页标之前，不参与分页
- 只认 OXR JSON 结构（`/data/result/outputs/json/pages`），MinerU/MiniCPM 产物不受影响；新增 2 项测试（front matter 全字段 + 非 OXR 结构不动文本），共 53 项全绿

### v0.10.22（分页定位剔除跑版页眉/页码 + 质检收窄为「符号渲染」级）

- **分页修复（用户实测反馈）**：v0.10.21 后分页边界仍与物理页不一致。用用户提供的真实事故数据（Crouzeix 猜想论文，SoMark JSON 7 页被压成 4 页）定位根因：SoMark 的 `outputs.json.pages[]` 每页**首块是跑动页眉**——偶数页是论文标题、奇数页是短作者名，且都被标成 `type=header`（个别页甚至标成 `type=text`）；页码（"2"/"4"/"6"）也是 `header` 块。旧算法把这些当定位候选：页眉在正文里只出现一次（标题处），forward-only 定位必失败 → 整页被并入；纯数字页码则会命中公式编号 "(2)" 造成错位。修复：候选提取时剔除 ① `type` 为 header/footer 的块；② 纯数字块（页码）；③ 在 ≥2 页上重复出现的块（跑动页眉，无论 type）。用真实 JSON 验证：7 页全部正确定位。新增回归测试（7 页含各种页眉/页码形态）
- **AI 质检收窄范围**：按用户要求放弃「LLM 对格式的修正」，质检只查**符号是否正确渲染为 Markdown**——乱码/替换符（区分原文自带记号）、错别字/漏字/多字、公式损坏（未闭合 $/$$、非法 LaTeX）、表格错位、图片引用缺失；明确排除格式/样式/排版/分页/强调标记类建议。一键修复的提示词同步收紧：只允许错别字级、乱码字符、公式定界符、符号级渲染错误，禁止改标题与正文措辞
- 测试 50 → 51 项全绿

### v0.10.21（SoMark 文档研习：全块顺序分页 + 原始 md 保留 + 磨砂进度气泡）

研读 SoMark OXR API 文档（docs.somark.cn/api-reference，完整 OpenAPI）后落地三件事：

- **分页 v2——全块顺序匹配**：SoMark 官方 MD-preview 的同款思路——分页来自 `outputs.json.pages[].blocks[]`，逐块按阅读顺序**forward-only 顺序定位**（光标只前进不回退），每页只要任一文本块命中即定界，定位不到的页**并入相邻页**而非整体失败。替换旧版「每页只取第一个非空块 + 全部定位成功才接受」的脆弱逻辑（任一失败——典型如页首是公式被转成 LaTeX——就退化成全文单锚点 `<!-- page 1 of N -->`）。与「重建分页」命令共用同一套 `insert_page_anchors`（行首对齐、碎片页合并、大小写/弯引号宽容），主路径失败仍有旧逻辑兜底。OXR 请求同时显式固定 `feature_config`：`enable_text_cross_page=false`（页块与物理页对齐）、`keep_header_footer=false`、`enable_title_level_recognition=true`
- **原始 md 保留**：转换产物新增 `<stem>.raw.md`——引擎吐出的**原始 markdown**（未加分页锚点、未做任何后处理），与 `<stem>.json` 一起长期留在文章目录，随时对照后处理前后差异（用户明确要求「以备查验」）。OXR 路径在加页标前落盘 `fulltext.raw.md`，本地引擎（MinerU/MiniCPM）直接用 `fulltext.md` 原文
- **磨砂进度气泡**：PDF 转换进度条的浮动气泡改为半透明磨砂玻璃——`color-mix` 调出 72% 透明度的面板色 + `backdrop-filter: blur(10px)`，气泡下方内容可隐约透出，不再是一整块实心色块
- 新增 Rust 测试：页首公式块不可定位时靠同页后续块成功分页；中间整页丢失时并入相邻页不整体退化。连同回归共 50 项

### v0.10.20（easyread「程序对账」范式移植：质检一键修复 + 引用对账）

研读 easyread（Edwardxlai/easyread）源码后，把它最核心的工程范式——**模型只提议、程序对账执行**（easyread `consistency.py`：模型判断用哪个译法，改文字由程序做、带次数对账护栏、用户改过的内容不碰）——落到我们的 AI 后处理管线：

- **AI 质检从「只读报告」升级为「可一键修复」**：质检弹窗新增「按报告一键修复」——LLM 只提最小修复方案（`find`/`replace` 的 JSON 数组），Rust 侧逐条**程序对账**后才应用：`find` 必须全文**唯一出现**（次数对账，防止「偏差」误伤「标准偏差」这类多义片段）；`find` 不得含分页注释/公式/围栏/标签等受保护标记；每条应用后整体仍须通过**不变式护栏**（`<!-- page -->` 锚点集合、`$$` 对数、粗斜体星号计数、图片/链接路径集合、`:::` 围栏数全部不变），破坏即跳过该条。通过的写盘，拒绝的逐条记录原因，全部明细写进文章目录 `.log`
- **引用对账（确定性后置 pass，无需 LLM）**：`pdf_refine` 由 LLM 插公式/定理标签，模型可能漏标。新增 `pdf_ref_reconcile`：全文扫描 `@kind:key` 引用与 `{#kind:key}` 定义，「有引用无定义」的按序数**机械补标**——`@eq:auto-N` 找相邻独占序数行 `(N)` 的 display 公式行尾补标签，`@lem:lemma-N` 等找 `Lemma N …` 开头的环境行尾补标签；候选不唯一或找不到一律跳过（宁可漏标不错标），应用前过同款不变式。转换管线引用增强后自动执行
- 前端：质检弹窗显示修复明细（`[应用]`/`[跳过]` 及护栏原因）；转换完成后 .log 依次记录质检 → 修复 → 引用增强 → 引用对账全链路
- 新增 6 项 Rust 测试（键扫描、eq/环境补标、序数边界防误匹配、歧义跳过、对账应用的唯一性/不变式/受保护标记/空替换/围栏 JSON 容错），连同既有回归共 48+ 项

（此前已移植的 easyread 做法：v0.10.10 粗斜体字体 run 提取 + 压缩上下文定位插回；v0.10.16 标题/摘要结构化块包裹；v0.10.17 起以 PDF 原页位置为分页真源、LLM 不可信处全部程序判定。）

### v0.10.19（引擎 JSON 长期保留 + 进度浮层挪到论文窗口右下角）

- **OCR 引擎 JSON 不再删除**：转换落盘的 `<stem>.json`（OXR 响应体 / MinerU content_list）从此**长期保留在文章目录**——随时可对照 md 页标与 JSON 分块排查分页问题（用户明确要求）。原 `pdf_discard_sidecars` 更名为 `pdf_check_pagination`：只清理字体样式中间产物 `<stem>.style.json`，返回分页是否疑似异常（异常时前端提示对照 JSON 诊断）
- **进度浮层挪到论文窗口右下角**：`ConvertBanner` 从右上角（`top-3`）移到**右下角**（`bottom-3`），仍在论文编辑/阅读卡片内定位——底部通常大片空白，进度条和正文互不遮挡

### v0.10.18（应用更名 FusionNotes：家目录隐藏目录改为 ~/.fusionnotes/）

- **家目录隐藏目录更名**：`~/.researchfusion/` → `~/.fusionnotes/`（tools_dir）——本地引擎 venv、PyMuPDF 的 venv-emphasis、工具脚本都放这里。旧目录**自动迁移**：`~/.research-hub` → `~/.researchfusion` → `~/.fusionnotes` 迁移链，已装好的环境整体搬移，不用重装
- 界面/提示文案同步：设置页引擎安装路径、bridge venv 回显、侧边栏索引重建提示、安装命令示例
- 修复前端新建项目的 .gitignore 模板：补上 `.researchfusion/` 与 `.log` 规则（与 Rust 侧模板对齐，此前索引库在新项目里不会被忽略）
- 项目**目录内**的派生目录暂仍为 `.researchfusion/`（索引库/转换暂存，与家目录无关）；`localStorage` 收藏夹键名保留旧值以免丢数据

### v0.10.17（分页重建失败不再静默：.log 诊断闭环 + PyMuPDF 自动安装修复）

v0.10.16 后用户实测分页仍是引擎的 5 个错误页标（在 "15A|60."、"VI.Veni.242.05|7." 中间断词），而标题/摘要包裹已生效——证明 **PDF 分页重建在用户机器上从未执行成功过**，但旧代码失败时静默回退「保留引擎分页」，只给一句含糊提示，无法诊断。本版：

- **失败原因写进 `.log`**：转换管线和手动「重建分页」都会把重建结果（`[OK]`/`[WARN]`/`[FAIL]` + 具体原因）追加到文章目录的 `.log`——贴回 .log 即可定位卡在哪一步
- **PyMuPDF 自动安装修复**：pip 一律改用 `-m pip`（不再要求 python 旁有 pip 可执行文件）；安装重试链覆盖普通安装 → `--break-system-packages`（Homebrew PEP 668）→ venv 失败后 `--user` 装进系统 Python；每阶段失败返回具体原因和手动修复命令
- **结构化错误传播**：`emphasis_python`/`pdf_page_texts` 从 `Option` 改 `Result`，脚本报错（stderr 尾部）、JSON `error` 字段、页数 <2 都有独立原因信息
- 转换时失败横幅附修复指引：「修复后在文献上点『重建分页』即可，无需重转」
- **修复页标切行 bug**：候选行可能命中在 md 行中间（实测候选 "2. Main result" 命中 "## 2. MAIN RESULT" 的 "## " 之后，页标把标题行切成 "##" 与 "2. MAIN RESULT" 两半）——v0.10.17 起边界强制对齐到行首
- 验证：新增端到端回归测试（用户实测的 v0.10.16 md + Crouzeix 论文 PDF 真源）——重建出 7 页、"## 2. MAIN RESULT" 完整位于 page 2 页首、AMS 脚注断词 15A|60. 不再被页标切开、References 为 page 6、作者地址为 page 7；42 项 Rust 测试全绿

### v0.10.16（标题/摘要按块样式包裹：标题=一级 headline，摘要=定理族小块）

转换管线新增**确定性**（不依赖 LLM）的标题/摘要块包裹后处理，所有文献阅读模式样式一致：

- **标题 → `::: {.title}`**：文档第一个标题行转成一级 `# ` headline 包进 fenced div；阅读模式渲染为**居中的一级标题块**，无区块外壳/编号/折叠，同时登记进大纲
- **摘要 → `::: {.abstract}`**：摘要段（首行匹配 `Abstract.`/`Abstrakt.`/`摘要：` 等，与阅读模式 .paper-abstract 同一检测口径）整段包裹；阅读模式按**块样式**渲染（与定理块同族）但**样式区分**（左侧线颜色用次级墨色、无底色），且**字号 0.88em 略小**、不参与编号（不会出现「摘要 1」）
- **两处接入**：PDF 转换管线（分页重建之后、引用增强之前）与手动「重建分页」按钮（老文献点一次即可补上包裹，不用重转）；幂等（已有 `::: {.title}` 跳过），包裹新增的 `:::` 围栏成对，兼容 pdf_refine 不变式
- 41 项 Rust 测试全绿（新增包裹/幂等/中文摘要单测）；前端类型检查与构建通过

### v0.10.15（分页重建无条件以 PDF 为真源 + 修复标题丢失）

v0.10.14 后用户实测仍错位：引擎（OXR）自产 5 个页标，每块都超过 20 字符——旧触发条件（退化检测只抓 <20 字符碎片页）抓不到这种「大块但切错」的错位（在 "15A|60."、"VI.Veni.242.05|7." 中间断词，md 第 5 页塞了物理 2–7 页全部内容），分页重建根本没触发。本版：

- **PDF 重建无条件优先**：转换管线不再以「无锚点/退化」为前提——只要 PyMuPDF 可用，一律用原 PDF 物理分页替换引擎页标；PDF 不可用时才退回退化检测 + 引擎 JSON。手动「重建分页」按钮同步改为**强制重建**（点它就是不信现有锚点，不再因「已有锚点」早退）
- **修复标题丢失**：`insert_page_anchors` 第 1 页强制从文档开头开始（`md[0..首个边界]` 的内容不属于任何页块会被整段丢掉——实测第 1 候选定位到作者行时标题被丢弃）
- 验证：坏 md 复测 7 页对齐 7 物理页且标题保留在 page 1；40 项 Rust 测试全绿（新增标题保留回归测试）

### v0.10.14（进度浮层挪到论文窗口右上角 + AI 校准产出自动落盘 .log）

调试期两项易用性改进（用户提议）：

- **进度浮层挪位**：转换/识别进度气泡从应用框架右上角挪到**论文窗口（编辑/阅读区）右上角**——该区域大片留白，不再遮挡框架右上角；定位改为父级 `relative` + 组件 `absolute`（App.tsx 的 `<main>` 内）
- **AI 校准产出自动落盘**：每次 AI 质检 / 引用增强（含失败）的完整产出追加写入**文章所在目录的 `.log`**（隐藏文件：文件树不显示；git 快照经 .gitignore 排除）——调试期不用每次拷贝粘贴发回。新 Rust 命令 `debug_log_append(root, rel, op, content)`：幂等维护项目根 `.gitignore` 的 `.log` 规则（老项目自动补）；条目格式 `===== 时间 · 操作 · 文件 =====`。前端在 onPdfConverted 的质检/增强成功与失败路径都调用
- 39 项 Rust 测试全绿；前端构建通过

### v0.10.13（分页重建以原 PDF 为真源：修复 OXR 分块错乱导致的空白页）

用户实测 + AI 审查报告定位到 v0.10.9 重建仍失败的根因：**引擎（OXR）JSON 的分块本身就是错的**——物理第 1 页被切成 6 块（AMS 分类脚注一行 "47A25, 47A12, 15A60." 被切成 "47A2" / "5, 47A12, 15A" / "60." 三个碎片「页」），物理第 2–7 页全部被并入最后一块；v0.10.9 的重建忠实复现 JSON 分块（needle 全能定位、严格递增，所有守卫都不触发），所以碎片页照旧。本版改为**用原 PDF 作为分页真源**：

- **物理分页真源提取**（pdf_emphasis.py 新增 `--page-texts` 模式）：PyMuPDF 逐页提取页首定位候选行——跳过纯页码行（阿拉伯/罗马数字）；在 ≥2 页前两行出现的行视为页眉/页脚**降级为兜底候选**；候选保持页面阅读顺序（首个非页眉候选即真实页首）；页眉统计**不含第 1 页**（首页标题/作者与后续页运行页眉同文时不得降级，否则标题被挤出 page 1 块）
- **PDF 重建优先，引擎 JSON 兜底**：转换管线与「重建分页」命令都改为先走 PDF 物理分页，PDF 不可用（无 PyMuPDF）才退回引擎 JSON；进度消息标明来源（「已从原 PDF 重建分页锚点」）
- **norm_loose 大小写抹平**：只折叠 ASCII 大写（保证 1:1 映射、字符计数不变），修复 PDF 原文 "2. Main result"（标题式大小写）与 md "## 2. MAIN RESULT"（全大写）的失配
- **碎块页兜底**：非末页的页块自身 <25 个非空白字符 → 并入上页（末页例外：文献末尾 genuinely 可能很短，不算碎片）
- 验证：Crouzeix 论文坏 md 实测——7 个锚点与 7 个物理页一一对齐（page 2 = 2. MAIN RESULT、page 6 = REFERENCES、page 7 = 作者地址）；新增 2 项单测；39 项 Rust 测试全绿

### v0.10.12（定理环境统一块样式：引导词/陈述体不再插标记，字体信息改为 LLM 环境识别提示）

按用户修正的定位重做字体样式解析的用途：**不再给环境引导词（Theorem/Lemma/…）和定理陈述体插入任何 `**`/`*` 标记**——定理、命题、引理、推论等环境的显示统一由阅读模式块样式负责，所有文献转换样式一致。字体样式信息的正确定位是**辅助判断定理环境位置**（这类环境通常斜体，但不绝对，所以大模型解析仍然必要）：

- **提取端抑制**（pdf_emphasis.py）：行首匹配 Theorem/Lemma/Corollary/Proposition/Definition/Remark/Example/Assumption/Conjecture/Claim/Fact/Proof/Notation/Problem/Question 的行整体不插标记，并打开 8 行陈述体窗口——窗口内斜体占比 ≥50% 的行视为定理陈述体，同样跳过（Crouzeix 论文实测：**Theorem 3**、*Proof*、*Remark 2*、*Let A be a bounded…* 等 5 处环境标记全部消失，期刊名等普通斜体保留）
- **字体信息改道 LLM**：全部字体 run（含被抑制的环境行）写入 `<stem>.style.json`，`pdf_refine` 读取后作为「样式提示」附进 LLM 提示词（b/i + 片段，按原文顺序，截 120 条）
- **pdf_refine 新增任务 5**：定理类环境统一包裹 `::: {.theorem #thm:theorem-3}` fenced div（含连续陈述段落，到 Proof/下一个标题/下一个环境为止；Proof 不包裹；已包裹的不重复），块样式保证全库一致；新增 `:::` 新增数成对不变式
- **兜底**：阅读模式既有的引导词启发式块检测继续作为无 LLM/未配置时的兜底；`<stem>.style.json` 随质检完成后由 `pdf_discard_sidecars` 一并清理
- 验证：Crouzeix 论文 37 项标记候选 → 32 项落位（环境 0 误插）；37 项 Rust 测试全绿

### v0.10.11（强调还原适配在线 OCR 用户：独立轻量 venv 自动装 PyMuPDF）

v0.10.10 的解析链以「主 venv（MinerU）」为前提，纯 OXR 在线用户本地没有 venv，强调还原几乎必然静默跳过。本版重做解析链（用户明确：基本不用 MinerU，走在线 OCR）：

- **解析顺序**：主 venv → venv-emphasis（独立轻量环境）→ 系统 python3 / python；首轮全快速检测（import fitz）
- **纯在线用户自动建 venv-emphasis**：用系统 python3 `-m venv ~/.fusionnotes/venv-emphasis`，pip 装 pymupdf（走 pip_index 清华镜像，--timeout 60）——不依赖、不触碰 MinerU 主 venv，约 25MB
- **跳过有提示**：不再静默——浮层显示「格式增强跳过：未找到 PyMuPDF（可选组件，转换不受影响）」
- 37 项 Rust 测试全绿

### v0.10.10（字体强调还原：粗体/斜体从 PDF 字体层写回 Markdown，借鉴 easyread）

按用户提供的参考项目 [Edwardxlai/easyread](https://github.com/Edwardxlai/easyread) 借鉴实现（**只排版、不翻译**，保持原文语言文字）：转换 PDF 时新增**字体强调还原**后处理——MinerU/OXR 输出的 Markdown 是纯文本，丢失原版的粗体/斜体，本版从 PDF 字体层把这些强调以 `**…**` / `*…*` 写回。原理与工程要点：

- **提取（PyMuPDF span flags，比 easyread 的 PDFium 逐字符更简单）**：bold = flags&16 或粗体字体名（CMBX/bold/black/heavy…），italic = flags&2 或斜体字体名（CMTI/ital/oblique…）；数学字体（CMMI/CMSY/CMEX/MSBM…）一律排除——公式字形的"斜体"不是强调
- **行级保护**：整行 ≥70% 同式（定理整句斜体、AMS 分类行、页眉）跳过不加标记；run 仅在式样变化处断开（空白不打断），同式小间隔（≤2 压缩字符，如 `Lemma 1` 的序号、行间数学变量）自动合并
- **定位插入（textplace 式压缩上下文匹配）**：md 与 needle 各做 1:1 规范化（弯引号→直引号、–—→-、连字→ff/fi）与压缩（丢空白/`*`/`$`），用前 24 字符压缩上下文做唯一最佳匹配，得分 ≥min(8, 上下文长) 才插入；数学区（$…$/$$…$$）、标题行、HTML 注释、代码围栏内的候选一律拒绝
- **不变式守护**：`pdf_refine`（LLM 引用增强）新增 `**`/`*` 总数不变校验 + 提示词要求逐字保留强调标记，LLM 擅自删改星号即整体放弃增强
- **best-effort 集成**：脚本内嵌 Rust（include_str!），转换管线在分页重建后自动调用；Python 解析顺序 = 主 venv → PATH → 给主 venv 装 pymupdf，任何失败静默跳过不影响转换
- 验证：Crouzeix 论文实测 42 项强调提取、33 项正确落位（定理陈述、期刊名/丛书名斜体、Proof/Lemma/Remark 引导词等）；新增 star 不变式单测；37 项 Rust 测试全绿；前端构建通过

### v0.10.9（分页重建三修：消灭碎片页 + 质检报告深色面板）

v0.10.8 后用户实测：页数有了但第 4、5 页空白、第 6 页混入前面大量文字（质检报告原文："page4 47A2 / page5 5, 47A12, 15A / page6 60." 碎片页）。根因与修复：

- **碎片页根因**：旧算法的 after=true 空页回退会让连续无文本页的标记挤在同一位置，把一个脚注行切成 3 个「页」。修复：改为**边界式重建**——逐页定位页首文本，只接受严格递增的位置；定位不到或与上页重叠的页并入相邻页（页码按实际分块重编号），绝不产出碎片页
- **旧标记剥除**：重建前先剥掉全文已有的 `<!-- page N of M -->` 注释，防止引擎自产的碎片标记混入正文块
- **退化标记检测**：`degenerate_page_marks`——≥3 个标记且存在 <20 非空白字符的页即判定退化，触发用引擎 JSON 重建（覆盖「引擎自产多标记但本身是坏的」场景）
- **保留诊断通道**：分页异常（单页/碎片页）时不再丢弃 `<stem>.json`，App 状态条提示「已保留中间文件供诊断」
- **AI 质检报告弹窗深色化**：面板改为深色半透明（rgba(28,30,36,0.92) + 毛玻璃），正文浅灰 #d7d7db、标题 #e8e8ea，不再受 CSS 变量未定义影响而透明底白字
- 验证：新增 4 项单测（旧标记剥除、空页合并无碎片、连续空页、退化检测）；36 项 Rust 测试全绿；前端构建通过

### v0.10.8（分页重建二修：弯引号归一化 + 多候选回退，Crouzeix 论文 7 页已验证）

v0.10.7 后用户实测 Crouzeix 论文仍只有单页。根因分析与修复：

- **根因 ① 弯引号不匹配**：PDF 原文标题是 `CROUZEIX’S`（弯引号 U+2019），引擎 JSON 与 Markdown 可能一边直引号一边弯引号，归一化只去空白不抹平标点 → 第 1 页 needle 就定位失败，整个重建静默回退单页。修复：新增 `norm_loose`（1:1 字符映射：‘’→'、“”→"、–—−→-、…→.），匹配路径全部走宽松归一化（映射 1:1 保证字符计数一致）
- **根因 ② 单候选 needle**：每页只取首条文本作 needle，一旦该块是运行页眉（MinerU 不写入正文）或版面分析丢弃，该页必失败。修复：每页候选 = 该页全部文本块（按顺序），第一个能定位的生效；空页回退用前页全部文本（末段优先）
- **可诊断**：重建失败不再静默——转换浮层会提示「分页重建失败（第 N 页定位不到：xxx…）」；手动「重建分页」按钮报错同样带页码与候选文本
- 验证：新增 2 项单测（弯引号容忍、候选回退）；用 pdftotext 提取的真实 7 页文本对样例 md 模拟，7 页全部定位成功；34 项 Rust 测试全绿

### v0.10.7（Crouzeix 论文实测：修复交叉引用/折叠/翻页/夜览等 10 项）

以用户实测样例（Crouzeix 猜想论文 PDF→MD，MinerU 转写）为基准逐项复现、逐项修复：

- **① 公式交叉引用全自动**：新增 `autoEquationRefs`——孤立行 `(1)`~`(7)` 预挂到紧随其后的 `$$` 块（自动注册 `{#eq:auto-N}`）；`$$(6)\qquad...$$` 行内编号剥离并登记；正文 `(N)` 经守卫规则（不误伤期刊卷号 `152(1)`、Lemma/Theorem 引导语）改写为 `@eq:auto-N` 引用并自动编号回填
- **② 进度浮层挪到右上角**：右下角与阅读模式翻页控件/状态条重叠拥挤；`ConvertBanner` 改为 `top-3 right-3`
- **③ 中间产物 .json 自动丢弃**：新增 Rust 命令 `pdf_discard_sidecars` + 前端 `pdfDiscardSidecars`；AI 质检（含「未配置 LLM」早退分支）与引用增强全部结束后删除 `<stem>.json`
- **④ 数学内引用不再泄漏成 KaTeX 文本**：根因——引用标记 `$[@ref-13]$` 在数学段内被先行分词成 `<span>` HTML，KaTeX 收到的是 HTML 文本。新增 `outsideMath()`（数学段内外分治）+ `unwrapMathCitations()`（`$[@ref-n]$`→`[@ref-n]`、`$(N)$`→`(N)`）；148 条公式注释 0 条泄漏，0 个 katex-error
- **⑤ 引理/定理/注记框取范围完整**：吞并循环不再因空行中断，只在新标题/`<!--`/`:::`/新启发式块开头处停止；尾随空行裁剪。实测 5 个块（引理 1/证明 1/注记 2/定理 3/证明 2）全部包含跨空行的公式
- **⑥ 章节折叠恢复**：根因——折叠构建遍历 ref 所指元素的**直接子节点**，而 ref 挂在外层 `.paper-page`、标题实际在 `.paper-page-body` 里一层。ref 改挂内层后 fold-sec 正常生成（8 个），按钮折叠/展开 + localStorage 持久化验证通过
- **⑦ 分页锚点重建放宽**：新设计 `PageAnchor{needle, after}`——每页取**首条**文本作锚，公式打头的页用**前一页末条文本 + after 标记**；`mineru_page_texts` 收集每页全部非空文本并强制页码连续校验。修复此前 needle 过严导致 `page 1 of 7` 单锚点无法扩展、翻页失效的问题
- **⑧ 夜览模式可读**：根因——`.md-preview` 直接规则 `color: var(--ink)` 优先级高于纸张变量继承。`.paper-page-body` 显式设 `color: var(--paper-ink)`，并对 h1-h6/p/li/td/th/strong/em 一并覆盖；夜览下正文/标题全部用纸张墨色
- **⑨ 「源码」模式可关（默认关）**：设置 → 外观 新增开关「显示源码模式切换」；关闭后普通笔记默认进入渲染模式（文献仍默认阅读模式），三模式切换按钮隐藏源码项
- **⑩ Abstract 专属样式**：`ABSTRACT.`/`摘要.` 开头的独立段落包 `.paper-abstract`——字号 0.88em、行高 1.6、次级墨色，比正文小

验证：tsc 通过；样例 md 复现测试（数学泄漏 0/148、fold-sec 8、pb-block 5、37 处引用回填 `(N)` 格式、引理块含跨行公式）；真实组件交互测试（章节折叠、块折叠、持久化）；Rust 单测全绿。

- **修复 macOS 图标不显示 A2.3**：`icon.icns` 文件结构损坏（元素尺寸字段错误，macOS 无法解析，Dock 显示通用图标）。已用 Python 按 icns 规范从 A2.3 母版重建（ic07–ic10 + ic11–ic14 共 8 个 PNG 成员，1024/512/256/128 及 @2x），经 libicns 解包验证内容与母版一致
- **清除混入的旧版图标**：全面像素审计发现 `Square107x107Logo.png`、`Square142x142Logo.png`、`Square284x284Logo.png`、`Square310x310Logo.png`、`ios/AppIcon-20x20@2x-1.png`、`29x29@2x-1`、`40x40@2x-1` 仍是旧 ResearchFusion 时代的 **Rf 字母标**（v0.10.2/v0.10.4 两次换标均漏改）。现全部 48 张 PNG 统一由 A2.3 母版重新生成：普通图=等比缩放，Android round=圆形裁剪，foreground=F 标 66% 安全区透明底；`icon.ico` 同步重建（16–256 多尺寸）
- 修复后逐一像素比对：48 张 PNG + icns + ico 全部与母版一致，无遗漏

### v0.10.5（主题字体贯通渲染/阅读模式）

- **主题字体对渲染模式生效**：此前设置里的四款字体（系统默认/衬线/无衬线/等宽）只作用于代码编辑器；渲染模式（.md-preview）未设 font-family、永远继承 body 默认栈。现在渲染模式读取 `--editor-font`，即选即换
- **主题字体对阅读模式生效**：阅读模式正文此前写死纸张衬线栈（`--editor-font` 被完全无视）；现在读取新增的 `--paper-font` 变量，选中衬线/无衬线/等宽立即生效；选「系统默认」时保留原纸张衬线观感（不回退成界面无衬线）
- 页脚页码与公式编号 (.eqno) 同步跟随 `--paper-font`；变量在 settings（applyAppearance 写 `<html>`）与 EditorPane 内联样式双通道写入，Chromium 实测三种取值计算样式全部正确

### v0.10.4（默认图标换为 A2.3 设计）

- **默认图标 A2.3**：白线 F 右上角折页成稿纸角的极简设计，全套平台图标（macOS icns / Windows ico / Linux png / Android mipmaps / iOS AppIcon，RGBA）已替换；母版 `icon_a23_1024.png`，候选原稿在 `design/icons/`
- **更名 FusionNotes（v0.10.3）**：`productName`/`identifier`（com.fusionnotes.app）/窗口标题/package.json/Cargo 包名（fusionnotes）/macOS 菜单（About/退出）/git 初始化署名/references.bib 生成头/欢迎页/状态条/index.html 全面改为 FusionNotes；内部数据目录 `~/.researchfusion`、`.research-hub/`、localStorage 键保持兼容不动
- **应用图标更换（v0.10.2）**：全部平台图标（macOS icns / Windows ico / Linux png / Android mipmaps / iOS AppIcon）由 "Rh" 更换为 "Fn"，保持原紫色渐变圆角方块风格不变；新增 1024px 母版 `icon_fn_1024.png`（RGBA，Tauri 构建校验通过）
- **去掉标题前的章节编号徽章（v0.10.2）**：阅读模式不再在节标题前显示自动编号（此前 MinerU 转换稿的标题从 `##` 起，编号会显示成残缺的 ".1 / .2 / .3"）；内部章节编号仍保留（层级归一化，§ 引用显示正确），交叉引用跳转不受影响

### v0.10.2（应用图标 Rh→Fn + 去掉阅读模式标题前残缺的章节编号）

### v0.10.1（修复 AI 质检空报告 + 分页锚点重建 + LLM 引用增强 + 区块交叉引用）

- **修复：AI 质检返回空报告**：部分推理模型（DeepSeek-R1 等）把答案放在 `reasoning_content`、正文 `content` 为空；现在依次兼容——content 字符串、content 数组分段、reasoning_content 兜底，全空时报错并附响应片段
- **修复：转换后只有 `<!-- page 1 of 7 -->` 单锚点**：OXR 单锚点回退后，现在会自动用引擎 JSON 重建全部分页锚点——优先 MinerU `content_list.json`（按 `page_idx` 取每页首个文本块），回退 OXR `outputs.json` pages 结构；定位采用归一化空白匹配，任一页失败则保留原样不破坏文档；阅读模式工具栏同时新增「重建分页」按钮，随时可手动重试
- **LLM 引用增强（pdf_refine）**：转换完成后自动对存稿跑一次引用增强——给编号 display 公式补 `{#eq:auto-N}`、把序数引用（式(3)、Lemma 1）改写为 `@eq:auto-N` / `@lem:lemma-1`、修复 `$[$` 破损引用、给被引用的定理类行补 `{#kind:kind-序数}` 标签；Rust 端校验不变量（分页锚点数量、`$$` 计数、图片路径列表全部不变）才落盘，失败保留原文
- **学术区块交叉引用**：`::: {.theorem #thm:main}`（fenced div 行内标签，支持冒号）与启发式行尾标签（"Lemma 1. {#lem:foo}"）现在都会登记编号并可被 `@thm:main` / `@lem:foo` 引用，悬浮卡显示区块全文与所在页码；同时修复启发式定理类区块正文不入块的问题
- 新增 Rust 单测：分页锚点重建（needle 定位 / MinerU 严格模式 / 单锚点检测）；前端冒烟测试扩至 15 项全过（区块标签注册、xref 回填、正文入块）

### v0.10.0（论文阅读模式：resomark 风格分页排版 + 交叉引用悬浮卡 + 学术区块 + 折叠）

- **阅读模式（第三模式）**：编辑器工具栏改为 源码 / 渲染 / 阅读 三段切换。阅读模式是纯阅读视图——米白纸张质感、衬线正文、两端对齐，按 PDF 分页标记（`<!-- page N of M -->`）逐页排版成卡片，页脚页码，连续滚动 + 工具栏页码跳转；文献转存稿（`literature/<slug>/paper.md`）打开时自动进入
- **交叉引用系统（Pandoc 语法）**：`$$...$$ {#eq:euler}` + `@eq:euler`、`![题注](x.png){#fig:loss}` + `@fig:loss`、`# 标题 {#sec:intro}` + `@sec:intro`、`[@citekey]` 文献引用。公式/图/表/章节自动顺序编号；悬浮在引用上弹出预览卡（公式 KaTeX 全文 + 所在页码 / 图 / 完整文献条目），点击平滑跳转并闪烁高亮目标；前向引用（先引用后定义）自动回填
- **PDF 转换引用修复**：转换管线新增 repair_citations pass——解析文末「参考文献 / References」条目区，把正文裸数字引用 `[n]`、`[n, m]`、`[n-m]`（含中文逗号）自动改写为 `[@ref-n]`，悬浮卡直接显示文献条目；无法配对的编号保留原文；转换浮层汇报修复处数
- **学术区块专属样式**：`::: {.theorem}` fenced div（Pandoc 风格）与启发式识别（"定理 3.2." / "Theorem 3.2" / "证明" / "Proof." 开头的段落，证明吞并后续连续段落）统一渲染——定理（粗竖线+底色）、引理（双线）、推论（边框）、定义（虚线）、证明（斜体标题、默认折叠、结尾 □ 风格）、注记（点线+灰字）、例/假设各有专属语言；无标记的旧转存稿自动套用
- **三级折叠**：章节（标题左侧箭头，可折叠整个引言节）、学术区块（点标题行折叠，证明默认折叠）、代码块（折叠条，>15 行自动折叠）；折叠状态按文档存 localStorage，重开保留；工具栏「全折 / 全展」
- **阅读工具栏**：页码跳转、大纲抽屉（标题导航）、字号 A−/A＋、纸白/护眼/夜间三主题
- 渲染管线经 jsdom 冒烟测试全项通过（分页 / 公式编号 / 标签绑定 / 引用回填 / 区块识别 / 折叠结构）；新增 Rust 单测：引用修复（数字引用、范围展开、未命中保留、无文献区不动）

### v0.9.14（@ 文献增量智能搜索：多关键词 + 缩写 + 相关度排序）

- **边敲边搜、全库增量匹配**：敲入字母即对 3000+ 全库实时重算（每击键约 1–5ms，规范化字段 WeakMap 缓存），结果按相关度排序——标题开头 > 标题包含 > 作者 > 年份 > 词首缩写 > 去空白拼串，有 PDF 的略加权
- **多关键词组合**：`@zhang 2023`（空格分隔）= 各关键词同时命中；@ 后的正则放行词内空格，敲空格下拉不关闭，可继续加词
- **缩写/拼音也能搜**：`zl` → Zhang Li（词首字母，兼容连字符 – — 顿号等分隔），`zhangsan` → 姓名全拼连写
- 代码编辑器与渲染模式弹窗共用同一过滤与排序；逻辑经独立脚本行为验证（缩写/多词/年份/全拼/作者各用例）

### v0.9.13（@ 文献匹配不设上限，3000+ 库全量可搜）

- **@ 补全匹配不再截断**：之前匹配结果最多取 200 条，3000+ 文献库里排后面的匹配永远「搜不到」。现在过滤扫全库不设结果上限（全量匹配仅几毫秒）；CodeMirror 编辑器弹窗本身只渲染可视项，3000 条匹配照常 ↑↓ 全键盘导航
- 渲染模式弹窗限制 DOM 渲染 500 条（3000 个按钮会卡输入），超出时标题栏提示"匹配 N 条，继续输入可缩小范围"，键盘导航在渲染范围内循环

### v0.9.12（PDF 转换后台化 + 进度浮层 + AI 质检 + ⌘W 语义修正）

- **转换不再卡界面**：`pdf_convert` / `image_ocr` 改为 async 命令 + `spawn_blocking`，长耗时解析全部挪到后台线程——转换期间可以正常读写笔记、切换标签，鼠标不再打转转
- **右下角进度浮层**：Rust 侧按阶段推送 `rh-convert` 事件（引擎解析中 / OXR 异步队列已等待 N 秒 / 整理产物），右下角非模态浮层显示任务名、阶段与已用时；完成或失败保留摘要直到手动关闭
- **超过 100 页的 PDF 先不转换**：Rust 侧轻量扫描 PDF（取 `/Type /Pages` 的 `/Count`，退化数 `/Type/Page`），>100 页直接给出可读错误，不再十几分钟独占（本地引擎按页串行解析）
- **转换后 AI 质检**：拿到 Markdown + 引擎原始 JSON 后自动发给 LLM（设置 → 通用 的 OpenAI 兼容配置；JSON 无产出时仅对 Markdown 质检），检查乱码/替换符、错漏字、公式损坏、表格错位、丢页、图片死链，弹出分级质检报告；未配置 LLM 则提示跳过，不阻断
- **引擎原始 JSON 落盘**：OXR 响应体存为 `<stem>.json`（MinerU 的 `*_content_list.json` 同样收集），与 `<stem>.md` 同目录，供质检对照与人工排查
- **@ 文献下拉改进**：结果上限 50 → 200 篇（渲染上限 120）；修复**上下键不能选**——`defaultKeymap` 排在补全 keymap 之前，↑↓ 先被光标移动截走，现在显式前置 `completionKeymap`
- **⌘W 语义修正**：⌘W 关闭当前标签页（原系统行为是关窗口）；关闭窗口改为 ⌘⇧W；⌘Q 仍是退出应用
- 新增单测：PDF 页数统计（/Count、/Type/Page 退化、块边界跨块匹配）、JSON 产物定位（fulltext → content_list → 兜底）；沙箱 harness 11 项全过

### v0.9.11（SoMark OXR 正式版 API：URL + API Key，分页锚点）

- **OXR 升级为 SoMark 正式版 API**（docs.somark.cn 核实）：Base URL `https://somark.cn/api/v1`，鉴权用 multipart 里的 `api_key=sk-…`（工作台 somark.cn/workbench/apikey 获取）；设置 → 通用 新增 **SoMark OXR URL + Key** 两项（Key 密码遮蔽）。限制：单文件 ≤200MB / ≤300 页 / QPS 4，比旧免费端点（10MB/20页）宽得多
- **同步超时自动转异步**：大文件 `POST /parse/sync` 超时后自动改 `POST /parse/async` 提交 + `/parse/async_check` 轮询（每 4 秒，上限 10 分钟），用户无感
- **页锚点重建**：请求同时拿 markdown + json，用 `outputs.json.pages` 每页首个文本块在全文里定位页边界，插入 `<!-- page N of M -->` 锚点——融合视图的 `[[p.N]]` 页锚定对 OXR 产物同样可用；任一页定位不到（公式转 LaTeX 等）自动回退为全文单锚点
- **URL 粘贴容错**：裸域名 / 带 `/api/v1` / 完整 `/parse/sync` 端点 / 缺协议头都能归一化
- PDF 工具条「转为 Markdown」不再硬编码 MinerU，跟随设置里选定的引擎
- PaddleOCR 设置核实结论：**URL 仍然需要**——官方控制台「API 调用示例」中 API_URL 与服务端点一并给出（可能含账号/服务差异），Token 必填；输入框占位说明已改清楚
- 新增单测：URL 归一化 ×6 断言、分页锚点插入（含原文空格匹配）、定位失败回退；沙箱 harness 9 项全过

### v0.9.10（MiniCPM-OCR 安装：Python 卡 3.10–3.13）

- **修复 MiniCPM-OCR 安装必失败**：其依赖 paddlepaddle 目前最高只发到 Python 3.13 的 wheel——之前安装器按 MinerU 的标准（3.10–3.14）选了解释器，Mac 上常选中 python3.14，pip 直接报 `No matching distribution found for paddlepaddle`。现在 MiniCPM 的 venv 独立卡 **3.10–3.13**：挑解释器（`find_python_minicpm`）与旧 venv 复用判定（`ensure_fresh_venv`）用同一标准，已残的 3.14 venv 会自动删除重建；MinerU 仍可用 3.14，互不影响
- 没有 3.13 时的错误提示会说人话：列出检测到的解释器，并建议 `brew install python@3.13`
- 回归锁单测：MiniCPM 接受 3.13、拒绝 3.14；沙箱 harness 6 项全过

### v0.9.9（设置项明文/密码输入区分）

- **API 设置项按性质区分显示**：URL、模型名、搜索引擎 ID 等改为**明文显示**（方便核对填没填对）；仅 Key / Token 类（LLM API Key、Embedding Key、PaddleOCR Token、Google CSE Key）保持密码遮蔽

### v0.9.8（PaddleOCR 手写识别 → 多模态大模型 AI 校对照修正）

- **识别 → 校对一条龙**：PaddleOCR 云端识别手写稿后，应用自动抓取它返回的 **Markdown + 原始 JSON 全文**（JSON 同时落盘为 `<stem>.ocr.json` 备查），把 **手写稿照片 + 识别稿 + 原始 JSON** 一并发给多模态大模型，对照原稿逐字修正识别错误（错别字 / 漏字 / 多字 / 标点 / 公式）
- **对照确认后覆盖**：AI 修正稿弹出左右对照窗——左原识别稿、右修正稿（右栏可再编辑，落笔前总能改），确认后**覆盖写入原笔记**（front matter 与初次识别一致，含「+ AI 校对」标注），自动 git 打点并可回溯
- **OpenAI 兼容自定义**：设置 → 通用 填 **LLM Base URL + API Key + 模型名**（任意 OpenAI 兼容服务：DeepSeek、通义、Kimi、本地 vLLM/Ollama 视觉模型等）；未配置时识别照常完成，仅提示「配置 LLM 后可自动校对」，不阻断
- **全程 Rust 侧发请求**：WebView fetch 有 CORS/混合内容限制，请求与 vision 组装都在 Rust 层（照片发送前自动降到 ≤2000px）；系统提示词要求只输出修正后 Markdown、保留 `<!-- page N -->` 锚点与 `$...$` 公式
- LLM 返回偶发的 ```markdown 围栏自动剥除；JSON 超 100k 字符截断防超窗；新增 mock-server 单测验证 vision 请求格式与错误透传；沙箱 cargo test 全过、零警告

### v0.9.7（渲染模式 @ 补全修复 + 活预览输入 + MinerU 随启随停）

- **渲染模式 @ 补全修复**：裸敲 `@` 立刻出下拉（此前正则要求 @ 后至少一个字符，永远弹不出）；文献库未加载完显示「加载中」、无匹配/空库给明确提示；缓存就绪后光标还在 @ 语境自动补弹；弹窗位置钳进视口
- **# 标题输入重做为 Obsidian 活预览式**：`# `~`###### ` 后 **# 变灰保留、不换行、不重建块**，空格后的文字按级别显示标题字号；从根上消除此前「跳到下一行」；回写仍是干净的 `# 标题` 原文
- **成对标识符即时渲染**：敲完 `_斜体_`、`*斜体*`、`**粗体**`、`~~删除线~~` 的收尾界定符即包裹显示（界定符灰显、内容加样式），md 原文不变
- **回写去转义**：turndown 默认把 `\#`、`\_` 写进 .md（重渲染后标题/强调全丢）——渲染模式既然是活 Markdown，回写不再转义；同时清理零宽占位与不换行空格
- **Enter 行内样式干净分行**：回车前自动展开 .md-pair/.md-hbody span 再手动分行，杜绝 Blink/WebKit 把样式结构克隆进下一段
- **MinerU server 随启随停**：4.x 报错串已中文化（`本地 mineru 服务未运行…`）导致旧兼容链失效——现在中英文错误都能识别；`server start` 改后台 spawn（旧代码 .output() 会被前台进程永久阻塞），就绪轮询最长约 2 分钟；**应用退出自动停掉自己拉起的 server**
- **PaddleOCR 500 治理**：发送前把大图（任一边 >2000px 或 >2MB，如 iPhone 直出照片）自动降采样重编码 JPEG；5xx 等 2 秒重试一次；错误提示带 traceId 与可执行建议
- **信息回显改浮动泡泡**：error/info 不再插在分栏上方挤压布局，改为贴窗口底部悬浮（成功 5 秒自动消失）

### v0.9.3（手写识别落地：MinerU 识别手写图像 → Markdown 笔记）

- **手写笔记 OCR 实现（阶段 3 首段）**：手写识别**默认走 MinerU**（本地引擎、免费离线）；**可选 PaddleOCR 云端**——对比实测结论：手写中文是 PaddleOCR 的强项（PP-OCRv5 手写识别大幅跃升、PaddleOCR-VL 对手写稿表现突出），而 MinerU 手写「基础支持」、手写公式弱；但文献 PDF（印刷+公式+版面）仍是 MinerU 强。故按场景双引擎分工（DESIGN 双路验证架构的第一步）
- **引擎切换**：设置 → 文献转换 →「手写识别引擎」选 MinerU 本地 / PaddleOCR 云端；选云端时在 设置 → 通用 填 **PaddleOCR API URL + Token**（aistudio.baidu.com/paddleocr 控制台的 API 调用示例里复制），图像查看器与树右键的「手写识别」自动走对应引擎
- **两个入口**：图像查看器工具条「🔤 手写识别」；目录树右键图像文件 →「手写识别」
- **结果写回笔记占位**：同 stem 的占位笔记存在（`ocr: 待识别`）则**原地更新**（`ocr: mineru`/`ocr: paddleocr`），无占位新建 `<stem>-ocr.md`；产物带页锚点，直接进融合视图/`[[p.N]]` 锚定体系
- 同一管线复用：`run_mineru_parse` 抽出共享（server 拉起 + flash 回退），PDF 与手写共用；Rust 新增 `image_ocr` 命令；沙箱 cargo test 18 项全过、零编译警告；`tsc` + `vite build` 通过

### v0.9.2（标签页空白 bug 修复 + PDF 一键转 Markdown）

- **修复「看完 PDF 整个编辑器空白」**：打开 PDF/图片标签时编辑器宿主节点被条件渲染卸载，切回 Markdown 标签 CodeMirror 的 DOM 已跟着销毁——内容区一片空白，所有标签相继失灵。现在编辑器宿主**常驻挂载**，媒体标签以覆盖层呈现，来回切换内容完好
- **PDF 工具条新增「⇪ 转为 Markdown」**：在 PDF 查看器右上角一键调 MinerU 本地解析（转换中按钮变进度提示），完成后自动打开转换出的 Markdown 并刷新目录树；与树右键菜单转换同一管线（页码锚点 + 公式），结果保存在 PDF 同目录。回答用户问题：OCR 转换用的是 **MinerU**（本地、公式强、装在我们管理 venv 里），不是 PaddleOCR——PaddleOCR 在手写笔记管线里另有分工
- 浏览器演示模式补上 PDF/图像 data URL 降级（单页演示 PDF），Playwright 实测：PDF 与 Markdown 标签反复互切，编辑器内容始终完好、零页面错误
- 纯前端改动；`tsc` + `vite build` 通过

### v0.9.1（Python 检测适配 MinerU 4.1：支持 3.14、错误提示说人话）

- **支持 Python 3.14**：MinerU 4.1 官方支持区间已升到 3.11–3.14，之前安装器把 3.14 误判为「太新」——装了 python@3.14 的用户会被错误提示「未找到 Python」；现接受 3.10–3.14，拒绝 3.15+（回归锁测试）
- **找到但不让用的，说清楚**：新错误提示会列出实际检测到的解释器及版本（如 `python3.15（3.15.2）`），明确说明「版本过新」而不是笼统的「未找到」，并给出对应安装建议
- **Homebrew keg-only 兜底**：候选解释器补上 `/opt/homebrew/opt/python@3.x/bin/`、`/usr/local/opt/...` 等路径——brew 把旧版 python 藏起来（不软链到 PATH）时也能找到
- 沙箱 cargo test 18 项全过、零警告

### v0.9.0（融合视图：原文 + 我的笔记按页锚点合并呈现）

- **融合视图（痛点二核心）**：打开文献转存稿 → 只读条上点「融合视图」——原文按 MinerU 页锚点分页渲染，我的笔记以 `[[p.N]]` / `[[p.N §3.5]]` / `[[p.N (3.5)]]` 锚定到对应页，卡片插在该页旁边，来源徽标（转存稿/我的笔记）一眼区分；两侧源文件各自独立保存，合并视图即时生成、不污染原件
- **笔记归属与锚点语法**：笔记里 @文献slug 声明本篇 + 行内 `[[p.页码]]` 即完成锚定（与 DESIGN 约定的统一插入点格式一致）；只声明了篇、没写页码的笔记收在顶部「篇级相关」胶囊里
- **双向可达**：笔记卡片点 rel 直接打开笔记文件（编辑器跳转）；原文页的「N 条笔记锚定此处」徽标提示锚点密度
- **空态引导**：还没有笔记锚定时，空态面板直接教你写法（含 `@slug` + `[[p.12 §3.5]]` 示例）
- 新增 Rust `ref_fusion` 命令（扫描全库 md：@slug 声明 → `[[p.]]` 锚点解析 → 所在块摘录，封顶 12 行）+ 6 条锚点解析断言与块摘录断言；沙箱 cargo test 17 项全过、零警告；`tsc` + `vite build` 通过

### v0.8.1（一键安装体验重做：进度条 + 实时日志 + 国内镜像）

- **根治「卡在只有一行信息」**：旧版安装子进程的输出要等命令跑完才一股脑倒出来，`pip install mineru`（约 850MB）中途几分钟界面纹丝不动，像极了死机；若网络慢到超时，venv 自然也不会有。现在子进程 stdout/stderr **逐行实时推送**（按 `\r` 切分，pip 进度条也能实时滚动）
- **分阶段进度条**：0/5 准备 → 1/5 创建虚拟环境 → 2/5 升级 pip → 3/5 安装 MinerU → 4/5 启动本地服务 → 5/5 验证；每阶段标题 + 百分比进度条 + 已用时间（分:秒）实时跳动
- **静默心跳**：任一步骤超过 5 秒无输出，自动播报「仍在进行（已运行 Ns）」——下载慢看得见，不再是黑箱
- **国内镜像**：pip 全程走清华 TUNA 镜像（可用环境变量 `RESEARCH_HUB_PIP_INDEX` 覆盖），下载速度数量级提升
- **失败可见**：命令非零退出时红色横幅直显原因，日志完整保留可回溯
- 沙箱 cargo test 15 项全过、零警告；`tsc` + `vite build` 通过

### v0.8.0（渲染模式直接编辑——Notion 式所见即所得）

- **渲染模式即编辑模式**：渲染页面不再是只读预览——点进去直接打字，90% 的时间工作在排版好的页面上
- **行首标记实时转换**：`#`+空格 → 标题，`-` / `1.`+空格 → 列表（`1.` 自动带起始序号），`>`+空格 → 引用块，`---`+空格 → 分割线；转换后光标原地待命，继续输入不停顿。列表项里再敲序号/`+` 会自动剥除多余标记（与 Notion 一致）
- **渲染 ↔ 代码双向同步**：编辑 800ms 防抖回写 CodeMirror 文档，front matter 原样保留；失焦立即落盘；切回代码模式内容一字不差（标题 `#`、列表 `-`/`1.`、引用 `>`、页码锚点注释、`@token` 全部无损还原）
- **@引用气泡与页码锚点编辑共存**：渲染模式下照常显示，回写时还原为原文
- **纯文本粘贴**：渲染模式内粘贴自动剥掉外部格式（Word / 网页 / PDF 拷来的内容不再带一身内联样式）
- 已知限制：撤销/重做走浏览器 contenteditable 历史，与代码模式历史暂不互通；front matter 面板在渲染模式只读；引用块内回车默认留在引用块内；列表中部标记转换以整个列表为单位处理
- 纯前端改动（新增 `src/lib/markdownEdit.ts`：HTML↔Markdown 双向转换 + 标记规则引擎）；`tsc` + `vite build` 通过；沙箱 Playwright 全链路验证（粘贴→渲染→连续六种块转换→回读 Markdown 一致）

### v0.7.2（渲染模式体验四连修）

- **front matter → Notion 风格属性面板**：渲染模式下 YAML front matter 不再是干巴巴一行字——圆角面板逐行展示（小写灰色 key + 值），行间细分隔线，`tags` 渲染为胶囊标签（空则显示「无标签」）
- **渲染模式 @引用恢复气泡**：`@zhou2026（Zhou 2026 …）` 在预览里同样圆角高亮（与编辑器同款强调色气泡），不再裸奔
- **标题层级拉开**：H1 1.9em / H2 1.42em / H3 1.16em（H4–H6 递减到 0.92em），一眼分清级别
- **渲染按钮换现代抽象图标**：`</>`（代码）与文档线条（渲染）手绘 SVG 描边图标，随按钮态着色，弃用平台 emoji
- 纯前端改动；`tsc` + `vite build` 通过；沙箱 cargo test 15 项全过、零警告

### v0.7.1（@ token 格式定稿：作者年与名间无连字符）

- **token 格式按范例定稿**：`@Smith2026-Soliton-Particles`（1 作者）、`@SmithYoung2026-Soliton-Particles`（2 作者，两姓直接相连）、`@SYS2026-Soliton-Particles`（≥3 作者，各姓首字母拼接）——作者部与年份之间不再加连字符
- **气泡标签同步同源**：2 作者 = `Smith Young 2026 …`（& 取消）；≥3 作者 = `SYS 2026 …`（首字母拼接，不再用「等」）
- Rust `author_slug_part` + 全库 slug 生成统一定稿；测试断言更新，沙箱 cargo test 15 项全过、零警告；`tsc` + `vite build` 通过

### v0.7.0（@ 下拉全标题 + 应用更名 ResearchFusion）

- **@ 下拉每项信息翻倍**：第一行 `作者 年份`（有 PDF 的排前），第二行起完整标题——小字（10px）、最多折 3 行、完整输出不截断（`addToOptions` 注入渲染）
- **作者命名规则定稿**：1 作者 = 姓；2 作者 = `姓 & 姓`；≥3 作者 = 首姓 + `等`；均随年份。锚点 slug 同步改为连字符式 `zhang-2024`（`author_slug_part`，Rust 服务端生成，重名续号 `-2/-3` 逻辑不变）；气泡标签例：`@zhang-2024-Optimal-Transport（Zhang 等 2024 Optimal Transport）`
- **隐藏目录更名 ~/.researchfusion**：引擎工具目录（MinerU venv）与索引库（index.db）全部迁至 `~/.researchfusion`；旧 `~/.research-hub` 首次启动自动整体改名迁移，无需手动搬
- **代码 ↔ 渲染模式切换**：编辑器头部新增「👁 渲染 / ✎ 代码」按钮——渲染模式用 marked 实时排版（标题/列表/引用/代码块/表格），输入 400ms 防抖刷新；楷体/宋体等字体样式在渲染模式下才可见（代码模式是等宽）
- **PDF 应用内浏览**：文献库拉取过来的 PDF 直接点开看——pdf.js 全页渲染（超过 300 页只渲染前 300），无需离开应用
- 沙箱 cargo test 15 项全过、零警告；`tsc` + `vite build` 通过

### v0.6.9（@ 锚点带标题后缀）

- **@ 锚点格式升级**：选中文献插入 `@zhang2024-Optimal-Transport（Zhang 2024 Optimal Transport）`——锚点 token 本身带标题前两个实词（跳冠词、跳数字开头词、首字母大写、连字符连接），扫一眼就知道是哪篇
- **反链匹配同步升级**：`line_has_ref` 右边界识别标题后缀（`-` 后随字母 = 同一篇），`@zhang2024-Optimal-Transport` 仍计为引用 zhang2024；`-2` 这类重名续号 slug 不误匹配；编辑器 @ 高亮正则本就接受连字符，无需改动
- 新增 4 条边界断言（后缀命中/续号不串）；沙箱 cargo test 14 项全过、零警告；`tsc` + `vite build` 通过

### v0.6.8（字体修复 + @ 引用标签增强）

- **字体切换修复**：编辑器字体/字号变量改由 `applyAppearance` 写到 `<html>` 根上（cmTheme 读 CSS 变量），不再依赖 EditorPane 容器内联样式；并补上冷启动 `applyAppearance`（此前重启后根变量从不应用）。Playwright 实测：衬线/等宽即时生效、18px 生效、重启后保持
- **@ 引用标签 = 姓 年份 + 标题前两个实词**：跳过 The/A/An 等冠词（`titleLead`），如 `@zhang2024（Zhang 2024 Optimal Transport）`；无空格标题（中文等）退化为前 12 字
- Rust 侧无改动；`tsc` + `vite build` 通过

### v0.6.7（大纲导航）

- **标题大纲导航**：编辑器头部新增「☰ 大纲」按钮——按 Markdown 标题（#…######，最多前导 3 空格）生成层级大纲，H1/H2 加粗、按级缩进，点击条目光标直达标题行并滚动到位
- **随编辑增量刷新**：面板展开时内容变化 300ms 防抖重算；关闭时零开销；无标题文档显示空态提示
- 文献转存稿（只读）同样可用——大纲跳转是光标移动，不违反只读；图像标签页不出现大纲按钮
- 纯前端实现，Rust 侧无改动；`tsc` + `vite build` 通过

### v0.6.6（@ 文献补全修复）

- **修复 @ 无响应**：设置里 Zotero 数据目录留空时 @ 补全完全不弹出——现在服务端统一「留空 = ~/Zotero」默认（`zot_dir_or_default`，覆盖 zotero_list / zotero_import / zotero_pull_annotations），与 @拉取 行为一致
- **失败可见**：Zotero 库加载失败不再静默缓存空库——顶部红色横幅直显原因（找不到数据库 / 未装 Zotero / 目录不对），60 秒冷却期后自动重试，修好目录随时可恢复
- **目录变更即热更**：设置里补填/修改 Zotero 目录后无需重启编辑器，缓存自动重新预热
- 沙箱 cargo test 14 项全过、零警告；`tsc` + `vite build` 通过

### v0.6.5（手写笔记自动登记）

- **笔记占位自动生成**：导入图像或右键「扫描增强」时，自动在同目录生成同名 `.md` 占位（如 `20261104-103000-scan.jpg` → `20261104-103000-scan.md`）——每张手写图立刻拥有笔记载体，树中直接可见可编辑
- **front matter 按数据模型**：`source: 手写拍摄` / `image: <原图相对路径>` / `ocr: 待识别` / `status: 初稿` / `importance` / `created`，正文预置原始图像引用与转写方式说明——PaddleOCR 接入后直接改写 `ocr` 字段落结果
- **幂等不覆盖**：占位已存在（哪怕已有手写内容）绝不动它；成功横幅提示笔记占位路径
- Rust：`ensure_note_stub`；沙箱 cargo test 14 项全过（新增占位生成 + 幂等测试），零警告

### v0.6.4（图像应用内预览）

- **图像标签页**：树中双击/打开 PNG、JPG（含 `.clean.png` 增强产物）不再当文本读，改为应用内预览——标签页照常多开、关闭、切换
- **预览工具条**：文件名 + 缩放控制（−/百分比/＋，20%–500%，>200% 自动像素化便于看细节，点百分比复位 100%）；增强图带「扫描增强」徽标
- **原图 ↔ 增强图对照**：`.clean.png` 自动探测同目录原图（png/jpg/jpeg 三种后缀依次尝试），原图则反向探测 `.clean.png`；存在即出现「对照原图/增强图」切换按钮
- **防线**：图像标签不落盘（⌘S/防抖保存/关闭确认全部跳过），不会误写空内容覆盖图片
- 新命令 `image_data_url`（文件 → base64 data URL，自带手写 base64 编码器无新依赖）；沙箱 cargo test 13 项全过（新增 base64 已知向量测试），零警告

### v0.6.3（编辑器字体设置）

- **字体设置**：设置 → 主题页配色面板下方新增「编辑器字体」区——系统默认 / 衬线 Serif / 无衬线 Sans / 等宽 Mono 四选一（卡片内实时显示各族示例字形），字号 13–18px 六档；均即选即定（点击立即生效并保存）
- 实现：CodeMirror 主题字号/字体改为 `var(--editor-size/--editor-font)` CSS 变量，由 EditorPane 容器注入；旧数据无该字段时回退系统默认 + 15px
- Rust 侧无改动；`tsc` + `vite build` 通过

### v0.6.2（主题配色即选即定）

- **即选即定**：主题与配色改为点击立即生效并自动持久化，不再需要点「保存」固定；关闭设置对话框也不会还原成旧主题
- 设置主题页提示文案同步更新；其余设置项（快照间隔、Zotero 目录、API keys 等）仍走「保存」
- Rust 侧无改动；`tsc` + `vite build` 通过

### v0.6.1（主题配色变体）

- **每主题多配色**：15 款 Typora 主题各配 3 组配色（如 Claude-Like 的橘棕/鼠尾草绿/雾蓝、GruvBox 的黄绿/橙/青），共 45 组；设置 → 主题页网格下方新增配色面板，胶囊按钮点选立即预览，「保存」固定，关闭还原
- **记忆选择**：每个主题单独记住各自选用的配色（`prefs.palettes`），切换主题不互相覆盖；无效/缺失的配色 id 自动回退默认配色
- 主题卡片缩略图与四色圆点随所选配色实时变化；配色面板下方展示选中配色的 背景/正文/次要文字/强调色 色板与色值
- 全局强调色（`--accent-light/dark`）与编辑器区域同步跟随所选配色
- Rust 侧无改动；`tsc` + `vite build` 通过

### v0.6.0（阶段 3 启动 · 手写图像导入 + 扫描增强，纯本地）

- **图像导入**：侧边栏「导入图像」——系统选图（PNG/JPEG）→ 复制到 `notes/images/<时间戳>-<原文件名>` → 自动扫描增强；产物为同目录 `<名>.clean.png`，原图与增强版并存
- **扫描增强**（纯 Rust，零云端）：灰度 → 3×3 中值去噪（椒盐噪声）→ 2%/98% 百分位对比度拉伸 → Otsu 二值化 → 投影方差法估计倾斜角（±5° 粗扫 0.5° + 细扫 0.1°）→ 双线性旋转纠偏（阈值 0.3°，不足不纠，避免误伤）
- **树右键「扫描增强」**：项目中已有图像（照片/扫描件）随时可重新增强；`.clean.png` 自身不重复增强
- 文件名自动净化（非 ASCII 字符替换为 `_`），防路径问题
- 沙箱 `cargo check` 零警告 + `cargo test` 12 项全过（新增：已知倾角恢复、正页零误判、中值去噪、对比度拉伸）；`tsc` + `vite build` 通过

### v0.5.2（收藏：左栏星标快速入口）

- **收藏**：树中任意文件右键「★ 收藏」/「取消收藏」——收藏按项目分别存于本机（localStorage），重启不丢
- **左栏收藏区**：侧边栏「目录」上方出现「★ 收藏（N）」清单，点击直接打开文件，悬浮 ✕ 移除；树中被收藏的文件名旁带 ★ 角标，一眼可辨
- **自动清理**：树刷新时校验——磁盘上已删除的文件自动移出收藏，不留死链
- Rust 侧无改动；`tsc` + `vite build` 通过

### v0.5.1（设置对话框拖动 + 主题即点即用）

- **设置对话框可拖动**：按住标题栏即可拖动整个对话框（指针捕获，拖出标题栏也不丢）；点击对话框外区域不再关闭（失焦保护，MinerU 安装中尤其重要）
- **主题即点即用**：「主题」标签页点任意主题卡片，界面立刻整体换肤——全局强调色（按钮/链接/@高亮）与编辑器配色同步预览；点「保存」固定下来，直接「关闭」则自动恢复原主题
- **配色展示**：主题卡片下方新增选中主题的配色面板——背景 / 正文 / 次要文字 / 强调色四个色块 + 名称 + 十六进制值
- 「常规」页的配色方案下拉此前已移除（v0.4.0 起），外观只剩浅色/深色/跟随系统
- Rust 侧无改动；`tsc` + `vite build` 通过

### v0.5.0（改名 ResearchFusion + 新 Rf 图标 + 图标显示根治）

- **工程改名 ResearchFusion**：应用名 / 窗口标题 / 菜单（关于、退出）/ 欢迎页 / 状态条版本号 / bundle identifier（com.researchfusion.app）/ Cargo 包名（researchfusion）全部更换——注意：`~/.research-hub/venv`（MinerU）与项目内 `.research-hub/`（索引/转换工作目录）、localStorage 键名**保持原样**，你的 MinerU 安装和设置不受影响
- **新图标「Rf」**：清华紫底 + 中心自然光晕 + 白色圆体 Rf 字标，1024 母版重新生成（左下水印已镜像修复、四角白边已填紫），全套 19 个尺寸经官方 `tauri icon` 重新产出
- **图标显示根治**：`tauri.conf.json` 的 `bundle.icon` 数组此前**缺失**（仅靠默认值）——现显式列出五个图标路径（32/128/128@2x/icns/ico），macOS 打包必然嵌入 icns；新 bundle identifier 也意味着首次构建生成全新 .app，不继承任何旧图标缓存
- 沙箱 `cargo check` 零警告 + `cargo test` 8 项全过；`tsc` + `vite build` 通过

### v0.4.3（反向链接：文献 ⇄ 笔记 双向可达）

- **被引用提示**：打开任意文献转存稿（literature/<slug>/*.md），只读提示条右侧实时显示「被引用 N 处」——全库扫描哪些笔记写了 `@slug` 引用它
- **一键跳转**：提示条下方列出全部引用该文献的笔记文件（悬浮可见引用行内容），点击即在编辑器打开，文献与笔记双向可达（DESIGN 第 113 行落地）
- **边界精确**：`@zhang2024` 不会误命中 `@zhang2024b`；邮箱类 `a@zhang2024` 也不算引用（左右边界双重校验）
- 沙箱 `cargo check` 零警告 + `cargo test` 8 项全过（新增反向链接边界用例）；`tsc` + `vite build` 通过

### v0.4.2（文献原文只读 + ⌘K 命令面板 + 编辑器查找替换）

- **文献原文只读**（DESIGN 保真原则落地）：`literature/` 下的 Markdown（paper.md / annotations.md / 转换出的全文）在编辑器中**不可编辑**，顶部常驻提示条说明批注走 notes/ 通道——原文永远不会因手滑被改
- **⌘K 命令面板**：全局快捷键 ⌘K（或 Ctrl+K）唤起——上半区是命令（设置 / 打开项目 / 新建项目 / 手动打点 / Zotero 导入 / 快照历史），下半区是全项目文件清单（按子序列模糊匹配过滤，输入 `paper` 或 `文献` 的拼音首字母都行），↑↓ 选择、回车执行/打开，最多显示 50 个文件防卡顿
- **编辑器查找替换**：⌘F 查找、⌘H（⌥⌘F）替换，支持大小写敏感/全字匹配/正则开关，面板置顶显示
- `tsc` + `vite build` 通过；Rust 侧本版无改动（cargo check/test 回归通过）

### v0.4.1（@…@ 文献自动拉取 + 转换质量核查）

- **@…@ 文献自动拉取**（DESIGN 约定落地）：侧边栏「@拉取」扫描全库 Markdown 中的成对 `@标识@`（DOI / Zotero key / 目录 slug 均可），已在 `literature/` 的直接跳过，未入库的按 items.key → DOI/url 的顺序在 Zotero 中反查并走完整导入管线（PDF + entry.bib + paper.md + annotations.md + project.md 回写），一次点完全库补齐；未命中的引用逐个列出提示人工处理
- **转换质量核查**：侧边栏「核查」对全库转换稿做结构体检——页锚点序列（总页数一致性、页码跳变）+ 图片相对链接存在性；发现问题生成 `audit-report.md`（按文件列出问题明细）并自动在编辑器打开，无问题则绿色横幅告知。语义层面（公式保真度）的 AI 比对待你在设置里配置 LLM key 后接入
- 沙箱 `cargo check` 零警告 + `cargo test` 7 项全过（新增 @token 扫描、页标记解析）；`tsc` + `vite build` 通过

### v0.4.0（主题统一配色 + BibTeX 汇总 + 页锚点跳转）

- **配色体系重做**：设置里的五款独立配色方案全部弃用——现在只有一个主题体系：15 款 Typora 主题（Phycat Neon / Claudette / Claude-Like / Inkwell Blue / Sylvan / Graphite Void / Paperglow / Ivory Flow / GruvBox / Solarized / Dropbox / Gothic / Whitney / Night / Newsprint），每款主题自带一组配色（背景/正文/次要/强调）；在「主题」标签页选中主题并保存后，**编辑器配色与全局强调色（按钮、链接、高亮）一并生效**，深色环境下强调色自动提亮一档
- **「汇总 Bib」**：侧边栏「目录」行新增按钮——把 `literature/*/entry.bib` 按引用 key 去重汇总为项目根 `references.bib`（每条注明来源目录），为阶段 5 的 Pandoc/LaTeX 引用链备好单一文献库
- **PDF 页锚点导航**：转换出的全文（含 `<!-- page N of M -->` 标记）在编辑器右下角显示「第 N / M 页」浮标，◀ ▶ 在页锚点间跳转并滚动到位，光标移动时实时更新
- 沙箱 `cargo check` 零警告 + `cargo test` 5 项全过（新增 BibTeX key 解析）；`tsc` + `vite build` 通过

### v0.3.9（阶段 1 收尾 · 全库检索 + git 快照历史）

- **库内全文搜索（FTS5）**：侧边栏「目录」上方新增搜索框，对整个项目库做全文检索（SQLite FTS5 三元组分词器，CJK 逐字可搜；M 系列芯片上自动回退 LIKE 子串匹配），结果下拉显示文件路径与命中上下文（关键词以 ⟦⟧ 标出），点击直达文件
- **索引自动维护**：索引进 `.research-hub/index.db`（md/txt/bib/tex，单文件 ≤2MB，跳过 .git/node_modules 等）；空库首次搜索自动建立；「重建索引」按钮可随时手动刷新
- **git 快照历史浏览与恢复**：侧边栏「历史」按钮打开快照面板——左侧提交列表（点开展示该次提交涉及文件），右侧查看任一文件的历史版本内容，一键「恢复此版本」写回磁盘（git checkout 语义，恢复后自动刷新目录树并打开该文件）
- 沙箱 `cargo check` 零警告 + `cargo test` 4 项全部通过（搜索模块 2 项：CJK 三元组检索 + LIKE 回退往返；引擎模块 2 项：输出定位、页数解析）；`tsc` + `vite build` 通过

### v0.3.8（阶段 2 · MinerU 安装修复 + 对话框稳定性）

- **MinerU 安装 Python 版本问题根治**：你 Mac 的 python3 是 3.9，MinerU 要求 ≥3.10——安装器现在自动在 python3.10–3.13 中挑选合规解释器（可用 `RESEARCH_HUB_PYTHON` 环境变量指定），已存在但版本不合规的 venv 自动重建，一个合适的 Python 都找不到时给出 brew 安装指引
- **设置对话框不再因失焦消失**：去掉遮罩点击关闭；安装进行中点关闭会先确认（后台安装不受影响）
- **安装进度跨对话框共享**：安装状态提升到模块级——关掉设置再打开，日志和进度原样接续；重复点「一键安装」共享同一次任务

### v0.3.7（阶段 2 · 设置标签页 + 编辑器主题 + @ 引用高亮）

- **设置对话框标签页化**：常规 / 主题 / 文献转换 / AI 服务四个标签页；状态栏右下角新增「⚙ 设置」按钮（与 ⌘, 等效），设置入口不再依赖菜单
- **编辑器主题（15 款 Typora 风格）**：Phycat Neon、Claudette、Claude-Like、Inkwell Blue、Sylvan、Graphite Void、Paperglow、Ivory Flow、GruvBox、Solarized、Dropbox、Gothic、Whitney、Night、Newsprint——主题卡片带配色圆点预览，选中保存即生效，只作用于编辑器区域
- **@ 文献引用圆角矩形高亮**：Markdown 中所有 `@slug（…）` 引用以圆角矩形底纹高亮，颜色随编辑器主题强调色联动
- **图标修复**：icns/ico/各尺寸 PNG 改由官方 `tauri icon` 生成（此前手写 icns 容器在 macOS 上不识别）

### v0.3.6（阶段 2 · PDF→MD 转换管道 + 新图标）

- **PDF→MD 转换全文**：侧边栏对任意 `.pdf` 右键选「PDF→MD 转换全文」，调用 MinerU 4.x（`mineru parse … -p all`）把论文转成 Markdown：产物为与 PDF 同目录的 `<文件名>.md` + `images/` 图片目录（图片相对链接可直接预览），转换完绿色横幅汇报页数/图片数/字数。兼容链：server 未启动自动拉起 → 无完整模型自动回退 flash 轻量档（纯文本预览级，Markdown 头部注明）
- **MinerU 一键安装**：设置对话框新增「文献转换」区——检测安装状态、显示版本、一键安装（自动建 `~/.research-hub/venv` 并 `pip install -U mineru`），安装日志实时滚动（rh-install 事件流），装完自动验证 `mineru --version`
- **应用图标更新**：清华紫底色 + 中心光晕自然渐变 + 白色圆体「Rh」，全套尺寸（1024/256/128/32、icns、ico）已换新
- 沙箱 `cargo check` 零警告 + `cargo test` 通过（engine 模块：输出定位 auto 优先、页数估算）

### v0.3.5（阶段 2 · Zotero 标注拉取）

- **导入自动拉取标注**：`zotero_import` 现在随导入一并读取 Zotero 标注（高亮/下划线/文本框/区域截图/笔记），生成 `literature/<slug>/annotations.md`——按**物理页**归组（`## p.12`），圆点符号对应 Zotero 颜色（🟡🔴🟢🔵🟣🟠），评论缩进跟随；外部库标注（isExternal）自动排除；区域截图注明存于 Zotero PDF 阅读器
- **一键重拉标注**：导入对话框每行新增「标注」按钮——已导入条目可随时重拉刷新 annotations.md（按 paper.md frontmatter 的 `zotero_key` 反查目录）；成功走绿色横幅提示（5 秒自动消失）并刷新目录树
- 标注查询经合成 Zotero 库验证（页排序/外部排除/空 position 回落/中文内容）；沙箱 `cargo check` 零警告通过（1m26s，依赖缓存已持久化）

### v0.3.4（修复：@ 选中即真正导入）

- **@ 补全选中即导入**：之前 @ 面板选中只插入文本，不建目录、不生成 bib/md——现在选中条目即异步执行完整导入管线：`literature/<slug>/` 目录 + original.pdf + entry.bib + paper.md 骨架照常生成，project.md 声明区不受影响
- **slug 两端统一**：插入文本的 `@slug` 改用**服务端导入返回的真实 slug**，与磁盘目录严格一致——重名自动续号（-2/-3）、中文作者名等边界也不再出现前端后端各算各的
- **导入后自动联动**：目录树即时刷新（literature/<slug>/ 立刻可见）、自动 git 打点；失败（如无 PDF 附件）弹顶部横幅说明原因，不插入半截文本
- 健壮性：导入期间若继续输入，引用插入自动落到当前光标处；本版 Rust 侧零改动（v0.3.3 已编译验证），前端 tsc + vite build 通过

### v0.3.3（全库检索 + 编辑器 @ 文献补全）

- **文献列表覆盖全库**：不再只取最近 300/800 条——单条 SQL 带出全部条目（标题/日期/作者/PDF），author 与 editor 一并纳入作者串，按作者名（含中文）可搜到库中任何文献；列表 DOM 只渲染前 200 条防卡顿，匹配过多时提示继续输入
- **编辑器 @ 文献补全**：任何 Markdown 文件里键入 `@` 即弹出 Zotero 全库文献面板，**随敲随滤**（每敲一个字母实时重算匹配）；回车插入 `@slug（姓 年份 标题缩写）`，与 project.md 参考文献声明区格式一致；带完整 PDF 的条目排前；缓存随编辑器打开后台预热，Zotero 运行中读取照常（走 v0.3.2 快照通道）
- **版本号修复**：改由构建时从 package.json 注入（vite define），左下角恒定显示真实版本，不再有运行时依赖
- 新查询经合成 Zotero 库验证（全量/作者过滤/中文作者/已删除排除/PDF 定位）；沙箱 `cargo check` 零警告、`tsc` + `vite build` 通过

### v0.3.2（修复：Zotero 运行中可读 + 版本号自动显示）

- **Zotero 打开时也能查/导**：根治「database is locked」——不再直接打开 zotero.sqlite，改为先把数据库（连同 -wal）快照复制到临时文件再查询，用完自动删除。Zotero 运行、同步、写入时都不受影响；WAL 帧校验和保证复制瞬间的新写入只会被安全忽略；复制后探活校验，撞上 checkpoint 撕裂页自动重试一次。列表查询与单条导入共用此通道
- **刷新失败不再清空列表**：一次读取失败保留上次结果，错误红框常驻提示，列表底部新增「共 N 条 · 读取于 HH:MM:SS · 匹配 M 条」状态行，列表新旧与过滤效果一目了然
- **左下角版本号自动更新**：改从应用运行时版本读取（与 tauri.conf.json 同步），始终显示真实版本（如 Research-Hub v0.3.2），不再写死
- 沙箱 `cargo check` 编译验证通过；快照语义经 WAL 模拟库验证

### v0.3.1（修复：光标跳动 + Zotero 读取诊断）

- **修复光标跳回文件开头**：根因是保存管线在每次自动保存后触发目录树刷新，进而整篇重载当前文档（CodeMirror 全量替换会重置光标与撤销历史）。现在刷新前先比对磁盘内容与编辑器内存内容，一致则跳过重载——光标、选区、撤销历史全部保留，600ms 自动保存不再打断输入
- **Zotero 读取失败可见化**：对话框内直接显示读取错误（红框「读取失败：原因」），不再只闪一下顶部横幅；列表为空时给出排查提示（确认数据目录含 zotero.sqlite、勾选含 PDF 等）
- **无标题条目不再静默丢弃**：Zotero 中标题为空的条目过去被整条跳过，现在显示为「（无标题）」照常列出可导入
- 沙箱 `cargo check` 编译验证通过（零警告）；`tsc` 与 `vite build` 通过

### v0.3.0（阶段 2/3 · Zotero 文献导入 + CodeMirror 6 编辑器）

- **Zotero 文献一键导入**：侧栏「目录」旁新增「导入文献」——只读连接本地 zotero.sqlite（Zotero 运行时也可安全读取），列出最近 300 条文献（标题/作者/年份/类型/PDF 标记），支持按标题/作者/年份过滤；点「导入」即在 `literature/作者年份/` 下生成 original.pdf（自 Zotero storage 复制）+ entry.bib（按文献类型映射 article/book/inproceedings/misc）+ paper.md 骨架（frontmatter 元数据 + 全文待转换占位），并自动回写 project.md 参考文献声明区（`@短标签` 行）。重名自动 -2/-3 续号，导入后自动打一次 git 快照
- **编辑器换核 CodeMirror 6**：Markdown 语法高亮（标题/强调/代码/链接/引用/列表分级着色）、行号、当前行高亮、行内换行、撤销历史（按标签独立）、光标/选区配色随应用配色方案与深浅主题联动；保存管线不变（600ms 防抖 + ⌘S 保存打点）
- 设置中心新增「文献（Zotero）数据目录」；对话框默认取 `~/Zotero`（可用系统目录选择器更改）
- 已知边界：PDF→MD 全文转换（MinerU 管线）尚未接入，paper.md 的「全文」节留占位；Zotero 需使用本地存储（storage 模式）的 PDF 附件

### v0.2.2（阶段 2 · 启动清理幽灵项目）

- 启动时自动校验项目列表：磁盘上已不存在（被删除或移动）的项目自动移除，若当前选中项目失效则回退到欢迎页，并用横幅告知移除了哪些
- Rust 新增 `proj_exists` 命令支撑该校验

### v0.2.1（阶段 2 · 编译验证与配置修正）

- tauri.conf.json 补 `app.macOSPrivateApi: true`，与 Cargo.toml 的 `macos-private-api` 特性对齐（原先仅靠 tauri CLI 隐式兼容，裸 `cargo check/build` 会报特性与配置不一致）
- Linux 沙箱首次完成 `cargo check` 编译验证：全部通过、零警告（macOS 菜单代码的跨平台告警已处理）
- Rust 侧 `build_menu` 非 macOS 平台 dead_code 告警抑制

### v0.2.0（阶段 2 · 文件树与多标签编辑）

- 目录树升级：文件夹开合两态图标（闭合/张开）替代小三角，文件带文档图标；点击文件即在编辑器打开
- 树内直接操作（右键菜单）：新建文件、新建文件夹、重命名（Rust 新增 `proj_rename`，白名单校验）、删除（二次确认，git 可找回）；「目录」旁有 ＋文件 快捷入口；行内输入，Enter 确认 / Esc 取消
- 编辑器多标签页：树中点开的文件以标签并列，标签可关闭（脏标签先确认保存），脏标签切走时自动落盘；600ms 防抖保存与 ⌘S 保存打点不变
- 树与编辑器联动：树里增删改后编辑器自动同步；活动标签干净时外部改动自动重读，文件被删/改名会标 ⚠ 提示
- project.md 模板增加 YAML frontmatter（type / created / updated / tags），为 AI 与索引管线备结构化元数据

## 历史版本

### v0.1.6（阶段 1 · 修复新建项目参数名不匹配）

- 修复「创建项目失败：missing required key ptype」：前端 invoke 传 `type`、Rust 参数名是 `ptype`，参数校验直接拒绝执行——bridge 层改为 `ptype: type` 显式映射；已全面核对全部命令参数名一致

## 历史版本

### v0.1.5（阶段 1 · 图标改为 Cupertino 风格）

- 应用图标重做：iOS 蓝圆角方块 + 白色「Rh」字标（R 大写 h 小写），全套尺寸（png/ico/icns）同步更新

## 历史版本

### v0.1.4（阶段 1 · 修复新建项目静默失败）

- 修复「新建项目后不显示、project.md 不见」：git 未配置全局身份时初始化报错会中断整个创建流程——现在项目先登记进界面并选中，git 初始化失败只弹提示不阻塞；无身份的机器自动给仓库设本地兜底身份，快照照常可用
- 新增顶部错误横幅：创建/初始化失败会把具体原因显示出来（可关闭），不再静默
- 修复 .gitignore 模板笔误：`! .research-hub/skills/` 的空格导致例外规则失效

## 历史版本

### v0.1.3（阶段 1 · 修复编译错误 + 对话栏可调宽）

- 修复编译错误：`main.rs` 补 `use tauri::Emitter;`（菜单事件转发需要）；补齐 `src-tauri/icons/` 全套图标（icon.png / icns / ico 等），`generate_context!` 与打包不再报缺图标
- AI 对话面板可拖拽调宽：拖面板左边缘手柄（240–640px），双击手柄复位默认 320px，宽度自动记忆；三栏布局不变

### v0.1.1（阶段 1 · 地基，修复 Cargo lib 声明）

- 三栏浮岛布局（左：项目+目录树 / 中：编辑区 / 右：AI 对话面板占位）+ 底部状态条
- 项目创建：六目录骨架（literature/notes/ai-chats/ideas/computation/writing）+ project.md 模板 + .gitignore
- git 集成：项目级 init、每小时自动快照（可调）、⌘⇧S/菜单手动打点
- 设置中心：五套配色方案、浅深主题、LLM/Embedding/PaddleOCR/Google CSE API key
- macOS 原生菜单（屏幕顶部）+ 全套快捷键：⌘O 打开、⌘N 新建、⌘S 保存并打点、⌘, 设置、⌘W 关窗
- 浏览器演示模式（无 Tauri 时自动降级，便于预览 UI）

## 本地构建（macOS）

```bash
npm install
npm run tauri dev    # 开发
npm run tauri build  # 打包
```

注意：`tauri.conf.json` 的 devUrl 端口必须等于 `vite.config.ts` 的端口（3000）。

## 目录结构

- `src/` — React 前端
- `src-tauri/` — Rust 后端（文件白名单操作 + git 快照 + macOS 菜单）
- 项目数据不在应用内：每个 Research-Hub 项目是你磁盘上独立的目录 + git 仓库
