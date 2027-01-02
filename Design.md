# ResearchFusion 设计文档

> 状态：持续演进。本文档是当前共识的"单一事实来源"，后续补充/修改直接更新本文档。

## 1. 定位

跨平台应用，将数学工作（科研 / 教学 / 自学）中的流程自动化：文献管理、手写笔记数字化、AI 问答收集、符号计算、LaTeX 写作输出。

**项目类型（同构，六目录结构通用；`animations/` 为可选目录）：**
- **科研课题**：文献 → 研究笔记 → 论文产出
- **教学备课**：教材/参考资料 → 讲义与例题手稿 → 讲义/课件产出
- **自学专题**：教材/论文 → 精读笔记与习题过程 → 总结/习题解答产出

三类项目只是内容来源与产出形态不同，目录结构、管线、AI 能力完全复用。

## 1.1 要解决的痛点（原型场景）

**手写笔记数字化的现状（手工流程，全部要自动化）：**
全能扫描王拍照/去噪 → 存 PDF → 百度 OCR → 提取 Markdown/JSON → 转到 Kimi 项目转写为 LaTeX。
本 App 的目标：这一条链路的每个环节都在 App 内自动完成——拍摄 → 扫描增强（去噪、纠偏）→ OCR（含公式）→ LLM 转写校定为 LaTeX → Markdown 入库可检索。

**痛点二：文献与笔记信息割裂，无法融合检索。**
现状：Zotero 里只能做轻量标注，重量级的证明补全、思路分析都写在纸上；最终信息分存两处（Zotero 标注 + 纸质笔记），检索不到也用不起来。
本 App 的目标：文献与标注整体拉取（含 Zotero 标注：页码、颜色、评论），手写笔记转存 Markdown 后，与文献转存 Markdown **融合呈现**——明确区分原文与个人笔记，并用统一的插入点格式（页码 + 公式编号）锚定笔记位置。

## 2. 核心原则

- **UI 要求（2026-12-27 P0 修订，v0.13.25 校正）**：简洁、现代感、可读性优先；界面基础规范以 [NOTION_DESIGN.md](NOTION_DESIGN.md) 的产品部分为准（语义色角色、4/6/8/12/16/20/24px 圆角、4px 间距、Inter + 中文系统字体、边界优先的四级阴影）。界面强调色仍由所选编辑器主题的调色板写入全局 `--accent-light/--accent-dark`，不固定 Notion 紫蓝，也不再单独提供旧的多套 accent 方案；Notion token 的亮 `#5645d4` / 暗 `#9b8cf5` 仅作为无编辑器主题覆盖时的默认回退。深色背景保持 10–16% 亮度。`NOTION_DESIGN.md` 中面向 notion.com 市场页的字体替换与版式不作默认。
- **mac 传统（已定案）**：系统级顶部菜单栏；⌘Q 退出、⌘W 关闭窗口（关窗不退出）；红色关闭钮仅关窗。
- **快捷键**：完整支持 macOS 惯例——⌘O 打开、⌘N 新建、⌘W 关闭、⌘S 保存、⌘C/X/V 剪贴板、⌘F 页内搜索、⌘⇧F 全库搜索、⌘K 命令面板、⌘P 导出、⌘, 设置、⌘⇧[ / ] 标签切换；自定义原生菜单栏承载这些命令。
- **界面布局（两栏工作区 + 悬浮问 AI）**：采用 Notion 风格工作区。左栏为全高侧边栏（最近、项目列表与可展开项目树）；中栏为标签页、文件路径与连续阅读页；「问 AI」从底部停靠坞的按钮上方以气泡浮窗展开（可拖动、四角缩放、关闭收回），不再常驻占第三列。侧栏可拖拽调宽，⌘K 命令面板统一文件跳转与命令入口；`NOTION_DESIGN.md` 的营销页版式不作默认。

- **项目图标**：每个项目由 AI 自动生成贴切图标（大模型写提示词 + 图像生成），存为项目根下 `icon.png`；属元数据，不入索引、不被问答引用，可一键重生成。

- **本地优先**：所有内容存本地，纯文本 + 图片 + PDF，不引入私有二进制数据库。
- **项目制**：一个 Project 对应一个课题 / 一门课 / 一个自学专题（见 §1 项目类型）；一个 Project 就是一个 git 仓库根结点（版本历史、回溯、diff 在项目级完成）。
- **同步**：本地库通过云端 WebDAV 同步到手机/平板端。
- **检索**：靠可重建的派生索引（不污染源文件），纯文本天然支持全文检索与 LLM 上下文引用。

## 3. 项目目录结构（暂定，按建议版）

```
MyProject/                          ← git 仓库根
├── icon.png                        # AI 生成项目图标
├── project.md                      # 项目说明：YAML frontmatter（type/created/updated/tags）+ 目标与要解决的问题（AI 上下文）+ 常用参考文献声明区
├── .gitignore                      # 排除 .researchfusion/、旧版 .research-hub/、build/、.DS_Store
│
├── literature/                     # 文献：@…@ 自动拉取的目的地
│   ├── <citekey>/                  # 一篇文献 = 一个子目录（如 smith2020hgt）
│   │   ├── paper.pdf               # 原件（从 Zotero 复制，非移动）
│   │   ├── paper.md                # 转存稿（页锚点 + 公式编号）
│   │   ├── annotations.md            # Zotero 标注导出（页码、颜色、评论）
│   │   └── entry.bib               # 该篇 BibTeX
│   └── references.bib              # 全项目聚合 bib（派生文件，可重建，不手改）
│
├── notes/                          # 手写笔记：一次笔记 = 一个子目录
│   └── <日期-名称>/
│       ├── page-01.jpg …           # 原图（增强后，JPG q90）
│       ├── note.md                 # 合并转存稿（翻牌对照的"正面"）
│       └── note.pdf                # 派生合成件（分享/Pencil 批注载体）
│
├── ai-chats/                       # 问答归档：一问一答一文件，自动入索引
│   └── <日期-标题>.md
│
├── ideas/                          # 想法创意速记：一闪而过的念头先收进来再说
│   └── <日期-标题>.md              # 一个文件 = 原稿段 + AI 整理段（同文件两段，来源分明）
│
├── computation/                    # 符号计算
│   ├── <主题>.md                    # 计算记录：代码块就地执行，跨内核共享
│   └── assets/                     # 输出图片、数据文件
│
├── animations/                     # （可选）概念/定理的 manim 动画诠释
│   └── <主题>/                     # 一个动画一个子目录：source（.py 脚本）+ 渲染 mp4 + 说明.md
│
└── writing/                        # 写作输出：一篇稿件 = 一个子目录
    └── <稿件名>/
        ├── main.md                 # 组织稿源（AI 对话驱动生成）
        ├── build/                  # 编译中间产物（gitignore）
        └── main.pdf                # 成品（LaTeX 终稿或 Typst）
```

设计原则：① 原子单位（文献/笔记/稿件/动画）一律子目录，整体移动、同步、删除不碎；② 目录名固定英文（管线依赖），内容文件名随意（中文友好）；`animations/` 为**可选目录**——按项目需要创建（教学备课、自学专题最常用），存概念/定理的 manim 动画：脚本源码 + 渲染 mp4 + 说明.md 同目录，可被笔记与写作稿相对链接引用、被 AI 问答检索；③ `.researchfusion/` 集中放派生数据（索引、缓存），git 与 WebDAV 均排除、随时可重建；旧项目中的 `.research-hub/` 继续兼容；④ `references.bib` 由各篇 `entry.bib` 聚合派生，不手改；⑤ `project.md` 是 AI 的"项目说明书"，问答与 Agent 先读它；⑥ **例外**：`.research-hub/skills/` 存放项目级 AI 技能（用户新建的 skill），属有价值创作——gitignore 精确例外，git 与 WebDAV 均同步，其余派生目录内容仍排除。`.git/` 仅本地，WebDAV 同步时排除。⑦ **文件树交互（v0.12.46 修订，2026-12-23）**：鼠标悬停**容器目录**（顶层 literature/notes 等）的图标时显示 `>` 按钮，**只有点击该按钮才展开/收起该层目录**（不自动展开）；**点击容器目录名**则在右侧主界面用列表或画廊方式显示这层目录的内容。**原子条目（bundle 目录，如 literature/<slug>、notes/<日期-标题>）不显示悬停展开箭头**，作为原子单位整体呈现：单击目录名直接打开其默认 Markdown（文献优先 `<slug>-fusion.md`；无默认稿时提示右键「显示包内容」）；内部 `.md` / `.pdf` / 图片等是同一 bundle 的不同呈现形式，走画廊卡片的 facets 翻面或「查看 Bundle 内容」抽屉。只有**右键「显示包内容」**后其内部文件才出现在树中（再次右键「隐藏包内容」收起，显示内容时 bundle 行仍无箭头）。右键菜单保留「导出…」（Markdown / PDF / 图片 / BibTeX / 全部）与查阅内部文件入口。**点击普通 Markdown 文件名**打开对应文档（若当前在画廊则回到编辑/阅读视图）。最近/搜索等显式入口不受此限。

## 3.1 文件存储细节（已定案）

- **Front matter（所有 Markdown 必备）**：核心字段 title / created / modified / type（精读|习题|证明补全|灵感|备课）/ status（初稿|待裁决|已定稿）/ importance（1–5）/ tags / refs（@…@ 文献锚点，机器可读）/ related（关联页面，**相对路径**）/ next（下一步动作——库即工作台）；溯源字段按来源可选：source（手写拍摄|文件导入|AI问答）、ocr（engines / conflicts 已裁决分歧数 / 转写模型）。
- **手写原图存 JPG**（拍摄端 HEIC 入库前统一转码，质量 90 左右）：体积为 PNG 的 1/5–1/10，传输/同步/存储全面占优；解码速度无感差别，"读取快"的瓶颈在传输与存储。
- **一次手写稿合成一份 PDF**：笔记子目录 = `page-*.jpg`（真相源）+ `note.md`（真相源）+ `note.pdf`（**派生物**，图片自动合成；用途：分享归档 + iPad Pencil 批注载体；被批注后含独有内容则同样保留）。

## 4. 数字化语言：分层方案（已定案）

- **存储/数字化层 = Markdown**（公式用 LaTeX 语法 `$...$` / `$$...$$`，Pandoc / KaTeX / MathJax 通用子集）。
  - 理由：最干净、对检索和 LLM 最友好；手写笔记 OCR 与 AI 问答的来源产物天然是干净文本。
- **输出/排版层 = LaTeX**：写作阶段不手工维护 .tex，从 Markdown 源经 Pandoc + 定制 LaTeX 模板（elegantbook / metropolis / 自定义 .cls）编译产出。美观与样式定制由模板层承担。
- **Typst = 可选快速预览渲染器**（Markdown → Typst 秒出 PDF，便于手机端查看），不作为存储格式（Typst → LaTeX 无成熟转换路径）。

一句话：**Markdown 管"存"和"检"，LaTeX 管"出"，Typst 管"快看"。**

## 5. 功能模块

1. **文献管理（对接 Zotero）**
   - 从 Zotero 导入条目（读本地 SQLite + 存储目录）
   - 文献 PDF → Markdown（暂定：**MinerU basic 档**，ONNX 引擎，模型 ~0.8 GB，CPU 可跑——少占本地存储；避开 PyTorch/vLLM 全家桶。数学公式是其强项）：**转换保留页码锚点**（`<!-- p.N -->` 形式）与公式编号，保证 Markdown 忠实对应原文结构；扫描版 PDF 走 PaddleOCR 云端同样按页输出（与手写同一栈，零额外本地负担）。**候选**：MiniCPM-OCR 1.0（1.3B / GGUF ~1.2 GB / Apache 2.0，2026-10-27 发布，官方自报综合最佳且快于 MinerU 2.5 Pro）——阶段 2 用真实文献实测页锚点与公式保真度后，表现更佳则替换，同体积级同许可零障碍
   - **Zotero 标注拉取**：高亮、下划线、文本笔记、区域截图（含页码索引、颜色、评论）随文献一并进入项目
   - **融合呈现（对应痛点二）**：文献 Markdown（原文，忠实转存）与个人笔记 Markdown 合并视图展示，严格区分"原文 / 我的笔记"（样式 + 来源标记）；笔记通过**统一插入点格式**（页码 + 公式编号，如 `[[p.12 §(3.5)]]`）锚定到原文位置；两侧源文件各自独立保存，合并视图即时生成（不污染原件）
     - **三种呈现形态（已定案 2026-12-22，可切换）**：
       - **页内融合（现有）**：笔记按 `[[p.N]]` 锚点插入原文对应页之后，自上而下阅读，适合通读。
       - **并排联动视图**：左栏论文、右栏笔记（`@slug#coord` 解析出的笔记块）；以锚点（page / sec / thm / eq）为同步键——任一栏滚动或翻页到某锚点，另一栏联动定位到对应块并高亮；两栏也可各自手动滚动，高亮跟随当前视口。这是"看论文时同步看到笔记、看笔记时同步看到原文"的主视图。
       - **气泡+连线**：右栏笔记块渲染为气泡卡片（卡片头 = 坐标标签，如「定理 2.1 · 第 7 页」），卡片与左侧原文锚点之间以 SVG 曲线连线（可开关）；悬停气泡或原文锚点两端同步高亮，点击气泡跳原文、点击原文徽标跳笔记。
       - **笔记截图摘录**：每个笔记块可从该笔记的 `page-*.jpg` 按块裁出局部手写图，随气泡/卡片一起显示，转写文本与手写原貌并看；裁剪坐标由链接数据给出，裁图不可用时降级为纯文本摘录。
   - **手写引用标记约定**（两层）：`@` 后紧跟内容至空白处结束，无需闭合；AI 转写时自动补全为数字层 `@…@` 规范。选 `@` 的理由：数学手写中几乎不出现、两笔画、OCR 高识别率、与数字约定同构
     - **篇级声明**（笔记开头/页首，一次即可）：`@Smith 2020 HGT` = 第一作者姓 + 年份 + **标题首字母缩写**（各实词首字母，3–5 个；如 Hyperbolic Geometry of Teichmüller → HGT）。缩写手写快、大写字母串 OCR 几乎零误识别、无拼写负担、区分度高。兼容写法：标题中任一辨识性单词（`@Smith 2020 Hyperbolic`），AI 归一化走同一匹配流程。匹配：Zotero 按 姓+年份 过滤 → 标题缩写消歧 → 仍多解则列候选点选一次并记住映射
     - **行内定位**：`@12`（第 12 页）、`@12(3.5)`（页码 + 公式号）、`@12§2.3`（页码 + 章节号），默认指向篇级声明的文献
   - **转换质量核查**：AI Agent 批量比对原文 PDF 与转存 Markdown（公式编号连续性、页锚点位置），修复转换缺陷并出具质量报告
   - BibTeX 自动生成与管理（citekey、去重）；Markdown 注解与文献条目关联
   - **`@…@` 引用标记自动化（约定）**：任何数字化 Markdown（笔记 OCR 产物、问答记录、手写文稿）中出现成对的 `@…@`，其中内容视为参考文献标识 → App 自动匹配（**优先查 project.md 的常用参考文献声明区**，再查全 Zotero）→ 命中后：拉取附件 PDF 到本项目 literature/ → 转 Markdown → 提炼 BibTeX 入库；未命中则提示用户补全或手工指定
   - **原文只读 + 选中解释（阅读交互）**：文献转存稿（paper.md）**只读**——保真原则，原文永不因手滑被改（要批注走笔记通道，融合视图区分呈现）；阅读时可**选中任意段落/定理 → 右键菜单 →「解释」**：调用大模型，以上下文（project.md 项目目标 + 选中处前后文 + 库中相关笔记）解释"这段在干什么、细节是什么"，结果在侧栏对话框呈现；一键收藏进 ai-chats/（自动带 `@文献:页码` 锚点），可被检索、再被引用
   - **反向链接（文献 → 笔记）**：打开文献（PDF / 融合视图）时，凡有笔记以 `@页码(位置)` 锚定到该处，对应位置浮现"此处有我的笔记"链接徽标——点击跳到该笔记并进入翻牌对照；文献与笔记双向可达
2. **手写笔记数字化**（自动化管线，对应痛点 1.1）
   - **组织粒度**：一次笔记 = notes/ 下一个子目录——原图逐页存放 + 合并的一个 Markdown（目录即笔记单位）
   - **移动端就地 OCR（已定案）**：移动端收录手写稿后**默认当场完成全流程**——扫描增强 → OCR → 生成 md（低置信处以 `[[裁决]]` 标记待裁决，**不阻塞入库**）→ push 回库；裁决可在桌面端/iPad 稍后补做。上传的是"原图 + md + note.pdf"完整笔记包
   - **精度验证架构（暂定，阶段 3 实测定案）**：首选 **"PaddleOCR 云端识别 + MiniCPM-OCR Jev 本地置信打分"**——Jev（2B，Apache 2.0，模型无关）给识别结果逐区域打 0–1 分，低分区域进裁决队列（单倍识别成本、人只看不放心的块）；双引擎交叉验证保留为可切换备选。依据：Jev 官方可质检含 PaddleOCR 在内的其他引擎输出；惟模型发布于 2026-10，成绩均为自报，须用真实手写稿实测打分可靠性
   - 拍摄/导入 → 扫描增强（边缘检测、纠偏、去噪、对比度增强）
   - **双路 OCR 交叉验证**（精度优先策略）：两个不同识别引擎各识别一遍，结果一致处直接通过，不一致处并排呈现原图由用户裁决；公式区域单独走公式识别输出 LaTeX
   - LLM 转写校定：OCR 初稿交由大模型整理为规范 Markdown/LaTeX（转写阶段可识别参考文献并自动标注 `@…@` 引用标记）
   - 成品入 notes/ 收藏、检索，供问答与写作引用；文中 `@…@` 触发文献自动拉取（见模块 1）
   - **对照查看（翻牌交互）**：手写原图与 Markdown 渲染逐页配对，点击翻面——正面 Markdown 渲染稿 / 背面手写原图，再点返回；校验 OCR 结果、溯源定位都是一次点击的事
   - **自动链接（规则启发式，已定案 2026-12-22）**：笔记结构化落盘后自动执行，菜单「自动链接笔记」可全项目重跑。归属文献按「标题整串命中 > 标题实词命中率（≥60%）> 作者前缀+年份」打分，仅唯一高置信候选时采纳；坐标取笔记里显式 `@slug#coord` 与正文编号引用（定理 2.1 / (3.5) / §2.3 / p.7 / 第 7 页，须在目标文献锚点表中存在）。结果**只写融合稿** `literature/<slug>/<slug>-fusion.md` 的「读书笔记」段：`<!-- rf-notes:auto:begin/end -->` 标记包裹的自动块（每处气泡 = `rf-note` 注释 + 引文摘录），重跑只替换块内、段内用户手写内容保留；**笔记原文（OCR/结构化稿）永不改动**。右栏气泡（note_cards）同时读取笔记 refs 与该自动块。幂等；模棱两可的笔记不自动连，留给手动 @ 或后续 AI 语义匹配。
3. **库内 AI 问答（NotebookLM 式溯源问答）**
   - 对本项目库中的文件提问：手写笔记转存的数字内容、文献（含注解）、AI 问答历史等均可作为依据
   - 回答必须附带参考依据：引用到具体来源文件及其段落/位置
   - 问答在 App 内进行：连接用户自配 API key 的大语言模型；问完一键收藏至 ai-chats/，进入索引可被检索
   - **联网搜索**（已定案）：AI 对话框中消息以 `google` 前缀开头即触发 Web 搜索，走 **Google Custom Search API**（用户自配 key，与其他 AI key 一致的配置模式）——检索、抓取有用结果、连同来源一并交给大模型综合回答，答案附参考链接；不带前缀则走纯库内溯源问答
   - 问答记录本身归档为 Markdown，进入知识库（可再被后续问答引用）
4. **符号计算集成（TinyTalk 模式）**
   - 复用 TinyTalk 的成熟模式：Markdown 中放入对应 CAS 的代码块（带语言标注），在编辑器内就地执行
   - CAS 用本机安装的应用（SageMath / FriCAS / Singular / Mathematica 等，通过 CLI 调用）
   - 跨内核共享变量与数学对象：**沿用 TinyTalk 的成熟设计**——共享函数表（定义注册后按目标内核原生语法再生成注入，含依赖闭包）+ 共享对象层 SharedObject IR（matrix/vector/ring/poly/ideal/group/liealg/rootsys 七类内核无关中间表示，可本地查询、可序列化注入原生支持的内核，不认识则优雅降级）；相关代码可从 TinyTalk v0.9.4 移植（shared.ts / real.ts / kernel_manager.rs 及内核 CLI 适配层）
   - 输入脚本与输出结果一并保存在 computation/，保证可复现
5. **想法创意速记**：忽然冒出的想法随手收——手机端**语音输入转文字**，说完 AI 自动整理条理化；**原稿与 AI 整理稿同时进库**，同文件两段（## 原稿 / ## AI 整理）来源分明；入索引可检索，可在写作/问答时被 @ 引用
6. **论文/PPT 输出（AI 对话驱动，已定案）**
   - **组织方式完全在 AI 对话框中完成**：用户用自然语言说明需要什么内容，`@` 引用库中具体文件——"引言部分参考 @某文献.md，证明部分参考 @某手写转存.md"——AI 按指示搬运、组织
   - **忠实无添加**：AI 只按用户的要求组织已有内容，不编造、不扩写；来源内容原样搬运
   - **参考文献自动化**：被 @ 的文献 Markdown 中已收录 BibTeX，成稿时自动汇总生成参考文献列表
   - 输出走既有管线：Markdown 组织稿 → LaTeX 模板（论文/讲义）或 Typst+polylux（PPT，iPad 本地编译）；成品存 writing/

## 6. 工程决策（已定案）

### 6.1 git 与 WebDAV 双轨同步

> 2026-12-22 **无感同步定案**，取代此前「桌面端唯一权威源 / 移动端先下载再修改 / 唯一 commit 方 / 只拉不推」的旧表述。

- **分工**：WebDAV 只负责工作区文件的跨端传输；Git 只负责各设备本地历史（提交、差异、回滚）。**方向由每台设备的本地基线 + 两端快照三方判定，不看 commit 先后，也不看哪端 mtime 新**。`.git` 不进 WebDAV，各设备各自维护本地 git 历史。**不做共享 `sync-manifest.json`**——每台设备各存 `.researchfusion/dav-sync.json` 就够三方判定；共享清单只增加并发写入点与署名用途，收益不足。
- **三端都有 commit（已定案 2026-12-22）**：桌面端、iPhone、iPad 都可以执行本地 `git commit`（桌面沿用系统 git；iOS/iPadOS 不能调系统 git，由共享 Rust 核心经内嵌 git 库如 libgit2 提供）。自动快照：**有改动才每 10 分钟 commit 一次**（无改动不提交，消息附改动摘要）；手动打点随时可用；iOS 在前台定时、切后台/回前台补一次。同步另设两次快照：**apply 覆盖本地前若工作区有未提交改动先 commit（失败则本轮不覆盖本地）；apply 成功后若有改动再 commit**（注明来源，如 `sync(pull): 12 files`）。快照与 apply 串行，不把同步中的半成品提交进去。
- **同步前检查（检查优先，2026-12-22）**：先做只读 `dav_sync_check`——基线 + 两端快照判定：本地较新 / 远端较新 / 双方修改（冲突）/ 已一致 / 本地新增 / 远端新增 / 删除未决 / 首次同步无法判断；同尺寸至少一端变化时按需下载远端做 FNV-1a 内容哈希比对（≤ 32 MB）。检查不改任何文件。自动与手动共用同一检查与执行链路。
- **自动无感规则（尽量无感）**：默认开启自动同步（设置可关）。只自动执行无歧义的方向：**本地较新或本地新增 → 推送；远端较新或远端新增 → 拉取**；同一项目两种方向都有、但落在不同文件时，按文件定向在同一轮执行（本地较新的推、远端较新的拉）。**冲突、删除未决、首次同步/unknown 永不自动猜方向**，留状态徽标，由用户到同步中心决定。自动同样遵守「只搬运对应方向、不删除、冲突不自动覆盖」。
- **触发**：启动后检查全库（当前项目优先，其余串行）；回前台/解锁/网络恢复时查（距上次 < 2 分钟不重复）；**持续使用中每 10 分钟一轮**（上一轮结束后再计时，不叠加；后台/休眠暂停），周期默认只查当前项目；切项目若距上次检查 > 2 分钟则补查。网络失败不动基线，退避重试（10 → 20 → 30 分钟封顶）。
- **手动方向权始终保留**：同步中心的「检查更新 → 上传 / 下载 / 双向合并 /（高级）镜像同步」仍然可用。**用户显式选择优先于自动计划**：一轮自动同步正在跑时，手动请求排到本轮结束后按最新检查执行；用户要选与自动相反的方向也可以，但照旧先预览、确认（并保留回收站/备份）。冲突、删除未决、首次同步也在预览中由用户逐项确认后处理；绝不静默覆盖。
- **后台运行、不阻碍操作、按钮要转**：检查、git 快照、上传/下载全部在后台执行，**不弹模态、不禁用编辑/文件树/切换项目**。三端工具栏（iOS 悬浮条）的同步按钮在所有同步任务（检查、快照、传输，自动或手动）进行期间持续播放旋转动画并显示「同步中」，结束后停；结果只用短横幅/toast 汇报（已拉取 n 项 / 已推送 n 项 / 已是最新 / 有 n 项待处理），待处理留徽标。按钮仍可点开同步中心看详情和选方向。
- **并发安全（真的可以边同步边用）**：每项目同一时刻只跑一个同步/快照任务（自动和手动共用同一把单飞锁），不同项目可并行。写每个文件前复核它自检查以来是否变过（本地 stat/内容哈希、远端 ETag/大小），变了就**跳过该文件**并重新检查；**有未保存编辑 buffer 的文件不拉取/不改写**，已保存的打开文件在拉取成功后自动重载；被跳过的标成「同步期间有改动」。落盘仍走 `.researchfusion/tmp` 同盘 rename，覆盖本地前移入 `.researchfusion/trash`，覆盖首次同步的远端前先备份；**自动模式不调用旧的冲突覆盖式双向合并**。
- **基线逐文件推进（修正 v0.12.31 缺陷）**：`dav_sync_apply` 必须按文件推进——某文件成功才更新其本地基线，跳过/失败的保留旧基线（现在 apply 末尾 `save_direction_state` 全量重写基线，会把 skipped_conflicts / skipped_missing 标成已一致，下一轮检查就消失；先 push 后 pull 也会吞掉 remoteNewer）。自动双向在一个计划内完成；内容哈希确认相等的文件可写入基线，避免反复下载。
- **首次同步与删除**：无基线时仍是 firstSync/unknown，不自动猜；由用户选初始化方向。删除仍是未决、不自动传播；镜像同步的删除保护仍是警告（> 50% 弹橙色警告，v0.12.37 / iOS v0.8.20 起可确认执行）。Git Bundle 共享历史、推送 GitHub 远程、Git LFS 均不做（永不 push、不用 LFS，见 §6.2）。

### 6.2 git 中的二进制文件

- 接受仓库随 PDF/扫描图片增长，但**永不 push 到远程**（本地 git 只做历史）。
- 不引入 git LFS（与 WebDAV 同步简单性优先）。

## 7. 平台架构（已定案）

| 平台 | 形态 | 定位 |
|---|---|---|
| **macOS（主力）** | Tauri 2 + Rust + Web 前端，轻量架构 | 完整版：全部功能模块 |
| **Windows** | 同一 Tauri 代码库移植（后置，暂不做） | 完整版 |
| **iPhone** | 原生 iOS（Swift/SwiftUI） | 内容输入为主：拍照、手写文档上传、自动扫描（边缘检测/纠偏）；另支持查看各子目录文件内容、轻量编辑、AI 问答 |
| **iPad** | 原生 iPadOS（Swift/SwiftUI） | 查看项目库、轻量编辑、拍照上传、AI 对话、导出 PDF、PPT 走 Typst 本地编译、**Pencil 手写批注** |

- 桌面与移动端不共享代码库；移动端经 WebDAV 访问同一内容库（见 6.1）。WebDAV 服务商已定：**坚果云**。
- iPad 端导出 PDF 走存储层 Markdown → 渲染管线；PPT 导出走 **Typst 本地编译**（已定案）：typst 编译器以 Rust crate 形式嵌入 iPad 应用（Swift 经 Rust 静态库桥接），slides 页面用 polylux 包生成。优势：无 TeX 环境依赖、编译秒级、内容不出本地。
- **iPad Pencil 批注**：在库内 PDF（文献、扫描笔记）上用 Pencil 书写，墨水注释**直接嵌入 PDF 文件**（标准 PDF annotation，无专有格式），经 WebDAV 回同步桌面端——任何 PDF 阅读器都能看到批注；批注后的 PDF 亦可再走 OCR/问答管线。
- **iPad 查看与预览（暂定）**：预览 ≠ 成品。iPad 上所有查看即时完成——Markdown 即时渲染；写作稿经本地 typst 编译出**近似预览**（回答"内容对不对"）；原件 PDF 直接看。LaTeX 终稿编译（回答"版式美不美"）由桌面端完成后，成品 PDF 经 WebDAV 回同步，iPad 可查看终稿。
- 移动端 AI 对话走云端模型 API，密钥在移动端单独配置。

## 8. AI 介入架构（已定案）

- 风格参照 Obsidian 的 Claudian 插件：**AI 作为有工具调用能力的 Agent**，可对本项目目录下的文件执行读/写/批量操作。
- Agent 走 **MCP 协议**；模型选经济实惠档（如 DeepSeek Flash），批量处理场景成本可控。
- 在四个板块启用：文献（批量转 Markdown、生成注解、整理 BibTeX）、手写笔记（批量 OCR、清洗）、公式（识别、纠错、批量替换）、AI 问答（归档、整理、摘要）。
- 桌面端：API key 由用户配置；AI 的文件访问通过 Rust 层白名单限定在项目目录内。
- 移动端（iPhone / iPad）：均可查看库中各子目录文件内容、做轻量编辑、进行 AI 问答（对话 + 单文件处理为主，不做批量——算力与网络约束）。

### 8.1 溯源问答（RAG）管线

- 形态参照 NotebookLM：向库中文件提问，回答**必须带引用**（来源文件 + 段落定位），无依据的内容明确标注或拒答。
- 检索层建在可重建的派生索引上（不污染源文件）：SQLite FTS5 全文索引 + （可选）向量索引；文献 PDF 与手写笔记 OCR 产物先转 Markdown 再入索引。
- 检索范围：**默认当前项目**，可手动勾选跨项目（跨课题关联问题不用切换项目）。
- 引用粒度：优先段落级锚定（文件路径 + 标题层级 / 段落偏移），回答中以脚注或边注形式呈现，可点击跳转到源文件位置。
- 问答归档进入 ai-chats/，同时反哺索引，形成"问答 → 入库 → 再被引用"的闭环。
- embedding（已定案）：云端 API，与问答模型共用用户自配的 API key；离线时退化为纯 FTS5 关键词检索。

## 9. 待决问题

- [x] 技术栈：Tauri + Rust + Web 前端，macOS 完整版优先，Windows 后置移植
- [x] Zotero 对接：读取本地 SQLite + 存储目录
- [x] 拍照入口：手机/iPad 原生端直接拍摄上传
- [x] 数学公式 OCR：云端 API（如百度 PaddleOCR）
- [x] AI 问答：App 内连接用户自配 API key 的大模型，一键收藏至 ai-chats/ 并入索引
- [x] CAS：本机安装，TinyTalk 式 Markdown 代码块就地执行，跨内核共享变量与数学对象
- [x] AI Agent：MCP 协议 + 经济实惠档模型（如 DeepSeek Flash）
- [x] iPad 导出 PPT：Typst 本地编译（嵌入 typst crate，polylux 出 slides）
- [x] 外部 AI 对话：不做导入，问答全部在库内完成
- [x] 跨内核对象交换格式：沿用 TinyTalk 方案（共享函数表 + SharedObject IR），代码可移植

## 10. 版本构建进度

- **iPhone 高亮色卡/选区工具条竞态修复 v0.9.15（2026-12-30）**：修复 iPhone 点「高亮」后色卡与工具条偶尔同时出现、导致点选颜色无响应的触摸竞态。原因：选区工具条按钮的 `touchend` 在 click 前重新调度 `selectionTimer`，`showMobileHighlightPalette()` 只移除了 DOM 未取消计时器，约 80ms 后 `showSelectionToolbar()` 再次把工具条建回来。`mobile-entry.ts` 新增 `cancelPendingSelectionToolbar()`；打开色卡时取消挂起的调度；`scheduleSelectionToolbar` 在色卡存在时直接返回；`showSelectionToolbar` 增加色卡守卫。验证：修复前 `mobile-hl-race` 复现 palette=1/toolbar=1，修复后 palette=1/toolbar=0；`md-sel-mobile` 全链路 PASS；`tsc --noEmit`、Reader bundle 重建、xcodebuild Simulator 与真机 Debug 均 BUILD SUCCEEDED；iPhone 模拟器与 iPhone、iPad 真机 v0.9.15 均已安装并启动。
- **高亮覆盖层连续性与可读性修复 v0.13.41（2026-12-30；iOS v0.9.14）**：`app/src/lib/highlightOverlay.ts` 的 `mergedRects` 改为把同一视觉行全部 client rect（KaTeX 的每个 inline box 都单独返回）按垂直重叠 ≥55% 合并，取 min left / max right / min top / max bottom，消除公式处高亮空洞；`index.css` 的 `.rf-hl-overlay` 改 `mix-blend-mode: multiply`（暗色 `screen` + 0.3 opacity）、seg opacity 1，`PaperReader.handleSelHighlight` 成功后清空原生 selection；`ios/ReaderSrc/mobile.css` 补齐 overlay 的 fixed/inset/pointer-events base，修复 iPhone 高亮覆盖层错位。验证：`tsc`、`npm run build`、`npm run test:math` 通过；`md-sel-highlight` / `md-sel-mobile` 通过，桌面整行连续、文字清晰、selection=0。`npm run tauri build` 成功（30.85 MiB），v0.13.41 桌面已安装；iOS Simulator 与真机 Debug xcodebuild BUILD SUCCEEDED，iPhone/iPad 模拟器与 iPhone 真机 v0.9.14 已安装（iPad 真机连接不可达）。
- **三端 Markdown 语义选区 + locator 高亮 v0.13.40（2026-12-30；iOS v0.9.13）**：新增 `app/src/lib/mdSelection.ts`（`MdSelection`/`HighlightLocator`/`FormulaLocator`、`buildMdTextIndex`、`readMdSelection`、`rangeFromLocator`）与 `highlightOverlay.ts`：索引把每个 `.katex` 作为一个 U+FFFC 原子，跳过 `.katex-mathml` 重复层；整公式取完整 annotation TeX，仅选中公式局部时用 MathML 选择子树 → `mathml-to-latex` 得最小完整 LaTeX 语义单元，正文不含 MathML/KaTeX 重复文本。高亮不再是段内 `<mark>`（会把公式拆碎），而由 fixed `.rf-hl-overlay` 按 locator 还原 range 并逐 client rect 画 `.rf-hl-overlay-seg`，pointer-events:none，滚动/缩放/ResizeObserver 重绘。`.rfhl.json` 新增可选 `locator`（version/start/end/textHash/formula{formula,start,end,tex,display}），旧无 locator 的 quote 高亮仍走文本匹配回退；Rust `noteindex` `add_highlight_color` 增 locator 参数并持久化，C ABI 增 `locator_json` 参数，Swift `CoreService`/`MarkdownReaderView` 透传。桌面 `PaperReader`/`EditorPane`/`SelectionToolbar`/`HighlightContextMenu` 与 iOS `mobile-entry.ts` 接入同一 `MdSelection`；`selectionContextFromDom`/`selectionContextFor` 改用语义提取，AI 提示词显式标「公式已按完整 LaTeX 语义单元提取」。验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 全过；桌面 Rust 434 passed / 17 ignored，iOS core 323 passed / 4 ignored；桌面 Playwright 验证局部公式选区→薄荷高亮→点当前色取消→换色→刷新恢复→问 AI 携带完整 LaTeX 且上下文无 MathML 重复；iPhone 宽度 bundle 同链路通过（无 pageerror）。`cargo test noteindex::tests` 6 passed（含 locator 持久化）。iOS 模拟器与真机 Debug BUILD SUCCEEDED；v0.13.40 桌面构建与 iOS 0.9.13 已安装信息见 README。
- **高亮底色可见性修复 v0.13.39（2026-12-30）**：`app/src/lib/fusion.ts` 与 `ios/ReaderSrc/mobile-entry.ts` 的 `applyHighlights` 不再把浅色色卡混成 40% 透明（白底几乎不可见），而是 `.style.background = r.color` 直接使用 8 色原色，并设置 `color: #1c1a17`；`app/src/index.css` 与 `ios/ReaderSrc/mobile.css` 的 `mark.rf-hl` 同步为深墨色。Playwright 桌面/移动回归新增 `getComputedStyle(mark).backgroundColor` 断言（柠檬黄 `rgb(255, 229, 138)`、天青 `rgb(196, 226, 255)`、薄荷 `rgb(189, 235, 207)`、珊瑚 `rgb(255, 200, 184)`），避免以后只验数据集属性而漏掉实际不可见。
- **三端选区高亮精修 v0.13.38（2026-12-30；iOS v0.9.12）**：`highlightColors.ts` 定义 8 种浅色（#ffe58a/#ffd8b5/#ffc8b8/#ffc9e3/#dacfff/#c4e2ff/#bdebcf/#e4dfd7）与旧色最近色兼容映射；桌面 `SelectionToolbar.tsx` 第一项改为 lucide `Highlighter`，展开 8 色色卡，选定颜色经 `PaperReader`/`EditorPane` 写入 `.rfhl.json` 的 `color` 并对 page/preview 容器完整重绘。新增 `HighlightContextMenu.tsx`：高亮 `mark.rf-hl` 上右键/contextmenu 弹横向 8 色色板，当前色 aria-pressed；再点当前色 `removeHighlight` 取消高亮，点其它色 `setHighlightColor` 即时换色；旧无 color 高亮默认 #ffe58a。iOS 的 `mobile-entry.ts` 使用同一 lucide highlighter 路径与 8 色 palette，点按 mark 打开当前色色板，current 再点取消、其它即时换色；Rust core `noteindex` 增 `add_highlight_color`/`set_highlight_color`（规范化并写 #RRGGBB 小写）、C ABI 两函数、Swift `CoreService` 与 `MarkdownReaderView` 同步。验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；桌面 `cargo test -- --test-threads=1` 434 passed / 17 ignored，iOS core 322 passed / 4 ignored；Playwright 桌面与 iPhone 宽度 bundle 流程全通过（8 色、lucide 图标、pressed、取消、换色、pageerror=[]）；`npm run tauri build` 成功（30.81 MiB，桌面 v0.13.38 已安装并启动），iPhone/iPad 模拟器与真机 Debug 构建成功并安装。
- **「问 AI」P2/P3 v0.13.36（2026-12-29；iOS 保持 v0.9.10）**：P2 桌面语音输入由随构建产出的 Swift Speech/AVAudioEngine helper 实现（`app/src-tauri/src/speech_helper.swift`、`speech.rs`，`build.rs` 编译并打包，`Info.plist` 补麦克风/语音识别权限说明），新增 Tauri 命令 `speech_start/stop/cancel/poll`；`ChatPanel` 的麦克风按钮/空输入区按住 350ms 开始、松开回填不自动发送，上滑或 Esc 取消，已有文字时仅麦克风长按触发。P3 将聊天最终正文统一经 `normalizeEscapedLatex` → `renderMdHtml`：KaTeX 行内/块级公式、12 个 CAS 内核语言静态高亮且不挂运行按钮；`math-regression.mjs` 增补 chatMath/chatCas/chatKernelLangs。文档 AI 批注源 `ai-notes.md` 已接入 Fusion：`runProjectFusion` 合并 `annotations.md` 与 `ai-notes.md` 的选区引用，AI 批注以紫色 `#7c6ff0` 写入主文稿的 `.rfhl.json` sidecar（无选区条目不高亮）；新增 `chatAiNotesFusion` 与 browser mock 合并验证。验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；`cargo test -- --test-threads=1` 434 passed / 17 ignored；Playwright 覆盖语音授权/录音/松手回填/上滑/Esc 与聊天渲染回归；`npm run tauri build` 成功（30.79 MiB），桌面 v0.13.36 已安装并启动。
- **「问 AI」P0/P1 v0.13.35（2026-12-29；iOS 保持 v0.9.10）**：`ChatPanel.tsx` 的选区/文档快捷动作改为动作 chip + 固定前缀，执行时注入 `【来源文件】`、选中内容与补充问题（输入空也可直接发送）；新增 `/` 命令菜单（七项）与 `@` 当前项目文件上下文气泡（最多 8 个）；回答后不再自动导出，改为「保存到笔记」+ 确认：通用问答保存至 `ai-chats/<标题+首问哈希>.md/` 对话 bundle，选区/文档动作通过 `chat_append_doc_note_work` 写入同目录 `ai-notes.md`（带来源路径、动作、选区、问答、证据引用），确认框显示完整路径与去重证据引用数；`app/src-tauri/src/agent.rs` 增 agent contexts 注入及两项落盘命令，`app/src/lib/bridge.ts` 同步。验证：`tsc --noEmit`、`npm run build`、`npm run test:math`、`cargo test -- --test-threads=1`（434 passed / 17 ignored）与 Playwright（动作 chip、slash/at 菜单、保存确认、无自动导出、pageerror=[]）通过。P2 语音未做。
- **TinyTalk 全部内核兼容 v0.13.34（2026-12-28；iOS 保持 v0.9.10）**：CAS 内核从 5 个扩到 12 个，新增 OpenSCAD（按顶层 `color()` 分组导出多个 STL，`three` 查看器共用包围盒并按颜色命名着色）、Lean 4（`--stdin`，elan 多工具链时绕开未配置默认 toolchain 的代理并选择已安装的 concrete lean）、Magma（临时脚本 -b 批处理并探测非 CAS 的 magma）、Singular（`-q` 标准输入）、GAP（`-q` 输入并清理提示符）、ManimGL / ManimCE（识别 Scene 类、补 import、渲染 MP4）；`src-tauri/src/kernel.rs` 补齐路由、可执行文件解析与执行器，`main.rs` 的 media 协议允许 STL，`CasBlock`/`StlViewer.tsx` 展示 STL；前端 `kernels.ts`、`casHighlight.ts`、内核设置页、`cas-regression` 同步到 12 个内核，设置页显示 12 条路径配置。验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；`cargo test -- --test-threads=1` 431 passed / 17 ignored；另以 `--ignored` 实测 Lean 4、Singular、GAP 的真执行并新增对应测试（OpenSCAD 多色导出与 STL media 协议使用 fake CLI/单元测试）；Playwright 验证内核设置页显示 12 项、无 pageerror。内核服务端仍为独立的一次性子进程，尚未实现共享函数表/SharedObject IR。
- **CAS 多内核就地执行 v0.13.28（2026-12-27；iOS 保持 v0.9.10）**：提交 328bf83/16e4b6e/619fee5/ca280c8。Markdown 预览/连续阅读中的 CAS 代码块可插入、运行、停止并显示纯文本输出；稳定块键 reconcile 保证改代码键不变、删块清理状态和子进程。P2 路由 Wolfram、Python/SymPy、GNU Octave、FriCAS、SageMath 五类内核，默认路径解析与 `kernelPaths` 按内核配置，代码块显示内核标签；各内核为独立的一次性子进程，尚未实现共享函数表/SharedObject IR。CAS 卡片含语法高亮、内核色标签、运行/停止、文本输出、块级临时 AI 对话与双击跳源码；结果跨编辑/阅读视图保留，切文件或关标签时清理。新增 `scripts/cas-regression.mjs`（含 fixtures）与 `scripts/bundle-naming-check.mjs` 并接入 `npm run test:math`；缩略图与 iOS 阅读器静态降级为普通代码块。
- **Bundle 内文件命名统一 v0.13.29（2026-12-28；6b9eb10）**：新布局展示/融合稿为 `<base>.md`，OCR/转换源稿为 `<base>-orig.md`；对旧 `-fusion.md` + `<slug>.md`（含 `paper.md`、旁车）做幂等迁移。树、画廊、阅读路径、引用与融合检测改用共享 helper，统一排除 `-orig` 并兼容旧名称；画廊/侧栏新建文件改为创建 `<name>.md/` bundle 目录并放入同名 `.md`。
- **CAS 输出持久化与图形捕获 v0.13.30（2026-12-28；44237dd）**：内核 cwd 设为 `<bundle>/cas/<内容哈希>/`，落盘 `output.txt`、`status.txt`、`artifacts.txt` 并在重启后恢复块状态；自动导出 Wolfram/Sage（Graphics/Animation）与 Octave 当前图形为 `plot-*.png` / `anim-*.gif`，路径回传后在 CAS 卡片内展示。
- **CAS 产物插入、代码产物与矩阵输出 v0.13.31（2026-12-28；23aea8f）**：CAS 卡片可把图片/动画产物引用插入 Markdown；扫描并折叠展示内核写出的代码/文本产物；Python/SymPy 用 matplotlib Agg 后端捕获 `plot-*.png`；矩阵字面量输出渲染为 KaTeX `pmatrix`；新 `<name>.md/` bundle 的 slug/显示名统一去 `.md` 后缀（桌面 TS/Rust、iOS citePaper/noteindex 同步）。
- **CAS 产物清理与 bundle 目录标准化 v0.13.32（2026-12-28；b02f79b/d8e59d7）**：新项目和打开项目时补写 `.gitignore` 以排除 `cas/` 快照；新增 `clean_cas_artifacts` 与 `normalize_bundle_dirs` 命令及菜单入口。后者把 `literature/`、`notes/` 下旧式目录整理为 `<name>.md/`、重写路径引用并生成 git 快照；Rust 的 ref_candidates、literature_metas、backlinks、ocr_quality、zotweb、normalize_library_names 兼容 `<name>.md/`；补 `#[ignore]` Python 绘图捕获测试。
- **任务记录清理与同步状态提示 v0.13.33（2026-12-28；9b1ed5e）**：任务胶囊增加「清除记录」，通过 `jobs_clear` 只移除终态任务，运行中的任务不受影响；状态栏「待处理」徽标可打开同步中心，「待处理」与「同步异常」各加 × 关闭按钮（`TaskCapsule`、`StatusBar`、`jobs.rs`、`bridge.ts`）。
- **验证（2026-12-28 回写文档时复核）**：`npm run test:math` 全部通过，含 CAS 解析/静态降级/稳定块键/卡片渲染、bundle 命名及既有数学与 Notion P0/P1 检查；没有重新运行 `cargo test` 或 Tauri 构建。
- **Notion P2 iOS 集中主题化 iOS v0.9.10（2026-12-27；桌面保持 v0.13.27）**：新增 `ios/ResearchFusion/RFTheme.swift`，集中定义亮/暗语义色（accent、canvas/surface、三档文字、三档边界、success/warning/error/link）、radius xs–xxxl、Space、6 档字体、`RFPrimaryButtonStyle` / `RFGhostButtonStyle`（44pt 最小触控高度、8px 圆角），并在 Xcode project 的 Sources 中显式加入。8 个 iOS View 的 system 背景、accent、语义色与标准圆角改用 `RFTheme`，`ResearchFusionApp` 的 global tint 改为 `RFTheme.accent`；`HomeView` 页面标题使用 `pageTitle`，新建/导入按钮分别使用主/次按钮样式。保留 iPhone 紧凑顶栏、iPad 图标顶栏与原有 44pt 触控目标。验证：`xcodebuild` iPhone 17 Pro 模拟器与 iPad 设备 Debug **BUILD SUCCEEDED**；iOS 0.9.10 已通过 `devicectl` 安装到 iPad（App 列表确认 0.9.10），真机前台启动因设备锁屏被系统拒绝；iPhone 17 Pro 模拟器浅/深色首页与文档、iPad Pro 13-inch (M5) 模拟器浅色首页与文档截图抽查通过，未见溢出或挤压。
- **原始 HTML 表格数学公式 v0.13.27（2026-12-27；iOS 保持 v0.9.9）**：修复 MinerU 原始 HTML `<table>`/表注里的 `$...$` 与漏写定界符的 TeX 命令不渲染。`app/src/lib/markdownRender.ts` 的 marked `html` renderer 给原始 `table/figure/figcaption/div` 容器加临时 `data-rf-raw-math`；parse 后在浏览器里仅对这些容器 text node 局部 KaTeX（跳过 `pre/code`、已渲染 `.katex*` 与递归渲染过的 `.md-fence`），完成后移除标记；无 `document` 的 Node 环境原样返回。新增导出 `renderRawHtmlMathText`，`scripts/math-regression.mjs` 增补 raw HTML math 回归。真实文献实测 KaTeX 1647→1685、含公式表格单元格 26/41→27/41、裸公式残留 0，唯一 `katex-error` 是原文件本来坏掉的 `\ $`；验证 `tsc --noEmit`、`npm run test:math`、`npm run build`、`cargo test -- --test-threads=1`（407 passed / 4 ignored）通过，桌面 v0.13.27 已构建并安装。
- **Notion P1 应用外壳 v0.13.26（2026-12-27；iOS 保持 v0.9.9）**：在 P0 令牌层上完成已批准的 P1 外壳整理，新增 `index.css` 末尾 P1 区块：侧栏/标签/面包屑与停靠坞、ReaderToolbar/StatusBar 图标按钮与选中态、问 AI 气泡/quick action、SettingsDialog（标题、标签页、内容区、footer）、SyncDialog（标题、表单卡片、footer）与 DirGallery（视图切换、卡片/标签）全部改用语义 token。SettingsDialog 使用 `rf-settings-*` 外壳并限制在视口内（720×640 上限），SyncDialog 标题/正文/footer 统一留白，DirGallery 的视图切换改为 `.is-active`、卡片角标改为 `.rf-gallery-card-label` 并移除最后三处 inline 颜色；同时删除旧的全局 `border-radius:0` 覆盖以恢复 P0 圆角。新增 `app/scripts/notion-p1-check.mjs`（12 项外壳/无裸 hex/响应式检查），已接入 `test:math` 与 `test:design`。验证：`tsc --noEmit`、`npm run build`、`npm run test:math`（含 P0 20 项 + P1 12 项）与 `cargo test -- --test-threads=1`（407 passed / 4 ignored）通过；Playwright 在浅/深色、1440/1000/760 宽度复核主界面、设置、同步与问 AI 浮窗无溢出且 pageerror=[]（760 宽 settings 712×640、sync 712×728、问 AI 488×520）；`npm run tauri build` 成功，桌面 v0.13.26 已构建并安装。
- **恢复编辑器主题驱动全局 accent v0.13.25（2026-12-27；iOS 保持 v0.9.9）**：按用户要求撤回 v0.13.24 的固定 Notion 强调色。`settings.ts` 的 `applyAppearance()` 重新把所选编辑器主题调色板的 `accent` 写入全局 `--accent-light`，并用 `mixWithWhite(accent, .22)` 生成 `--accent-dark`；`index.css` 的亮/暗 `--accent` 分别跟随这两个变量，`.btn-primary`、`.native-field:focus`、全局 `focus-visible` 均使用 `var(--accent)`。Notion 的 `--rf-color-primary*` 保留为默认回退 token；旧独立五套 accent（`data-scheme`）不恢复。`SettingsDialog` 文案恢复为「全局强调色由本页选中的 Typora 主题调色板决定，不再单独配置配色方案。」；`scripts/notion-p0-check.mjs` 更新 accent 契约检查。验证：`tsc --noEmit`、`notion-p0-check` 20 项、`npm run build`、`npm run test:math` 通过；Playwright 实际切换 Claude-Like → Sylvan → Sylvan 暖棕 → Inkwell Blue 并 reload，全球 accent 与 `.btn-primary` 背景均随主题，暗色提升色 `#7eb6ed`，pageerror=[]；`cargo test -- --test-threads=1` 407 passed / 4 ignored，`npm run tauri build` 成功，桌面 v0.13.25 已安装。
- **Notion P0 视觉基础 v0.13.24（2026-12-27；iOS 保持 v0.9.9）**：以 [NOTION_DESIGN.md](NOTION_DESIGN.md) 的产品基础规范重写 `app/src/index.css` 顶部 token——颜色角色（画布/表面/层级文本/三档边界/主色按下态与语义色）、radius 4/6/8/12/16/20/24/full、4px 间距、Inter + 中文系统字体、字号与四层阴影、动效变量；旧 `--accent/--bg-app/--ink/--hairline` 保留为语义别名，纸面/阅读器主题、PDF 原页变量保持局部覆盖。`body` 使用 `--rf-font-sans`，`.card`/浮层/工具条/状态栏/按钮/输入框/全局 focus-visible 改为 token 驱动；`settings.ts` 不再用编辑器主题写全局 `--accent-light/--accent-dark`，设置文案注明编辑器主题只影响编辑器与阅读区。新增 `app/scripts/notion-p0-check.mjs`（20 项静态 token/对比度/无裸 hex 检查），`npm run test:math` 自动运行。验证：`tsc --noEmit`、`npm run build`、`npm run test:math` 通过；Playwright 通过真实 `theme=dark` prefs 重拍/核对浅深两色 1440/1000/760、设置弹窗，浅色 accent `#5645d4`、暗色 `#9b8cf5`、暗色正文 `#f5f5f7`，pageerror=[]；`cargo test -- --test-threads=1` 407 passed / 0 failed / 4 ignored；`npm run tauri build` 成功（30.27 MiB）；桌面 v0.13.24 已安装到 `/Applications/ResearchFusion.app` 并启动。
- **桌面停靠坞拖动不误选文字 v0.13.23（2026-12-26；iOS 保持 v0.9.9）**：`app/src/index.css` 增加 `body.rf-dock-dragging, body.rf-dock-dragging * { user-select:none !important; -webkit-user-select:none !important; }`，压过 `.md-preview` / `.cm-content` / `.paper-scroll` / `.fusion-view` 等显式 `user-select:text`；`Sidebar.tsx` 在 `onDockPointerDown` 立刻给 body 加类（不等 5px 阈值），`onDockPointerUp` / `onDockPointerCancel` 去类，并用 window `pointerup` / `pointercancel` / `blur` 的兜底 release 清理 `dockDragRef`、`dockDragging` 和类——即使未及 setPointerCapture 就快速滑出停靠坞也不会锁死页面。验证：`/tmp/rf-memtest/dock-select-test.mjs` 覆盖基线可选→拖动全程无选区→松手恢复可选、快速移出兜底与拖动后点击「问 AI」，pageerror=[]；tsc、npm run build、test:math、cargo test（407 passed / 4 ignored）通过，v0.13.23 构建安装。
- **桌面问 AI 气泡可拖动 + 无痕四角 v0.13.22（2026-12-26；iOS 保持 v0.9.9）**：`ChatPanel` 标题栏的「问 AI」文本外层新增 `.notion-ai-popover-drag`（cursor:grab、self-stretch、flex:1），`startPopoverMove` 用 window pointermove 更新 `popoverRect.left/top` 并钳制在主区 bounds 内，松手清理 body 的 userSelect/cursor；`popoverMovedRef` 标记用户已手动定位，`measure()` 在 anchor/bounds 变化时对手动位置只做边界钳制（宽高取 `popoverSizeRef` 期望值，窗口恢复后回到原尺寸），未拖动时仍沿按钮跟随；每次 `open` 将 anchor/bounds/moved 重置并重新贴靠按钮，大小与内存草稿仍保留。去掉 `.notion-ai-popover-handle::after` 及其 hover、四角伪元素样式，仅留 24×24 透明命中区与 resize cursor。验证：新增 `/tmp/rf-memtest/askai-move-test.mjs`（拖动 +60/+20、极限钳制、重开贴靠、缩放到 1000×800 手动边界 728×520、恢复 1440×900 尺寸 740×520、pseudo `content:none`、无 pageerror）和原 `askai-popover-test.mjs` 均 PASS；tsc、npm run build、test:math、cargo test（407 passed / 4 ignored）通过，v0.13.22 构建安装。

- **桌面「问 AI」气泡浮窗 v0.13.21（2026-12-26；iOS 保持 v0.9.9）**：`ChatPanel` 不再占右侧第三列，`.notion-app` grid 恢复 `var(--sidebar-width) minmax(0,1fr)`；停靠坞问 AI 按钮加 `data-ask-ai-anchor`，App 以 `askAiOpen` 控制，`ChatPanel` 的 `open/onClose` 属性取代 `collapsed/onToggleCollapse`。气泡用 fixed shell 浮在 `.notion-editor-host` 上方（z=47、默认 740×520、距锚点 10px、带箭头，bounds 内钳制），四角手柄可拖拽（最小 360×280，对边固定）；右上角 X 关闭收回，重开保留内存草稿与上次大小。`useLayoutEffect` 打开时在 `requestAnimationFrame` 中轻量量锚点，只随锚点/主区尺寸变化重放（dock 缩放有 180ms left/top 过渡，避免窗口变窄后盖住按钮）。验证：Playwright 四角拖拽、关闭/重开、⌘J、rf-ask-ai、宽窄窗跟随与边界、pageerror=[]；tsc、npm run build、test:math、cargo test（407 passed / 4 ignored）；v0.13.21 已构建安装。

- **侧栏同步菜单与搜索入口调整 v0.13.20（2026-12-26，桌面；iOS 保持 v0.9.9）**：项目标题同步按钮固定为「同步全部项目」，点击弹出三模式菜单（双向合并 / 以本地为准 / 以远端为准，标题注明对全部项目同步）；选择后 SyncDialog 自动开始 merge 或自动进入对应的全部项目只读预览，仍需确认后才执行方向写入；原命令面板/状态栏的完整同步入口保留。设置齿轮与 folder-plus 中心线同为 cx=227（右 padding 12→7）；侧栏搜索行删除，EditorPane 标签条右上角原保存状态占用位改为放大镜（打开命令面板）；未保存仍显示标签圆点、缺失仍显示 ⚠。验证：Playwright 实测对齐、搜索按钮、脏圆点、三种自动流程，无 pageerror；tsc、npm run build、test:math、cargo test（407 passed / 4 ignored）；v0.13.20 已构建安装。

- **悬浮工具条上移 v0.13.19（2026-12-26，桌面；iOS 保持 v0.9.9）**：`.notion-tools-dock` 挂载区域改为 `inset:0 0 28px 0`，让出 28px 状态栏高度；底部磁吸时 `dockBox.h` 为 872，药丸 y 821–859、状态栏 y 872–900（间隙 13px），不再与底栏重叠；拖动/其它三边磁吸随可用区域收紧。验证：Playwright 前后坐标对比、tsc、npm run build、test:math、cargo test（407 passed / 4 ignored）；v0.13.19 已构建安装。

- **设置按钮移入侧栏右上角 v0.13.18（2026-12-26，桌面；iOS 保持 v0.9.9）**：`StatusBar.tsx` 移除右下角设置齿轮；`Sidebar.tsx` 的 `.notion-sidebar-top` 右上角新增 `.notion-sidebar-settings` 图标按钮，`onOpenSettings` 由 App 传给 Sidebar，`⌘,` 不变；`.notion-sidebar-top` 改为 `justify-content:space-between`。Playwright 实测 settings x208/y5/28×28、badge x12/y5/28×28、toggle x256/y5/28×28、状态栏无设置按钮，点击后设置对话框打开，无 pageerror；tsc、npm run build、test:math、cargo test（407 passed / 4 ignored）；v0.13.18 已构建安装。

- **桌面 sidebar RF 徽标 v0.13.17（2026-12-26，桌面；iOS 保持 v0.9.9）**：`Sidebar.tsx` 的 `.notion-sidebar-top` 新增 28×28 紫渐变 RF 圆形徽标（`role="img" aria-label="ResearchFusion"`），与右侧 28×28 侧栏折叠按钮同高、同心（centerY 19）；搜索按钮仍在 `.notion-sidebar-scroll` 内，因顶部行高改 39px 自动落到徽标下一行。Playwright 实测 badge x12/y5、toggle x256/y5、搜索框 y39；tsc、npm run build（2.38s）、test:math、cargo test（407 passed / 4 ignored）；v0.13.17 已构建安装。

- **纸面主题图标化 v0.13.16（2026-12-26，桌面；iOS 保持 v0.9.9）**：`ReaderToolbar.tsx` 的纸/护/夜按钮从单字改为 Tabler `sun`/`eye`/`moon` 图标，`aria-label` 保留纸白/护眼/夜间，`aria-pressed` 与 `.is-on` 状态保留；A−/A＋ 与缩放数字不变。验证：tsc、Playwright 三按钮图标/aria-label/点击切换、npm run build、test:math、cargo test；v0.13.16 已构建安装。

- **桌面与 iPad 顶栏图标化 v0.13.15 / iOS v0.9.9（2026-12-26）**：`ReaderToolbar.tsx` 把目录、笔记、研究、体检、并排、重建分页、补全信息、编辑/阅读、页面/连续、缩放与页码跳转改为 Tabler 图标 + `aria-label`，百分比/A−A＋/纸护夜仍是文字；`DocumentView.compactSegmented` 在 symbols 齐备时 iPad regular 也用图标，`compactCapsuleButton` 有 symbol 即用图标，页码跳转统一箭头。验证：tsc、npm run build（2.57s）、`test:math`、cargo test（407 passed / 4 ignored）；Playwright 页面模式 20 个按钮图标/aria-label 正常、1440 单行/1000 可容纳、无 pageerror；xcodebuild Simulator 与 iPad Debug 设备构建成功；iPad Pro 13-inch (M5) 模拟器直达 `lsv2024-fusion.md` 截图确认；0.9.9 已安装到 iPad（设备锁定，未做真机前台复测）和 iPhone（启动到项目首页）；tauri build 成功（30.21 MiB）并替换 `/Applications/ResearchFusion.app` 为 0.13.15。

- **iPhone 目录计数与紧凑顶栏 v0.13.14 / iOS v0.9.8（2026-12-26）**：`ProjectDetailView.listRowLabel` 统一显示目录项数（`originalNode(...).children?.count`，bundle 收起时回查完整树）；`DocumentView` 依 `horizontalSizeClass == .compact` 把「目录/笔记/研究/体检」和编辑阅读、页面连续、缩放、页码跳转换成带 accessibilityLabel 的 SF Symbol 图标胶囊，缩放按钮 26pt；长面包屑 `Nonlocal Hamiltonian › … › lsv2024-fusion.md` 只保留首尾与省略号菜单，文件名 `.truncationMode(.middle)`，OCR 保留。iPhone 17 Pro 模拟器（`ios/build/dd-iphone-compact-check`）截图确认计数与紧凑顶栏；之前无 GUI Simulator，借助 `RF_DEBUG_PROJECT` / `RF_DEBUG_FILE`（DEBUG）直达项目/文档页。`xcodebuild` Simulator 与签名设备 Debug 构建 **BUILD SUCCEEDED**，v0.9.8 已安装到 iPhone（设备锁定，未完成真机前台复测）。

- **隐藏 L2 目录 `.research/` 与自动迁移 v0.13.13 / iOS v0.9.7（2026-12-26）**：新增 `app/src-tauri/src/research_dir.rs::migrate_legacy_research`（桌面 Tauri `research_dir_migrate`、iOS 共享 FFI `rf_migrate_research_dir_json`）。项目打开时自动迁移，`_research/` 独有文件补进 `.research/`，仅旧目录时直接重命名；同名不同内容旧文件写 `.research/.legacy-conflicts/`，不覆盖新目录。桌面 `proposals.rs`、`ReadingPathPanel.tsx`、`TopicMatrixPanel.tsx`、`SettingsDialog.tsx` 与 iOS `CoreService`、`LibraryStore`、`DocumentView` 的读写/过滤/提示全部改到 `.research/`（旧阅读路径读取回退）；`.research` 仍随 git / WebDAV 同步，iPad `.skipsHiddenFiles` 自动隐藏。iOS core 补 `research_dir`/`ocr_quality` 模块接线、search/davsync/engine 的 work 签名及 `lopdf` 依赖。验证：桌面 cargo test 407 passed / 4 ignored；tsc、npm run build（2.55s）、test:math 全过；iOS core cargo test 316 passed / 4 ignored；XCFramework 设备+模拟器重建成功；xcodebuild Debug 设备构建 **BUILD SUCCEEDED**；桌面 tauri build 成功（30.20 MiB）并安装到 /Applications。

- **OCR 完成后自动同步融合稿 v0.13.12（2026-12-26）**：`App.tsx` 的 `onPdfConverted` effect 新增 `fusionSync` Promise 队列与 `syncConvertedFusion(root)`（调用 `migrateLiteratureFusion(root)`，有改动则 `bumpTree()`）。转换成功立即同步一次；`blocksLabelBackfill` 的 then/catch、`envRefine` 完成后、`pdfRefReconcile` 完成后（LLM 审核关闭与开启两个分支）均再入队一次，使后续定型写盘也会刷新 `literature/<slug>/<slug>-fusion.md` 的 `## 全文`。验证：临时加入 browser demo `literature/autofuse` 项，Playwright 经 `emitPdfConverted` 触发后确认 fusion 占位被 FIRST OCR BODY 替换；改写 `<slug>.md` 再触发得到 UPDATED 且旧文消失，pageerror=[]；临时 demo 改动已还原。`tsc --noEmit`、`npm run build`（2.11s）、`test:math` 全过；`cargo test -- --test-threads=1` 405 passed / 0 failed / 4 ignored；`npm run tauri build` 成功（30.19 MiB），`/Applications/ResearchFusion.app` 已替换为 v0.13.12。
- **PDF 顶栏与阅读模式页码修复 v0.13.11（2026-12-26）**：`EditorPane.tsx` 的 PdfViewer 百分比按钮固定显示 `100%`（实际大小），去掉 fitW 时与相邻「适应宽度」重复的文案；`ReaderToolbar.tsx` 顶部页码框 onChange 只过滤并保存输入，不再每输一位就调用 `onGotoPage` 然后被 `paperChrome.setPageInput("")` 清空，Enter / 跳转才执行；`EditorPane.tsx` 为分页阅读新增 `readPage`，按 `.paper-page[data-page-no]` 的页顶越过滚动区上缘（容差 min(96,20%视口)）判定当前页，滚到底特判末页，监听 `.paper-scroll` 的 scroll（rAF）与 window resize；底部 ◀/▶ 改用 `bottomPageInfo`，readMode 下调用 `gotoPaperPage(n∓1)`、首尾禁用。验证：`tsc --noEmit`、`npm run build`（2.12s）、`test:math` 全过；`cargo test -- --test-threads=1` 405 passed / 4 ignored；Playwright 12 页文档验证顶部多位输入与跳页、底部翻页、`12/12` 下一页禁用、上一页/下一页同步；临时 demo PDF 验证只剩 1 个「适应宽度」、100% 与适应宽度切换生效、无 pageerror；桌面 `npm run tauri build` 成功（30.19 MiB），已替换 `/Applications/ResearchFusion.app` 为 v0.13.11 并重启。
- **iPad 顶部圆形按钮等大且水平对齐 v0.9.6（2026-12-25）**：实测系统工具栏给 `PadSidebarToolbar` 的侧栏开关最小 44×44；最终把 `BrandMark` 的 RF 图标和 `padLibrarySidebar` 的「更多」菜单按钮统一到 44×44，侧栏开关内容框恢复 30×30 并仍由系统渲染为 44×44。另去掉 `padLibrarySidebar` 自绘顶栏顶部 12pt padding（此前会把两个圆撑得比导航栏按钮低 12pt），截图实测三者外框均为 88×88 像素、圆心 y 都为 107.5px。设备构建通过并已安装到 iPad。
- **画廊工具条同高 / 阅读模式查找 / iPad 左栏系统按钮 v0.13.10 / iOS v0.9.5（2026-12-25）**：桌面 `DirGallery.tsx` 顶栏统一 `dir-gallery-tool`（28px）与 `dir-gallery-viewswitch`（外层 28px，内层 22px）；`EditorPane.tsx` 的 `mdFindBar` 在 preview / `notionOn` 连续阅读 / `readMode` 分页阅读三种视图通用，Cmd+F、Cmd+G、Esc、计数有效，切换视图清空高亮；`runFind` 改为按每个文本节点用 DocumentFragment 包裹命中 span（修复重写前同一节点多命中计数虚高、`.md-find-cur` 不切换和 Cmd+G 不动的老 bug），`gotoFindHit` 加 `setFindTick` 让计数刷新；iPad `HomeView.padFileTreeSidebar` 加 `.toolbar(removing: .sidebarToggle)`。验证：连续/分页阅读与 preview 的 Playwright 查找脚本通过；`tsc --noEmit`、`npm run build`（2.07s）、`test:math` 全过；`cargo test -- --test-threads=1` 405 passed / 4 ignored；桌面 `npm run tauri build` 成功（30.19 MiB）；iPad `xcodebuild` 设备构建 BUILD SUCCEEDED，v0.9.5 已安装。
- **Markdown 基本编辑命令 v0.13.9（2026-12-25）**：`EditorPane.tsx` 页面菜单新增「编辑」组（查找/替换、撤销、重做、剪切、复制、粘贴、全选 + 快捷键），并给页面菜单与 ReaderToolbar「更多」补 `onMouseDown preventDefault`、阻止 pointerdown 冒泡，操作时保留选区。源码模式用 CodeMirror `openSearchPanel` / `undo` / `redo` 与 CM selection；渲染编辑统一走 CM history，`syncPreviewToDoc` 加「文档未变即返回」，`historyStep` undo 后直接同步 DOM + 重 hydrate，修复预览 undo 不刷新与全量 sync 清 redo 栈。实测 Playwright：渲染编辑 17 项、源码编辑 13 项全过；`tsc`、`npm run build`（2.15s）、`test:math` 全过；`cargo test -- --test-threads=1` 405 passed / 4 ignored；桌面 app v0.13.9 构建安装完成。
- **阅读选区工具条图标化 v0.13.8 / iOS v0.9.4（2026-12-25）**：桌面 `SelectionToolbar.tsx` 的划线高亮 / 加笔记 / 问 AI / 复制引用 / 看原页改为 Tabler 线性图标（保留 `title` 与 `aria-label`，复制成功切为对勾），工具条由 290×42 收窄为 160×38；iPad `mobile-entry.ts` 的 11 个选区操作与关闭按钮改为内联 SVG 图标（与桌面同风格，按钮 36×36，可换行）。验证：桌面 `tsc`、`npm run build`、`test:math`、cargo test（405 passed / 4 ignored）全过；Playwright 桌面 5 个图标按钮与 iPad 12 个图标按钮均无 pageerror。桌面 `npm run tauri build`（30.19 MiB）并重启为 v0.13.8；iPad `xcodebuild` 设备构建成功并已安装 0.9.4。
- **翻牌原页高度修复 v0.13.7（2026-12-25）**：`.paper-scroll` 带 `style={{ zoom: pageZoom }}`；`OriginalPageView` 测宽改用 `sc.clientWidth`（减 padding）而非 `getBoundingClientRect().width`，避免页面缩放非 100% 时 PDF stage 被 zoom 二次缩小、翻到原页后显得过矮。验证：Playwright 83% 时 stage 由 460px 恢复为 552.5px（`opv-scroll` 552.7px），100% / 120% / 144% 下亦对齐（664px、798px、957.6px）；tsc、`npm run build`（2.17s）、`test:math` 全过，`cargo test -- --test-threads=1` 405 passed / 4 ignored，`npm run tauri build`（1m55s，30.19 MiB）成功并已替换启动 `/Applications/ResearchFusion.app` v0.13.7（PID 85815）。
- **原页查看并入翻牌卡片 v0.13.6（2026-12-25）**：删除 `ReaderToolbar` 的「原页」按钮、`paperChrome.originalPage` 和 `EditorPane.openPaperOriginal`；新增 `app/src/components/OriginalPageView.tsx` 作为唯一原页查看器（高 DPI pdf.js 渲染、50–300% 缩放、拖动平移、坐标框匹配居中、缺坐标降级提示、卡片放大锁高视口），翻面卡片与 `OriginalPageLightbox` 全屏壳复用；`PaperReader` 的选区「看原页」改为翻面并 carry `originalFocus`。`OriginalPageLightbox` 不再自行读取 PDF，旧 `.op-lb-*` 失效样式已清理。验证：tsc、`npm run build`（2.31s）、`test:math` 通过；Playwright 1440×900 无原页工具栏按钮、翻面、132% 缩放锁高 858px、stage 877px / scroll 664px、全屏 / Esc、选区看原页均通过且无 pageerror；`cargo test -- --test-threads=1` 405 passed / 4 ignored；`npm run tauri build` 成功 30.19 MiB，已替换并启动 `/Applications/ResearchFusion.app` v0.13.6（PID 83144）。

- **桌面统一阅读工具栏 v0.13.5（2026-12-25）**：把桌面阅读模式顶部分属 `PaperReader .paper-toolbar` 与 `notion-pathbar .notion-view-controls` 的控件合并为 `EditorPane` 内的 `ReaderToolbar`；新增 `lib/paperChrome.ts` 的 `usePaperChrome`，提升主题/字号/页面缩放/大纲/页码/折叠/并排/笔记抽屉/原页灯箱等状态，让编辑、连续、页面三种模式共用。工具栏顺序对齐 iPad 阅读顶栏：目录、笔记、研究（阅读路径/对照矩阵/研究看板菜单）、体检、原页、并排、重建分页、补全信息 → 编辑/阅读 → 页面/连续 → 缩放/全折 → 字号 → 纸/护/夜 → 页码/更多/OCR；`.notion-editor-pane` 用 `container-type:inline-size` 与 `@container` 在窄宽压缩间距、flex-wrap 自动两行（不横向滚动）；恢复前一版迁移遗漏的「重建分页」「补全信息」。`rf-open-research` 由 StatusBar 接三面板；「体检」改用应用内 dialog 填焦点，`rf-proof-audit` 由 App 展开聊天面板、ChatPanel 运行 `proofAudit`（去掉 window.prompt）。验证：tsc、vite build（2.67s）、test:math 全过；cargo test 405 passed / 4 ignored；Playwright 1440 宽单行 38px、1000/760 宽两行 63px 且无横向溢出/pageerror；`npm run tauri build` 成功 30.19 MiB，已替换 `/Applications/ResearchFusion.app` 为 0.13.5 并已重启加载新界面。

- **目录画廊新建笔记修复 v0.13.4（2026-12-25）**：Tauri 的 WKWebView 中 `window.prompt` 不可用，`DirGallery` 的「+ 模板笔记」「新建文件」改为应用内 dialog 表单（自动聚焦/Enter 创建/Esc 或遮罩取消/错误就地显示），保留模板骨架、metadata 补齐和打开新标签；并去掉重复 `.md`。`tsc`、`vite build`、`test:math` 通过，浏览器演示实测「新建文件」→输入→创建→新标签打开；桌面 app 已重构建 v0.13.4。

- **iPad 选区工具条整合系统能力 v0.9.3（2026-12-25）**：`ReaderWebView` 重写 `canPerformAction` 屏蔽 iOS 原生编辑菜单；自定义选区工具条在原有 5 项外新增拷贝 / 查询 / 翻译 / 搜索 / 分享 / 朗读 —— 系统词典 `UIReferenceLibraryViewController`、系统 Translation 框架（iPadOS 18+，按选中文字是否含汉字选择目标语言）、Safari 搜索、`UIActivityViewController`、`AVSpeechSynthesizer`。`node ios/ReaderSrc/build.mjs`、app `tsc --noEmit`、iOS 模拟器与 iPad 设备构建通过；已安装到 iPad，因设备随后锁定/不可连接未完成真机点击验证。

- **PaperRead 借鉴收尾：原页 layout、统一任务、混合检索 v0.13.3（2026-12-25，构建完成，待提交）**：1) 2.3 坐标落盘：`ocr_quality::write_layout_sidecar` 写 `<pdf目录>/layout.json`（归一化 / 0..1000 缩放、跳过无 bbox、原子写），`pdf_convert_work` 转换后立即写，`audit` 重写 provider 块时补写；`originalPage.ts` 读优先 `layout.json`，回退 `.rfocr.provider.jsonl`。2) 1.4 离线混合检索：`search.rs` 的 128 维字符 bigram 哈希向量 + 余弦，和 FTS5 词法结果 RRF(k=60) 融合；术语扩展 / LIKE 回退保留；属轻量近似，非神经网络 embedding（已注明）。3) 1.5 TaskRegistry 扩展：`pdf_convert`、`paddle_ocr`、`paddle_ocr_doc`（kind `ocr-convert` / `ocr`）、`dav_sync`、`dav_sync_apply`（kind `sync`）、`index_rebuild`（kind `index`）均走 begin/update/complete/fail。验证：`cargo test -- --test-threads=1` 402 passed / 4 ignored；`tsc`、vite build、`npm run test:math` 全过。2.5 按用户 2026-12-24 决定暂时忽略。iOS 仍 v0.9.2，未改。

- **PaperRead 借鉴 Phase 2：M2 桌面阅读 / 研究增强 v0.13.2 / iOS v0.9.2（构建完成 2026-12-24，待提交）**：1) 原页灯箱：`OriginalPageLightbox.tsx` + `originalPage.ts`；读同目录 `layout.json` 或 `.rfocr.provider.jsonl`（归一化 bbox），pdf.js 高 DPI 渲染，缩放/平移/Esc，选区引文对应页自动滚动框选；PaperReader「原页」及 SelectionToolbar「看原页」已接。2) AI/读者视觉分离：`chat-md-ai` 与 `notion-chat-message-reader`（token 化的色条、AI 标签、链接色）。3) 标签休眠（**2.5 实测未达标**）：>5 个标签时非活跃且 clean 的在后台显示 `z`，保留并恢复约 5 字段轻量快照（notionOn/readMode/previewOn/compareOn/scrollTop），最多 5 个热标签。headless Chromium 8 标签：sleeping 3 时 JS 堆 37,196,875 B / peak 39,108,819 B；禁用休眠对照 37,207,344 B / 38,992,576 B，−0.03%（peak +0.3%），未达 ≥40%。基线下 EditorPane 本来只有一个 active doc，非活跃标签无 KaTeX/PDF DOM；可卸载的只有标签元数据与快照。2026-12-24 复核 git HEAD（v0.13.1）同样只渲染当前 active doc：`tabs.map` 只输出标签按钮，正文由单一 `doc` 状态驱动——并非 2.5 改动引入的基线退化。4) 3.2 对照矩阵：`topicMatrix.ts` / `TopicMatrixPanel.tsx`；受管标记 `rf:topic-matrix:start/end` 固定 7 列，块外逐字节保留，我的判断列 AI 不可覆盖，记号冲突展示两侧定义，链接跳原文；新增 20 项 `scripts/topic-matrix-check.mjs` 并接 `test:math`。5) 3.3 阅读路径：`readingPath.ts` / `ReadingPathPanel.tsx`；literature 节点 + H1 标题、`@slug` 候选边（prerequisite/extends/contradicts/compares）、拖拽排序、SVG 连线、保存 `.research/reading-path.json`；自动仅候选，用户操作保留。6) 3.4 状态机：`noteLifecycle.ts` / `ResearchBoardPanel.tsx`；frontmatter status 四枚举、受管 `rf:lifecycle-log` 历史、详情显示依据/最小可行检验/预期结果/结果/削弱结果；拖拽或下拉由用户直接写入，新建假设走提案；13 项 `scripts/note-lifecycle-check.mjs` 并接 `test:math`。7) iPad v0.9.2：阅读工具栏「研究」→`ResearchHubView` 三分页：对照矩阵（读取受管块、链接 `rf-open-source`／`M2PendingJump` 跳原文）、阅读路径（排序/候选前置边采纳/删链/连线图，保存 `.research/reading-path.json`）、研究看板（四列拖拽流转写 status + `rf:lifecycle-log`，完整原文/打开）；选区「看原页」经 `rfReaderAction("originalPage")` 通知 Swift，`M2OriginalPageLightbox` 用 PDFKit 渲染并按 `layout.json`/`.rfocr.provider.jsonl` 归一化 bbox 匹配原文橙框；`AgentChatView` 加 AI 标签/左侧色条视觉分离。验证（2026-12-24）：桌面 tsc、vite build（2.60s）、test:math 全过，cargo test 400 passed / 4 ignored；iOS core 293 passed / 2 ignored；`node ios/ReaderSrc/build.mjs` 通过；xcodebuild 模拟器（`ios/build/dd-phase2-ipad`，arm64+x86_64，0.9.2）BUILD SUCCEEDED；Debug device 包（`ios/build/dd-phase2-ipad-device`）BUILD SUCCEEDED，并已 `devicectl` 安装到 iPad；2026-12-24 23:32 iPad 解锁后用 `devicectl process launch` 成功拉起到前台并截图确认打开 `lsv2024-fusion.md`（`devicectl device info apps` 确认真机已装 0.9.2）；启动冒烟通过，但未做新视图点击交互。补做 iPad Pro 13-inch (M5) 模拟器启动：灌入 `Nonlocal Hamiltonian` fixture 及其项目列表后应用正常启动、进程存活、2 分钟内无 crash 日志；**但未点进各新视图做交互走查**，不能替代真机冒烟。**验收口径（2026-12-24 用户决定）：2.5 暂时忽略，不再阻塞本轮验收；iPad 解锁后已完成 v0.9.2 真机前台启动冒烟并确认版本，未做新视图点击交互；Phase 1 真实论文审计例已用设置默认 LLM 实跑（见下）。**

- **PaperRead 借鉴 Phase 1：M1 阅读闭环 v0.13.1 / iOS v0.9.1（已完成 2026-12-24，待提交）**：1) 段落操作条：`SelectionToolbar.tsx` 接到 `PaperReader.tsx` 阅读视图和 `EditorPane.tsx` 文本模式，选区上方浮出「划线 / 加笔记 / 问 AI / 复制引用 / 看原页」，`addHighlight` + 原生 selection/CodeMirror selection 上下文 + `paragraph_note_add`（引用块 + EvidenceRef + 评注追加到当前或最近阅读笔记）落地。2) `NoteDrawer.tsx` 右侧「待处理」抽屉：待回答 / 待审提案 / 锚点漂移 / 全部（待回答来源于 note front matter + 是否有「## 回答」段）；点击笔记锚点滚到视口中心、延迟 200ms 后双闪；AI 提案条目打开提案箱。3) `templates.rs`（六类骨架与 prompt 纪律，hypothesis 默认 proposed）接入 `agent.rs system_prompt_suffix()`、新笔记模板选择与 `finalize_with_sources` 来源列表；4) `audit.rs` Proof Audit v1（六维 / 按章节分桶 / `[S#]` / 焦点章节）→ `proof_audit` 任务 → 取证提案箱，ChatPanel 「证明体检」；ChatPanel 的 `[S#]` 引文可点击，经 `rf-open-source` 跳到编辑器 `L<n>` / `audit:N` 行；5) `terms.rs` 双语术语扩展 + `search.rs` 逐词 FTS/LIKE + `agent.rs gather_context`（当前段落 ±2 块、检索 ≤12、读者笔记，来源附带可回跳行号）；`TaskCapsule` 状态栏任务胶囊 + `notes_autolink` / `proof_audit` 接 `jobs.rs`；6) iPad v0.9.1：WKWebView 选区工具条、`NoteDrawerView`（Swift 侧调用共享 Rust `note_drawer` / `note_cards` / `note_meta`）、高亮与段落笔记 FFI、阅读工具栏「笔记」与「体检」入口、`audit` 模块与 `rf_proof_audit_json` 进入 iOS core；7) AI 起草：`note_draft` 任务（模板骨架 + gather_context + `[S#]` 行号引文）只生成 AI 提案。验证：桌面 cargo test 400 passed / 4 ignored、tsc / build / test:math 通过；iOS core 293 passed / 2 ignored、xcodebuild BUILD SUCCEEDED。2026-12-24 补：按用户要求用应用设置默认 LLM（`deepseek-v4-flash`，上游响应 `deepseek-flash`）对 `lsv2024-fusion.md` 真实运行 `proof_audit_work`，产出 **pending** 提案 `1798126667274-634a-0` → `notes/lsv2024-proof-audit.md`（diff 132,065 bytes，6 维 + 特别焦点，473 个 `audit:N` 来源全部被引用，0 断链）；接受前不写 `notes/`。未指定审计模型时回退同一设置默认 LLM；iPad 真机已启动冒烟通过（见 Phase 2 条），交互点击仍留人工走查。

- **PaperRead 借鉴 Phase 0 地基 v0.13.0（已完成 2026-12-24，待提交）**：按《ResearchFusion-PaperRead借鉴整改实施方案》v0.2 完成 Phase 0 三件套。1) `refanchor.rs` 新增统一 `EvidenceRef`（v/source_rel/block_id/kind/quote/prefix/suffix/text_hash/page/bbox），`evidence_at_line` 由当前原文行生成证据，`resolve_evidence` 先 block_id 精确命中、失效按 quote 跨行模糊重定位 + prefix/suffix 决胜，歧义/删除返回 Drifted 不猜；`NoteCard` 增 `evidence`，`note_cards` 对 frontmatter refs 与 rf-note 自动气泡都补齐（旧 coord-only 数据读取即迁移）；TS `bridge.ts` 增 EvidenceRef 类型；`refanchor` 单测 4 项通过。2) `proposals.rs` AI 提案箱：`.research/proposals/<id>.json` (pending/accepted/rejected/conflict, base_hash, diff, sources, latest_diff)，目录锁 `.researchfusion/.proposal-review.lock`、接受时 sha256 对比 base_hash→冲突标 conflict 不覆盖 / 一致先备份 .researchfusion/trash 再二次复核→tmp+rename 原子替换；`notes_autolink` 默认提案模式（prefs.autolinkAsProposal 默认 true、设置可关），新增 Tauri 命令 proposal_list/decide/create 与 bridge 包装；proposals 单测 5 + proposal-mode 集成测试 1 通过。新增状态栏「AI 提案」入口（待审数量）+ `app/src/components/ProposalCenter.tsx`（列表筛选、diff、接受/拒绝、conflict/latest_diff 提示、刷新）。3) `jobs.rs` TaskRegistry：`.researchfusion/jobs.json` 快照，状态 running/done/failed/cancelled，key=kind+scope+key 去重、失败 60s 冷却、重启遗留 running 标 failed，notes_autolink 命令已接入，新增 job_list/job_cancel 与 bridge 类型/包装；jobs 单测 4 通过。顺手把 zotweb 两个过期测试改到 `<slug>-fusion.md` 主稿命名。验证：`cargo test -- --test-threads=1` 387 passed / 0 failed / 4 ignored；tsc pass。

- **停靠坞图标调整 v0.12.47（已完成 2026-12-23）**：桌面端停靠坞「git 快照历史」按钮改内联 Lucide `git-branch` SVG 路径；「从 Zotero 导入文献」改 Lucide `at-sign`；「导入手写笔记」改 Lucide `sticky-note-plus`（lucide-static 最新版的 path 数据，24×24、stroke 2、圆角线帽）；按用户要求删除「在项目根目录新建文件」按钮，并移除不再使用的 `onRevealSidebar` prop 及 App 中对应传递。其余按钮与图标不变。

- **原子 bundle 去掉文件树悬浮展开箭头 v0.12.46（已完成 2026-12-23）**：`Sidebar.tsx` 的 TreeRows 用 `isItemNode` 判断原子 bundle（如 literature/<slug>、notes/<日期-标题>）后不再渲染 `.rf-tree-chevron`（悬停也不再出现 `>`），容器目录（literature/notes 等）的箭头保留。原子 bundle 的内部文件仅在右键「显示包内容」后出现（toggleBundleOpen 同步 tree open 状态），右键「导出…」各格式与「查看 Bundle 内容」/画廊卡片 facets 翻面不变。title 提示与无默认稿提示改为引导右键「显示包内容」。验证：tsc + Vite build 通过；WKWebView demo 中 literature 容器有 chevron、lsv2024 bundle 无 chevron、无默认稿；右键菜单出现「打开文稿/导出…/显示包内容」，点击后内层 lsv2024-fusion.md 行出现且 bundle 行仍无 chevron。

- **iPad 融合稿右侧 note 气泡与连线 v0.8.27（已完成 2026-12-23）**：`ios/ReaderSrc/mobile-entry.ts` 新增 `parseFusionBubbles`（与 Rust `parse_fusion_bubbles` 同规则）、`annotateRefAnchors`（与桌面同一套 `data-ref-anchor`：节号→sec、定理类块→thm、公式编号→eq）、`findNoteAnchor`（page:N 走 `.paper-page[data-page-no]` / 新增连续模式零高 `data-page-anchor`）、`setupMobileNoteRail`。按锚点分组生成 `.mobile-note-rail` + `.mobile-note-group`，同组最多 3 张卡片并显示「还有 n 处引用」，找不到精确锚点时按 thm/eq/sec/page 同编号回退并标注「位置已变动」；SVG `.mobile-note-links` 曲线从锚点右缘连到卡片左缘，ResizeObserver+resize 在滚动/缩放后重排；宽度 ≥760px 加 `#paper-host.has-note-rail`（1180 = 左右 10 + 正文 884 + 间距 28 + 轨道 248 + 右 10，整体居中），连续/分页均已验证 3 个气泡、3 条连线、30 个锚点。涉及 `mobile-entry.ts` / `mobile.css` 及生成的 `Resources/Reader/reader.bundle.js` / `mobile.css`。

- **iPhone / iPad 文件树 v0.8.26（已完成 2026-12-23）**：iPad 宽屏选中项目后左侧侧栏切为文件树（「‹ 全部项目」返回项目库）；iPhone 项目/子目录页工具栏新增「目录」sheet。新建 `FileTreeView.swift`（`FileTreeView` / `FileTreeSheetView` / `FileTreeExpansionStore` / `FileTreeDirectoryRoute`），复用 `ProjectRepository.scan`。交互与桌面 v0.12.44 对齐：44pt 箭头只展开/收起（展开动画 + 触觉 + 无障碍标签），目录/文件行名点击打开——普通目录 push `SubdirGalleryView`，普通文件打开编辑/阅读，原子条目打开默认 Markdown；bundle 不展开内部（长按菜单「显示包内容」），空目录无箭头。展开状态按项目 UUID 存 `rf.tree.expanded.v1`，`currentRel` 的祖先自动展开；切换 `padSelection` 时 `padTreeRefresh` 重扫、可手动刷新。

- **非并排 note 轨道滚动条贴窗口右边缘 v0.12.45（已完成 2026-12-23）**：`has-note-rail` 下 `.paper-scroll` 改为铺满阅读区（flex:1、width:auto），正文+248px note 轨道的 1046px 整体仍居中（用 `max(0px, calc((100% - 1046px) / 2))` 作左侧 margin 与 note-card-rail right），因此内容位置不变、原生滚动条/滚动手柄移到应用窗口右边缘。

- **原子条目单击打开默认稿 v0.12.44（已完成 2026-12-23）**：修正 v0.12.43 把所有目录名都送去画廊的偏差——用 `isItemNode` 判断原子条目（literature/notes/writing/animations 下的条目目录）后，单击其目录名直接打开 `bundleInfo(it).md`（literature 优先 `<slug>-fusion.md`，即 slug-fusion.md；无主稿则提示展开）；容器目录（顶层 literature/notes/ai-chats 等）单击仍打开右侧列表/画廊；悬停图标点 `>` 展开内部文件的行为不变。

- **文件树单击语义调整 v0.12.43（已完成 2026-12-23）**：左侧文件树中悬停目录/条目图标显示 `>` 按钮，只有点击箭头才展开或收起该层；点击容器目录名（顶层 literature/notes 等）在右侧主界面用列表/画廊显示该层目录内容；点击原子条目名（literature/notes/writing/animations 等条目目录）直接打开其默认 Markdown（无默认稿时提示用 > 展开）；点击普通文件则打开 Markdown（同时关闭画廊、回到编辑/阅读视图）。移除行双击快捷方式，行单击不再切换展开；箭头只在图标悬停（或已展开）时显示。

- **文献列表「关联笔记」计数修复 v0.12.42 / iOS v0.8.25（已完成 2026-12-23）**：`citeKeyOfRel` 放宽为同时接受 `literature/<slug>`（目录 Bundle）与 `literature/<slug>/...` 文件路径，修复 `computeRelatedNotes` 因目录 rel 无尾斜杠而被过滤、关联笔记列恒为 0 的问题（lsv2024 正确显示 1，关联笔记 26-12-22-demo）；新增 `math-regression` 的 relatedNotesKey 断言。iOS `computeDerived` 改按 `literature/<slug>` 目录名取引用 slug，并在 `SubdirGalleryView.onAppear` 重新读盘计算，返回目录时不再用旧计数。

- **参考文献后的读书笔记不再被编成引用条目 v0.12.41 / iOS v0.8.24（已完成 2026-12-23）**：`extractReferences` 找到最后一个参考文献标题后，遇到同级或更高级 Markdown 标题即结束文献区，后面的「## 读书笔记」及 `rf-note` 内容按正文渲染在参考文献列表之后，不再被当成文献条目生成 `[52]–[55]`。参考文献编号与顺序保持不变；`math-regression` 增加 referenceTail 回归断言，iOS 离线 Reader bundle 同步重建。

- **并排阅读与同步体验修复 v0.12.40 / iOS v0.8.23（已完成 2026-12-23）**：同步按钮改逆时针（桌面 `rf-sync-spin` 与 iOS `quickSyncToolLabel`）；左侧文件树移除 `.sidebar-row` 的 120ms 背景/颜色过渡，展开多层目录后快速移动时不再残留上一行高亮；并排联动视图把正文（`.paper-scroll` 816px）与 300px 笔记气泡栏包进 `.paper-split-body.is-split` 整体居中（并加 18px 右侧补偿，按阅读区中心而非窗口外缘居中；窄窗口可收缩）。笔记气泡新增「刷新」按钮；`PaperReader` 的 `noteCards` effect 依赖 `refreshTree` 与 `noteReload`，保存笔记（`refreshTree` 递增）自动重读链接，窗口重新获得焦点也重读，正文不重排。

- **无感 WebDAV + 三端本地 Git 同步 v0.12.39 / iOS v0.8.22（已完成 2026-12-22）**：WebDAV 只传工作区文件，Git 只做三端各自的本地快照（三端均可 commit，有改动时每 10 分钟一次）；每台设备用本地基线 + 两端快照三方判定，只自动执行无歧义方向（本地新→推、远端新→拉，混合方向按文件定向），冲突/删除未决/首次同步留给用户决定；启动、回前台、切项目、网络恢复时补查，持续使用每 10 分钟一轮。手动方向权保留且优先。同步在后台跑（单飞锁、逐文件基线推进、写前复核、未保存 buffer 不改），三端工具栏同步按钮在同步期间持续旋转，结果只用横幅/toast 汇总，不弹模态不锁其它操作。详见 §6.1（同时废止旧「桌面端唯一权威源」表述）。落地：桌面新增 `syncCoordinator.ts`（同项目 FIFO、活动计数、手动意图优先）、启动/前台/联网/切项目/10 分钟自动轮、未保存标签上报、状态栏待处理徽标与旋转图标；`dav_sync_apply` 加 `auto` 模式与 `hold_paths`、逐文件基线推进、写前复核与删除未决保护；桌面手动检查/方向/合并进入同一队列。iOS 新增 `syncCheck/syncApply/gitSnapshot` FFI 与 Swift 包装、LibraryStore 自动轮（启动全库 + 10 分钟当前项目 + 回前台）、未保存文件表、设置开关/立即打点、悬浮条同步图标旋转；新增 `ios_git.rs`（libgit2 本地 git）并在 Xcode 链接 zlib/iconv。桌面类型检查、davsync Rust 单测、iOS 模拟器 Debug 构建通过。

- **同步后台化 v0.12.38 / iOS v0.8.21（已完成 2026-12-22）**：同步不再锁定其他操作——桌面端停靠坞新增「后台同步」按钮（双向合并，界面照常可用，仅图标旋转）；iOS 撤除全局同步进度胶囊与工具栏/菜单的同步禁用，悬浮条「同步」图标在同步期间持续旋转。并发仍由同一同步标志防重入，结果通过通知横幅汇报。

- **删除保护改为警告 v0.12.37 / iOS v0.8.20（已完成 2026-12-22）**：镜像同步中删除（桌面端 remote 删除 / 本地移入回收站）超过目标侧 50% 时不再拒绝执行——桌面预览面板改为橙色警告并允许确认执行，全项目执行前弹一次确认；iOS 预览面板显示「删除警告」、确认按钮可用；批量同步不再跳过此类项目。

- **目录层级缩进 v0.12.36（已完成 2026-12-22）**：论文目录条目按章节层级缩进（`1` 齐左、`2.1` 一级缩进、`4.1.1` 二级缩进）；目录块取消段落首行缩进，修复「一级条目反而比小节更靠右」的错位。

- **条目卡片文字区加高 v0.12.35 / iOS v0.8.19（已完成 2026-12-22）**：子目录画廊与项目内条目卡片由「缩略图 3/4 + 文字 1/4」改为「62% + 38%」，底部作者/日期/笔记数信息行不再被裁切；桌面（DirGallery 两个翻面）与 iPhone/iPad（bundleCard、SubdirBundleCard）同步调整，卡片 A4 比例与三端视觉保持一致。

- **论文目录链接 v0.12.34（已完成 2026-12-22）**：论文阅读模式渲染后识别 Contents/目录 区块（不改源文件），把条目（`2.1 标题 5`、`4.1 标题 ..... 13`、`References 30`）转成页内链接：悬浮显示目标页（页码 + 首段摘要），点击按编号优先、同名标题兜底跳到对应小节，找不到小节时落到对应页并高亮；支持 Enter/空格；条目少于 3 条不激活，避免误伤正文。

- **条目交互修订 v0.12.33（已完成 2026-12-22）**：树上条目恢复显式展开——悬停只显示箭头、不自动展开；单击条目或点箭头展开/收起包内容，展开后内部文件可单击打开；双击条目打开默认 Markdown（无则提示先展开）；右键「显示/隐藏包内容」直接开关并同步树展开态。条目图标恢复与目录一致的箭头切换。

- **Bundle 原子访问规则 v0.12.32（已完成 2026-12-22）**：论文/手写笔记条目在文件树中不再提供展开箭头，行双击不再打开内部画廊；单击条目只打开主文稿，无主文稿时提示「右键查看内部文件」；内部文件仅在右键「显示包内容」后出现在树中，隐藏即恢复默认。条目图标悬浮时保持可见（无箭头可换）。最近/搜索/画廊抽屉等显式入口不变。

- **同步前检查 v0.12.31（已完成 2026-12-22）**：新增只读命令 `dav_sync_check`：基线（`.researchfusion/dav-sync.json`）+ 两端快照判定 本地较新/远端较新/双方修改/已一致/本地新增/远端新增/删除未决/首次同步无法判断；同尺寸模糊情形按需下载远端做 FNV-1a 内容哈希（≤32 MB），消除 mtime 噪声。新增 `dav_sync_apply`（push/pull）：只搬运对应方向、不删除、冲突不自动覆盖；覆盖本地前移入 `.researchfusion/trash`，覆盖首次同步的远端前先备份远端内容；本地落盘经 `.researchfusion/tmp` 同盘 rename 原子替换。同步中心改为「检查更新（只读）→ 状态与文件清单 → 上传/下载/双向合并 → 取消」，原镜像同步收进「高级」折叠。iOS 共享 davsync.rs，新增类型均为 pub、命名不与 mobile_* 冲突。

- **笔记自动链接 v0.12.30（已完成 2026-12-22）**：新增 `notes_autolink`（规则启发式、零 API 依赖）——扫 `notes/` 下笔记（跳过隐藏 OCR sidecar），已有 `@引用` 优先、否则按「标题整串 > 标题实词命中率 > 作者前缀+年份」推断归属文献，唯一高置信才采纳（两候选接近则不猜）；坐标取显式 `@slug#coord` 与正文编号引用（thm/eq/sec/page，须在目标文献锚点表里真实存在；跳过代码/公式/围栏/标题/表格）。结果**只写融合稿** `literature/<slug>/<slug>-fusion.md` 的「读书笔记」段：`rf-notes:auto` 标记包裹的自动块（每处气泡 = `rf-note` JSON 注释 + `>` 引文摘录），重跑只替换块内、用户手写内容保留；**笔记原文不改动**；右栏气泡命令 `note_cards` 同时读取笔记 refs 与融合稿自动块。触发：笔记结构化完成自动执行；ResearchFusion 菜单「自动链接笔记」全项目执行。融合呈现的并排联动/气泡连线/截图摘录三种形态一并定案（见 §5 模块 1）。**并排联动原型**：阅读器工具栏「并排」——左论文、右笔记气泡栏（按锚点分组、组内卡片可点开笔记），左栏滚动联动高亮当前锚点组并把右栏滚入视野（视口上方 140px 判定），点击组头平滑跳回原文锚点，当前组以虚线曲线连到原文锚点（悬停组同样出线）；无笔记时右栏显示空态引导。截图摘录待链接数据带裁剪坐标后接入。

- **云端项目下载与隐藏封面 v0.11.64 / iOS v0.5.8（已完成 2026-12-08）**：桌面同步中心新增「云端项目」区域，读取 WebDAV `ResearchFusion/` 项目目录并列出本地缺失项，可单项或整批下载到指定目录、自动加入项目列表，随后参与全部项目同步；两端封面统一为项目根隐藏文件 `.cover.jpg`，不出现在文件列表、只能通过外观 UI 更改，旧版 `cover.jpg` 在读取时自动迁移，仍随 WebDAV 同步。

- **全部项目同步与速记/图标修正 v0.11.63 / iOS v0.5.7（已完成 2026-12-08）**：桌面同步中心新增全部项目三向同步与镜像汇总预览；iOS 项目长按菜单支持重命名/换图标，项目图标贯穿导航、选择器、搜索与同步列表；首页/项目页速记统一闪电图标；iOS 扫描或相册手写图片写入 notes 并后台执行 OXR OCR、LLM 校对与结构化。
- **项目图标与封面 v0.11.62（已完成 2026-12-08）**：两端接入 MIT Tabler Icons 3.56（5607 图标），支持搜索/选择/移除；项目页新增 3:1 封面，可来自本地/相册图片、项目手稿、12 种风格封面或 AI 图像生成。图标写 `.project-icon.json`，封面写 `cover.jpg`，随项目同步；图像生成配置随应用设置同步。
- **WebDAV 三向同步与设置同步 v0.11.60（已完成 2026-12-07）**：桌面同步中心支持双向合并、以本地为准、以远端为准三种项目同步方向；镜像方向先预览变更，删除或移入回收站超过 50% 时阻止执行。新增 OCR / LLM 设置推送与拉取，复用 `ResearchFusion/.settings/app-settings.json`，WebDAV 凭据不写入远端。Rust 283 项测试通过、1 项忽略。
- **Notion 风格工作区 v0.11.59（已完成 2026-12-06）**：桌面端工作区重构为全高三栏（全高侧边栏、标签页/连续阅读页、AI 助理抽屉），取消圆角容器；侧栏加入查找、Recent、可展开项目树与项目菜单；页面默认连续阅读并支持源码/编辑/分页/翻牌模式；左右栏可拖拽调宽，收起态与宽度持久化。版本号统一至 0.11.59，tsc + Vite + Tauri 构建通过，Rust 279 项测试通过、1 项忽略。
- **公式渲染 + 图片死链修复 + PaddleOCR 走 Rust + 渲染模式 @ 补全 v0.9.4（已完成 2026-11-05）**：用户实测三连修。①「公式还是图片不显示」双根因齐修：(a) MinerU 产物 md 里的图片引用是绝对路径/带前缀相对路径（指向已删除的临时 work 目录）→ engine.rs 加 `rewrite_mineru_image_refs`，统一裁成 `images/<name>`（测试锁定绝对/相对/已合规/纯文本四态）；(b) 预览从未渲染 `$…$`/`$$…$$` → 新 lib/markdownRender.ts：marked-katex-extension（nonStandard 允许 `$x$` 紧邻中文）+ 项目内图片走 `data-rh-img` 占位 → hydrateImages 异步注 data URL（FusionView 同样接入，笔记卡片按各自 rel 注水）；**往返保护**：editableHtmlToBody 回写前把 .katex 还原成 `$…$`（读 annotation TeX）、img src 还原成 data-rh-img 相对路径——base64/公式 HTML 绝不进 md 文件。②PaddleOCR「Load failed」：WebView fetch 被 CORS/混合内容拦且报错无信息 → 请求挪到 Rust 侧（reqwest blocking + rustls，新命令 `paddle_ocr`，base64 crate 编码），HTTP 状态码 + 错误体 300 字回传，120s 超时；前端 imageOcrSmart 改 invoke。③渲染模式下 @ 无响应：补全只接了 CodeMirror → 渲染面（contenteditable）新增 @ 补全弹窗（fixed 定位光标下方，filterZotItems 过滤与代码模式同源，↑↓/Enter/Tab/Esc，点选不触发 blur），选中后 DOM 原位插 `@slug（标签）` → zoteroImport 异步校正 slug（重名续号），与代码模式行为对齐。新依赖：katex、marked-katex-extension、reqwest、base64。
- **多引擎文档解析 v0.9.5（已完成 2026-11-06）**：文献转换与手写识别引擎可三选一。①**OXR（SoMarkAI/OXR，云端）**：免费 API（免注册免 key，sandbox 2026-11-05 实测 `free-oxr.somark.cn/api/v1/parse/sync` multipart POST 返回 `data.result.outputs.markdown`；限 10MB/20 页）；Rust 侧 run_oxr_parse 走 reqwest multipart（file/api_key=dummy/output_formats=markdown，300s 超时），错误回传 HTTP 状态+错误体；detect_engine 对 OXR 短路「云端 API（免安装）」，pdf_engine_install 直接报状态无安装步骤。②**MiniCPM-OCR 1.0（OpenBMB，本地 GGUF）**：llama.cpp 跑 `MiniCPM-OCR-1_0-F16.gguf`(1.4GB)+`mmproj-model-f16-4x.gguf`，编排层 minicpmvocr SDK（独立 venv-minicpm，装 minicpm-ocr/huggingface_hub/paddlepaddle CPU）+ PP-DocLayoutV3 版面模型（CPU）；一键安装六阶段流式输出（venv→pip→git clone OpenBMB/MiniCPM-OCR→版面模型 tar 下载解压→GGUF hf-mirror 下载→llama-server 检查）。运行时 ensure_minicpm_server 自动拉起 llama-server（PATH/brew 路径探测，127.0.0.1:18499，--ctx-size 40960，日志 tools/minicpm/llama-server.log）并轮询 /health 最多 180s；minicpmvocr parse --backend llamacpp --server-url ... --set layout.device=cpu 串行队列。③前端：设置→转换 tab 两个下拉（文献转换引擎 / 手写识别引擎各 MinerU/MiniCPM-OCR/OXR，手写另加 PaddleOCR 云端）；Preferences 新增 pdfEngine，App 实时取用；OXR 选中时隐藏安装按钮并提示云端立即可用。`image_ocr` 命令新增 engine 参数（缺省 mineru），imageOcrSmart 按设置路由：minicpm/oxr→Rust 管线，paddleocr→云端，其余→mineru；笔记 frontmatter `ocr:` 按引擎记 mineru/minicpm/oxr。已知边界：MiniCPM 安装链与 llama-server 拉启未经沙箱实测（沙箱 Linux 与用户 Mac 环境不同），需用户机器验证；OXR 云端路径已沙箱实测。
- **安装链路全镜像化 v0.9.6（已完成 2026-11-06）**：MiniCPM-OCR 安装链所有下载走国内镜像——pip 本来就走清华 TUNA；git clone OpenBMB/MiniCPM-OCR 加 ghfast.top 镜像前缀（RESEARCH_HUB_GH_MIRROR 可覆盖，置空则直连）；GGUF 权重 snapshot_download 的 HF_ENDPOINT 默认 hf-mirror.com（RESEARCH_HUB_HF_ENDPOINT 可覆盖）；PP-DocLayoutV3 tar 本就在百度云国内源。安装日志头部会打印所用镜像与覆盖方法。
- **手写识别落地 v0.9.3（已完成 2026-11-05，阶段 3 首段）**：引擎定案改为**按场景双引擎分工**（用户拍板）——手写默认 MinerU 本地；可选 PaddleOCR 云端（aistudio 官方 API：API URL + Token，PaddleOCR-VL 文档解析档，手写中文显著更强；PP-OCRv5 手写识别大幅跃升 vs v4，MinerU 手写仅基础支持、手写公式弱）。实现：①engine.rs 抽 `run_mineru_parse`（parse 循环 + server 拉起 + flash 回退，pdf/image 共用）+ 新命令 `image_ocr`（图像 → mineru parse → 同 stem 占位笔记原地更新 fm 的 ocr 字段 + 正文换稿、保留 image 引用与页锚点，无占位建 `<stem>-ocr.md`，子图复制 images/）；②bridge `imageOcrSmart` 按 `handwritingEngine` 设置分流：mineru→Rust 命令；paddleocr→fetch 官方 API（{file: base64, fileType: 1}，Authorization: token …）→ layoutParsingResults[*].markdown.text 拼页锚点 → TS 侧 writeOcrNote 落盘（规则与 Rust 一致）。设置新增 handwritingEngine + apiKeys.paddleApiUrl/paddleApiKey（通用 tab 两个输入框 + 文献转换 tab 引擎下拉）。入口：ImageViewer 工具条 🔤 + 树右键。DESIGN 双路交叉验证/裁决队列仍为后续增强，不阻塞当前单引擎链路。
- **标签页空白修复 + PDF 转 MD 入口 v0.9.2（已完成 2026-11-05）**：①bug 根因——图片/PDF 标签走条件渲染分支时 hostRef（CM 宿主）随分支卸载，EditorView 的 DOM 被销毁；切回 md 标签宿主重建为空 div，viewRef 仍指向已 detached 的视图 → 全编辑器空白。修法：host 常驻挂载（display:none 控制显隐），ImageViewer/PdfViewer 改 absolute 覆盖层，preview/fusion/pageInfo 用 !isMediaTab 门控。②PdfViewer 工具条「⇪ 转为 Markdown」按钮：pdfConvert(mineru) → onConverted 刷新树 + onOpenFile 打开产物。③bridge 补 imageDataUrl/pdfDataUrl 演示降级（1px PNG / 手写 597B 单页 PDF，pypdf 验证）。Playwright：PDF↔md 双程切换内容完好、canvas 渲染、零 pageerror。
- **Python 检测适配 MinerU 4.1 v0.9.1（已完成 2026-11-05）**：用户只有 python@3.14/3.15（brew），旧 find_python 上限 <3.14 → 误报「未找到 Python」。MinerU 4.1 官方支持 3.11–3.14。修法：`python_ok` 放宽到 <3.15（回归锁测试锁区间）；错误提示区分「没找到」与「找到但版本不符」并列出各解释器版本；候选补 Homebrew keg-only 路径（/opt/homebrew/opt/python@3.x/bin/python3.x 等，brew 对非最新 python 不软链 PATH）。`ensure_fresh_venv` 合规判断同步走 python_ok。
- **融合视图 v0.9.0（已完成 2026-11-05，阶段 2→3 交汇点）**：文献转存稿只读条「融合视图」开关。笔记侧约定：`@slug` 声明本篇（复用 line_has_ref 边界规则）+ 行内 `[[p.N]]`/`[[p.N §x.y]]`/`[[p.N (3.5)]]` 锚点（统一插入点格式）。Rust `ref_fusion`：扫全库 md → 过滤声明本篇的文件 → 逐行 parse_fusion_anchors（`[[p.` 起、数字、可选位置串、`]]` 止，切片走 get() 防 UTF-8 边界 panic）→ block_excerpt 扩到所在块（空行/标题/另一锚点截断，封顶 12 行）。前端 FusionView.tsx：marked 按页锚点注释切分 → 每页「第 N 页」头 + 原文渲染 + 笔记卡片（accent 左边条 + 来源徽标 + rel 点击打开笔记 + p.N §x 位置串）；篇级无锚点笔记置顶胶囊区；空态教学文案。两侧源文件不动，合并视图纯派生。测试 17 项全过零警告。
- **一键安装体验重做 v0.8.1（已完成 2026-11-05）**：用户反馈旧安装「卡在一行信息、venv 也没建」。根因：`run_step` 用 `Command::output()` 等命令结束才推日志，pip 装 torch 数分钟无输出=假死观感；且国内直连 PyPI 极慢。修法：①`run_step_streaming`——spawn 后双线程 `forward_lines` 按 `\r|\n` 切行实时 emit（pip 进度条是 `\r` 刷新，必须按 `\r` 切），主循环 try_wait + 心跳（静默 >5s 报「仍在进行 Ns」）；②阶段事件 `[stage k/n] label` 驱动前端进度条/计时；③pip 走清华镜像 `-i pypi.tuna.tsinghua.edu.cn/simple`，`RESEARCH_HUB_PIP_INDEX` 可覆盖；④失败 exit code 红字横幅。`ensure_fresh_venv` 保留旧 run_step（venv 秒级完成）。前端 SettingsDialog 解析 `[stage k/n]` 渲染进度条 + mm:ss 计时 + h-52 日志区。
- **渲染模式直接编辑（Notion 式）v0.8.0（已完成 2026-11-04）**：渲染 `.md-preview` 改 `contentEditable`——所见即所得编辑。核心模块 `src/lib/markdownEdit.ts`：①`bodyToEditableHtml`：marked HTML 中页码锚点注释 `<!-- page N of M -->`（正则全局无锚，marked 会把注释与下一块粘连）替换为 `<span data-rh-page contenteditable=false>`；②`editableHtmlToBody`：clone 后 .md-mention→文本、锚点 span→注释节点，逐块 wrap 进 div 再 turndown（turndown 对作为根的元素不应用自身规则——必须 wrap；gfm 无类型声明，`// @ts-expect-error`）；③标记规则引擎：Space 时 `caretBlock` 定位块与 before/after——`#{1,6}`→H1-6、`-/*/+`→UL、`N.`→OL(start=N)、`>`→BLOCKQUOTE、`---`→HR；空块转换后必须留 `<br>` 且 caret 落 (firstChild,0)（Chromium 铁律：无 br 空块输入会错落到前一文本块；caret 放置 setTimeout(0) 避开 React 合成事件选区恢复）；LI 内转换整块剥离（detachMarkerBlock + insertAdjacentElement afterend）；列表项内整项只有标记时剥除不嵌套（Notion 语义）；Enter 时空标题/引用/列表→空段落。同步：800ms 防抖回写 CM（front matter 正则保留原样），失焦立即 flush；粘贴一律纯文本。已知限制：undo 与 CM 历史不互通；fm 面板只读；引用块内 Enter 留在块内。Playwright 全链路验证：六种块连续转换 + 回读 Markdown 无损。
- **渲染模式体验四连修 v0.7.2（已完成 2026-11-04）**：front matter 解析为 Notion 风格属性面板（.md-fm 圆角行式面板、key 小写灰显、tags 胶囊、空=无标签）；预览 HTML 后处理把 @slug（全角标签）包成 .md-mention 气泡（与 cm-zot-mention 同款，@ 前紧邻字母数字不包，防误伤邮箱）；标题层级 1.9/1.42/1.16em；代码↔渲染按钮改手绘 SVG 描边图标（</> 与文档线条，随态着色）。Playwright 目检四项全过。
- **@ token 格式定稿 v0.7.1（已完成 2026-11-04）**：用户范例 `@Smith2026-Soliton-Particles` / `@SmithYoung2026-…`（两姓直连）/ `@SYS2026-…`（首字母拼接）——slug 作者部与年份间无连字符（`author_slug_part` 2 作者改 join("")，格式 `{authors}{year}`）；气泡标签同源（2=姓 姓，≥3=首字母串，去 & / 等）；测试断言更新 15 项全过零警告。
- **@ 全标题下拉 + 应用更名 + 渲染模式 + PDF 浏览 v0.7.0（已完成 2026-11-04）**：①补全下拉 `addToOptions` 注入第二行完整标题（10px、折 3 行、不截断），图标关闭；作者规则定稿（1=姓 / 2=姓&姓 / ≥3=首姓 等）+ Rust `author_slug_part` 连字符 slug `zhang-2024`；②隐藏目录更名 `~/.researchfusion`（engine tools_dir + search index_db，旧 `~/.research-hub` 首次启动 fs::rename 自动迁移，GITIGNORE/walker/skip 保留旧名兼容）；③编辑器头部「👁 渲染 / ✎ 代码」切换——marked 渲染 HTML（`.md-preview` 排版），输入 400ms 防抖刷新，编辑器 host 保留挂载 display:none（状态不丢）；字体样式（楷体/宋体）在渲染模式下可见；④`pdf_data_url` 命令 + pdf.js 全页 canvas 渲染（>300 页截断）——Zotero 拉取的 PDF 应用内直接看；新增 author_slug_part_rules 测试，15 项全过零警告。
- **@ 锚点标题后缀 v0.6.9（已完成 2026-11-04）**：用户定格式 `@zhang2024-Optimal-Transport`——titleSlugSuffix（前两实词、跳冠词/数字词、首字母大写、连字符）拼进插入 token；line_has_ref 右边界 `-` 后随字母视为同篇后缀、`-2` 续号不算；测试 +4 断言，14 项全过。
- **字体修复 + @ 引用标签 v0.6.8（已完成 2026-11-04）**：用户反馈切换字体无效——根因：--editor-font/--editor-size 仅挂 EditorPane 内联样式且冷启动从不 applyAppearance。修法：applyAppearance 写根变量（cmTheme 已读 var）+ App 启动 effect 应用已存设置（Playwright 浏览器演示模式实测即时/重启均生效）；citeLabel 改 titleLead：姓 年份 + 标题前两实词（跳 The/A/An），无空格标题退化 12 字截断。
- **大纲导航 v0.6.7（已完成 2026-11-04）**：EditorPane 头部「☰ 大纲」——scanOutline（ATX 标题、行偏移）+ 展开态 300ms 防抖增量重算（关闭零开销）+ 点击 dispatch 光标跳转；只读文献稿可用（移动光标不违反只读）；图像标签隐藏入口。纯前端。
- **@ 文献补全修复 v0.6.6（已完成 2026-11-04）**：用户反馈 project.md 敲 @ 不弹列表——根因：zoteroDir 留空时前端 ensureZotero 直接跳过 + 服务端无默认值，且读取失败被静默缓存为空库。修法：zot_dir_or_default 统一留空→~/Zotero（list/import/pull_annotations 三处）；失败横幅可见、60s 冷却重试不再永久缓存空；zoteroDir 变化 effect 重新预热。cargo test 14 项全过。
- **手写笔记自动登记 v0.6.5（已完成 2026-11-04）**：ensure_note_stub——图像导入/增强时生成同名 .md 占位（front matter：source=手写拍摄、image 原图路径、ocr=待识别、status/importance/created），已存在不覆盖；为 PaddleOCR 结果落库预设载体与字段。cargo test 14 项全过。沙箱根文件系统跨调用会重置：GTK/webkit/soup 依赖须在 cargo 调用前同轮重装（4.1 pc/库别名法）。
- **图像应用内预览 v0.6.4（已完成 2026-11-03）**：图像文件（png/jpg/jpeg，含 .clean.png）在 EditorPane 以 ImageViewer 标签页打开——`image_data_url` 命令（手写 base64 编码，无新依赖）→ data URL 渲染；工具条缩放（20–500%，>200% pixelated）+ 原图↔增强图互查切换（sibling 探测）；loadTab/syncTab/saveTab/closeTab 全链路图像防线（不读文本、不落盘）。cargo test 13 项全过。沙箱 GTK 环境恢复：libgtk-3-dev + webkit2gtk-4.1 pc/库别名（4.0→4.1）+ libsoup-3.0-dev。
- **编辑器字体设置 v0.6.3（已完成 2026-11-03）**：editorThemes.ts 增 FONT_STACKS（system/serif/sans/mono）与 FONT_SIZES；cmTheme 字号字体改走 `--editor-size/--editor-font` CSS 变量（EditorPane 容器注入）；设置主题页新增字体卡片 + 字号档位，与主题/配色一致的即选即定交互；`prefs.editorFont/editorFontSize` 带默认值向后兼容。
- **主题配色即选即定 v0.6.2（已完成 2026-11-03）**：用户要求选择即确定——pickTheme/pickPalette 改为 onSave 立即持久化（不再依赖「保存」按钮、关闭不还原）；预览态机制保留但点选后即清空；其他设置项仍走保存。
- **主题配色变体 v0.6.1（已完成 2026-11-03）**：editorThemes.ts 每主题挂 `palettes[]`（3 组/主题，首项为默认）；新增 `resolveThemeColors(themeId, paletteId)` 统一取色、无效回退默认；`Preferences.palettes: Record<themeId, paletteId>` 每主题独立记忆；applyAppearance/editorThemeStyle 走 resolveThemeColors；设置主题页网格下改为可点选配色胶囊（即点即预览、保存固定、关闭还原）；App 预览态提升为 `{theme, palette}` 对象透传 EditorPane。
- **阶段 3 启动 · 图像导入 + 扫描增强 v0.6.0（已完成 2026-11-03）**：imaging.rs 纯 Rust 管线（image crate 仅 png/jpeg 特性）——中值去噪、百分位拉伸、Otsu + 投影方差测倾角、双线性纠偏；`image_import`（系统选图→notes/images/，spawn_blocking）与 `image_enhance`（树右键重增强）。PaddleOCR 云端识别接 `.clean.png` 留待 key 配置。
- **收藏 v0.5.2（已完成 2026-11-03）**：文件右键 ★ 收藏（localStorage 按项目存），左栏「★ 收藏」区点击打开 + 悬浮移除，树内 ★ 角标，文件删除自动清理。
- **设置对话框交互 v0.5.1（已完成 2026-11-03）**：标题栏指针捕获拖动；点外部不关闭（保持 v0.3.8 行为）；主题卡片即点即用（applyAppearance + App previewTheme 态联动编辑器），关闭未保存自动 revert；选中主题配色面板（四色块+hex）。
- **改名 ResearchFusion + Rf 图标 v0.5.0（已完成 2026-11-03）**：productName/title/identifier/Cargo 包名/菜单/欢迎页/状态条全面改名；内部 `~/.research-hub`、`localStorage researchhub.*` 保持兼容不动。bundle.icon 数组显式补齐（此前缺失，依赖默认值）。新 1024 母版（紫底光晕 Rf，水印/白边已修）经 `tauri icon` 重出全套。
- **阶段 2 切片 · 反向链接 v0.4.3（已完成 2026-11-03）**：`ref_backlinks` 全库扫描 @slug 引用（左右 token 边界校验），打开文献转存稿时只读条显示「被引用 N 处」+ 笔记清单点击跳转——文献→笔记方向可达（笔记→文献方向由编辑器 @slug 补全承担）。
- **阶段 2 切片 · 原文只读 + 命令面板 + 查找替换 v0.4.2（已完成 2026-11-03）**：literature/**.md 转存稿 EditorState.readOnly + editable(false) 只读（保真原则），批注走 notes/ 通道；⌘K 命令面板（命令 + 全项目文件子序列模糊跳转）；@codemirror/search 查找替换。
- **阶段 2 切片 · @…@ 自动拉取 + 转换核查 v0.4.1（已完成 2026-11-03）**：成对 @token@（ASCII 标识：DOI/Zotero key/slug）全库扫描，先查 literature/ 去重，再按 items.key→DOI/url 在 Zotero 反查，命中走 zotero_import 全管线；convert_audit 结构性核查（页锚点序列连续性 + 图片链接存在性）输出 audit-report.md。LLM 语义核查留待 API key 配置后接入。
- **阶段 2 切片 · 主题统一配色 + BibTeX 汇总 + 页锚点 v0.4.0（已完成 2026-11-03）**：五款独立配色方案弃用，15 款 Typora 主题调色板同时驱动编辑器与全局强调色（深色自动提亮）；`bibtex_consolidate` 把 literature/*/entry.bib 按 key 去重汇总为 references.bib（阶段 5 Pandoc 引用链前置）；编辑器右下角「第 N/M 页」浮标在 MinerU `<!-- page N of M -->` 锚点间跳转。沙箱 cargo check 零警告 + test 5 项全过。
- **阶段 1 收尾 · 全库检索 + git 历史 v0.3.9（已完成 2026-11-03）**：SQLite FTS5 三元组分词器全库搜索（CJK 逐字可搜，LIKE 回退，.research-hub/index.db 派生索引，命中片段 ⟦⟧ 标记）；git 快照历史面板（提交列表 → 文件清单 → 历史内容查看 → checkout 恢复）。capabilities/default.json 补 core:event ACL。沙箱 cargo test 4 项全过。
- **阶段 2 切片 · PDF→MD 管线 v0.3.6（已完成 2026-11-02）**：引擎三命令抽象（status/install/convert）；引导式安装到 ~/.research-hub/venv（rh-install 事件滚动日志）；convert 走 MinerU basic（`mineru -p -o --backend pipeline`），产物 fulltext.md + images/（相对路径改写），paper.md status 联动；MiniCPM-OCR 候选同接口预留。页锚点注入（content_list.json 后处理）留待 v0.3.7。产物定位/页数统计有单测；沙箱 target 迁 /tmp（挂载高负载丢文件）。
- **阶段 2 切片 · 标注拉取 v0.3.5（已完成 2026-11-01）**：zot_annotations 读 itemAnnotations（json_extract 物理页排序，isExternal 排除）→ annotations.md 按页归组 + 颜色圆点 + 评论；导入自动拉取 + zotero_pull_annotations 独立命令（paper.md frontmatter zotero_key 反查目录）；对话框「标注」按钮重拉；App 绿色成功横幅。沙箱 cargo check 零警告 1m26s（CARGO_INCREMENTAL=0 规避挂载上增量状态损坏）。
- **修复 v0.3.4（已完成 2026-11-01）**：@ 补全选中即真导入——applyCitation 异步调 zoteroImport，服务端 slug 回插（与 literature/<slug>/ 目录严格一致，重名续号也一致），导入后自动刷树 + git 打点；atCtx 注入组件运行时上下文；新增 onError prop 接 App 横幅。
- **功能 v0.3.3（已完成 2026-10-31）**：zotero_list 单条 SQL 全库输出（不再截 300 条，author+editor 同入作者串）；编辑器 @ 补全（@codemirror/autocomplete，全库缓存后台预热，击键增量过滤，插入 @slug（姓 年份 标题缩写））；版本号改 vite define 构建时注入。
- **修复 v0.3.2（已完成 2026-10-31）**：Zotero「database is locked」根治——zot_open 改为快照复制（主库 + -wal → 临时文件，用完自删，探活 + 撕裂页重试），Zotero 运行中可正常查询/导入；刷新失败保留旧列表 + 底部计数/时间戳状态行；状态栏版本号运行时读取不再写死。
- **修复 v0.3.1（已完成 2026-10-31）**：光标跳动根治——保存后树刷新不再整篇重载，磁盘内容与内存一致即跳过重载（光标/选区/撤销历史保留）；Zotero 读取失败在对话框内红框直显原因 + 空列表排查提示；无标题条目显示「（无标题）」不再静默丢弃。沙箱 cargo check 零警告通过。
- **阶段 2 切片 · Zotero 导入 v0.3.0（已完成 2026-10-31）**：只读读本地 zotero.sqlite → 一键导入 literature/<slug>/（original.pdf + entry.bib + paper.md 骨架 + project.md 声明回写）；slug=作者姓+年份。编辑器内核换 CodeMirror 6（Markdown 高亮，主题随配色方案联动）。PDF→MD 全文转换（MinerU 管线）未接入，paper.md 全文节留占位。
- **阶段 1.5 · 树与编辑 v0.2.0（已完成 2026-10-31）**：目录树文件夹开合两态图标；树内右键操作（新建文件/夹、重命名 `proj_rename`、删除）；编辑器多标签页与树联动打开；树/编辑器变更自动同步；project.md 模板加 YAML frontmatter（type/created/updated/tags）。
- **阶段 1 · 地基 v0.1（已完成 2026-10-31）**：Tauri 2 + React 19 + Vite 7 + TS + Tailwind 4 应用壳；三栏浮岛布局 + 底部状态条；项目创建（六目录骨架 + project.md 模板 + .gitignore）；git init / 每小时自动快照（可调间隔）/ ⌘⇧S 手动打点；设置中心（五配色方案、主题、五类 API key）；macOS 原生菜单 + ⌘O/⌘N/⌘S/⌘, 快捷键；浏览器演示模式降级。沙箱内 `npm run build` 通过、Playwright 截图验证（亮/暗双色、零控制台错误）。Rust 侧未能沙箱编译（无 cargo），按审查交付，待 Mac 首次构建验证。
- 交付：`Research-Hub-v0.1.0.tar.gz`（源码包，用户本地 `npm install && npm run tauri dev/build`）。

## 11. 构建顺序（按依赖与价值排序，已定案）

**阶段 1 · 地基**：Tauri 应用壳；Project 创建/打开/管理（六目录骨架自动生成）；每项目 git 集成（init、commit、历史回溯）；派生索引（SQLite FTS5，可重建）；设置中心（各 API key 配置）

**阶段 2 · 文献闭环**（痛点二上半）：Zotero 本地 SQLite 读取；PDF → Markdown（页锚点 + 公式编号）；Zotero 标注拉取；BibTeX 提取管理；`@…@` 文献自动拉取；AI 批量转换质量核查

**阶段 3 · 手写笔记管线**（痛点一）：导入/拍摄图像 → 扫描增强（去噪、纠偏）→ PaddleOCR（含公式）→ LLM 转写校定 → Markdown 入库；**融合视图**（原文 + 我的笔记 + Zotero 标注，插入点锚定）——放在此处是因为融合视图需要文献与笔记两侧都已存在

**阶段 4 · 库内 AI 问答**：RAG 管线（云端 embedding + LLM，FTS5 退化）；引用溯源到文件段落；`google` 前缀联网搜索（Google Custom Search）；一键收藏问答入 ai-chats/ 并反哺索引

**阶段 5 · 写作输出**：AI 对话驱动组装（`@文件` 引用素材，忠实无添加）；参考文献自动汇总；Pandoc + LaTeX 模板出论文/讲义；Typst 快速预览

**阶段 6 · CAS 集成**：TinyTalk 代码移植——Markdown 代码块就地执行、共享函数表、SharedObject IR 跨内核共享

**阶段 7 · AI Agent 批量处理**：MCP 协议接入；DeepSeek Flash 经济档；文献批处理、OCR 批处理、库整理等场景

**阶段 8 · 移动端**：iPhone（拍摄/扫描/查看/轻编辑/问答）；iPad（查看/轻编辑/问答/Typst 本地编译 PPT/Pencil 批注）；WebDAV 同步落地（`.git` 排除、各端本地 commit）

## 11.1 构建计划基线（待用户确认开工）

- **分工**：沙箱负责全部编码/构建验证/回归测试；用户 Mac 负责 `npm install && npm run tauri dev/build` 并回传报错；每阶段交付版本化 tar.gz 源码包。
- **里程碑**：阶段 1 地基（应用壳/六目录骨架/project.md+图标/git 快照/FTS5 索引/设置中心）→ 阶段 2 文献闭环（Zotero 读取/@…@ 拉取/MinerU basic 转 MD（MiniCPM-OCR 候选实测择优）/标注/融合视图）→ 阶段 3 手写管线（导入→增强→PaddleOCR 识别 + Jev 置信打分（实测定案，双引擎备选）→转写/翻牌/反向链接）→ 阶段 4 AI 问答（RAG/引用溯源/google 搜索/收藏反哺）→ 阶段 5 写作输出（对话组装/LaTeX 模板/Typst 预览）→ 阶段 6 CAS（TinyTalk 移植）→ 阶段 7 Agent（MCP 批处理）→ 阶段 8 移动端（WebDAV/iPhone/iPad，移动端就地 OCR）。
- **关键路径**：阶段 1–5 完成 = macOS 单机版完整跑通两大痛点；阶段顺序可调整（如 CAS 可提前）。

- **CAS 源码选区工具栏修复 v0.13.47（2026-12-30）**：源码模式工具条的高亮原只调用 `addHighlight` 写 sidecar，不经过渲染 DOM 的 `applyHighlights`，因此选中后看不到任何结果；包含 fenced code 的选区即使进入渲染面也会被 `pre/code` 过滤；`normOf(quote).length < 4` 还会把 `1+1` 等短选区直接吞掉。`app/src/lib/fusion.ts` 为 `FusionQuote` 增加 `code?: boolean`，`addHighlight` 的 `code` 选项放行短引文并保留去重所需的 `code` 标志；`applyHighlights` 在存在 code 高亮时建立包含 `pre/code` 的文本索引，同时普通 Zotero 引文仍跳过代码/公式。`app/src/components/EditorPane.tsx` 新增 `codeHighlightsField` + `codeHighlightsPlugin`、`buildCodeHighlightDecorations`（CodeMirror `Decoration.mark` 加 `cm-rf-hl`，颜色取 sidecar），`setDoc` 载入时从 sidecar 恢复，代码选区高亮写入 `{ code: true }` 并立即 dispatch；`app/src/index.css` 压平 mark 内语法 token 颜色保证可读。代码模式「加笔记」原依赖 WKWebView 不可用的 `window.prompt`，现为应用内 `createPortal` 弹窗（引文预览、`选区评注` 文本区、⌘↵ 保存、Esc/取消、失败提示），调用既有 `paragraphNoteAdd`；另将 `handleCodeAddNote` 改为返回 Promise 以匹配 `SelectionToolbar` 约定。验证：tsc、test:math、build、桌面 Rust 434 passed / 17 ignored 通过；Playwright mock 覆盖 8 色高亮、源码高亮 DOM/颜色、短引文 `1+1`、渲染编辑回显、加笔记弹窗参数、问 AI 预填、复制引用，无 pageerror；tauri build 30.85 MiB，v0.13.47 已安装并启动确认。
- **相邻代码围栏解析修复 v0.13.45（2026-12-30）**：`app/src/lib/paper.ts` 普通块的围栏扫描原用 `t.startsWith("```") && t.length > 3` 判断闭合，会跳过合法的 ` ``` ` 闭合行，吞掉后面的空行和下一个 ` ```wolfram ` 开头，导致第二块为空、`Simplify[...]` 漏成正文并多出空代码块。现闭合判定要求与开围栏同字符（```/~~~）、长度不短于开围栏且整行仅由该字符组成。`app/scripts/cas-regression.mjs` 增 4 条相邻围栏回归断言。验证：tsc、test:math、build 通过；Playwright mock 在连续/页面两种阅读模式均确认两个完整 WOLFRAM 卡、无泄漏段落或空代码块；tauri build 30.85 MiB，v0.13.45 已安装并启动。

- **Zotero 独立设置、CAS 输出直角、停靠坞速记与新建 Markdown v0.13.46（2026-12-30）**：`SettingsDialog.tsx` 拆出独立「Zotero」标签页，「WebDAV与同步」页只处理 WebDAV 连接、OCR/LLM 与同步；`index.css` 以 `.md-preview .cas-block .cas-result` 覆盖 `.md-preview pre` 的圆角，输出块改为 TinyTalk 风格直角。新增 `QuickNoteDialog.tsx`（文字 / 语音 / 扫描三种模式，可切换项目；文字保存到 `ideas/速记 ….md/速记 ….md` bundle，语音走 macOS 语音转写，扫描复用 `handwritingImport` + OCR，并自动切换打开新稿）与 `NewMarkdownDialog.tsx`（计算 / 笔记 / 想法 / 写作 / 文献五类图标入口，以 `<名称>.md/<名称>.md` bundle 创建），`Sidebar.tsx` 停靠坞新增两个按钮并接入弹窗。验证：tsc、test:math、build、桌面 Rust 434 passed / 17 ignored 通过；Playwright mock 覆盖 Zotero 标签、无空格 WebDAV 标签、三模式速记与新建 Markdown 弹窗、跨项目速记创建并自动切换打开、无 pageerror；tauri build 30.85 MiB，v0.13.46 已安装到 `/Applications/ResearchFusion.app` 并启动确认。

- **收藏侧栏与 WebDAV 手动同步重构 v0.13.42（2026-12-30）**：`app/src/components/Sidebar.tsx` 的收藏区移到「最近」之后成顶层分区，新增 `loadedTrees` 守卫避免切换项目空树清空收藏；`app/src/lib/manualSync.ts` 抽出 `runAllManualSync`/`queueManualSync`/`withSyncSnapshot`；新增 `ProjectSyncDialog.tsx`（停靠坞项目级三选一 popup）；`SyncDialog.tsx` 支持 `embedded` 并嵌入 Settings 的「WebDAV与同步」页（WebDAV 连接→OCR/LLM→同步）；App 去掉全局 SyncDialog 状态并把 StatusBar 同步图标移除。验证：tsc/build/test:math 通过；Playwright mock：收藏 2 项保留、popup 模式 3 个/项目选择可用、底部同步图标 0、设置内嵌区域存在且无 pageerror。

- **侧栏收藏补齐项目、目录与文献包 v0.13.44（2026-12-30）**：`Sidebar.tsx` 收藏区新增 `favoriteProjects` 行（★ + 「项目」），项目行与树内条目补 ★；目录、文件统一有「★ 收藏 / 取消收藏」菜单，文献包右键菜单加入收藏并可用 bundle 显示名、按 `bundleMd` 打开默认 Markdown；`favoriteRows` 递归解析项目树并处理跨项目目录/文献包，三个分区标题 11px→13px，空态提示同步更新。验证：tsc/build/test:math 通过，桌面 Rust 434 passed / 17 ignored；浏览器 mock 验证 Beta 项目收藏跨刷新持久、5 条收藏（项目/文档/目录/文献包）齐全、文献包收藏点击打开默认稿、标题 13px、三分区折叠/刷新保留、零 pageerror；tauri build 30.85 MiB，v0.13.44 已安装并启动确认真实侧栏「收藏」出现已收藏的 HandNotes 项目。
- **侧栏收藏可见性与三分区折叠 v0.13.43（2026-12-30）**：`Sidebar.tsx` 的「收藏」分区始终渲染（无收藏时显示点 ☆ 提示），`favAll` 按所有项目跨项目聚合，收藏目录通过补读的项目树识别，点击跨项目收藏会先切项目再打开；「收藏 / 最近 / 全部项目」三标题改为 `button.notion-sidebar-collapse`，点击中文文本折叠、`aria-expanded` 同步，状态持久化到 `researchfusion.sidebar.sections.v1`；「最近」空态也显示提示，「项目」标题改为「全部项目」，项目菜单文案「最爱」统一改「收藏」。验证：tsc/build/test:math、桌面 Rust 434 passed / 17 ignored 通过，浏览器 mock 覆盖空态可见、跨项目收藏、中文标题点击折叠/展开与刷新持久化，无 pageerror；tauri build 30.85 MiB，v0.13.43 已安装并启动确认。
- **CAS 三视图选区工具条与源码编辑补全/语法高亮 v0.13.48（2026-12-30）**：连续阅读和渲染编辑此前没有挂选区工具条；`EditorPane.tsx` 新增 `renderedSel`、`readRenderedSelection`（`readMdSelection` 取语义选区，`selectionContextFromDom` 获取上下文）以及 `handleRenderedHighlight`/`handleRenderedAddNote`/`handleRenderedAskAi`，并在 `.notion-page-body` / `.md-preview.md-live` 用 `setMdHighlightOverlay` 绘制 locator 高亮。`PaperReader.tsx` 的 `selectionContextFromDom` 导出并支持三种正文容器；`NotionPage` 在载入时应用 quote/locator 高亮，清理时移除 overlay。源码模式移植 TinyTalk 的 `casSyntax.ts`/`casCommands.ts` 为 `casCodeMirror.ts`：`LanguageDescription` 的 `StreamLanguage` 语法高亮、`casCompletionSource` 提供围栏内语言标签/关键字/内置函数/常用命令/模板补全，以及 `tlocalBadge` 显示注释里的 `t_local`/`t_shared` 标记；`EditorPane` 的 Markdown 扩展接入 `codeLanguages` 和补全 `override`，并给变量/运算符补了高亮样式。验证：tsc、test:math、build 通过；Playwright mock 覆盖连续/渲染编辑 CAS 选区工具条、locator 高亮重载恢复、源码补全与 t_local 徽标，以及 v0.13.47 源码选区回归，无 pageerror；Rust 434 passed / 17 ignored；tauri build 成功（30.86 MiB），v0.13.48 已安装到 `/Applications/ResearchFusion.app` 并启动确认。
- **停靠坞导入手写笔记图标 v0.13.49（2026-12-30）**：`Sidebar.tsx` 悬浮工具条最后一个「导入手写笔记」按钮改用 `lucide-react` 的 `Import` 图标（14px / strokeWidth 2），替换原来的内联文件加号 SVG；Playwright mock 验证 SVG class 为 `lucide lucide-import`，旧图标路径消失；`npm run tauri build` 成功（30.87 MiB），v0.13.49 已安装到 `/Applications/ResearchFusion.app` 并启动确认。
- **跨内核共享函数层、t_local 与 render:mathjs v0.13.50（2026-12-31）**：移植 TinyTalk 的共享函数表（`casShared.ts`：`ExecContext`、共享对象 IR、`sharedInjection`）与局部标记路由（`casLocalMarker.ts`），新增每文档 scope 的 `casRuntime.ts`（`prepareCasExecution` / `clearCasExecContext`，支持 Wolfram、SageMath、Octave、Python、Singular、Magma、FriCAS、GAP、OpenSCAD 9 个目标；Lean/Manim 不参与）。`casBlocks.ts` 运行前登记当前定义并注入共享函数，t_local 保持同内核粘性，t_shared 恢复共享。新增 `casMath.ts`（安装 mathjs）与 `casRender.ts`：`render:mathjs` 的 Wolfram `Plot`/`Plot3D` 与 SageMath `plot` 在发内核前截获为前端图形，`CasPlotView.tsx` 复用 TinyTalk `Plot2D`/`WolframPlot3D` 样式；`casBlocks.ts` 结果新增可选 `plot`。验证：tsc、test:math（新增 shared/t_local/render 断言）、build、Rust `434 passed / 17 ignored` 通过；Playwright mock 验证共享函数跨内核代码注入、局部隔离与 2D/3D 渲染，无 pageerror；`npm run tauri build` 成功（31.04 MiB），v0.13.50 已安装到 `/Applications/ResearchFusion.app` 并启动。当前共享表仅登记能通过 mathjs 编译的函数表达式；render 目前按整块图形语句解析，不是 TinyTalk 的逐语句多输出流。
- **iOS Reader 重新编译并同步围栏修复 v0.9.16（2026-12-30）**：重新运行 `node ios/ReaderSrc/build.mjs`，iOS `reader.bundle.js` 纳入桌面 v0.13.45 的相邻代码围栏解析修复（闭合围栏必须同字符、长度不短于开围栏且整行同字符，支持 `~~~` 和更长围栏），并重新编译 iPhone、iPad 共用的原生客户端。
- **运行账本、技能、证据引用与研究复盘 v0.13.51（2026-12-31）**：新增 `app/src-tauri/src/runs.rs`，在 `.researchfusion/runs/` 记录 CAS、证明体检、笔记草稿、研究复盘等运行与归档产物，并以 `rf-open-run` / `RunDialog` 查看；新增 `skills.rs` 的 5 个内置技能及项目 `.research/skills/<id>/SKILL.md` 覆盖机制，Agent 通过系统提示中的技能目录与 `load_skill` 调用。Agent 回复新增 `[S#]` 证据来源（`read_file`/`search_text`/`gather_context` 自动登记，回答收尾时转为链接与来源清单）与 `propose_plan` 工具；新增 `research_review` 四问复盘入口，报告进入提案中心并可追溯运行记录。另新增在线文献检索 `litsearch.rs`（arXiv / OpenAlex / PubMed）及 `LitSearchDialog`，以及原页裁剪证据图（保存到 bundle `evidence/` 并插入对应页）。iOS `ResearchFusionCore` 共享 `runs` / `skills` 并升到 v0.9.17。
- **空目录显示条目数 v0.13.54（2026-12-31）**：`Sidebar.tsx` 的计数条件改为所有目录（`it.kind === "dir"`）都显示 `children.length`；此前 `children.length > 0` 的守卫让 `ai-chats`、`computation`、`ideas`、`writing` 等空普通目录不显示数字，只剩 literature/notes 因 bundle 而显示 1/3。现在这些空目录显示 0。验证：tsc、test:math、build 通过；Playwright mock 覆盖 `ideas 0`、`writing 0` 与 `computation 1`、`literature 0`；三端构建与安装。
- **项目主页封面按钮专用样式 + 缩略图再增密 v0.13.59（2027-01-01）**：ProjectHome 封面按钮改用 `.rf-home-cover-edit`（常显、矩形、z-index:2）；缩略图正文 2.9px/行高 1.32、h1 4.7px、stack 高 220px，可见内容约为 v0.13.57 的 2.3×。v0.13.60 将按钮圆角改为 `var(--rf-radius-md)`（8px），符合 Notion 设计规范。
- **左上角 RF 徽标回到主页 v0.13.61（2027-01-01）**：RF 徽标改成按钮；点击回到项目主页（或欢迎页），并清空文件/目录画廊路由。
- **批注线程与单文件快照历史 v0.14.0（2027-01-01）**：`fusion.ts` 的 `FusionQuote` 增加 `id` / `anchor` / `thread`，新增 `AnnotationComment` / `AnnotationThread`、`loadAnnotations`、`ensureAnnotationThread`、`addAnnotationComment`、`setAnnotationResolved`、`sameAnnotation`；`addHighlight` 接收 anchor 并创建线程，旧引文自动补齐。新增 `AnnotationPanel.tsx` 用 `normOf` + `rangeFromLocator` 检查原文是否仍在，展示引用、评论与解决态；源码/渲染阅读/分页阅读的「加笔记」都改为自动建线程并打开面板（移除 `window.prompt`）。`GitDialog` 重写为可按当前文件过滤：Rust `search.rs::git_log_file` 用 `--follow` 列出重命名前历史，`bridge.ts::gitLogFile` 调用；读取提交时经 `gitShowNames` / `gitShowFile` 对比当前内容，可恢复并在本次会话内撤销恢复；保留全库视图。RF 徽标 `onHome` 清空 `activeRoot` 回欢迎页。验证：tsc、test:math、build、cargo test 451 passed / 17 ignored，Playwright 批注/历史/撤销冒烟通过；tauri build 31.34 MiB，v0.14.0 已安装。
- **参考文献核验 v0.15.0（2027-01-02）**：新增 `app/src-tauri/src/citation_verify.rs`（`citation_verify(references)` 命令）：`ParsedReference` 抽取 DOI/arXiv/PMID/ISBN 与作者-年份/GB/T 7714 字段；Crossref、DataCite、arXiv、PubMed、OpenAlex 线上查询；`CitationCandidate` 记录 `sources` / `via` / `matchedFields` / `differences` / `missing` 与 `fields` 逐字段状态；返回 `total/verified/needsReview/notFound` 和每条的 `checks` 查询轨迹。只以权威书目字段比对，不调用 LLM。`bridge.ts` 增加对应 `Citation*` 类型与 `citationVerify`。新 `CitationVerifyDialog.tsx` 支持预填/手工编辑、三态筛选、候选详情、逐字段对比、查询轨迹、复制 JSON，可从 EditorPane 页面菜单或全局命令面板打开。修复：年份推断剥离 URL/DOI/arXiv/PMID 标识符后再找，以免把 arXiv ID 中的 1706 误当年份；Crossref 年份按 `published-print` → `issued` → `published-online` 取值。验证：Rust 全量 456 passed / 18 ignored（含 5 个离线单测及 1 个真实网络 smoke，两条均 verified）、tsc、test:math、build、Playwright mock UI（引用核验菜单 → 预填 2 条 → 结果三态 tab → 复制报告 → 修改/错误重试 → Esc）通过；tauri build 31.51 MiB，v0.15.0 已安装。
- **项目主页封面「更换背景」常显 v0.13.58（2027-01-01）**：`.rf-home-cover .notion-cover-edit` 覆盖 hover-only 规则为 opacity:1，文案改为「更换背景」，右下角 12px/14px；点击打开 ProjectAppearanceDialog。
- **项目主页缩略图密排 v0.13.57（2027-01-01）**：`.rf-home-sheet` 内 `.rf-md-thumb` 正文 4.9px、h1 8.2px、h2 6.8px、h3–h6 5.5px，代码/表格/公式同步缩小；预览区可见内容约提升 3–4 倍。
- **项目主页 Notion 式封面与图标 v0.13.56（2027-01-01）**：删除 ProjectHome 的重复顶栏 trail 与 uppercase eyebrow；页头改为全宽 190px `.rf-home-cover`（`cover_data_url`，无封面时沿用默认 banner 网格/轨道装饰）＋ `.rf-home-icon` 项目图标（Tabler/字母回退）＋ 标题；`onEditAppearance` 接回既有的封面/图标 ProjectAppearanceDialog。
- **项目内容主页、目录整理与全局搜索 v0.13.55（2027-01-01）**：Quiet 阶段 1+2+3。新增 `ProjectHome.tsx`（侧栏项目名进入；3 层叠纸卡片；最多 3 个 Markdown 缩略预览；卡片/列表与排序；空目录）；`DirGallery` 支持 `proj_move` 跨目录拖拽/撤销与 `proj_trash` 回收站/恢复；`CmdPalette` 增加收藏/最近/当前项目 Markdown 全文（`index_search`，无索引则本地 `proj_read` 回退）、命中片段与翻页键；`App` 增加 Alt+Z 专注模式。版本 0.13.55。
- **侧栏目录计数与 CAS 运行记录恢复 v0.13.53（2026-12-31）**：`Sidebar.tsx` 对非 bundle 的直接子目录也显示 `children.length`（此前只 `isBundle &&` 显示，`computation` 这种只含 bundle 子目录的目录没有计数）。`kernel.rs` 在 `out.run_id` 后把运行 id 写入 `artifactDir/run_id.txt`，`casBlocks.ts` 的 `restoreCasState` 优先读它，旧产物缺失时按运行账本 `artifactDir` 回查（同轮恢复缓存 3 秒）；恢复的输出重新显示「运行 run-…」入口。验证：tsc、test:math、build、cargo test 450 passed / 17 ignored 通过；Playwright mock 覆盖目录计数、旧账本回查、run_id.txt 优先与点击 run link；tauri build 31.34 MiB，v0.13.53 已安装并启动确认。
- **文献检索去重与并发修复 v0.13.52（2026-12-31）**：`litsearch::dedupe_keep_best` 在按标题合并并回填 DOI、或合并后认识新标题别名时，会把新的 DOI / 规范化标题写回 `index_doi` / `index_title`，避免后续同论文重复出现；各来源改为 `std::thread::scope` 并行请求，并统一为 arXiv 优先的来源与展示顺序。命令面板与 `LitSearchDialog` 文案改为「arXiv 为主，另查 OpenAlex / PubMed 公开接口」；源码注释与用户代理中的误写 v0.14.0 更正为 v0.13.52；补全桌面 README 与 iOS README v0.9.17 记录。
- **问题驱动多轮文献检索与带理由评分 v0.16.0（2027-01-02）**：`litsearch.rs` 的 `search_literature_smart(query, limit, budget, sources, llm)` 通过 `local_query_plan` 或可选 LLM 生成 2/3/4 轮查询；每轮调用原 `search_literature` 并累积去重，返回 `steps`、候选统计和 `notes`。`local_rank` 给每条候选一个 0–10 分绝对相关性（0.50 覆盖 + 0.25 BM25 + 0.13 recency + 0.09 log 被引 + 0.03 source prior）并导出证据型 `reasons`；有 LLM 时重排并给理由，失败回退。`main.rs` 新增命令 `lit_search_smart`、`bridge.ts` 新增类型/调用。`LitSearchDialog.tsx` 重写为问题驱动 UI（预算、LLM 开关、检索路径/评分说明折叠、三态筛选、复制引用/问 AI 解读）；Esc 改为 window 监听。验证：tsc、test:math、build、Rust 458 passed / 19 ignored（含 live smoke）、Playwright mock smart UI 通过；tauri build v0.16.0 已安装。
