# ResearchFusion Markdown 渲染改进方案（mdast 归一化层）

> 来源：对 AFFiNE（github.com/toeverything/AFFiNE，BlockSuite）Markdown 子系统的调研。
> 日期：2026-12-09。性质：改进方案，非已实施代码。三个项目中本方案的改造深度最大，但收益也最大。

## 一、现状盘点（已验证的渲染链路）

- 渲染后端：marked + KaTeX 自研管线（非 remark 生态）。
- 两条链：
  - 编辑/源码视图：`renderMdHtml`（`markdownRender.ts`）直接渲染；
  - 阅读模式：`renderPaper`（`paper.ts`）先跑预处理链 `repairKeyCitations → unwrapMathCitations → sanitizeLegacyArtifacts → autoEquationRefs → stripLabels → normalizeCrossPageFences` → 按页切分 `renderSegment` → 围栏体走 `renderBlockBody → renderMdHtml(inlineTokens(...))`。
- 已沉淀的坑（全是同一根因的不同发作）：
  - v0.11.39：`sanitizeLegacyArtifacts` 规则 4 只看本行、无跨行 `$$` 开合态 → 多行 display 块收尾行 `\end{array} $$` 被误判重写 → array 整段裸出红字；
  - v0.11.39：`normalizeDisplayMath` 不认「`$$ X $$` 尾随文字」→ 数学态卡死吞掉后续所有行；
  - v0.11.44：`convertLatexDelims`（`\(...\)`/`\[...\]`）靠行状态机（inCode/inDisp 跟踪）+ 每行 `\\(`/`\\)` 个数配平，跨行场景保守跳过；
  - `String.replace` 替换串里 `$$` 是转义序列（必须函数形式 `() => "$$"`）；
  - 产品硬约束：页标永不插入 `$$...$$` 内部（切块公式 KaTeX 全挂）。

**根因归纳**：当前预处理链的每一步都是「行级正则 / 行状态机」，而 `$$...$$`、代码围栏、表格天然是**跨行块结构**。块结构用逐行状态机跟踪，边界组合必然持续漏（已经漏了 v0.11.39、v0.11.44 两轮，且每轮修复都新增状态分支，复杂度在滚雪球）。

## 二、AFFiNE 的解法和为什么对症

AFFiNE 的整条 markdown 管线建立在 mdast（remark 语法树）之上：

- 解析：`unified().use(remarkParse).use(remarkMath).use(remarkGfm)`（`blocksuite/affine/shared/src/adapters/markdown/markdown.ts`）；
- `$$...$$` 在 mdast 里是一个**单独的 `math` 节点**，开闭由 parser 保证，不存在「跨行状态」；
- 每个结构改写是一条独立规则：块级 `BlockMarkdownAdapterMatcher`（`toMatch` / `enter` / `leave`），行内 `MarkdownDeltaConverter` matcher——加规则不动管线；
- 自定义语法用 remark 插件（`remark-plugins/remark-callout.ts`）在 AST 层增改节点。

对 ResearchFusion 的意义：**把「行级状态机跟踪块结构」整体换成「parse 一次成树、在树上做 visitor 改写」**，上面四轮 bug 的那一类问题从机制上消失。

## 三、核心改进：引入 mdast 归一化层（P0，分两步）

在 `renderPaper` 预处理链**之前**插入一层 `normalizeViaMdast`：

```
md 文本
  → remark-parse + remark-math + remark-gfm     （解析成 mdast）
  → 规则 visitor 改写（matcher 注册表）
  → remark-stringify                              （输出标准 md）
  → 现有预处理链（逐步退役）→ renderSegment → marked/katex
```

### 第一步：迁三个故障大户

| 现有函数 | mdast 版规则 | 为什么根治 |
|---|---|---|
| `sanitizeLegacyArtifacts` 规则 4（$$ 残尾） | `math` 节点直接访问，残尾 = math 节点后跟裸 `$$` 文本节点，节点级改写 | 不需要跨行状态，parser 已保证开闭 |
| `normalizeDisplayMath`（同行闭合并带尾随文字） | inline 段落里的 `inlineMath` 节点 + 尾随文本兄弟节点，天然分开 | 开闭是节点属性不是行尾锚定 |
| `convertLatexDelims`（\(...\)/\[...\]） | 访问 `text`/`html` 节点改写定界符为 `$`/`$$`，或配置解析器扩展直接识别 | 删掉整个 inCode/inDisp 状态机；代码围栏在 mdast 里是 `code` 节点，天然豁免 |

### 第二步：matcher 化注册表 + 链上其余步骤

- 每条改写规则形如 `{ name, match(node), transform(node) }`，集中注册（仿 `BlockMarkdownAdapterMatcher`）。后续新增文献结构修复（新引用形态、新 front matter 字段处理）只加规则文件。
- `repairKeyCitations` / `unwrapMathCitations`（`$[W93]$` 剥壳，注意 `$[a,b]$` 矩阵不能误剥）/ `autoEquationRefs` / `stripLabels` / `normalizeCrossPageFences` 逐个评估迁移；剥壳类规则在 mdast 层反而是最简单的（`inlineMath` 节点 value 就是壳内容）。
- 旧函数保留至少一个版本，用开关（localStorage 或 build flag）可回滚。

### 关键设计约束

1. **页标安全变成免费性质**：mdast 中 `math` 节点的 value 不含 `<!-- page -->`，「页标永不进 $$」从人工守护的不变式变成结构保证。现有分页重建回归继续守。
2. **按页切分的落点**：页标在 mdast 里是 `html` 节点，可以在 AST 阶段就完成切分（按 `html` 节点边界拆成段数组），再 stringify 各段——`renderSegment` 的现有职责上移，反而消掉「按页切分后再渲染」的二次解析。
3. **stringify 保真**：remark-stringify 输出与手工 markdown 有格式差异（列表缩进、转义）。对策：保留现有 marked 渲染后端不动，归一化层只做「语义等价改写」；用 esbuild repro 配方（真源码 bundle + 用户真 note.md + grep katex-error）逐段 diff 新旧链输出。
4. **回归样本锁死**：v0.11.39 的 note.md（array 红字 + 105 行公式错乱）和 v0.11.44 的手写笔记（44 个 katex 块）做成持久夹具，新层必须零回归 + katex-error 计数不升才能切换。
5. **AI 质检范围不变**：归一化层只做渲染前规范化，不碰 AI 质检/一键修复的符号级范围红线。

### 验收清单

- [ ] 两个历史 bug 样本：katex-error = 0，katex 块数与旧链一致
- [ ] 阅读/源码/融合三视图同文档渲染 diff 为空（或仅预期差异）
- [ ] 分页重建：页标位置与 v2 算法输出一致，且结构上不可能落进 math 节点
- [ ] `convertLatexDelims` 的 inCode/inDisp 状态机整体删除
- [ ] 现有 Rust 侧 `cargo test` 全绿（本层纯前端，不动 Rust）

## 四、次要改进（P1）

- **导出侧复用**：markdown 导出/复制功能直接吃 mdast 树（按块过滤页标节点），不再用正则二次处理。
- **PDF 导出参考**：AFFiNE 仓库有完整的块树 → PDF 导出实现（`blocksuite/affine/shared/src/adapters/pdf/`，含字体子集、SVG 工具），若未来做「笔记导出 PDF」可对照。

## 五、明确不做

- 不替换 marked 渲染后端（KaTeX 输出布局、阅读视图样式均经用户验证）；
- 不引入 BlockSuite / Yjs / Lit；
- 不改 AI 质检符号级范围、不改分页机械重建的产品决策。

## 六、参考坐标（AFFiNE 仓库）

- 核心：`blocksuite/affine/shared/src/adapters/markdown/markdown.ts`（MarkdownAdapter：unified + ASTWalker + matcher 遍历）
- matcher 接口：`blocksuite/affine/shared/src/adapters/markdown/block-adapter.ts`、`delta-converter.ts`
- GFM：`blocksuite/affine/shared/src/adapters/markdown/gfm.ts`
- 预处理：`blocksuite/affine/shared/src/adapters/markdown/preprocessor.ts`
- 自定义 remark 插件范例：`blocksuite/affine/shared/src/adapters/markdown/remark-plugins/remark-callout.ts`
- 公式块 mdast 互转：`blocksuite/affine/blocks/latex/src/adapters/markdown/markdown.ts`（`math` 节点映射的最小范例）
- PDF 导出参考：`blocksuite/affine/shared/src/adapters/pdf/`
