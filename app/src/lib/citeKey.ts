// v0.10.28：front matter 卡上的文献引用编号显示。
// 引用编号与 @补全插入的 slug 同源：literature/<slug>/ 目录名（重名续号后 slug 也与目录一致）。

/** literature/<slug>/ 下的文件 → @slug；其余返回 null */
export function citeKeyOfRel(rel: string): string | null {
  const m = rel.match(/(?:^|\/)literature\/([^/]+)\//);
  return m ? `@${m[1]}` : null;
}

/** 把引用编号行注入 .md-fm 卡片首行；没有卡片则新建单卡片；fmHtml 为空且无 citeKey 原样返回 */
export function fmWithCite(fmHtml: string, citeKey: string | null): string {
  if (!citeKey) return fmHtml;
  const row =
    `<div class="md-fm-row"><span class="md-fm-key">引用</span>` +
    `<span class="md-fm-val"><span class="md-mention">${citeKey}</span></span></div>`;
  if (fmHtml.startsWith('<div class="md-fm">')) {
    return fmHtml.replace('<div class="md-fm">', `<div class="md-fm">${row}`);
  }
  return `<div class="md-fm">${row}</div>`;
}
