export type ProjectType = "科研课题" | "教学备课" | "自学专题";

export interface ProjectMeta {
  /** 项目根目录绝对路径（Tauri 模式）或虚拟 id（浏览器演示模式） */
  root: string;
  name: string;
  type: ProjectType;
  icon?: string; // icon.png 的相对路径或 data URL
  favorite?: boolean;
  lastOpenedAt?: number;
}

export interface FsItem {
  id: string;
  name: string;
  /** 相对项目根目录的 POSIX 路径；根为 "" */
  rel: string;
  kind: "dir" | "file";
  /** v0.12.1：内容修改时间（Unix 秒），用于旧条目收录日期回退 */
  modifiedAt?: number;
  children?: FsItem[];
}

export interface GitStatus {
  available: boolean;
  /** 是否有未提交改动 */
  dirty: boolean;
  lastSnapshotAt: string | null;
  totalCommits: number;
  currentBranch: string;
}

export interface ApiKeys {
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  /** v0.10.85：AI 质检专用模型（空 = 跟随 LLM 模型）。质检以复核为主，可配更快/更便宜的档位 */
  llmAuditModel?: string;
  embeddingApiKey: string;
  embeddingModel: string;
  /** PaddleOCR 官方 API（aistudio）访问令牌 */
  paddleApiKey: string;
  /** PaddleOCR 官方 API 请求地址（控制台「API 调用示例」里一并给出的服务端点） */
  paddleApiUrl: string;
  /** SoMark OXR 服务地址（默认 https://somark.cn） */
  oxrApiUrl: string;
  /** SoMark OXR API Key（sk-…，somark.cn/workbench/apikey 获取） */
  oxrApiKey: string;
  /** 封面图像生成（OpenAI 兼容 /images/generations） */
  imageBaseUrl: string;
  imageApiKey: string;
  imageModel: string;
  googleCseKey: string;
  googleCseCx: string;
  /** Zotero Web API Key（zotero.org → Settings → Feeds/API；iPad 等读不到本地库时用） */
  zoteroApiKey: string;
  /** Zotero userID（留空则首次调用时按 API key 自动解析） */
  zoteroUserId: string;
  /** WebDAV 地址（坚果云等；Zotero 全文 zip 与项目同步共用，结尾可带 /zotero 子路径由调用方拼） */
  webdavUrl: string;
  webdavUser: string;
  webdavPass: string;
}

export interface Preferences {
  theme: "system" | "light" | "dark";
  autoSnapshotMinutes: number;
  /** v0.12.39：WebDAV 无感同步（启动 / 回前台 / 每 10 分钟自动检查并执行安全方向） */
  autoSync?: boolean;
  /** v0.13.0：自动链接笔记先进入提案箱待审（默认 true） */
  autolinkAsProposal?: boolean;
  /** Zotero 数据目录（含 zotero.sqlite 与 storage/），留空则用 ~/Zotero */
  zoteroDir: string;
  /** 项目库父文件夹：新建项目一律创建为其子文件夹，打开项目时默认从这里浏览；空 = 未设置 */
  projectLibrary?: string;
  /** 编辑器主题（Typora 风格，见 lib/editorThemes.ts） */
  editorTheme: string;
  /** 每个主题选用的配色变体：themeId → paletteId（缺省用主题默认配色） */
  palettes?: Record<string, string>;
  /** 编辑器字体（字体栈 id，见 lib/fonts.ts；system = 跟随系统） */
  editorFont: string;
  /** v0.11.55：手写笔记（Notes）阅读/编辑渲染区正文字体（NOTE_FONTS id；
   *  follow/缺省 = 跟随编辑器字体；lxgw/caveat/kalam 为随应用打包的字体） */
  noteFont?: string;
  /** 编辑器字号（px） */
  editorFontSize: number;
  /** Markdown 代码模式内容宽度（px）；0/缺省 = 与渲染编辑模式同宽。 */
  codeWidth?: number;
  /** Markdown 代码模式行距；0/缺省 = 跟随渲染正文（1.7）。 */
  codeLineHeight?: number;
  /** 是否在三模式切换中显示「源码」（缺省 false：普通笔记默认进渲染模式，文献进阅读模式） */
  showCodeMode?: boolean;
  /** 手写识别引擎：mineru = 本地（默认，免费离线）；minicpm = MiniCPM-OCR 本地；oxr = OXR 云端；paddleocr = PaddleOCR 云端（按量计费） */
  handwritingEngine?: "mineru" | "minicpm" | "oxr" | "paddleocr";
  /** 文献 PDF→MD 转换引擎（缺省 mineru） */
  pdfEngine?: PdfEngine;
  /** CAS 多内核可执行路径映射（内核 id → 路径）；缺省/空串 = 自动从 PATH 与常见安装位置解析 */
  kernelPaths?: Record<string, string>;
  /** AI 质检（LLM 核查）：转换后自动对照引擎原始 JSON 做符号级核查（缺省 true）。
   *  关闭后跳过质检与一键修复；环境识别与确定性引用对账不受影响 */
  llmAuditEnabled?: boolean;
  apiKeys: ApiKeys;
}

export interface ZoteroItem {
  key: string;
  title: string;
  year: string;
  creators: string;
  itemType: string;
  pdfKey: string | null;
  pdfName: string | null;
}

export interface ImportResult {
  slug: string;
  relDir: string;
  relPaper: string;
  relBib: string;
  /** v0.10.63：该文献此前已入库——未重复拉取，返回现有目录 */
  already?: boolean;
}

// —— PDF→MD 转换引擎 ——
// mineru = MinerU 本地；minicpm = MiniCPM-OCR 本地（GGUF，需 llama-server）；
// oxr = OXR 云端（免安装，免费 API）；paddleocr = PaddleOCR 云端（按量计费）

export type PdfEngine = "mineru" | "minicpm" | "oxr" | "paddleocr";

export interface PdfEngineStatus {
  engine: PdfEngine;
  installed: boolean;
  version: string | null;
  venv: string;
}

export interface PdfConvertResult {
  mdPath: string;
  pages: number;
  images: number;
  textChars: number;
  /** PDF 转换时：引擎原始 JSON（OXR 响应体 / MinerU content_list）的项目相对路径，供 AI 质检对照 */
  jsonRel?: string;
  /** 仅 PaddleOCR 云端引擎：OCR 原始 JSON 的项目相对路径（<stem>-ocr.json，供 AI 校对/备查） */
  paddleJsonRel?: string;
  /** 仅 PaddleOCR 云端引擎：OCR 出的 Markdown 正文（AI 校对的原文） */
  ocrMd?: string;
  /** v0.10.60：手写稿图像/PDF 按标题改名后的新 rel；未改名时缺省（调用方用原 rel） */
  imageRel?: string;
  /** v0.11.29：扫描版页图（.scan-pages/，AI 校对的页图来源；缺省/空=回退原照路径） */
  scanPages?: string[];
}

export type PdfHealthStatus = "pass" | "warn" | "fail";

export interface PdfHealthCheck {
  id: string;
  status: PdfHealthStatus;
  summary: string;
}

export interface PdfCoverageGap {
  page: number;
  text: string;
}

export interface PdfCoverageReport {
  status: "pass" | "warn" | "unavailable" | "no-text-layer";
  totalSegments: number;
  coveredSegments: number;
  /** 疑似缺失数：仅供人工/AI 复核，不代表自动改稿依据 */
  missingSegments: number;
  gaps: PdfCoverageGap[];
  detail?: string | null;
}

export interface PdfHealthReport {
  schemaVersion: number;
  overall: PdfHealthStatus;
  checks: PdfHealthCheck[];
  coverage?: PdfCoverageReport | null;
  degradations: string[];
  /** 与原确定性体检兼容的 Markdown 投影，供 .log 与 AI 质检 prompt 使用 */
  markdown: string;
}

// —— 派生索引与 git 历史 ——

export interface IndexStats {
  files: number;
  docs: number;
}

export interface BibConsolidateResult {
  relPath: string;
  entries: number;
  files: number;
}

export interface RefsPullResult {
  scanned: number;
  pulled: string[];
  skipped: string[];
  missing: string[];
}

/** v0.11.58：补全笔记中的缺失引用——扫描所有 md 的 @slug，批量从 Zotero 拉取不在项目的 */
export interface NoteRefsPullResult {
  scanned: number; // 扫描的 md 文档数
  found: number; // 去重后的 @ 引用数
  pulled: string[]; // 新导入 slug
  skipped: string[]; // 已在项目中
  missing: string[]; // Zotero 本地+Web 两源都未命中（或导入失败）
}

export interface AuditIssue {
  rel: string;
  kind: string;
  detail: string;
}

export interface FusionAnchor {
  page: number;
  pos: string | null;
  line: string;
  excerpt: string;
}

export interface FusionNote {
  rel: string;
  anchors: FusionAnchor[];
}

export interface Backlink {
  rel: string;
  line: string;
}

export interface ImageEnhanceResult {
  relOrig: string;
  relEnhanced: string;
  angle: number;
  width: number;
  height: number;
  /** 同名笔记占位（.md）相对路径 */
  note?: string | null;
}

/** 一次拍摄分组 = 一篇手写笔记（notes/<时间戳>/ 目录） */
export interface NoteCompareAssets {
  /** 按页排序的原图/扫描页；为空时用 pdf 的对应页 */
  images: string[];
  pdf: string | null;
}

export interface NoteGroupResult {
  /** 笔记目录相对路径，如 notes/20261113-0930 */
  dir: string;
  /** 笔记占位 md 相对路径 */
  note: string;
  /** 合成 PDF 相对路径（OCR 输入） */
  pdf: string;
  /** 页面真相源（page-*.jpg，按拍摄顺序） */
  pages: string[];
  /** 各页实际纠偏角（度） */
  angles: number[];
  /** 该组首张照片拍摄时间（YYYY-MM-DD HH:MM） */
  startedAt: string;
}

export interface HandwritingImportResult {
  groups: NoteGroupResult[];
  /** 读取时间戳失败被跳过的文件 */
  skipped: string[];
}

export interface SearchHit {
  rel: string;
  snippet: string;
}

export interface GitCommit {
  hash: string;
  time: string;
  message: string;
}
