// CAS 代码块语法高亮（TinyTalk 卡片式渲染）：把代码切成 tok-* span，颜色由 index.css
// 复用编辑器同源 --syntax-* 令牌（暗色/多主题自适应），不引入第三方高亮库。
// 渲染期一次性产出静态 HTML；CAS 块 contenteditable=false，编辑发生在源码侧，无需 live 重高亮。
import { kernelForLang } from "./kernels";

type TokClass = "comment" | "string" | "number" | "keyword" | "builtin" | "type" | "var" | "op";

interface LangSpec {
  blockComment?: [string, string];
  lineComment: string[];
  quotes: string[];
  keywords: Set<string>;
  builtins: Set<string>;
  capitalizedType: boolean;
}

const W = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const SPECS: Record<string, LangSpec> = {
  wolfram: {
    blockComment: ["(*", "*)"],
    lineComment: [],
    quotes: ['"'],
    keywords: W("If While For Do Module Block With Which Switch Return Function Set SetDelayed Rule RuleDelayed"),
    builtins: W("Print Plot FactorInteger Factor Expand Simplify FullSimplify Integrate D Solve NSolve Reduce Table Map Apply Length Range Join Sort Select Total Sqrt Sin Cos Tan Exp Log Pi E I True False Null List Association"),
    capitalizedType: true,
  },
  python: {
    lineComment: ["#"],
    quotes: ['"', "'"],
    keywords: W("def return if elif else for while import from as with try except finally raise class lambda pass break continue and or not in is None True False global nonlocal yield assert del"),
    builtins: W("print len range int float str list dict set tuple sum min max abs sorted enumerate zip map filter type isinstance factor symbols simplify expand solve diff integrate limit series Matrix sqrt pi E I oo sin cos tan exp log"),
    capitalizedType: false,
  },
  octave: {
    blockComment: ["%{", "%}"],
    lineComment: ["%", "#"],
    quotes: ['"', "'"],
    keywords: W("if else elseif end for while do until function endfunction return switch case otherwise try catch end_try global persistent break continue"),
    builtins: W("disp printf fprintf zeros ones eye rand randn linspace length size numel sum prod mean std max min abs sqrt sin cos tan exp log log2 log10 factor inv det eig fft ifft plot figure hold xlabel ylabel title grid error warning"),
    capitalizedType: false,
  },
  fricas: {
    lineComment: ["--"],
    quotes: ['"'],
    keywords: W("if then else for while repeat by to in where with add join meet case of return break free local export import from macro rule"),
    builtins: W("factor integrate differentiate solve series limit sum product matrix determinant inverse transpose eigenvalues normalize simplify expand coefficient degree leadingCoefficient gcd lcm factorial sqrt sin cos exp log pi"),
    capitalizedType: true,
  },
  sagemath: {
    lineComment: ["#"],
    quotes: ['"', "'"],
    keywords: W("def return if elif else for while import from as with try except finally raise class lambda pass break continue and or not in is None True False global nonlocal yield assert del"),
    builtins: W("print len range int float str list dict set tuple sum min max abs sorted enumerate zip map filter type isinstance factor expand simplify solve diff integrate limit series Matrix vector var SR QQ ZZ RR CC plot sqrt pi E I oo sin cos tan exp log"),
    capitalizedType: false,
  },
};

SPECS.openscad = {
  blockComment: ["/*", "*/"],
  lineComment: ["//"],
  quotes: ['"'],
  keywords: W("module function if else for let each intersection_for include use"),
  builtins: W("cube sphere cylinder polyhedron square circle polygon translate rotate scale resize mirror multmatrix color linear_extrude rotate_extrude offset hull minkowski union difference intersection echo render children"),
  capitalizedType: false,
};
SPECS.lean = {
  blockComment: ["/-", "-/"],
  lineComment: ["--"],
  quotes: ['"'],
  keywords: W("def theorem lemma example inductive structure class namespace section end open import private protected noncomputable partial abbrev instance where with by fun match if then else for in do let have show from simp rw exact intro apply calc #check #eval"),
  builtins: W("Nat Int Real Rat Bool Prop Type String List Array Option some none true false"),
  capitalizedType: true,
};
SPECS.magma = {
  blockComment: ["/*", "*/"],
  lineComment: ["//"],
  quotes: ['"'],
  keywords: W("procedure function intrinsic if then else end for while do repeat until return local where load assign forward coercion"),
  builtins: W("Integers Rationals RealField PolynomialRing quo Matrix Identity Gcd Factorization Print"),
  capitalizedType: true,
};
SPECS.singular = {
  blockComment: ["/*", "*/"],
  lineComment: ["//"],
  quotes: ['"'],
  keywords: W("ring ideal poly proc int string if else while for return quit limit option"),
  builtins: W("var deg reduce std groebner stdfact factorize diff det matrix size ncols nrows lead monomial"),
  capitalizedType: false,
};
SPECS.gap = {
  lineComment: ["#"],
  quotes: ['"'],
  keywords: W("function end if then else fi elif for while od do repeat until return local break continue quit"),
  builtins: W("Group PermList SymmetricGroup CyclicGroup Elements Size Order Generators StructureDescription IsGroup Mat Product Gcd Print"),
  capitalizedType: true,
};
// ManimGL / ManimCE 场景脚本就是 Python。
SPECS.manimgl = SPECS.python;
SPECS.manimce = SPECS.python;

const DEFAULT_SPEC: LangSpec = {
  lineComment: ["#"],
  quotes: ['"', "'"],
  keywords: W(""),
  builtins: W(""),
  capitalizedType: false,
};

const NUM_RE = /(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?/y;
const ID_RE = /[A-Za-z_$][A-Za-z0-9_$]*/y;
const OP_RE = /[+\-*/^=<>!&|~@]+/y;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function span(cls: TokClass, text: string): string {
  return `<span class="tok-${cls}">${esc(text)}</span>`;
}

function classify(word: string, spec: LangSpec): TokClass {
  if (spec.keywords.has(word)) return "keyword";
  if (spec.builtins.has(word)) return "builtin";
  if (spec.capitalizedType && /^[A-Z]/.test(word)) return "type";
  return "var";
}

/** 把一段 CAS 代码高亮为 HTML（tok-* span）。空串返回空串（空块仍为 <code></code>）。 */
export function highlightCas(code: string, lang: string): string {
  if (!code) return "";
  const spec = SPECS[kernelForLang(lang)?.id ?? ""] ?? DEFAULT_SPEC;
  const n = code.length;
  let out = "";
  let i = 0;
  while (i < n) {
    if (spec.blockComment && code.startsWith(spec.blockComment[0], i)) {
      const open = spec.blockComment[0];
      const close = spec.blockComment[1];
      const end = code.indexOf(close, i + open.length);
      const stop = end < 0 ? n : end + close.length;
      out += span("comment", code.slice(i, stop));
      i = stop;
      continue;
    }
    const lc = spec.lineComment.find((p) => code.startsWith(p, i));
    if (lc) {
      let j = code.indexOf("\n", i);
      if (j < 0) j = n;
      out += span("comment", code.slice(i, j));
      i = j;
      continue;
    }
    const q = spec.quotes.find((c) => code[i] === c);
    if (q) {
      let j = i + 1;
      while (j < n) {
        if (code[j] === "\\") { j += 2; continue; }
        if (code[j] === q) { j += 1; break; }
        if (code[j] === "\n") break;
        j += 1;
      }
      out += span("string", code.slice(i, j));
      i = j;
      continue;
    }
    NUM_RE.lastIndex = i;
    const num = NUM_RE.exec(code);
    if (num && num.index === i) {
      out += span("number", num[0]);
      i += num[0].length;
      continue;
    }
    ID_RE.lastIndex = i;
    const id = ID_RE.exec(code);
    if (id && id.index === i) {
      out += span(classify(id[0], spec), id[0]);
      i += id[0].length;
      continue;
    }
    OP_RE.lastIndex = i;
    const op = OP_RE.exec(code);
    if (op && op.index === i) {
      out += span("op", op[0]);
      i += op[0].length;
      continue;
    }
    out += esc(code[i]);
    i += 1;
  }
  return out;
}
