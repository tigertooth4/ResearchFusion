import YAML from "yaml";

export type FrontMatterValue = unknown;

export interface FrontMatterField {
  key: string;
  value: FrontMatterValue;
}

export interface FrontMatterData {
  present: boolean;
  /** 文首完整 YAML 区块（含 --- 分隔线）；没有时为空串。 */
  block: string;
  /** 分隔线内的 YAML 源码。 */
  source: string;
  body: string;
  fields: FrontMatterField[];
  error: string | null;
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:(?:\r?\n){1,2}|$)/;

/** 只拆分文档文首的 YAML；正文保持原样，不重排、不 trim。 */
export function splitFrontMatter(text: string): FrontMatterData {
  const match = text.match(FM_RE);
  if (!match) return { present: false, block: "", source: "", body: text, fields: [], error: null };
  const source = match[1];
  try {
    const parsed = YAML.parse(source) as unknown;
    if (parsed == null) {
      return { present: true, block: match[0], source, body: text.slice(match[0].length), fields: [], error: null };
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        present: true,
        block: match[0],
        source,
        body: text.slice(match[0].length),
        fields: [],
        error: "Frontmatter 顶层必须是字段映射",
      };
    }
    const fields = Object.entries(parsed as Record<string, unknown>).map(([key, value]) => ({ key, value }));
    return { present: true, block: match[0], source, body: text.slice(match[0].length), fields, error: null };
  } catch (error) {
    return {
      present: true,
      block: match[0],
      source,
      body: text.slice(match[0].length),
      fields: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 将全部属性写回当前 Markdown 文首；字段顺序与 fields 一致，正文逐字保留。 */
export function writeFrontMatter(text: string, fields: FrontMatterField[]): string {
  const current = splitFrontMatter(text);
  if (fields.length === 0) return current.body;
  const map = Object.create(null) as Record<string, unknown>;
  for (const field of fields) map[field.key] = field.value;
  const yaml = YAML.stringify(map, { indent: 2 });
  // splitFrontMatter 已把分隔区换行计入 block；正文（含额外前导空行）逐字保留。
  return `---\n${yaml}---\n\n${current.body}`;
}

/** 给“新增属性”生成不与现有字段冲突的可读名称。 */
export function nextFrontMatterKey(fields: FrontMatterField[]): string {
  const used = new Set(fields.map((field) => field.key));
  if (!used.has("新属性")) return "新属性";
  let n = 2;
  while (used.has(`新属性${n}`)) n++;
  return `新属性${n}`;
}

/** 数组编辑使用 YAML 流式写法，逗号属于作者姓名时也不会被拆开。 */
export function frontMatterEditText(value: unknown): string {
  if (Array.isArray(value)) return YAML.stringify(value, { collectionStyle: "flow" }).trim();
  if (value !== null && typeof value === "object") return YAML.stringify(value).trim();
  return value == null ? "" : String(value);
}

/** 标量按文本写回；数组/对象仍按 YAML 解析，调用方负责展示解析错误。 */
export function parseFrontMatterEditValue(raw: string, previous: unknown): unknown {
  if (Array.isArray(previous)) {
    const value = YAML.parse(raw) as unknown;
    if (!Array.isArray(value)) throw new Error("列表属性请使用 [a, b] 形式");
    return value;
  }
  if (previous !== null && typeof previous === "object") {
    const value = YAML.parse(raw) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("嵌套属性请使用 YAML 字段映射");
    }
    return value;
  }
  return raw;
}
