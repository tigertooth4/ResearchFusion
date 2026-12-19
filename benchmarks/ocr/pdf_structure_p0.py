#!/usr/bin/env python3
"""P0 原型：本地文本层 PDF → 结构化 Markdown（PyMuPDF span + 规则）。

定位：验证「不依赖云端也能拿到阅读序/标题/列表/表格」的收益与上限。
明确限制：不从字形重建 LaTeX 公式（数学文献仍需要 SoMark/Paddle 的视觉公式识别）。
运行环境：应用现有 venv（~/.researchfusion/venv-emphasis/bin/python，PyMuPDF ≥1.26）。

用法：
  python pdf_structure_p0.py input.pdf -o out.md
  python p0_compare.py input.pdf p0.md existing.md   # 与现有转换稿对比
"""

from __future__ import annotations

import argparse
import re
import sys
import time
from dataclasses import dataclass

import pymupdf

MATH_FONT = re.compile(
    r"(CMMI|CMSY|CMEX|MSAM|MSBM|Symbol|Math|STIX|XITS|Asana|LibertinusMath|TeXGyre|LM Roman)",
    re.I,
)
CJK_RE = re.compile(r"[\u3400-\u9fff]")
MATH_CHARS = set("=+−-±∑∫∂√∞≤≥≠≈∈∉⊂⊃→←↦·×÷^_{}()[]")
LIST_RE = re.compile(r"^(\d{1,2}[.)]\s|[-•▪◦]\s)")
REF_KEY_RE = re.compile(r"^\[[A-Za-z0-9][^\]]{0,24}\]")
PAGE_NO_RE = re.compile(r"^\d{1,4}$|^[ivxlcdm]{1,7}$", re.I)


@dataclass
class Line:
    text: str
    bbox: tuple[float, float, float, float]
    size: float
    bold: bool
    math: bool
    page_h: float
    page_w: float

    @property
    def y0(self) -> float:
        return self.bbox[1]

    @property
    def y1(self) -> float:
        return self.bbox[3]

    @property
    def x0(self) -> float:
        return self.bbox[0]

    @property
    def x1(self) -> float:
        return self.bbox[2]

    @property
    def cx(self) -> float:
        return (self.x0 + self.x1) / 2


@dataclass
class Table:
    bbox: tuple[float, float, float, float]
    md: str

    y0 = property(lambda self: self.bbox[1])
    y1 = property(lambda self: self.bbox[3])
    x0 = property(lambda self: self.bbox[0])
    x1 = property(lambda self: self.bbox[2])
    cx = property(lambda self: (self.bbox[0] + self.bbox[2]) / 2)


def norm(text: str) -> str:
    return " ".join(text.split())


def letters_ratio(text: str) -> float:
    if not text:
        return 0.0
    letters = sum(1 for c in text if c.isalpha() or CJK_RE.match(c))
    return letters / max(1, len(text.replace(" ", "")))


def math_ratio(text: str) -> float:
    if not text:
        return 0.0
    math = sum(1 for c in text if c in MATH_CHARS or c.isdigit())
    return math / max(1, len(text.replace(" ", "")))


def page_lines(page: pymupdf.Page) -> list[Line]:
    data = page.get_text("dict")
    out: list[Line] = []
    for block in data.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            spans = [s for s in line.get("spans", []) if s.get("text", "").strip()]
            if not spans:
                continue
            text = norm("".join(s.get("text", "") for s in spans))
            if not text:
                continue
            weights = [len(s.get("text", "").strip()) for s in spans]
            total_w = sum(weights) or 1

            def weighted(getter) -> float:
                return sum(getter(s) * w for s, w in zip(spans, weights)) / total_w

            x0 = min(s["bbox"][0] for s in spans)
            y0 = min(s["bbox"][1] for s in spans)
            x1 = max(s["bbox"][2] for s in spans)
            y1 = max(s["bbox"][3] for s in spans)
            size = weighted(lambda s: float(s.get("size", 0.0)))
            bold = weighted(lambda s: 1.0 if ("bold" in s.get("font", "").lower() or (s.get("flags", 0) & 16)) else 0.0) >= 0.5
            math = weighted(lambda s: 1.0 if MATH_FONT.search(s.get("font", "")) else 0.0) >= 0.4
            out.append(
                Line(
                    text=text,
                    bbox=(x0, y0, x1, y1),
                    size=size,
                    bold=bold,
                    math=math,
                    page_h=page.rect.height,
                    page_w=page.rect.width,
                )
            )
    return out


def drop_chrome(pages: list[list[Line]]) -> None:
    """页眉/页脚：顶部/底部 9% 带内、跨页重复的行与纯页码行丢弃。"""
    seen: dict[str, int] = {}
    for lines in pages:
        for ln in lines:
            if ln.y1 < ln.page_h * 0.09 or ln.y0 > ln.page_h * 0.91:
                seen[ln.text] = seen.get(ln.text, 0) + 1
    for pg in pages:
        keep = []
        for ln in pg:
            in_band = ln.y1 < ln.page_h * 0.09 or ln.y0 > ln.page_h * 0.91
            if in_band and (PAGE_NO_RE.fullmatch(ln.text) or seen.get(ln.text, 0) >= 3):
                continue
            keep.append(ln)
        pg[:] = keep


def body_size(pages: list[list[Line]]) -> float:
    hist: dict[float, int] = {}
    for lines in pages:
        for ln in lines:
            if ln.y1 < ln.page_h * 0.09 or ln.y0 > ln.page_h * 0.91 or ln.math:
                continue
            key = round(ln.size * 2) / 2
            hist[key] = hist.get(key, 0) + len(ln.text)
    if not hist:
        return 10.0
    return max(hist.items(), key=lambda kv: kv[1])[0]


def widest_gap(spans: list[tuple[float, float]], min_gap: float) -> tuple[float, float] | None:
    if len(spans) < 2:
        return None
    spans = sorted(spans)
    max_end = spans[0][1]
    best = None
    for start, end in spans[1:]:
        gap = start - max_end
        if gap >= min_gap and (best is None or gap > best[0]):
            best = (gap, (max_end + start) / 2)
        max_end = max(max_end, end)
    return best


def order_elements(elems: list, depth: int = 9) -> list:
    if len(elems) <= 1 or depth == 0:
        return sorted(elems, key=lambda e: (round(e.y0, 1), e.x0))
    page_w = getattr(elems[0], "page_w", 0) if isinstance(elems[0], Line) else 600
    vg = widest_gap([(e.x0, e.x1) for e in elems], max(12.0, page_w * 0.025))
    hg = widest_gap([(e.y0, e.y1) for e in elems], 4.0)
    if vg is None and hg is None:
        return sorted(elems, key=lambda e: (round(e.y0, 1), e.x0))
    if hg is None or (vg is not None and vg[0] >= hg[0]):
        cut = vg[1]
        first = [e for e in elems if e.cx < cut]
        second = [e for e in elems if e.cx >= cut]
    else:
        cut = hg[1]
        first = [e for e in elems if (e.y0 + e.y1) / 2 < cut]
        second = [e for e in elems if (e.y0 + e.y1) / 2 >= cut]
    if not first or not second:
        return sorted(elems, key=lambda e: (round(e.y0, 1), e.x0))
    return order_elements(first, depth - 1) + order_elements(second, depth - 1)


def table_markdown(page: pymupdf.Page, body_lines: list[Line]) -> tuple[list[Table], list[Line]]:
    try:
        found = page.find_tables().tables
    except Exception:
        found = []
    tables: list[Table] = []
    for tab in found:
        try:
            md = tab.to_markdown()
        except Exception:
            md = ""
        if md.strip():
            tables.append(Table(bbox=tuple(tab.bbox), md=md.strip()))
    if not tables:
        return [], body_lines
    kept = []
    for ln in body_lines:
        cx, cy = ln.cx, (ln.y0 + ln.y1) / 2
        if any(t.x0 - 4 <= cx <= t.x1 + 4 and t.y0 - 4 <= cy <= t.y1 + 4 for t in tables):
            continue
        kept.append(ln)
    return tables, kept


def is_heading(ln: Line, body: float) -> tuple[bool, int]:
    if ln.math or letters_ratio(ln.text) < 0.55:
        return False, 0
    if LIST_RE.match(ln.text) or REF_KEY_RE.match(ln.text):
        return False, 0
    short = len(ln.text) <= 110
    caps = ln.text.isupper() and len(ln.text) >= 4
    ratio = ln.size / body if body else 1.0
    if ratio >= 1.55:
        return True, 1
    if ratio >= 1.28:
        return True, 2
    if ratio >= 1.10 and short and not ln.text.rstrip().endswith((".", ";", ",")):
        return True, 3
    if caps and short:
        return True, 2
    if ln.bold and short and not ln.text.rstrip().endswith((".", ";", ",")) and ratio >= 1.0:
        return True, 3
    return False, 0


def join_lines(a: str, b: str) -> str:
    if not a:
        return b
    if a.endswith("-") and len(a) > 2 and a[-2].isalpha() and b[:1].islower():
        return a[:-1] + b
    if CJK_RE.match(a[-1]) or CJK_RE.match(b[0]):
        return a + b
    return f"{a} {b}"


def convert(pdf_path: str) -> tuple[str, dict]:
    started = time.perf_counter()
    doc = pymupdf.open(pdf_path)
    pages_lines: list[list[Line]] = [page_lines(p) for p in doc]
    drop_chrome(pages_lines)
    body = body_size(pages_lines)

    out: list[str] = []
    headings = 0
    tables_count = 0
    total = len(doc)
    for index, page in enumerate(doc):
        tables, lines = table_markdown(page, pages_lines[index])
        elems: list = [*lines, *tables]
        elems = order_elements(elems)
        out.append(f"<!-- page {index + 1} of {total} -->")
        out.append("")
        para: list[Line] = []

        def flush() -> None:
            nonlocal para
            if not para:
                return
            text = ""
            for ln in para:
                text = join_lines(text, ln.text)
            out.append(text.strip())
            out.append("")
            para = []

        for elem in elems:
            if isinstance(elem, Table):
                flush()
                out.append(elem.md)
                out.append("")
                tables_count += 1
                continue
            ln = elem
            heading, level = is_heading(ln, body)
            if heading:
                flush()
                out.append(f"{'#' * min(6, level + 1)} {ln.text}")
                out.append("")
                headings += 1
                continue
            if LIST_RE.match(ln.text) or REF_KEY_RE.match(ln.text):
                flush()
                out.append(ln.text)
                out.append("")
                continue
            if para:
                prev = para[-1]
                gap = ln.y0 - prev.y1
                same_region = abs(ln.cx - prev.cx) < max(80.0, ln.page_w * 0.25)
                close = gap <= max(6.0, ln.size * 1.7)
                if not (close and same_region):
                    flush()
            para.append(ln)
        flush()

    stats = {
        "pages": total,
        "headings": headings,
        "tables": tables_count,
        "body_size": round(body, 1),
        "elapsed": round(time.perf_counter() - started, 3),
    }
    return "\n".join(out).rstrip() + "\n", stats


def main() -> int:
    ap = argparse.ArgumentParser(description="P0 local PDF structure prototype")
    ap.add_argument("pdf")
    ap.add_argument("-o", "--output", required=True)
    args = ap.parse_args()
    md, stats = convert(args.pdf)
    with open(args.output, "w", encoding="utf-8") as fh:
        fh.write(md)
    print(
        f"pages={stats['pages']} headings={stats['headings']} tables={stats['tables']} "
        f"body={stats['body_size']}pt elapsed={stats['elapsed']}s → {args.output}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())