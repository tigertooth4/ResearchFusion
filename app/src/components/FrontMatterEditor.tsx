import { useEffect, useMemo, useRef, useState } from "react";
import {
  frontMatterEditText,
  nextFrontMatterKey,
  parseFrontMatterEditValue,
  splitFrontMatter,
  writeFrontMatter,
  type FrontMatterField,
} from "../lib/frontMatter";

interface Props {
  markdown: string;
  citeKey?: string | null;
  onChange: (markdown: string) => void;
  /** 编辑模式可叠加主题宽度类；其余视图保持原有布局。 */
  className?: string;
}

function PropertyIcon({ fieldKey, value }: { fieldKey: string; value: unknown }) {
  const key = fieldKey.toLowerCase();
  const kind = Array.isArray(value) || /tags?|authors?|refs?/.test(key)
    ? "list"
    : /date|year|time|created|edited/.test(key)
      ? "date"
      : /arxiv|doi|id|cite|ref/.test(key)
        ? "id"
        : /url|link|site/.test(key)
          ? "link"
          : "text";
  return (
    <svg className="fm-property-icon" viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "list" && <><path d="M7 5h9M7 10h9M7 15h9" /><path d="M3.5 5h.01M3.5 10h.01M3.5 15h.01" strokeWidth="2.4" /></>}
      {kind === "date" && <><rect x="3" y="4.5" width="14" height="12" rx="2" /><path d="M6.5 2.8v3.4M13.5 2.8v3.4M3 8.5h14" /></>}
      {kind === "id" && <><path d="M5 3.5H3.5v13H5M15 3.5h1.5v13H15" /><path d="M8 6v8M11.5 6v8" /></>}
      {kind === "link" && <><path d="m8.2 11.8 3.6-3.6M7 13.5l-1 1a2.8 2.8 0 0 1-4-4l3-3a2.8 2.8 0 0 1 4 0M13 6.5l1-1a2.8 2.8 0 0 1 4 4l-3 3a2.8 2.8 0 0 1-4 0" transform="translate(-.5 -.5) scale(.96)" /></>}
      {kind === "text" && <><path d="M4 5V3.5h12V5M10 3.5v13M7 16.5h6" /></>}
    </svg>
  );
}

function PropertyRow({
  field,
  index,
  fields,
  markdown,
  onChange,
  focusNew,
}: {
  field: FrontMatterField;
  index: number;
  fields: FrontMatterField[];
  markdown: string;
  onChange: (markdown: string) => void;
  focusNew: boolean;
}) {
  const [keyDraft, setKeyDraft] = useState(field.key);
  const [valueDraft, setValueDraft] = useState(() => frontMatterEditText(field.value));
  const [valueEditing, setValueEditing] = useState(false);
  const [error, setError] = useState("");
  const keyRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef(false);
  const isCollection = field.value !== null && typeof field.value === "object";

  useEffect(() => setKeyDraft(field.key), [field.key]);
  useEffect(() => {
    setValueDraft(frontMatterEditText(field.value));
    setError("");
  }, [field.value]);
  useEffect(() => {
    if (!focusNew) return;
    const frame = requestAnimationFrame(() => {
      keyRef.current?.focus();
      keyRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusNew]);

  const replace = (next: FrontMatterField) => {
    onChange(writeFrontMatter(markdown, fields.map((item, i) => (i === index ? next : item))));
  };
  const commitKey = () => {
    if (cancelRef.current) {
      cancelRef.current = false;
      return;
    }
    const key = keyDraft.trim();
    if (!key || /[\r\n]/.test(key) || fields.some((item, i) => i !== index && item.key === key)) {
      setKeyDraft(field.key);
      return;
    }
    if (key !== field.key) replace({ key, value: field.value });
  };
  const commitValue = () => {
    if (cancelRef.current) {
      cancelRef.current = false;
      return;
    }
    try {
      const value = parseFrontMatterEditValue(valueDraft, field.value);
      setError("");
      setValueEditing(false);
      if (frontMatterEditText(value) !== frontMatterEditText(field.value)) replace({ key: field.key, value });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const cancelValue = () => {
    cancelRef.current = true;
    setValueDraft(frontMatterEditText(field.value));
    setError("");
    setValueEditing(false);
  };
  const values = Array.isArray(field.value) ? field.value : [];

  return (
    <div className="fm-property-row" data-fm-key={field.key}>
      <div className="fm-property-name">
        <PropertyIcon fieldKey={field.key} value={field.value} />
        <input
          ref={keyRef}
          className="fm-key-input"
          value={keyDraft}
          aria-label="属性名称"
          title="修改属性名称"
          onChange={(event) => setKeyDraft(event.target.value)}
          onBlur={commitKey}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              cancelRef.current = true;
              setKeyDraft(field.key);
              event.currentTarget.blur();
            }
          }}
        />
      </div>
      <div className="fm-property-value">
        {Array.isArray(field.value) && !valueEditing ? (
          <button className="fm-value-display fm-value-list" type="button" onClick={() => setValueEditing(true)} title="点击编辑列表（YAML [a, b] 格式）">
            {values.length ? values.map((item, i) => <span className="fm-value-chip" key={`${i}:${String(item)}`}>{String(item)}</span>) : <span className="fm-value-empty">空</span>}
          </button>
        ) : isCollection ? (
          <textarea
            className={`fm-value-input${error ? " is-invalid" : ""}`}
            value={valueDraft}
            autoFocus={valueEditing}
            rows={Math.min(5, Math.max(1, valueDraft.split("\n").length))}
            aria-label={`${field.key} 属性值`}
            onChange={(event) => setValueDraft(event.target.value)}
            onBlur={commitValue}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                cancelValue();
              } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
          />
        ) : (
          <input
            className="fm-value-input"
            value={valueDraft}
            placeholder="空"
            aria-label={`${field.key} 属性值`}
            onChange={(event) => setValueDraft(event.target.value)}
            onBlur={commitValue}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              } else if (event.key === "Escape") {
                cancelRef.current = true;
                setValueDraft(frontMatterEditText(field.value));
                event.currentTarget.blur();
              }
            }}
          />
        )}
        {error && <span className="fm-value-error" role="alert">{error}</span>}
      </div>
      <button
        type="button"
        className="fm-property-delete"
        title={`删除属性 ${field.key}`}
        aria-label={`删除属性 ${field.key}`}
        onClick={() => onChange(writeFrontMatter(markdown, fields.filter((_item, i) => i !== index)))}
      >×</button>
    </div>
  );
}

/** 各 Markdown 视图共用的 Notion 式属性区；唯一输出仍是当前 Markdown 文首 YAML。 */
export default function FrontMatterEditor({ markdown, citeKey, onChange, className }: Props) {
  const data = useMemo(() => splitFrontMatter(markdown), [markdown]);
  const [focusNew, setFocusNew] = useState(false);
  const fields = data.fields;
  return (
    <section className={`fm-properties${className ? ` ${className}` : ""}`} aria-label="文档属性">
      {citeKey && (
        <div className="fm-property-row is-derived">
          <div className="fm-property-name"><PropertyIcon fieldKey="cite" value="@cite" /><span className="fm-key-static">引用</span></div>
          <div className="fm-property-value"><span className="fm-value-chip fm-cite-value">{citeKey}</span></div>
        </div>
      )}
      {data.error ? (
        <div className="fm-parse-error" role="alert">Frontmatter 格式有误，请在下方源码中修正：{data.error}</div>
      ) : (
        fields.map((field, index) => (
          <PropertyRow
            key={`${index}:${field.key}`}
            field={field}
            index={index}
            fields={fields}
            markdown={markdown}
            onChange={onChange}
            focusNew={focusNew && index === fields.length - 1}
          />
        ))
      )}
      {!data.error && (
        <button
          type="button"
          className="fm-add-property"
          onClick={() => {
            setFocusNew(true);
            onChange(writeFrontMatter(markdown, [...fields, { key: nextFrontMatterKey(fields), value: "" }]));
          }}
        >
          <span aria-hidden="true">＋</span> 添加属性
        </button>
      )}
      <div className="fm-body-divider" aria-hidden="true" />
    </section>
  );
}
