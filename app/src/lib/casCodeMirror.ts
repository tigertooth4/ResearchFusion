// CAS 代码围栏在源码模式下的编辑体验：语法高亮、命令补全与 TinyTalk 同款的标记。
// 共享函数表由 casRuntime 在运行前登记并注入；这里负责编辑期能力：CM6 StreamLanguage、
// 围栏内补全、注释里的 t_local/t_shared 徽标与 render:mathjs 前端图形通道提示。
import {
  snippetCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import {
  LanguageDescription,
  LanguageSupport,
  StreamLanguage,
} from "@codemirror/language";
import { RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type EditorView,
  type ViewUpdate,
} from "@codemirror/view";
import { KERNELS, kernelForLang } from "./kernels";
import { KERNEL_COMMANDS } from "./casCommands";
import { CM_TOKEN, specForLang, tokenizeLine, type LangSpec } from "./casSyntax";

interface StreamState {
  inBlock: boolean;
  queue: { to: number; type: string | null }[];
}

/** 共享词法分词器 → CM6 StreamLanguage，供 markdown 围栏内的代码使用。 */
function cmStreamLang(name: string, spec: LangSpec) {
  return StreamLanguage.define<StreamState>({
    name,
    startState: () => ({ inBlock: false, queue: [] }),
    token(stream, state) {
      if (state.queue.length === 0) {
        if (stream.eol()) return null;
        const result = tokenizeLine(stream.string.slice(stream.pos), state.inBlock, spec);
        state.inBlock = result.inBlock;
        let pos = stream.pos;
        state.queue = result.tokens.map((token) => {
          const end = pos + token.text.length;
          pos = end;
          return { to: end, type: CM_TOKEN[token.type] };
        });
      }
      const token = state.queue.shift()!;
      while (stream.pos < token.to) stream.next();
      return token.type;
    },
  });
}

/**
 * 所有 CAS 语言标签（含别名）的 LanguageDescription。markdown 的 codeLanguages
 * 会按 ```lang 自动选择这里，未命中的普通代码围栏仍由 markdown 语言处理。
 */
export const casCodeLanguages: LanguageDescription[] = KERNELS.map((kernel) => {
  // manimce 没有独立的词法表，它就是 TinyTalk 的 manimgl（Python 方言）。
  const spec = specForLang(kernel.id === "manimce" ? "manimgl" : kernel.id);
  if (!spec) return null;
  return LanguageDescription.of({
    name: kernel.id,
    alias: kernel.langs.filter((lang) => lang !== kernel.id),
    support: new LanguageSupport(cmStreamLang(kernel.id, spec)),
  });
}).filter((description): description is LanguageDescription => description != null);

interface FenceContext {
  kind: "tag" | "body";
  lang: string;
  from: number;
}

/**
 * 光标是否在 ``` / ~~~ 围栏中，以及当前围栏的语言标注。
 * 逐行扫描比依赖 Markdown 语法树简单，且与 atSource（@ 文献锚点）互不干扰。
 */
function fenceContext(state: { doc: { lineAt(pos: number): any; lines: number; line(n: number): any } }, pos: number): FenceContext | null {
  const line = state.doc.lineAt(pos);
  type Open = { char: string; len: number; lang: string };
  let open: Open | null = null;

  const opening = (text: string) => {
    const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) return null;
    // 反引号围栏的 info string 不能再包含反引号。
    if (match[1][0] === "`" && match[2].includes("`")) return null;
    return { char: match[1][0], len: match[1].length, info: match[2] };
  };

  for (let number = 1; number < line.number; number++) {
    const text = state.doc.line(number).text;
    if (!open) {
      const hit = opening(text);
      if (hit) open = { char: hit.char, len: hit.len, lang: hit.info.trim().split(/\s+/)[0]?.toLowerCase() ?? "" };
      continue;
    }
    const close = text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (close && close[1][0] === open.char && close[1].length >= open.len) open = null;
  }

  if (open) {
    // 当前行本身是收尾围栏时不补全。
    const close = line.text.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (close && close[1][0] === open.char && close[1].length >= open.len) return null;
    return { kind: "body", lang: open.lang, from: line.from };
  }

  const hit = opening(line.text);
  if (!hit) return null;
  const fenceEnd = line.from + line.text.indexOf(hit.char === "~" ? "~" : "`") + hit.len;
  // 在开围栏的 info string 上：允许补全语言标签。
  if (pos < fenceEnd) return null;
  return { kind: "tag", lang: "", from: fenceEnd };
}

const LANG_TAGS: Completion[] = [
  ...KERNELS.map((kernel) => ({ label: kernel.id, detail: kernel.name, type: "keyword" })),
  { label: "markdown", detail: "Markdown 文本", type: "text" },
  { label: "json", detail: "JSON 数据", type: "text" },
  { label: "tex", detail: "LaTeX 源码", type: "text" },
  { label: "bash", detail: "Shell 脚本", type: "text" },
];

const TEMPLATES: Record<string, Completion[]> = {
  wolfram: [
    snippetCompletion("Plot[${expr}, {x, ${-3}, ${3}}]", {
      label: "Plot[expr,{x,a,b}]",
      detail: "二维函数图像模板",
      type: "snippet",
    }),
    snippetCompletion("Plot3D[${f[x,y]}, {x, ${-3}, ${3}}, {y, ${-3}, ${3}}]", {
      label: "Plot3D[f[x,y],{x,a,b},{y,c,d}]",
      detail: "三维曲面模板",
      type: "snippet",
    }),
    snippetCompletion("Solve[${expr} == 0, ${x}]", {
      label: "Solve[expr==0,x]",
      detail: "方程求解模板",
      type: "snippet",
    }),
  ],
  sagemath: [
    snippetCompletion("var('${x y}')", { label: "var('x y')", detail: "声明符号变量", type: "snippet" }),
    snippetCompletion("plot3d(${f}, (x, ${-3}, ${3}), (y, ${-3}, ${3}))", {
      label: "plot3d(f,(x,a,b),(y,c,d))",
      detail: "三维曲面模板",
      type: "snippet",
    }),
  ],
  singular: [
    snippetCompletion("ring ${r} = 0, (${x,y}), dp;", {
      label: "ring r = 0,(x,y),dp;",
      detail: "声明多项式环模板",
      type: "snippet",
    }),
  ],
};

const LOCAL_MARK_LANGS = new Set([
  "wolfram", "python", "sagemath", "gap", "octave", "magma", "singular", "openscad",
]);

function staticCompletions(kernelId: string): Completion[] {
  const spec = specForLang(kernelId === "manimce" ? "manimgl" : kernelId);
  if (!spec) return [];
  const out: Completion[] = [];
  const seen = new Set<string>();
  const push = (label: string, type: string, detail?: string, boost?: number) => {
    if (!label || seen.has(label)) return;
    seen.add(label);
    out.push({ label, type, detail, boost });
  };
  for (const template of TEMPLATES[kernelId] ?? []) {
    out.push(template);
    seen.add(template.label);
  }
  for (const keyword of spec.keywords ?? []) push(keyword, "keyword");
  for (const builtin of spec.builtins ?? []) push(builtin, "builtin");
  for (const command of KERNEL_COMMANDS[kernelId] ?? []) push(command, "builtin", "常用命令");
  if (LOCAL_MARK_LANGS.has(kernelId)) {
    push(
      "t_local",
      "keyword",
      "私有标记（写在该定义行的注释里）：该定义只留在本内核，不进共享函数表",
      3,
    );
    push(
      "t_shared",
      "keyword",
      "共享标记（写在注释里）：恢复共享，逃逸 t_local 粘性",
      3,
    );
    push(
      "render:mathjs",
      "keyword",
      "前端 mathjs 绘图通道：把 Plot / plot 等图形语句交给内置 2D/3D 图渲染",
      2,
    );
  }
  return out;
}

/** Markdown 源码编辑器的 CAS 补全源：围栏行补语言标签，围栏内补该 CAS 语言的词表。 */
export function casCompletionSource(ctx: CompletionContext): CompletionResult | null {
  const fence = fenceContext(ctx.state, ctx.pos);
  if (!fence) return null;
  const word = ctx.matchBefore(/[\w$-]*/);
  if (fence.kind === "tag") {
    if ((!word || word.from === word.to) && !ctx.explicit) return null;
    return {
      from: word ? word.from : fence.from,
      options: LANG_TAGS,
      validFor: /^[\w$-]*$/,
    };
  }
  const kernel = kernelForLang(fence.lang);
  if (!kernel) return null;
  const name = ctx.matchBefore(/[\w$]*/);
  if ((!name || name.from === name.to) && !ctx.explicit) return null;
  const options = staticCompletions(kernel.id);
  if (!options.length) return null;
  return {
    from: name ? name.from : ctx.pos,
    options,
    validFor: /^[\w$]*$/,
  };
}

// ---- 注释中的 t_local / t_shared 徽标（同 TinyTalk cmTlocal） ----
const LOCAL_WORDS = "(?:t_local|t_shared)";
const ANY_MARK = new RegExp(
  `(\\(\\*\\s*${LOCAL_WORDS}\\s*\\*\\))` + `|((?:#|//|--|%)\\s*${LOCAL_WORDS}\\s*$)` +
    `|(^(?:\\s*\\(\\*\\s*render:(?:mathjs|kernel|wolfram)\\s*\\*\\)|\\s*(?:#|//|--|%)\\s*render:(?:mathjs|kernel|wolfram))\\s*;*\\s*$)`,
);
const WORD_RE = /t_local|t_shared|render:(?:mathjs|kernel|wolfram)/;
const TLOCAL_MARK = Decoration.mark({ class: "cm-tt-tlocal" });

function buildTlocalDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    const start = view.state.doc.lineAt(from).number;
    const end = view.state.doc.lineAt(to).number;
    for (let number = start; number <= end; number++) {
      const line = view.state.doc.line(number);
      const match = ANY_MARK.exec(line.text);
      if (!match) continue;
      const word = WORD_RE.exec(match[0]);
      if (!word) continue;
      const at = line.from + match.index + word.index;
      builder.add(at, at + word[0].length, TLOCAL_MARK);
    }
  }
  return builder.finish();
}

export const tlocalBadge = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildTlocalDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) this.decorations = buildTlocalDecorations(update.view);
    }
  },
  { decorations: (value) => value.decorations },
);
