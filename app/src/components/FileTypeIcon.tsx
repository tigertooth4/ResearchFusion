import TablerIcon from "./TablerIcon";
import { tablerName, tablerValue } from "../lib/projectAppearance";

const EXTENSION_ICONS: Record<string, string> = {
  md: "file-text",
  markdown: "file-text",
  mdx: "file-text",
  txt: "file-text",
  rtf: "file-text",
  doc: "file-text",
  docx: "file-text",
  bib: "quote",
  bibtex: "quote",
  pdf: "file-type-pdf",
  png: "photo",
  jpg: "photo",
  jpeg: "photo",
  gif: "photo",
  webp: "photo",
  svg: "photo",
  heic: "photo",
  tif: "photo",
  tiff: "photo",
  js: "file-code",
  jsx: "file-code",
  ts: "file-code",
  tsx: "file-code",
  json: "file-code",
  css: "file-code",
  html: "file-code",
  tex: "file-code",
  py: "file-code",
  rs: "file-code",
  swift: "file-code",
  csv: "file-spreadsheet",
  tsv: "file-spreadsheet",
  xls: "file-spreadsheet",
  xlsx: "file-spreadsheet",
  db: "file-database",
  sqlite: "file-database",
  sqlite3: "file-database",
  sql: "file-database",
  zip: "file-zip",
  tar: "file-zip",
  gz: "file-zip",
  tgz: "file-zip",
  "7z": "file-zip",
  rar: "file-zip",
  dmg: "file-zip",
  mp3: "file-music",
  m4a: "file-music",
  wav: "file-music",
  flac: "file-music",
  mp4: "movie",
  mov: "movie",
  webm: "movie",
  mkv: "movie",
};

export function fileTypeIconName(fileName: string): string {
  const name = fileName.split("/").pop()?.toLowerCase() ?? "";
  const extension = name.includes(".") ? name.split(".").pop() ?? "" : "";
  return EXTENSION_ICONS[extension] ?? "file";
}

export default function FileTypeIcon({ fileName, size = 13 }: { fileName: string; size?: number }) {
  const name = fileTypeIconName(fileName);
  const icon = tablerValue(name);
  if (tablerName(icon)) return <TablerIcon icon={icon} size={size} className={`file-type-icon file-type-${name}`} />;
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3.5 1.5h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1z" />
      <path d="M9.5 1.5v3h3" />
    </svg>
  );
}
