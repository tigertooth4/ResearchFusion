# OCR 回归基准（阶段 4）

`manifest.json` 描述一组真实文献目录的**确定性断言**。PDF 与转换稿不随仓库分发（体量与版权），
基准直接在本地项目库上运行：

```bash
cd app/src-tauri
RF_OCR_BENCH_ROOT="/Users/lxj/SourceCodes/ResearchFusion/Test" \
  cargo test ocr_quality::tests::ocr_benchmark -- --ignored --nocapture
```

根目录下按 `manifest.entries[].project` 拼接项目，再审计 `dir`。每条断言：

| 字段 | 含义 |
| --- | --- |
| `minCoverage` | PDF 原生文本覆盖率下限（0–1） |
| `maxBackwardJumps` | XY-Cut 期望阅读序下的倒退处数上限 |
| `maxChromeLeftovers` | 最终稿中残留跑动页眉/页脚行数上限 |
| `exactPageCount` | Markdown 最大页号必须等于 PDF 物理页数 |

输出为 Markdown 表格；任一断言失败测试退出非零。修改分页 / 阅读序 / 图注 / chrome 逻辑后先跑
这份基准；新增样本文献时在 `manifest.json` 加一条并填实测阈值（宁松勿假绿）。