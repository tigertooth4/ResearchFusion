#!/usr/bin/env python3
"""P0.5 原型：LaTeX 排版 PDF 的行内公式检测与轻度重建（PyMuPDF span）。

思路：
- 数学字体（CMMI/CMSY/CMEX/STIX…）作为锚点；
- 相邻 CMR 文本中的数学中性片段（数字/运算符/括号）并入；
- 8pt/6pt + 基线偏移 → 上/下标；
- Unicode 符号 → 常用 LaTeX 命令；
- 只重建“高置信”的简单行内公式，复杂结构（分数/矩阵/重音）不强行转换。

用法：python pdf_inline_math_p0.py input.pdf --pages 2 --show 8
"""

from __future__ import annotations

import argparse
import re
import unicodedata

import pymupdf

MATH_FONT = re.compile(r"(CMMI|CMSY|CMEX|MSAM|MSBM|Symbol|.*Math|STIX|XITS|Asana|LibertinusMath|TeXGyre)", re.I)
PROSE_FONT = re.compile(r"(CMR|NimbusRom|Times|LibertinusSerif|TeXGyreTermes|LM Roman)", re.I)
NEUTRAL_LEAD = re.compile(r"^[\s0-9=+\-−,.;:()\[\]{}|/<>]+")
NEUTRAL_TAIL = re.compile(r"[\s0-9=+\-−,.;:()\[\]{}|/<>]+$")

SYMBOLS = {
    "≥": r"\ge", "≤": r"\le", "≠": r"\ne", "≈": r"\approx", "∈": r"\in", "∉": r"\notin",
    "⊗": r"\otimes", "⊕": r"\oplus", "∂": r"\partial", "∑": r"\sum", "∫": r"\int",
    "∞": r"\infty", "→": r"\to", "←": r"\leftarrow", "↦": r"\mapsto", "×": r"\times",
    "·": r"\cdot", "−": "-", "√": r"\surd", "⊂": r"\subset", "⊃": r"\supset",
    "ϕ": r"\phi", "φ": r"\phi", "ψ": r"\psi", "α": r"\alpha", "β": r"\beta", "γ": r"\gamma",
    "δ": r"\delta", "ε": r"\varepsilon", "ǫ": r"\epsilon", "λ": r"\lambda", "μ": r"\mu",
    "ν": r"\nu", "π": r"\pi", "ρ": r"\rho", "σ": r"\sigma", "τ": r"\tau", "ω": r"\omega",
    "Γ": r"\Gamma", "Δ": r"\Delta", "Σ": r"\Sigma", "Φ": r"\Phi", "Ψ": r"\Psi", "Ω": r"\Omega",
}


def latexify(text: str) -> str:
    out = []
    for ch in unicodedata.normalize("NFKC", text):
        if ch in SYMBOLS:
            out.append(SYMBOLS[ch] + " ")
        elif ch == "′":
            out.append("'")
        else:
            out.append(ch)
    return "".join(out)


class Piece:
    __slots__ = ("text", "math", "size", "origin_y")

    def __init__(self, text, math, size, origin_y):
        self.text = text
        self.math = math
        self.size = size
        self.origin_y = origin_y


def split_prose_span(text: str, size: float, origin_y: float, before_math: bool, after_math: bool) -> list[Piece]:
    pieces: list[Piece] = []
    lead = ""
    tail = ""
    mid = text
    if before_math:
        m = NEUTRAL_LEAD.match(mid)
        if m:
            lead = m.group(0)
            mid = mid[m.end():]
    if after_math:
        m = NEUTRAL_TAIL.search(mid)
        if m:
            tail = m.group(0)
            mid = mid[: m.start()]
    if lead:
        pieces.append(Piece(lead, True, size, origin_y))
    if mid:
        pieces.append(Piece(mid, False, size, origin_y))
    if tail:
        pieces.append(Piece(tail, True, size, origin_y))
    return pieces


def line_pieces(line: dict) -> list[Piece]:
    spans = [s for s in line.get("spans", []) if s.get("text")]
    kinds = []
    for s in spans:
        font = s.get("font", "")
        if MATH_FONT.search(font):
            kinds.append("math")
        elif PROSE_FONT.search(font):
            kinds.append("prose")
        else:
            kinds.append("other")
    pieces: list[Piece] = []
    for i, s in enumerate(spans):
        text = s.get("text", "")
        size = float(s.get("size", 0.0))
        oy = float(s.get("origin", (0.0, 0.0))[1])
        kind = kinds[i]
        if kind == "math":
            pieces.append(Piece(text, True, size, oy))
            continue
        prev_math = i > 0 and kinds[i - 1] == "math"
        next_math = i + 1 < len(spans) and kinds[i + 1] == "math"
        if kind == "prose":
            pieces.extend(split_prose_span(text, size, oy, prev_math, next_math))
            continue
        # 未知字体：接近数学符号才并入
        if prev_math or next_math:
            pieces.append(Piece(text, True, size, oy))
        else:
            pieces.append(Piece(text, False, size, oy))
    return pieces


def render_math_run(pieces: list[Piece], base_size: float) -> str:
    out = []
    i = 0
    while i < len(pieces):
        p = pieces[i]
        size = p.size or base_size
        script = size < base_size * 0.86
        if not script:
            out.append(latexify(p.text))
            i += 1
            continue
        dy = p.origin_y - (pieces[i - 1].origin_y if i else p.origin_y)
        is_sup = dy < -0.8
        kind = "^" if is_sup else "_"
        group = []
        j = i
        while j < len(pieces) and (pieces[j].size or base_size) < base_size * 0.86:
            group.append(latexify(pieces[j].text))
            j += 1
        out.append(f"{kind}{{{''.join(group)}}}")
        i = j
    text = "".join(out)
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"^-|\s-", "-", text)
    # 尾随标点移出公式
    trailing = ""
    m = re.search(r"[,.;:]+$", text)
    if m and not text.endswith("}"):
        trailing = m.group(0)
        text = text[: m.start()]
    return f"${text}${trailing}" if text else ""


def convert_line(line: dict) -> str:
    pieces = line_pieces(line)
    if not pieces:
        return ""
    math_sizes = [p.size for p in pieces if p.math and p.size > 0]
    base_size = max(math_sizes) if math_sizes else max((p.size for p in pieces), default=10)
    out: list[str] = []
    run: list[Piece] = []

    def flush() -> None:
        nonlocal run
        if run:
            text = "".join(p.text for p in run)
            if re.search(r"[A-Za-z0-9\u0370-\u03ff]", text):
                out.append(render_math_run(run, base_size))
            else:
                out.append("".join(p.text for p in run))
            run = []

    for p in pieces:
        if p.math:
            run.append(p)
        else:
            flush()
            out.append(p.text)
    flush()
    return re.sub(r"\s{2,}", " ", "".join(out)).strip()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("pdf")
    ap.add_argument("--pages", default="1-3")
    ap.add_argument("--show", type=int, default=6)
    args = ap.parse_args()
    start, _, end = args.pages.partition("-")
    first = int(start) - 1
    last = int(end or start)
    doc = pymupdf.open(args.pdf)
    shown = 0
    for pno in range(first, min(last, doc.page_count)):
        page = doc[pno]
        print(f"--- page {pno + 1}")
        for block in page.get_text("dict").get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                text = convert_line(line)
                if "$" in text and shown < args.show:
                    print(text)
                    shown += 1
        if shown >= args.show:
            break
    return 0


if __name__ == "__main__":
    raise SystemExit(main())