#!/usr/bin/env python3
"""PDF → Markdown 字体强调还原（借鉴 easyread 的 emphasis.py + textplace.py）。

从 PDF 字体层提取粗体/斜体 run（PyMuPDF span flags），用「压缩上下文唯一匹配」
把 **…** / *…* 标记插回转换后的 Markdown。数学字体、整行同式（标题）、代码块、
数学区、HTML 注释内的候选一律跳过。best-effort：任何异常都不改文件、退出 0。

用法: pdf_emphasis.py <pdf> <md>
      pdf_emphasis.py <pdf> --page-texts
      pdf_emphasis.py <pdf> --coverage-texts
第一种模式 stdout 最后一行输出 JSON 统计 {"items": N, "placed": M}；
--page-texts 模式输出物理分页真源 {"pages": [[候选行...], ...]}
（引擎 JSON 分块不可信时，Rust 侧用它重建 <!-- page N of M --> 锚点）。
--coverage-texts 模式输出全部原生文本行，仅供只读覆盖审计，不改写 Markdown。
"""
from __future__ import annotations  # v0.10.86：注解全部惰性化——mac 自带 Python 3.8/3.9 运行 `str | None`、list[...] 注解直接 TypeError

import json
import re
import sys

try:
    import pymupdf as fitz
except ImportError:
    import fitz

# 数学字体：其中的粗/斜只是公式字形，永不生成标记
_MATH_FONT = re.compile(
    r"CMMI|CMSY|CMEX|CMBSY|MSAM|MSBM|Math|Symbol|rsfs|EUFM|EURM|EUSM|"
    r"wasy|stmary|esint|TXMI|TXSY|TXEX|PXMI|PXSY|PXEX|NTXMI|NTXSY",
    re.IGNORECASE,
)
_BOLD_FONT = re.compile(r"bold|black|heavy|demi|CMBX|CMB\d|Medi(?!um)", re.IGNORECASE)
_ITALIC_FONT = re.compile(r"ital|oblique|CMTI|CMSL", re.IGNORECASE)

CONTEXT = 24  # 压缩上下文长度（与 easyread 一致）
_LEAD_TRIM = "^\u2000-\u206f| \t\"'‘’“”`"
_TRAIL_TRIM = _LEAD_TRIM + ".,;:!?…·"
# 定理类环境引导词：其粗/斜体由阅读模式块样式统一呈现，不再插 **/* 标记；
# 引导词行之后窗口内的斜体陈述体行同样跳过
_ENV_HEADER = re.compile(
    r"^\s*(?:Theorem|Lemma|Corollary|Proposition|Definition|Remark|Examples?"
    r"|Assumption|Conjecture|Claim|Fact|Proof|Notation|Problem|Question)"
    r"(?=[\s\d.():,;]|$)"
)
_LIGATURES = {"\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl"}
# v0.10.89：罗马数字跑版节标题行行首（罗马数字 + 句点 + 空白 + 非空白）——
# 这类行整行近 100% 粗体，被 ≥70% 同式规则当成页眉整体抑制，黑体标题全丢（用户实测）。
# 与转换期 promote_runin_headings 的行首形态保持一致（此处仅作字体抑制豁免，不拆行）。
_RUNIN_HEAD = re.compile(r"^\s*X{0,2}(?:IX|IV|V?I{0,3})\.\s+\S")
_QUOTES = {"\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'", "\u2032": "'",
           "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u201f": '"',
           "\u2013": "-", "\u2014": "-", "\u2212": "-", "\u2010": "-",
           "\u2011": "-", "\u2012": "-", "\u2015": "-", "\u2016": "-", "\u2026": "."}


def norm_char(c: str) -> str:
    if c in _LIGATURES:
        return _LIGATURES[c]
    if c in _QUOTES:
        return _QUOTES[c]
    if c == "\u00a0":
        return " "
    return c


def squash_char(c: str) -> str | None:  # PEP 604 联合类型需 3.10+，靠 __future__ 注解惰性化兼容 3.8/3.9
    """压缩视图：丢空白、'*'、'$' 与掩码；返回 None 表示丢弃。1:1 映射保证位置对齐。"""
    c = norm_char(c)
    if c.isspace() or c in "*$\x00":
        return None
    return c


def span_style(span) -> str:
    font = span.get("font", "")
    if _MATH_FONT.search(font):
        return ""
    flags = span.get("flags", 0)
    bold = bool(flags & 16) or bool(_BOLD_FONT.search(font))
    italic = bool(flags & 2) or bool(_ITALIC_FONT.search(font))
    if bold and italic:
        return "bi"
    if bold:
        return "b"
    if italic:
        return "i"
    return ""


class Item:
    __slots__ = ("needle", "before", "style")

    def __init__(self, needle: str, before: str, style: str):
        self.needle = needle
        self.before = before  # 已压缩的前文（≤CONTEXT 字符）
        self.style = style


def runs_from_line(
    chars: list[tuple[str, str]], prev_sq: str, suppress: bool, runin_ok: bool = False
) -> tuple[list[Item], list[tuple[str, str]]]:
    """从一行 (char, style) 提取强调 item；prev_sq 为前文压缩串（跨行上下文）。
    suppress=True（环境引导词/陈述体行）不产出标记，但仍记录 run 供 LLM 环境识别。
    runin_ok=True（罗马数字跑版节标题行，v0.10.89）豁免整行同式抑制——跑版标题行
    天生接近整行粗体，不豁免则黑体标题永远丢标记（Dubrovin–Novikov 实测）。
    返回 (items, all_runs)。"""
    all_runs: list[tuple[str, str]] = []
    sq_chars = [squash_char(c) for c, _ in chars]
    sq_len = sum(1 for s in sq_chars if s)
    styled_len = sum(1 for s, (_, sty) in zip(sq_chars, chars) if s and sty)
    # 整行 ≥70% 同式（定理整句斜体、页眉、AMS 分类行）→ 不加标记
    if sq_len >= 12 and styled_len >= 0.7 * sq_len and not runin_ok:
        suppress = True
    # 切 run：仅在式样变化处断开（空白不打断）
    runs: list[tuple[str, int, int]] = []
    i, n = 0, len(chars)
    while i < n:
        st = chars[i][1]
        if not st:
            i += 1
            continue
        j = i
        while j < n and chars[j][1] == st:
            j += 1
        runs.append((st, i, j))
        i = j
    # 合并同式小间隔（行间/行间插入的单个数学变量、序号）
    merged: list[tuple[str, int, int]] = []
    for st, a, b in runs:
        if merged and merged[-1][0] == st:
            _pst, _pa, pb = merged[-1]
            gap_sq = sum(1 for c, _ in chars[pb:a] if squash_char(c))
            if gap_sq <= 2:
                merged[-1] = (_pst, _pa, b)
                continue
        merged.append((st, a, b))
    out: list[Item] = []
    for st, a, b in merged:
        run = "".join(c for c, _ in chars[a:b])
        needle = run.strip(_LEAD_TRIM).strip(_TRAIL_TRIM)
        # v0.10.89：截断不得在词中间——断在词中的 needle 永远匹配不上 place() 的
        # 整词 guard（Dubrovin–Novikov 实测："…Bogolyubov-Whitman averag" 60 字符截断
        # 致整词 guard 恒拒，跑版节标题粗体全部丢失）。退到最后一个空格处截断。
        if len(needle) > 60:
            sp = needle.rfind(" ", 0, 61)
            if sp >= 24:
                needle = needle[:sp]
            else:
                needle = needle[:60]
        # 至少含 2 个连续字母才加标记
        if len(needle) >= 2 and re.search(r"[^\W\d_]{2,}", needle):
            all_runs.append((st, needle[:60]))
            if suppress:
                continue
            lead = len(run) - len(run.lstrip(_LEAD_TRIM))
            local = "".join(squash_char(c) or "" for c, _ in chars[: a + lead])
            before = (prev_sq + local)[-CONTEXT:]
            out.append(Item(needle, before, st))
    return out, all_runs


def extract_items(pdf_path: str) -> tuple[list[Item], list[tuple[str, str]]]:
    """返回 (标记候选, 全部字体 run)。后者含被抑制行，供 LLM 识别定理环境。"""
    doc = fitz.open(pdf_path)
    items: list[Item] = []
    all_runs: list[tuple[str, str]] = []
    prev_sq = ""
    env_window = 0  # 环境引导词行后的陈述体窗口（行数）
    for page in doc:
        d = page.get_text("dict")
        for block in d.get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                chars: list[tuple[str, str]] = []
                for span in line.get("spans", []):
                    style = span_style(span)
                    for ch in span.get("text", ""):
                        chars.append((norm_char(ch), style))
                if not chars:
                    continue
                line_text = "".join(c for c, _ in chars)
                sq_len = sum(1 for c, _ in chars if squash_char(c))
                styled_len = sum(1 for c, s in chars if s and squash_char(c))
                if _ENV_HEADER.match(line_text):
                    env_window = 8  # 引导词行：抑制 + 打开陈述体窗口
                    suppress = True
                elif env_window > 0:
                    if sq_len >= 12 and styled_len >= 0.5 * sq_len:
                        suppress = True  # 陈述体行
                        env_window -= 1
                    else:
                        env_window = 0
                        suppress = False
                else:
                    suppress = False
                # v0.10.89：罗马数字跑版节标题行（"II. The Hamiltonian formalism…"）豁免
                # 整行同式抑制——页眉行豁免（_ENV_HEADER/窗口在前、此处 env_window 必为 0）
                runin_ok = (
                    env_window == 0
                    and _RUNIN_HEAD.match(line_text) is not None
                )
                kept, runs = runs_from_line(chars, prev_sq, suppress, runin_ok)
                items.extend(kept)
                all_runs.extend(runs)
                line_sq = "".join(squash_char(c) or "" for c, _ in chars)
                prev_sq = (prev_sq + line_sq)[-3 * CONTEXT :]
    return items, all_runs


def mask_md(md: str) -> tuple[list[bool], list[bool]]:
    """返回 (drop, math_zone)：drop=HTML 注释/代码围栏（保留在输出、压缩时丢弃），
    math_zone=$…$ 区（候选拒入）。输出文本始终保留原 md 字符。"""
    n = len(md)
    drop = [False] * n
    math_zone = [False] * n
    for m in re.finditer(r"<!--.*?-->", md, re.DOTALL):
        for k in range(m.start(), m.end()):
            drop[k] = True
    for m in re.finditer(r"^```.*?^```", md, re.MULTILINE | re.DOTALL):
        for k in range(m.start(), m.end()):
            drop[k] = True
    for m in re.finditer(r"\$\$.*?\$\$", md, re.DOTALL):
        for k in range(m.start(), m.end()):
            math_zone[k] = True
    for m in re.finditer(r"(?<!\$)\$(?!\$)(?:(?!\$).)*?\$", md, re.DOTALL):
        for k in range(m.start(), m.end()):
            math_zone[k] = True
    return drop, math_zone


def render(needle: str, style: str) -> str:
    if style == "b":
        return f"**{needle}**"
    if style == "i":
        return f"*{needle}*"
    return f"***{needle}***"


def place(md: str, items: list[Item]) -> tuple[str, int]:
    drop, math_zone = mask_md(md)
    n = len(md)
    # 压缩视图与原位置映射（drop 区不进压缩视图）
    sq: list[str] = []
    orig: list[int] = []
    for i, c in enumerate(md):
        if drop[i]:
            continue
        s = squash_char(c)
        if s is not None:
            sq.append(s)
            orig.append(i)
    # 行首 '#' 位置集合（标题行不加标记）
    heading_line_start = set()
    for m in re.finditer(r"(?m)^#+.*$", md):
        heading_line_start.add(m.start())
    line_of = [0] * n
    cur = 0
    for i, c in enumerate(md):
        line_of[i] = cur
        if c == "\n":
            cur = i + 1

    insertions: list[tuple[int, int, str]] = []  # 原始坐标 (a, b, mark)
    placed = 0
    cursor = 0  # 原文字符索引（md 不被修改，坐标系恒定）
    norm_md = "".join(norm_char(c) for c in md)  # 1:1 规范化，位置不变
    for it in items:
        want = it.before
        min_score = min(8, len(want))
        # 候选：整词 + 边界无 *（guard）
        pat = re.compile(
            r"(?<![\w*])" + re.escape(it.needle) + r"(?![\w*])"
        )
        best = None  # (score, -a, a, b)
        second = -1
        for m in pat.finditer(norm_md, max(cursor, 0)):
            a, b = m.start(), m.end()
            if any(math_zone[a:b]):
                continue
            if line_of[a] in heading_line_start:
                continue
            # 压缩坐标：a 之前的压缩字符数 + 候选自身的压缩长度
            lo, hi = 0, len(orig)
            while lo < hi:
                mid = (lo + hi) // 2
                if orig[mid] < a:
                    lo = mid + 1
                else:
                    hi = mid
            if lo >= len(orig) or orig[lo] != a:
                continue  # 起点落在 drop 区（注释/代码围栏）内
            sa = lo
            cand_sq = "".join(squash_char(c) or "" for c in norm_md[a:b])
            sb = sa + len(cand_sq)
            if sb > len(sq):
                continue
            have = "".join(sq[max(0, sa - 3 * CONTEXT):sa])
            # 上下文必须逐字符一致，且首个相异字符须在 needle 边界上（防错配）
            ok = True
            for t in range(min(len(have), len(want))):
                if have[len(have) - 1 - t] != want[len(want) - 1 - t]:
                    if t < len(cand_sq):
                        ok = False
                    break
            if not ok:
                continue
            score = 0
            lim = min(len(have), len(want))
            for k in range(1, lim + 1):
                if have[-k:] == want[-k:]:
                    score = k
                else:
                    break
            if score >= min_score:
                key = (score, -a)
                if best is None or key > (best[0], best[1]):
                    second = best[0] if best else -1
                    best = (score, -a, a, b)
                else:
                    second = max(second, score)
        if best is None:
            continue
        if best[0] <= second and len(it.needle) >= 16:
            continue  # 长 needle 不唯一 → 跳过；短 needle 取最佳候选
        _, _, a, b = best
        insertions.append((a, b, render(norm_md[a:b], it.style)))
        placed += 1
        cursor = b  # 坐标系为原始 md，不变
    # 按原始坐标重建（splice 会移位，必须最后统一应用）
    parts: list[str] = []
    last = 0
    for a, b, mark in sorted(insertions):
        parts.append(md[last:a])
        parts.append(mark)
        last = b
    parts.append(md[last:])
    return "".join(parts), placed


def line_styles(pdf_path: str) -> list[list]:
    """逐文本行的字体式样，供 Rust 侧确定性划分定理环境范围（v0.10.34）。

    数学字体的字符不计入（公式行自然消失=中性行，不打断环境）。返回
    [[italic_ratio, text], ...]，仅含有效字符 ≥4 的行；text 截断 100 字符。
    定理/命题/引理等的陈述体通常为斜体（ratio 高），正文为罗马体（ratio≈0），
    以此把「定理之后的内容」与定理陈述区分开。
    """
    doc = fitz.open(pdf_path)
    out: list[list] = []
    for page in doc:
        for block in page.get_text("dict").get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                elig = 0
                ital = 0
                txt = ""
                for span in line.get("spans", []):
                    font = span.get("font", "")
                    if _MATH_FONT.search(font):
                        continue
                    st = span.get("text", "")
                    ital_flag = bool(span.get("flags", 0) & 2) or bool(_ITALIC_FONT.search(font))
                    for ch in st:
                        if ch.isspace():
                            continue
                        elig += 1
                        if ital_flag:
                            ital += 1
                    txt += st
                if elig >= 4:
                    out.append([round(ital / elig, 2), "".join(norm_char(c) for c in txt).strip()[:100]])
    return out


def _sq_norm(s: str) -> str:
    """页眉判定用的归一化：弯引号/连字符统一 + 去空白 + 小写。"""
    return "".join(
        (squash_char(norm_char(c)) or "") for c in s
    ).lower()


def coverage_texts(pdf_path: str) -> list[list[str]]:
    """逐页提取原生文本行，供 PDF → Markdown 覆盖审计（只读，不改写任何文件）。"""
    doc = fitz.open(pdf_path)
    raw: list[list[str]] = []
    for page in doc:
        lines: list[str] = []
        for block in page.get_text("dict").get("blocks", []):
            if block.get("type") != 0:
                continue
            for line in block.get("lines", []):
                text = "".join(sp.get("text", "") for sp in line.get("spans", []))
                text = "".join(norm_char(c) for c in text).strip()
                if len(text) >= 3:
                    lines.append(text)
        raw.append(lines)
    return raw


def page_texts(pdf_path: str) -> list[list[str]]:
    """物理分页真源：逐页提取页首定位候选行。

    - 跳过纯页码行（阿拉伯/罗马数字）与过短行；
    - 在 ≥2 页的前两行出现的行视为页眉/页脚，降级到候选尾部；
    - 每页保留 ≤6 个候选，优先较长的行（信息量大、唯一性好）。
    """
    raw = coverage_texts(pdf_path)
    head_count: dict[str, int] = {}
    # 页眉统计不含第 1 页：第 1 页的首行是真实页首（标题/作者），不能因与后续
    # 页运行页眉同文而降级（否则第 1 个候选落到次行，标题被挤出 page 1 块）
    for lines in raw[1:]:
        for h in lines[:2]:
            key = _sq_norm(h)
            if key:
                head_count[key] = head_count.get(key, 0) + 1
    pages: list[list[str]] = []
    for lines in raw:
        cands: list[str] = []
        demoted: list[str] = []
        for t in lines:
            sq = "".join(c for c in t if not c.isspace())
            if len(sq) < 4:
                continue
            if re.fullmatch(r"\d+|[IVXLCDM]+", sq, re.IGNORECASE):
                continue  # 纯页码
            if head_count.get(_sq_norm(t), 0) >= 2:
                demoted.append(t)  # 页眉/页脚：可作兜底，但排在正文候选之后
            else:
                cands.append(t)
        # 保持页面阅读顺序：首个非页眉候选即该页真正的页首，重建锚点最准
        pages.append((cands + demoted)[:6])
    return pages


def main() -> None:
    if len(sys.argv) != 3:
        print(json.dumps({"error": "usage: pdf_emphasis.py <pdf> <md|--page-texts|--coverage-texts>"}))
        return
    pdf_path = sys.argv[1]
    if sys.argv[2] == "--page-texts":
        try:
            print(json.dumps({"pages": page_texts(pdf_path)}))
        except Exception as e:
            print(json.dumps({"error": str(e)[:200]}))
        return
    if sys.argv[2] == "--coverage-texts":
        try:
            print(json.dumps({"pages": coverage_texts(pdf_path)}))
        except Exception as e:
            print(json.dumps({"error": str(e)[:200]}))
        return
    if sys.argv[2] == "--line-styles":
        try:
            print(json.dumps({"lines": line_styles(pdf_path)}))
        except Exception as e:
            print(json.dumps({"error": str(e)[:200]}))
        return
    md_path = sys.argv[2]
    try:
        with open(md_path, "r", encoding="utf-8") as f:
            md = f.read()
        items, all_runs = extract_items(pdf_path)
        placed = 0
        if items:
            new_md, placed = place(md, items)
            if placed > 0 and new_md != md:
                with open(md_path, "w", encoding="utf-8") as f:
                    f.write(new_md)
        # 全部字体 run（含被抑制的定理环境），供 LLM 环境识别
        runs_json = [[st, t] for st, t in all_runs[:150]]
        print(json.dumps({"items": len(items), "placed": placed, "runs": runs_json}))
    except Exception as e:  # best-effort：不改文件
        print(json.dumps({"error": str(e)[:200]}))


if __name__ == "__main__":
    main()
