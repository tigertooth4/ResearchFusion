// CAS 块确定性 id（FNV-1a 哈希 lang+代码）：同内容稳定，跨重启可复现，用作落盘产物目录名。
// markdownRender 的静态 data-cas-key 与 casBlocks 的产物目录都走这里，保证渲染与落盘一致。
export function casBlockKey(lang: string, code: string): string {
  let h = 0x811c9dc5;
  const s = `${lang}\u0000${code}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
