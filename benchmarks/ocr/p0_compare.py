#!/usr/bin/env python3
"""P0 对比：PDF 原生文本 vs 本地结构稿 vs 现有转换稿（SoMark/Paddle）。

用法：
  python p0_compare.py input.pdf p0.md existing.md
指标：
  coverage  PDF 原生文本 token 被 Markdown 覆盖的比例（与 .rfocr 审计同一 token 口径）
  headings  Markdown 标题数量
  tables    GFM 管道表 / HTML 表数量
  math      `$` 定界符数量（LaTeX 公式能力；文本层原型预期为 0）
  anchors   `<!-- page N of M -->` 页锚数量
  refs      以 [Key] 开头的参考文献条目行数
"""

import re
import sys

import pymupdf

CJK = re.compile(r"[\u3400-\u9fff]")


def tokens(text: str) -> set[str]:
    out: set[str] = set()
    run = []
    for ch in text:
        if ch.isascii() and ch.isalnum():
            run.append(ch.lower())
            continue
        if len(run) >= 2:
            out.add("".join(run))
        run = []
        if CJK.match(ch):
            out.add(ch)
    if len(run) >= 2:
        out.add("".join(run))
    return out


def strip_anchors(md: str) -> str:
    return re.sub(r"<!--\s*page\s+\d+\s+of\s+\d+\s*-->", "", md)


def metrics(pdf: str, md_path: str) -> dict:
    doc = pymupdf.open(pdf)
    pdf_text = "".join(page.get_text() for page in doc)
    pdf_tokens = tokens(pdf_text)
    md = open(md_path, encoding="utf-8").read()
    body = strip_anchors(md)
    md_tokens = tokens(body)
    missing = pdf_tokens - md_tokens
    return {
        "coverage": 1.0 if not pdf_tokens else 1.0 - len(missing) / len(pdf_tokens),
        "chars": len(md),
        "headings": sum(1 for line in md.splitlines() if re.match(r"^#{1,6}\s", line)),
        "tables": len(re.findall(r"^\|.*\|\s*$|^<table", md, re.M)),
        "math": md.count("$"),
        "anchors": len(re.findall(r"<!--\s*page\s+\d+\s+of\s+\d+\s*-->", md)),
        "refs": len(re.findall(r"^\[[A-Za-z0-9][^\]]{0,24}\]", md, re.M)),
        "pdf_tokens": len(pdf_tokens),
    }


def main() -> int:
    if len(sys.argv) != 4:
        print(__doc__)
        return 2
    pdf, p0_md, existing_md = sys.argv[1:4]
    rows = [("P0 local", metrics(pdf, p0_md)), ("existing", metrics(pdf, existing_md))]
    print(f"PDF tokens: {rows[0][1]['pdf_tokens']}\n")
    print("| variant | coverage | chars | headings | tables | math$ | anchors | refs |")
    print("|---|---|---|---|---|---|---|---|")
    for name, m in rows:
        print(
            f"| {name} | {m['coverage'] * 100:.1f}% | {m['chars']} | {m['headings']} | "
            f"{m['tables']} | {m['math']} | {m['anchors']} | {m['refs']} |"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())