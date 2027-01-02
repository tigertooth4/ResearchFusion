import { invoke } from "@tauri-apps/api/core";
import type { AuditIssue, Backlink, BibConsolidateResult, FsItem, FusionNote, GitCommit, GitStatus, HandwritingImportResult, ImageEnhanceResult, ImportResult, IndexStats, NoteCompareAssets, NoteRefsPullResult, PdfConvertResult, PdfEngine, PdfEngineStatus, PdfHealthReport, RefsPullResult, SearchHit, ZoteroItem } from "./types";
import { loadSettings } from "./settings";

/** 是否运行在 Tauri 里；浏览器演示模式走 localStorage 假数据 */
export const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** 桌面/浏览器演示为 false；iOS 阅读器包经 build.mjs 别名换成 mobileBridge.ts（true），
 *  markdownRender.ts 据此把 CAS 等桌面专属渲染降级为默认代码块（零成本兼容）。 */
export const isMobileReader = false;

export interface ProjRef {
  root: string;
}

// —— 项目文件操作（Rust 侧白名单：只允许项目目录内） ——

export async function pickFolder(defaultDir?: string): Promise<string | null> {
  if (isTauri) return invoke<string | null>("pick_folder", { dir: defaultDir ?? null });
  return "/demo/我的课题";
}

// —— v0.11.94：子目录导入 / Bundle 导出 ——

/** 通用文件多选（子目录导入用）；kind = pdf | image | all */
export async function pickFiles(kind: "pdf" | "image" | "all" = "all"): Promise<string[]> {
  if (isTauri) return invoke<string[]>("pick_files", { kind });
  throw new Error("演示模式不支持导入");
}

/** 把外部文件拷贝进项目子目录（重名自动避让），返回导入后的项目相对路径 */
export async function projImportFiles(root: string, relDir: string, files: string[]): Promise<string[]> {
  if (isTauri) return invoke<string[]>("proj_import_files", { root, relDir, files });
  throw new Error("演示模式不支持导入");
}

/** v0.12.27：literature 容器导入——按 stem 分组，每组建一个 bundle。返回导入后的 rel。 */
export async function literatureImportFiles(root: string, files: string[]): Promise<string[]> {
  if (isTauri) return invoke<string[]>("literature_import_files", { root, files });
  throw new Error("演示模式不支持导入");
}

/** v0.12.27：把 literature 根层历史「平铺导入」的一组文件收进 bundle；返回 [旧 rel, 新 rel]。 */
export async function literatureWrapLoose(root: string): Promise<[string, string][]> {
  if (!isTauri) return [];
  return invoke<[string, string][]>("literature_wrap_loose", { root });
}

export type BundleExportFormat = "md" | "pdf" | "images" | "bib" | "all";

/** Bundle 导出：把条目目录内选定形态（md/pdf/images/bib/all）拷贝到 dest 文件夹 */
export async function bundleExport(root: string, rel: string, format: BundleExportFormat, dest: string): Promise<string> {
  if (isTauri) return invoke<string>("bundle_export", { root, rel, format, dest });
  throw new Error("演示模式不支持导出");
}

/** v0.12.0 统一导出：导出条目内选定的 facet / auxiliary 文件（files 相对 baseRel），输出到 dest/<outName>/ */
export async function bundleExportSelection(
  root: string,
  baseRel: string,
  files: string[],
  dest: string,
  outName: string,
): Promise<string> {
  if (isTauri) return invoke<string>("bundle_export_selection", { root, baseRel, files, dest, outName });
  throw new Error("演示模式不支持导出");
}

export async function projCreate(
  parent: string,
  name: string,
  type: string,
  description: string,
): Promise<string> {
  if (isTauri) return invoke<string>("proj_create", { parent, name, ptype: type, description });
  await new Promise((r) => setTimeout(r, 200));
  return `${parent}/${name}`;
}

export async function projList(root: string, showHidden = false): Promise<FsItem[]> {
  if (isTauri) return invoke<FsItem[]>("proj_list", { root, showHidden });
  return demoTree();
}

/** 项目目录是否仍存在（启动清理幽灵项目用） */
export async function projExists(root: string): Promise<boolean> {
  if (isTauri) return invoke<boolean>("proj_exists", { root });
  return true;
}

/** 演示模式假文件存储：写后可读回（保持编辑不回灌） */
const demoFiles = new Map<string, string>();

export async function projRead(root: string, rel: string): Promise<string> {
  if (isTauri) return invoke<string>("proj_read", { root, rel });
  const hit = demoFiles.get(`${root}//${rel}`);
  if (hit !== undefined) return hit;
  if (rel === "project.md") return `---
title: 演示研究项目
authors: ResearchFusion
status: 进行中
tags: [研究, 知识管理]
updated: 2026-12-06
---

# 演示研究项目

把文献、手写笔记、AI 问答与写作放在同一个知识空间里。这里展示 Notion 风格的连续阅读页面。

## 研究问题

如何让分散的研究资料形成可以追溯、可以连接的知识网络？

## 当前进展

- 建立文献阅读与笔记之间的引用关系
- 用手写笔记保留原始思考
- 通过 AI 助理归纳资料并辅助写作

> 好的研究界面应该让内容成为主角，让工具在需要时出现。

## 下一步

1. 阅读并整理核心文献
2. 记录每周研究进展
3. 将想法发展为论文初稿
`;
  if (rel.endsWith(".md")) return `# ${rel.split("/").pop()?.replace(/\.md$/i, "")}\n\n这是浏览器演示页面。\n`;
  return "";
}

export async function projWrite(root: string, rel: string, content: string): Promise<void> {
  if (isTauri) return invoke<void>("proj_write", { root, rel, content });
  demoFiles.set(`${root}//${rel}`, content);
}

export async function projMkdir(root: string, rel: string): Promise<void> {
  if (isTauri) return invoke<void>("proj_mkdir", { root, rel });
}

/** 新建 bundle（v0.13.29）：目录 <name>.md/ + 内层同名 <name>.md（默认显示稿）。
 *  重名目录追加 -2/-3；返回内层 md 的 rel。body 为初始正文（模板骨架或空）。 */
export async function createBundle(root: string, parentRel: string, name: string, body: string): Promise<string> {
  const base = name.replace(/\.md$/i, "").trim();
  if (!base) throw new Error("名称不能为空");
  const tree = await projList(root);
  const findDir = (items: FsItem[], rel: string): FsItem | null => {
    for (const it of items) {
      if (it.rel === rel && it.kind === "dir") return it;
      const hit = it.children ? findDir(it.children, rel) : null;
      if (hit) return hit;
    }
    return null;
  };
  const siblings = parentRel ? (findDir(tree, parentRel)?.children ?? []) : tree;
  const taken = new Set(siblings.map((c) => c.name));
  let dirName = `${base}.md`;
  for (let n = 2; taken.has(dirName); n++) dirName = `${base}-${n}.md`;
  const dirRel = parentRel ? `${parentRel}/${dirName}` : dirName;
  await projMkdir(root, dirRel);
  const mdRel = `${dirRel}/${dirName}`;
  await projWrite(root, mdRel, body);
  return mdRel;
}

export async function projRemove(root: string, rel: string): Promise<void> {
  if (isTauri) return invoke<void>("proj_remove", { root, rel });
}

/** 将文件或 bundle 移到项目内另一个路径（含目标文件名）；由原生 rename 原子完成。 */
export async function projMove(root: string, from: string, to: string): Promise<void> {
  if (isTauri) return invoke<void>("proj_move", { root, from, to });
  throw new Error("浏览器演示模式不支持移动条目");
}

/** 将条目移入项目内 .researchfusion/trash，返回可传给 projMove 的回收站相对路径。 */
export async function projTrash(root: string, rel: string): Promise<string> {
  if (isTauri) return invoke<string>("proj_trash", { root, rel });
  throw new Error("浏览器演示模式不支持回收站");
}

/** 永久删除整个项目目录；仅从列表移除请由调用方直接更新项目记录。 */
export async function projDelete(root: string): Promise<void> {
  if (isTauri) return invoke<void>("proj_delete", { root });
  throw new Error("浏览器演示模式不支持删除项目");
}

/** v0.12.9：OCR 质检（桌面）——对 literature/<slug> 做 PDF vs Markdown 审计并写 .rfocr.json */
export interface OcrHealthLite {
  status: "ok" | "warn" | "fail" | "degraded";
  updatedAt?: string;
  coverage?: { overall: number; pages?: Array<{ page: number; ratio: number; missingTokens: number }> };
  warnings?: Array<{ code: string; page?: number | null; detail?: string }>;
  pdf?: { pages: number; hasTextLayer: boolean; textChars?: number };
  structure?: {
    headings: number;
    paragraphs: number;
    formulas: number;
    tables: number;
    figureCaptions: number;
    tableCaptions: number;
    repeatedLines: string[];
  };
  blocks?: { total: number; byKind: Record<string, number> };
  provider?: {
    source: string;
    sourceFile?: string | null;
    space: string;
    total: number;
    pages: number;
    withBbox: number;
    byKind: Record<string, number>;
  };
  order?: {
    pagesChecked: number;
    twoColumnPages: number;
    backwardJumps: number;
    backwardPages: number;
    worstPage?: number | null;
    worstPageJumps: number;
  };
  captions?: {
    source: string;
    figures: number;
    tables: number;
    matched: number;
    unmatched: Array<{ kind: string; label?: number | null; page: number; block: string; reason: string }>;
    duplicateLabels: string[];
    missingNumbers: string[];
    objects: number;
    objectsWithoutCaption: number;
  };
  chrome?: {
    headerFooterBlocks: number;
    repeated: string[];
    leftovers: string[];
  };
  rawBlocksRel?: string | null;
  providerBlocksRel?: string | null;
}

export async function ocrAudit(root: string, dirRel: string): Promise<OcrHealthLite | null> {
  if (!isTauri) return null;
  return invoke<OcrHealthLite>("ocr_audit", { root, dirRel });
}

export async function ocrHealth(root: string, dirRel: string): Promise<OcrHealthLite | null> {
  if (!isTauri) return null;
  return invoke<OcrHealthLite | null>("ocr_health", { root, dirRel });
}

export interface ChromeFixResult {
  removed: string[];
  count: number;
  health: OcrHealthLite;
}

/** 显式修复：删除残留跑动页眉/页脚独立行并重新质检（会修改磁盘 Markdown）。 */
export async function ocrApplyChromeFix(root: string, dirRel: string): Promise<ChromeFixResult> {
  if (!isTauri) throw new Error("浏览器演示模式不支持质检修复");
  return invoke<ChromeFixResult>("ocr_apply_chrome_fix", { root, dirRel });
}

export async function projRename(
  root: string,
  rel: string,
  newName: string,
): Promise<void> {
  if (isTauri) return invoke<void>("proj_rename", { root, rel, newName });
}

/** 复制副本：同目录「名字 副本.ext」，冲突自动 -2/-3；返回新文件 rel */
export async function projDuplicate(root: string, rel: string): Promise<string> {
  if (isTauri) return invoke<string>("proj_duplicate", { root, rel });
  throw new Error("浏览器演示模式不支持复制副本");
}

export interface ImageGenConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export function loadImageGenConfig(): ImageGenConfig | null {
  const k = loadSettings().apiKeys;
  if (!k.imageBaseUrl.trim() || !k.imageApiKey.trim()) return null;
  return {
    baseUrl: k.imageBaseUrl.trim(),
    apiKey: k.imageApiKey.trim(),
    model: (k.imageModel || "gpt-image-1").trim(),
  };
}

export async function coverSaveDataUrl(root: string, dataUrl: string): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持保存封面");
  return invoke<string>("cover_save_data_url", { root, dataUrl });
}

export async function coverClear(root: string): Promise<void> {
  if (!isTauri) throw new Error("浏览器演示模式不支持删除封面");
  return invoke<void>("cover_clear", { root });
}

/** 读取项目封面（旧版 cover.jpg 会在读取时迁移为 .cover.jpg）；无封面返回 null */
export async function coverDataUrl(root: string): Promise<string | null> {
  if (!isTauri) return null;
  return invoke<string | null>("cover_data_url", { root });
}

export async function coverGenerateAi(
  root: string,
  cfg: ImageGenConfig,
  prompt: string,
): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 封面");
  return invoke<string>("cover_generate_ai", {
    root,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    prompt,
  });
}

/** 在访达中显示（macOS open -R） */
export async function revealInFinder(root: string, rel: string): Promise<void> {
  if (isTauri) return invoke<void>("reveal_in_finder", { root, rel });
  throw new Error("浏览器演示模式不支持访达定位");
}

// —— Zotero ——

export async function zoteroList(zoteroDir: string): Promise<ZoteroItem[]> {
  if (isTauri) return invoke<ZoteroItem[]>("zotero_list", { zoteroDir });
  return [];
}

export async function zoteroImport(
  root: string,
  zoteroDir: string,
  key: string,
): Promise<ImportResult> {
  if (isTauri) return invoke<ImportResult>("zotero_import", { root, zoteroDir, key });
  return { slug: "demo", relDir: "literature/demo", relPaper: "literature/demo/paper.md", relBib: "literature/demo/entry.bib" };
}

/** v0.11.57：悬停未解析 @slug → 按引用名在 Zotero 本地库精确查（命中给浮窗「拉取到项目」） */
export async function zoteroLookup(zoteroDir: string, key: string): Promise<ZoteroItem | null> {
  if (!isTauri) return null;
  return invoke<ZoteroItem | null>("zotero_lookup", { zoteroDir, key });
}

/** Web 数据源同款查询（本地库不存在/查不到时由前端回退调用） */
export async function zoteroWebLookup(cfg: ZotWebConfig, key: string): Promise<ZoteroItem | null> {
  if (!isTauri) return null;
  return invoke<ZoteroItem | null>("zotero_web_lookup", { key, ...zotwebArgs(cfg) });
}

export async function zoteroPullAnnotations(
  root: string,
  zoteroDir: string,
  key: string,
): Promise<string> {
  if (isTauri) return invoke<string>("zotero_pull_annotations", { root, zoteroDir, key });
  return "";
}

// —— PDF→MD 转换引擎（MinerU） ——

export async function pdfEngineStatus(engine: PdfEngine): Promise<PdfEngineStatus> {
  if (isTauri) return invoke<PdfEngineStatus>("pdf_engine_status", { engine });
  return { engine, installed: false, version: null, venv: "~/.researchfusion/venv" };
}

// —— 安装任务共享状态：对话框关闭再打开仍能接续查看进度 ——

export interface InstallState {
  running: boolean;
  log: string[];
  error: string | null;
  status: PdfEngineStatus | null;
}

const installState: InstallState = { running: false, log: [], error: null, status: null };
let installRun: Promise<PdfEngineStatus> | null = null;
const installSubs = new Set<(s: InstallState) => void>();

function notifyInstall() {
  installSubs.forEach((fn) => fn(installState));
}

export function getInstallState(): InstallState {
  return installState;
}

/** 订阅安装状态变化（返回取消订阅函数） */
export function subscribeInstall(fn: (s: InstallState) => void): () => void {
  installSubs.add(fn);
  return () => installSubs.delete(fn);
}

/** 一键安装；并发调用共享同一次任务 */
export function pdfEngineInstall(engine: PdfEngine): Promise<PdfEngineStatus> {
  if (!isTauri) return Promise.reject(new Error("浏览器演示模式不支持安装"));
  if (installRun) return installRun;
  installState.running = true;
  installState.error = null;
  installRun = (async () => {
    const { listen } = await import("@tauri-apps/api/event");
    const un = await listen<string>("rh-install", (e) => {
      installState.log = [...installState.log.slice(-499), e.payload];
      notifyInstall();
    });
    try {
      const st = await invoke<PdfEngineStatus>("pdf_engine_install", { engine });
      installState.status = st;
      return st;
    } catch (e) {
      installState.error = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      un();
      installState.running = false;
      notifyInstall();
      installRun = null;
    }
  })();
  notifyInstall();
  return installRun;
}

export async function pdfConvert(
  root: string,
  rel: string,
  engine: PdfEngine,
): Promise<PdfConvertResult> {
  if (isTauri) {
    const { oxrApiUrl, oxrApiKey, paddleApiUrl, paddleApiKey } = loadSettings().apiKeys;
    if (engine === "oxr" && !oxrApiKey.trim()) {
      throw new Error("请先在 设置 → 通用 填入 SoMark OXR API Key（somark.cn/workbench/apikey 获取）");
    }
    if (engine === "paddleocr" && (!paddleApiUrl.trim() || !paddleApiKey.trim())) {
      throw new Error("请先在 设置 → 通用 填入 PaddleOCR API URL 与 Token（aistudio.baidu.com/paddleocr 控制台的 API 调用示例中复制）");
    }
    return invoke<PdfConvertResult>("pdf_convert", {
      root,
      rel,
      engine,
      oxrUrl: oxrApiUrl,
      oxrKey: oxrApiKey,
      paddleUrl: paddleApiUrl,
      paddleToken: paddleApiKey,
    });
  }
  throw new Error("浏览器演示模式不支持 PDF 转换");
}

/** 手写图像识别（本地/云端文档引擎，jpg/jpeg/png） */
export async function imageOcr(root: string, rel: string, engine: PdfEngine): Promise<PdfConvertResult> {
  if (isTauri) {
    const { oxrApiUrl, oxrApiKey } = loadSettings().apiKeys;
    return invoke<PdfConvertResult>("image_ocr", { root, rel, engine, oxrUrl: oxrApiUrl, oxrKey: oxrApiKey });
  }
  throw new Error("浏览器演示模式不支持手写识别");
}

/**
 * 按设置选择引擎的手写识别（UI 层一律走这里）：
 * - mineru（默认）/ minicpm / oxr → Rust 管线（图像或整份 note.pdf 均可）
 * - paddleocr → PaddleOCR 官方 API（aistudio，PaddleOCR-VL 文档解析，手写更准）；
 *   单张图像直接识别；note.pdf 走按页版（逐页调云端 API，全稿按页锚点拼接）
 * 云端结果落盘规则与 Rust 侧一致：同 stem 占位笔记（ocr: 待识别）原地更新，否则 <stem>-ocr.md。
 */
/** 取消指定 PaddleOCR 任务的本地轮询与自动重试；不删除文件，也不承诺撤销云端 job。 */
export async function paddleOcrCancel(root: string, rel: string): Promise<boolean> {
  if (!isTauri) return false;
  return invoke<boolean>("paddle_ocr_cancel", { root, rel });
}

export async function imageOcrSmart(root: string, rel: string): Promise<PdfConvertResult> {
  if (!isTauri) throw new Error("浏览器演示模式不支持手写识别");
  const { loadSettings } = await import("./settings");
  const prefs = loadSettings();
  const engine = prefs.handwritingEngine ?? "mineru";
  if (engine === "minicpm" || engine === "oxr") return imageOcr(root, rel, engine);
  if (engine !== "paddleocr") return imageOcr(root, rel, "mineru");

  const url = prefs.apiKeys.paddleApiUrl.trim();
  const token = prefs.apiKeys.paddleApiKey.trim();
  if (!url || !token) {
    throw new Error("请先在 设置 → 通用 填入 PaddleOCR API URL 与 Token（aistudio.baidu.com/paddleocr 控制台的 API 调用示例中复制）");
  }
  // 走 Rust 侧请求：WebView fetch 受 CORS/混合内容限制，失败只剩 "Load failed" 无法诊断；
  // Rust 直接发 HTTP，能拿到真实状态码与错误体。返回 md + 原始 JSON 全文。
  const isPdf = rel.toLowerCase().endsWith(".pdf");
  const r = await invoke<{ md: string; json: string }>(isPdf ? "paddle_ocr_doc" : "paddle_ocr", { root, rel, url, token });
  // 原始 JSON 落盘备查，并作为 AI 校对的定位依据
  const slash = rel.lastIndexOf("/");
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
  const stem = (slash >= 0 ? rel.slice(slash + 1) : rel).replace(/\.(jpe?g|png|pdf)$/i, "");
  // v0.10.53 起派生产物点前缀隐藏（文件树默认不显示，「显示隐藏文件」开关可见）
  const jsonRel = `${dir}.${stem}.ocr.json`;
  await projWrite(root, jsonRel, r.json);
  await projWrite(root, `${dir}.${stem}.ocr.md`, r.md);
  // v0.10.58：服务端返回的 markdown.images（base64）已由 Rust 落盘 <dir>/imgs/ 并改写引用——直接采用
  const mdText = r.md;
  const result = await writeOcrNote(root, rel, "paddleocr", mdText);
  // v0.10.60：批量合成的 note.pdf/note.md 按笔记 front matter 标题改名（单张拍摄文件名已区分，不改）
  const renamed = await renameSynthesizedNote(root, rel, result.mdPath, jsonRel);
  // v0.11.10：单张图像不改名时 renamed 是空对象，paddleJsonRel 必须回退到刚落盘的 jsonRel——
  // 否则下游 engine 被误判为 mineru（front matter 写错引擎、AI 校对整段不触发）
  // v0.11.29：单图也走扫描版页图（校对输入与组流程同口径；用户原图是库文件，不删）。
  // 多页 PDF（isPdf）build 会失败（PDF 不是图像）→ 捕获后回退空数组=旧的原照路径。
  let scanPages: string[] = [];
  if (!isPdf) {
    try {
      scanPages = (await noteScanBuild(root, [rel], renamed.paddleJsonRel ?? jsonRel, [0])).map((b) => b.rel);
    } catch {
      scanPages = [];
    }
  }
  return {
    ...result,
    ...renamed,
    paddleJsonRel: renamed.paddleJsonRel ?? jsonRel,
    imageRel: renamed.imageRel ?? rel,
    ocrMd: r.md,
    scanPages,
  };
}

/** 识别结果落盘：同 stem 占位笔记原地更新，否则新建 <stem>-ocr.md（规则与 Rust image_ocr 一致） */
async function writeOcrNote(
  root: string,
  rel: string,
  engineLabel: string,
  mdText: string,
): Promise<PdfConvertResult> {
  const slash = rel.lastIndexOf("/");
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
  const stem = (slash >= 0 ? rel.slice(slash + 1) : rel).replace(/\.(jpe?g|png|pdf)$/i, "");
  const stubRel = `${dir}${stem}.md`;
  let stub: string | null = null;
  try {
    stub = await projRead(root, stubRel);
  } catch {
    stub = null;
  }
  const intoStub = stub !== null && stub.includes("ocr: 待识别");
  const targetRel = intoStub ? stubRel : `${dir}${stem}-ocr.md`;
  // 原地更新时沿用占位笔记的标题（手写笔记目录的占位标题是「手写笔记 <时间>」，stem 只是 "note"）
  const stubText = stub ?? "";
  const title = intoStub ? (stubText.match(/^title:\s*(.+)$/m)?.[1]?.trim() ?? stem) : stem;
  await projWrite(root, targetRel, buildOcrNoteText(stem, rel, engineLabel, mdText, title));
  const pageMarks = mdText.match(/<!--\s*page\s+\d+/g)?.length ?? 0;
  return { mdPath: targetRel, pages: pageMarks || 1, images: 0, textChars: mdText.length };
}

/** 去掉单页 OCR 笔记的外壳（YAML front matter、`# 标题` 行、原始图像/转写方式引用行、
 *  单页自身的 `<!-- page 1 of 1 -->` 锚点），返回正文。
 *  v0.11.8 两处修复：① fm 剥离后残留前导换行，旧 `^#` 正则（无 m 旗标）失配导致 `# page-01`
 *  标题漏剥；② 单页锚点评论行未剥，合并后出现 `<!-- page 1 of 1 -->` 与总锚点叠加重复。
 *  title 传文件名 stem 时只剥与之一致的标题行，避免误伤正文首条真实 `# 标题`。 */
function stripOcrNoteShell(text: string, title?: string): string {
  let body = text.replace(/^---\n[\s\S]*?\n---\n?/, "");
  const head = body.match(/^\s*#\s+([^\n]*)/);
  if (head && (!title || head[1].trim() === title.trim())) {
    body = body.slice(head[0].length);
  }
  return body
    .replace(/^>\s*原始图像：[^\n]*\n?/m, "")
    .replace(/^>\s*转写方式：[^\n]*\n?/m, "")
    .split("\n")
    .filter((l) => !/<!--\s*page\s+\d+\s+of\s+\d+\s*-->/.test(l.trim()))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** v0.11.5 批量导入的笔记逐页走单图手写识别管线后，把各页识别稿按页锚点合并进占位 note.md。
 *  原因：整份 note.pdf 提交 PaddleOCR 任务 API 时版面检测崩溃（每个文本块逐词截断、幻觉频发，
 *  实测服务端收到的图本身清晰，是 PDF 任务的识别环节劣化）；单图任务实测质量正常。
 *  调用方负责逐页进度提示；合并完成后单页中间稿与原始 page-*.jpg 删除
 *  （照片已合成 note.pdf；隐藏的 .stem.ocr.json/.ocr.md 保留备查）。
 *  最后由调用方对合并稿发一次 emitOcrDone（与旧整份流程同口径：整稿 AI 校对）。 */
export async function ocrImportedGroup(
  root: string,
  g: { dir: string; note: string; pdf: string; pages: string[] },
  onPage?: (idx: number, total: number, pageRel: string) => void | Promise<void>,
  onProgress?: (msg: string) => void,
): Promise<{ mdPath: string; pages: number; textChars: number; engine: "paddleocr" | "mineru"; ocrMd: string; paddleJsonRel?: string; scanPages?: string[] }> {
  // v0.11.24（试验版，可回退 v0.11.23）：PaddleOCR 合并导入改走「整份 note.pdf 一次提交识别」。
  // v0.11.5 曾因任务 API 对 PDF 任务的版面检测劣化（文本块逐词截断）弃用整份路径、改逐页单图；
  // 本版在用户要求下重新试验整份识别——note.pdf 由阶段 1、2 处理过的 page-*.jpg 按顺序合成，
  // 送检的就是入库归一化页图。识别质量若不如逐页版，回退 v0.11.23（逐页逻辑保留在下方 else）。
  const { loadSettings } = await import("./settings");
  const hwPrefs = loadSettings();
  const pageRes: { mdPath: string; jsonRel?: string }[] = [];
  let bodies: string[];
  let engine: "paddleocr" | "mineru";
  let paddleJsonRel: string | undefined;
  if ((hwPrefs.handwritingEngine ?? "mineru") === "paddleocr") {
    const url = hwPrefs.apiKeys.paddleApiUrl.trim();
    const token = hwPrefs.apiKeys.paddleApiKey.trim();
    if (!url || !token) {
      throw new Error("请先在 设置 → 通用 填入 PaddleOCR API URL 与 Token（aistudio.baidu.com/paddleocr 控制台的 API 调用示例中复制）");
    }
    engine = "paddleocr";
    await onPage?.(1, 1, g.pdf);
    onProgress?.(`试验版：整份 note.pdf 一次提交识别（${g.pages.length} 页归一化页图已按顺序合成）…`);
    const r = await invoke<{ md: string; json: string }>("paddle_ocr_doc", { root, rel: g.pdf, url, token });
    // 与逐页路径同口径落盘隐藏备查件（AI 校对吃这份 JSON 做定位）
    const slash = g.pdf.lastIndexOf("/");
    const dir = slash >= 0 ? g.pdf.slice(0, slash + 1) : "";
    const stem = (slash >= 0 ? g.pdf.slice(slash + 1) : g.pdf).replace(/\.pdf$/i, "");
    paddleJsonRel = `${dir}.${stem}.ocr.json`;
    await projWrite(root, paddleJsonRel, r.json);
    await projWrite(root, `${dir}.${stem}.ocr.md`, r.md);
    // 服务端按 PDF 页序返回、页间以 <!-- page N of M --> 分隔 → 拆出逐页正文
    const anchorRe = /<!--\s*page\s+\d+\s+of\s+\d+\s*-->/g;
    const segs = r.md.split(anchorRe);
    bodies = (segs[0]?.trim() ? [segs[0]] : []).concat(segs.slice(1)).map((s) => s.trim());
    if (bodies.length !== g.pages.length) {
      onProgress?.(`注意：识别结果 ${bodies.length} 页与照片 ${g.pages.length} 张不一致，跳过重复页剔除`);
    }
  } else {
    for (let i = 0; i < g.pages.length; i++) {
      await onPage?.(i + 1, g.pages.length, g.pages[i]);
      const o = await imageOcrSmart(root, g.pages[i]);
      pageRes.push({ mdPath: o.mdPath, jsonRel: o.paddleJsonRel });
    }
    // 逐页识别稿 → 正文（保留 ::: 围栏/公式/图片引用等内部结构）
    bodies = [];
    engine = "mineru";
    paddleJsonRel = undefined;
    for (const [i, pr] of pageRes.entries()) {
      const text = await projRead(root, pr.mdPath);
      if (i === 0) {
        engine = pr.jsonRel ? "paddleocr" : "mineru";
        paddleJsonRel = pr.jsonRel;
      }
      // stem = 照片文件名去扩展名（page-01），作为「本页标题行」的核验依据
      const pageStem = (g.pages[i].split("/").pop() ?? "").replace(/\.(jpe?g|png)$/i, "");
      bodies.push(stripOcrNoteShell(text, pageStem));
    }
  }
  // v0.11.22：相邻重复页检测——同一张纸重复拍摄时（用户实测 page 3/4 内容完全相同），
  // OCR 逐页跑两遍纯属浪费 token 还扰乱校对模型。规范化文本的字符-bigram Jaccard ≥ 0.85
  // 即判重：跳过该页正文、删除其照片、按剩余页重建 note.pdf（页注释重排为 N of M'）。
  const normPage = (s: string) => s.replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, "");
  const bigrams = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const pageSimilarity = (a: string, b: string) => {
    const na = normPage(a);
    const nb = normPage(b);
    if (!na.length || !nb.length) return 0;
    const ba = bigrams(na);
    const bb = bigrams(nb);
    let inter = 0;
    for (const x of ba) if (bb.has(x)) inter++;
    return inter / (ba.size + bb.size - inter);
  };
  const keepIdx: number[] = [];
  const dupIdx: number[] = [];
  // v0.11.24：页数与照片数一致时才允许剔除（整份识别若丢页/并页，索引错位会删错照片）
  if (bodies.length === g.pages.length) {
    for (const [i, body] of bodies.entries()) {
      if (keepIdx.length > 0 && pageSimilarity(bodies[keepIdx[keepIdx.length - 1]], body) >= 0.85) {
        dupIdx.push(i);
      } else {
        keepIdx.push(i);
      }
    }
  }
  let keptPages = g.pages;
  if (dupIdx.length > 0) {
    for (const i of dupIdx) {
      try {
        await projRemove(root, g.pages[i]);
      } catch {
        /* 删不掉也不影响主流程 */
      }
    }
    keptPages = g.pages.filter((_, i) => !dupIdx.includes(i));
    try {
      await noteRebuildPdf(root, g.pdf, keptPages);
      onProgress?.(
        `检测到 ${dupIdx.length} 张重复照片（第 ${dupIdx.map((i) => i + 1).join("、")} 张与前一页相同），已跳过并重建 note.pdf`,
      );
    } catch {
      onProgress?.(`检测到 ${dupIdx.length} 张重复照片，但重建 note.pdf 失败（沿用原 PDF）`);
    }
  }
  // 合并进占位 note.md：front matter 保留（ocr: 待识别 → 引擎标签），正文按页锚点重排
  const stub = await projRead(root, g.note);
  const fmMatch = stub.match(/^(---\n[\s\S]*?\n---)\n?/);
  const fm = fmMatch ? fmMatch[1] : "---\ntitle: 手写笔记\n---";
  const fm2 = fm.replace(/^ocr:.*$/m, `ocr: ${engine}`);
  const title = fm.match(/^title:\s*(.+)$/m)?.[1]?.trim() ?? "手写笔记";
  // v0.11.22：重复页被跳过时页数以去重后为准
  const keptBodies = bodies.filter((_, i) => !dupIdx.includes(i));
  // v0.11.34：标题下的「原始图像/转写方式」说明段不再生成（用户裁定——front matter 已携带同信息）
  const parts: string[] = [`${fm2}\n\n# ${title}`];
  for (const [i, body] of keptBodies.entries()) {
    parts.push(`<!-- page ${i + 1} of ${keptPages.length} -->\n\n${body}`);
  }
  const merged = parts.join("\n\n") + "\n";
  await projWrite(root, g.note, merged);
  // 单页中间稿已并入合并稿，删除避免树上重复
  for (const pr of pageRes) {
    try {
      await projRemove(root, pr.mdPath);
    } catch {
      /* 删不掉也不影响主流程 */
    }
  }
  // v0.11.29：扫描版页图（用户流程第 2 步）——OCR JSON 块框并集（含图/表块）裁边（不扩边）
  // + 背景增白 + 锐化，写入 <dir>/.scan-pages/。它是后续 AI 校对的唯一页图来源；
  // 建好后原页照片即删（第 3 步），校对完成后 App 调 noteScanFinish 合成 .scan.pdf 再删目录。
  // json 页序 → 照片序映射必须考虑 v0.11.22 重复页剔除造成的索引错位。失败不阻塞主流程。
  // v0.11.30：先按服务端方向检测结果把 angle≠0 的页转正回写（EXIF 被剥离的 iPhone 照片
  // 像素横躺，服务端按内容认出角度——2026-11-23 实测 4 页全 angle=90），回写后 note.pdf
  // 与扫描版页图都是正立姿态，扫描构建以 pre_oriented=true 调用（防二次旋转）。
  let scanPages: string[] = [];
  if (engine === "paddleocr" && paddleJsonRel) {
    try {
      const idxMap = keepIdx.length > 0 ? keepIdx : keptPages.map((_, i) => i);
      const nRot = await noteApplyOrientation(root, g.pdf, keptPages, paddleJsonRel, idxMap);
      if (nRot > 0) onProgress?.(`已按识别结果转正 ${nRot} 页（原稿版 PDF 已同步重建）`);
      const built = await noteScanBuild(root, keptPages, paddleJsonRel, idxMap, true);
      scanPages = built.map((b) => b.rel);
      const nCrop = built.filter((b) => b.cropped).length;
      onProgress?.(`已生成扫描版页图 ${built.length} 页（按 JSON 框裁边 ${nCrop} 页）`);
    } catch (e) {
      onProgress?.(`扫描版页图生成失败（校对回退原照片）：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // v0.11.29：照片清理前置——扫描版页图是校对的页图来源（取代 v0.11.19/0.11.20 的
  // 「校对用完再删」）；扫描版建成功后原页照片随即删除，没建成功则保留给校对阶段旧逻辑用。
  // 其余引擎没有校对阶段（OCR 完成即结构化，结构化只吃文本），照旧这里直接删。
  if (engine !== "paddleocr" || scanPages.length > 0) {
    for (const p of g.pages) {
      try {
        await projRemove(root, p);
      } catch {
        /* 删不掉也不影响主流程 */
      }
    }
    onProgress?.(
      engine !== "paddleocr"
        ? "已清理原页照片（本引擎无 AI 校对阶段）"
        : "已删除原页照片（扫描版页图供 AI 校对）",
    );
  } else {
    onProgress?.("保留原稿版 PDF 与原页照片（扫描版未建成，校对仍需对照原图）");
  }
  return { mdPath: g.note, pages: keptPages.length, textChars: merged.length, engine, ocrMd: merged, paddleJsonRel, scanPages };
}

/** v0.11.11 裁切管线：逐页彩色增强后原地重组合成 note.pdf（OCR 之后调用，pages 删除前）。 */
export async function noteFinishPdf(
  root: string,
  pdfRel: string,
  pages: string[],
): Promise<{ enhanced: number; fallback: number }> {
  if (!isTauri) throw new Error("浏览器演示模式不支持");
  return invoke<{ enhanced: number; fallback: number }>("note_finish_pdf", { root, pdfRel, pages });
}

/** v0.11.29 扫描版页图构建：JSON 块框并集裁边（不扩边）+ 背景增白 + 锐化 → <dir>/.scan-pages/page-XX.jpg。 */
export async function noteScanBuild(
  root: string,
  pages: string[],
  jsonRel: string | null,
  jsonIdx: number[],
  preOriented = false,
): Promise<{ rel: string; w: number; h: number; cropped: boolean }[]> {
  if (!isTauri) throw new Error("浏览器演示模式不支持");
  return invoke<{ rel: string; w: number; h: number; cropped: boolean }[]>("note_scan_build", {
    root,
    pages,
    jsonRel,
    jsonIdx,
    preOriented,
  });
}

/** v0.11.30 转正回写：按 OCR JSON 的 doc_preprocessor_res.angle 把 angle≠0 的 page-*.jpg
 *  逆时针转正回写并重建 note.pdf（多照片流程专用；page 文件是导入转码产物，非用户库原图）。 */
export async function noteApplyOrientation(
  root: string,
  pdfRel: string,
  pages: string[],
  jsonRel: string,
  jsonIdx: number[],
): Promise<number> {
  if (!isTauri) throw new Error("浏览器演示模式不支持");
  return invoke<number>("note_apply_orientation", { root, pdfRel, pages, jsonRel, jsonIdx });
}

/** v0.11.29 扫描版收尾：校对完成后 .scan-pages 合成 <stem>.scan.pdf 并删目录（幂等，可反复调）。 */
export async function noteScanFinish(root: string, pdfRel: string): Promise<string | null> {
  if (!isTauri) throw new Error("浏览器演示模式不支持");
  return invoke<string | null>("note_scan_finish", { root, pdfRel });
}

/** v0.11.22：按现有 page 照片原地重组合成 note.pdf（无增强——重复页剔除后刷新 PDF 用）。 */
export async function noteRebuildPdf(root: string, pdfRel: string, pages: string[]): Promise<void> {
  if (!isTauri) throw new Error("浏览器演示模式不支持");
  await invoke<void>("note_rebuild_pdf", { root, pdfRel, pages });
}

/** v0.11.11 单张照片识别后的原位裁切增强：结果直接写回原文件（PNG 无损 / JPEG q90）。
 *  增强失败返回 false，原图不动。 */
export async function imageFinish(root: string, rel: string): Promise<boolean> {
  if (!isTauri) throw new Error("浏览器演示模式不支持");
  return invoke<boolean>("image_finish", { root, rel });
}

/** 文件名基名清洗：非法字符 → -，折叠，去首尾点/空格，截断 60（与 Rust sanitize_name_base 一致） */
function sanitizeNameBase(title: string): string {
  let s = "";
  let prevDash = false;
  for (const ch of title.trim()) {
    if (/[A-Za-z0-9\-_一-鿿]/.test(ch)) {
      s += ch;
      prevDash = false;
    } else if (!prevDash && s.length > 0) {
      s += "-";
      prevDash = true;
    }
  }
  s = s.replace(/^[\-. ]+|[\-. ]+$/g, "");
  return [...s].slice(0, 60).join("").replace(/^[\-.]+|[\-.]+$/g, "");
}

/** v0.12.26：notes bundle 规范化（Rust 侧统一实现）——目录与主文件同 stem
 *  `yy-mm-dd-短标题`；md/pdf/structure.log/隐藏 OCR sidecar 一并改名并回写引用。
 *  返回更新后的 rel；失败返回 null（调用方退回原名，不阻断主流程）。 */
async function renameNoteFiles(
  root: string,
  pdfRel: string,
  mdRel: string,
  _base: string,
  jsonRel?: string,
): Promise<{ mdPath: string; paddleJsonRel?: string; imageRel: string } | null> {
  try {
    const r = await invoke<{
      dirRel: string;
      mdRel: string | null;
      pdfRel: string | null;
      jsonRel: string | null;
    }>("note_bundle_normalize", { root, rel: mdRel || pdfRel });
    return {
      mdPath: r.mdRel ?? mdRel,
      paddleJsonRel: r.jsonRel ?? jsonRel,
      imageRel: r.pdfRel ?? pdfRel,
    };
  } catch {
    return null;
  }
}

/** 批量合成笔记（note.pdf + note.md）按 front matter 标题改名（识别完成时调用） */
async function renameSynthesizedNote(
  root: string,
  pdfRel: string,
  mdRel: string,
  jsonRel?: string,
): Promise<{ mdPath?: string; paddleJsonRel?: string; imageRel?: string }> {
  const stem = pdfRel.split("/").pop()?.replace(/\.pdf$/i, "");
  if (stem !== "note") return {};
  let mdText: string;
  try {
    mdText = await projRead(root, mdRel);
  } catch {
    return {};
  }
  const title = mdText.match(/^title:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
  const base = sanitizeNameBase(title);
  if (!base || base.toLowerCase() === "note") return {};
  return (await renameNoteFiles(root, pdfRel, mdRel, base, jsonRel)) ?? {};
}

/**
 * v0.10.63 的「按正文标题重命名主文件」已由 v0.12.26 命名规范取代：
 * notes bundle 主文件恒与目录同 stem，标题只用于目录短标题（noteDatedRename）。
 * 保留空实现以便调用方链路不变。
 */
export async function renameNoteByHeading(_root: string, _mdRel: string): Promise<{ mdPath: string; imageRel: string } | null> {
  return null;
}

/** OCR 笔记全文模板（front matter + 标题 + 正文；v0.11.34 起不再生成「原始图像/转写方式」说明段）；AI 校对确认覆盖时也用它重建笔记 */
export function buildOcrNoteText(stem: string, imageRel: string, engineLabel: string, mdText: string, title?: string): string {
  const today = new Date().toISOString().slice(0, 10);
  const shown = title?.trim() ? title.trim() : stem;
  // v0.11.34：标题下的「原始图像/转写方式」说明段不再生成（用户裁定——front matter 已携带同信息）
  return `---\ntitle: ${shown}\ntype: 灵感\nstatus: 初稿\nimportance: 3\ncreated: ${today}\nsource: 手写拍摄\nimage: ${imageRel}\nocr: ${engineLabel}\n---\n\n# ${shown}\n\n<!-- page 1 of 1 -->\n\n${mdText}\n`;
}

// —— AI 校对（PaddleOCR → 多模态 LLM 对照原稿修正）——

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** 读取 LLM 配置；未配置完整返回 null（调用方降级为无校对流程） */
export function loadLlmConfig(): LlmConfig | null {
  const { llmBaseUrl, llmApiKey, llmModel } = loadSettings().apiKeys;
  if (!llmApiKey.trim() || !llmModel.trim() || !llmBaseUrl.trim()) return null;
  return { baseUrl: llmBaseUrl.trim(), apiKey: llmApiKey.trim(), model: llmModel.trim() };
}

/**
 * PDF 转换结果 AI 质检：Markdown + 引擎原始 JSON → 文本大模型 → 质检报告（纯文本，无图像）。
 * 全程 Rust 侧发请求（WebView fetch 有 CORS/混合内容限制）。
 * v0.10.85：preflight = 确定性体检清单（程序已查出的可疑项），LLM 复核而非从头找；
 * 长文档 Rust 侧自动按页段窗口化质检再合并。
 */
export async function pdfAudit(cfg: LlmConfig, md: string, ocrJson: string, preflight = ""): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 质检");
  return invoke<string>("pdf_audit", {
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    md,
    ocrJson,
    preflight,
  });
}

/** v0.10.85 确定性体检（无 LLM）：乱码/围栏平衡/$$ 奇偶/图片对账，报告供质检复核并落盘 .log */
export async function pdfPreflight(root: string, rel: string): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持确定性体检");
  return invoke<string>("pdf_preflight", { root, rel });
}

/** v0.12.9：结构化健康报告 + PDF 文本覆盖审计（只读；疑似缺失不自动改稿） */
export async function pdfHealth(root: string, rel: string, sourceRel?: string): Promise<PdfHealthReport> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 PDF 健康检查");
  return invoke<PdfHealthReport>("pdf_health", { root, rel, sourceRel: sourceRel ?? null });
}

/** PDF 引用增强：LLM 给公式/定理插 {#…} 标签、改写序数引用（写盘；不变式校验失败则放弃） */
/** @deprecated v0.10.78 起自动流水线不再调用（结构管道接管其职责）。
 *  保留本导出以便一键回滚；确认稳定后随 engine::pdf_refine 一起删除。 */
export async function pdfRefine(cfg: LlmConfig, root: string, rel: string): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持引用增强");
  return invoke<string>("pdf_refine", {
    root,
    rel,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  });
}

// —— Zotero Web API + WebDAV（v0.10.67：iPad 场景的数据源；桌面也可用） ——

export interface ZotWebConfig {
  apiKey: string;
  userId: string;
  webdavUrl: string;
  webdavUser: string;
  webdavPass: string;
}

/** 读取 Zotero Web / WebDAV 配置；API Key 为空返回 null（调用方继续走本地 sqlite 数据源） */
export function loadZotWebConfig(): ZotWebConfig | null {
  const k = loadSettings().apiKeys;
  if (!k.zoteroApiKey.trim()) return null;
  return {
    apiKey: k.zoteroApiKey.trim(),
    userId: k.zoteroUserId.trim(),
    webdavUrl: k.webdavUrl.trim(),
    webdavUser: k.webdavUser.trim(),
    webdavPass: k.webdavPass.trim(),
  };
}

function zotwebArgs(c: ZotWebConfig) {
  return {
    apiKey: c.apiKey,
    userId: c.userId,
    webdavUrl: c.webdavUrl,
    webdavUser: c.webdavUser,
    webdavPass: c.webdavPass,
  };
}

/** 列条目（元数据走 api.zotero.org；附件 key 用于 WebDAV 取全文） */
export async function zoteroWebList(cfg: ZotWebConfig): Promise<ZoteroItem[]> {
  if (!isTauri) return [];
  return invoke<ZoteroItem[]>("zotero_web_list", zotwebArgs(cfg));
}

/** 导入：元数据 + WebDAV 全文 zip（失败降级为占位注释，不阻断入库） */
export async function zoteroWebImport(cfg: ZotWebConfig, root: string, key: string): Promise<ImportResult> {
  if (!isTauri) throw new Error("浏览器演示模式不支持导入");
  return invoke<ImportResult>("zotero_web_import", { root, key, ...zotwebArgs(cfg) });
}

export interface DavConfig {
  webdavUrl: string;
  webdavUser: string;
  webdavPass: string;
}

/** WebDAV 配置独立于 Zotero Web API：只填 WebDAV 三项也可同步。 */
export function loadDavConfig(): DavConfig | null {
  const k = loadSettings().apiKeys;
  const cfg = {
    webdavUrl: k.webdavUrl.trim(),
    webdavUser: k.webdavUser.trim(),
    webdavPass: k.webdavPass.trim(),
  };
  return cfg.webdavUrl && cfg.webdavUser && cfg.webdavPass ? cfg : null;
}

function davArgs(cfg: DavConfig) {
  return { webdavUrl: cfg.webdavUrl, webdavUser: cfg.webdavUser, webdavPass: cfg.webdavPass };
}

export interface DavSyncReport {
  pushed: string[];
  pulled: string[];
  conflicts: string[];
  skippedDeletes: string[];
  unchanged: number;
  /** v0.10.75：本次在远端新建的目录（含空目录） */
  dirsCreated?: string[];
}

/** 项目目录 ↔ WebDAV 增量双向同步（md/PDF/bib；.researchfusion 派生数据不同步；删除不传播） */
export async function davSync(cfg: DavConfig, root: string): Promise<DavSyncReport> {
  if (!isTauri) throw new Error("浏览器演示模式不支持同步");
  return invoke<DavSyncReport>("dav_sync", { root, ...davArgs(cfg) });
}

/** v0.12.31：同步前检查（只读）——基线 + 内容哈希判定本地/远端谁更新 */
export interface DavSyncCheckReport {
  remoteDir: string;
  firstSync: boolean;
  baselineFiles: number;
  localFiles: number;
  remoteFiles: number;
  inSync: number;
  localNewer: string[];
  remoteNewer: string[];
  conflicts: string[];
  localOnly: string[];
  remoteOnly: string[];
  localMissing: string[];
  remoteMissing: string[];
  unknown: string[];
  hashed: number;
}

export async function davSyncCheck(cfg: DavConfig, root: string): Promise<DavSyncCheckReport> {
  if (!isTauri) throw new Error("浏览器演示模式不支持同步");
  return invoke<DavSyncCheckReport>("dav_sync_check", { root, ...davArgs(cfg) });
}

export interface DavSyncApplyReport {
  mode: string;
  pushed: string[];
  pulled: string[];
  backedUp: string[];
  skippedConflicts: string[];
  skippedMissing: string[];
  /** v0.12.39：检查后又被改动而跳过的文件（下轮重新判定） */
  skippedChanged?: string[];
  /** v0.12.39：有未保存编辑缓冲、本轮未覆盖本地的文件 */
  skippedDirty?: string[];
  /** v0.12.39：逐文件失败信息（其余文件继续） */
  errors?: string[];
  firstSync?: boolean;
  unchanged: number;
}

/** 按检查结果搬运：push/pull 是手动选的方向，auto 只做无歧义的安全双向子集；
 *  holdPaths = 编辑器里尚未保存的本地相对路径，本轮 pull 不覆盖它们。 */
export async function davSyncApply(
  cfg: DavConfig,
  root: string,
  mode: "push" | "pull" | "auto",
  holdPaths: string[] = [],
): Promise<DavSyncApplyReport> {
  if (!isTauri) throw new Error("浏览器演示模式不支持同步");
  return invoke<DavSyncApplyReport>("dav_sync_apply", { root, mode, holdPaths, ...davArgs(cfg) });
}

export type DavDirectionMode = "local" | "remote";

export interface DavDirectionPreview {
  mode: DavDirectionMode;
  remoteDir: string;
  localFiles: number;
  remoteFiles: number;
  uploads: string[];
  downloads: string[];
  deleteRemote: string[];
  moveToTrash: string[];
  unchanged: number;
  blocked: boolean;
  blockReason: string | null;
}

export interface DavDirectionReport {
  mode: DavDirectionMode;
  pushed: string[];
  pulled: string[];
  deletedRemote: string[];
  movedToTrash: string[];
  unchanged: number;
  dirsCreated: string[];
}

export async function davSyncDirectionPreview(
  cfg: DavConfig,
  root: string,
  mode: DavDirectionMode,
): Promise<DavDirectionPreview> {
  if (!isTauri) throw new Error("浏览器演示模式不支持同步");
  return invoke<DavDirectionPreview>("dav_sync_direction_preview", { root, mode, ...davArgs(cfg) });
}

export async function davSyncDirection(
  cfg: DavConfig,
  root: string,
  mode: DavDirectionMode,
): Promise<DavDirectionReport> {
  if (!isTauri) throw new Error("浏览器演示模式不支持同步");
  return invoke<DavDirectionReport>("dav_sync_direction", { root, mode, ...davArgs(cfg) });
}

export interface DavImportReport {
  root: string;
  name: string;
  pulled: string[];
  dirs: string[];
}

/** 列出 WebDAV `ResearchFusion/` 下的项目目录名（含本地没有的） */
export async function davRemoteProjects(cfg: DavConfig): Promise<string[]> {
  if (!isTauri) return [];
  return invoke<string[]>("dav_remote_projects", davArgs(cfg));
}

/** 把云端有而本地没有的项目整包下载到 <parent>/<name>，返回本地项目根 */
export async function davImportRemoteProject(
  cfg: DavConfig,
  name: string,
  parent: string,
): Promise<DavImportReport> {
  if (!isTauri) throw new Error("浏览器演示模式不支持下载云端项目");
  return invoke<DavImportReport>("dav_import_remote_project", { name, parent, ...davArgs(cfg) });
}

export interface DavSettingsReceipt {
  path: string;
  bytes: number;
}

export interface DavSettingsEnvelope {
  path: string;
  settings: Record<string, unknown>;
}

/** 上传 OCR / LLM 等应用设置（WebDAV 凭据由 Rust 固定结构剔除，不进入远端文件）。 */
export async function davSettingsUpload(cfg: DavConfig, settings: unknown): Promise<DavSettingsReceipt> {
  if (!isTauri) throw new Error("浏览器演示模式不支持设置同步");
  return invoke<DavSettingsReceipt>("dav_settings_upload", {
    settingsJson: JSON.stringify(settings),
    ...davArgs(cfg),
  });
}

export async function davSettingsDownload(cfg: DavConfig): Promise<DavSettingsEnvelope> {
  if (!isTauri) throw new Error("浏览器演示模式不支持设置同步");
  return invoke<DavSettingsEnvelope>("dav_settings_download", davArgs(cfg));
}

/** WebDAV 连通性测试：列根目录前 50 项 */
export async function davTest(cfg: DavConfig): Promise<string[]> {
  if (!isTauri) throw new Error("浏览器演示模式不支持连接测试");
  return invoke<string[]>("dav_test", davArgs(cfg));
}

/** AI 语义环境识别：确定性切割 → LLM 批改（JSON 操作脚本）→ 三重校验回退（写盘） */
export async function envRefine(cfg: LlmConfig, root: string, rel: string): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持环境识别");
  return invoke<string>("env_refine", {
    root,
    rel,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  });
}

/** AI 质检一键修复（v0.10.20）：模型只提 find/replace 方案，Rust 程序对账应用
 *  （find 须全文唯一 + 分页/公式/强调/路径/围栏不变式护栏），返回应用/跳过明细 */
export async function pdfAuditFix(
  cfg: LlmConfig,
  root: string,
  rel: string,
  report: string,
): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持质检修复");
  return invoke<string>("pdf_audit_fix", {
    root,
    rel,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    report,
  });
}

/** 引用对账（v0.10.20）：确定性扫描 @kind:key 引用与 {#kind:key} 定义，
 *  有引用无定义的按序数机械补标；候选不唯一则跳过。返回补齐/跳过明细 */
export async function pdfRefReconcile(root: string, rel: string): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持引用对账");
  return invoke<string>("pdf_ref_reconcile", { root, rel });
}

/** v0.11.73：给无标签的定理类环境围栏注入 {#kind:no} 标签。
 * v0.11.79：原文编号优先；无编号用该 kind 的顺序号，候选被占才退 auto-N；旧 auto 键可安全迁移。
 * rel 为空 = 全库扫描；返回累计统计。 */
export async function blocksLabelBackfill(
  root: string,
  rel?: string,
): Promise<{ labeled: number; auto_labeled: number; already_labeled: number; collision: number; relabeled: number }> {
  if (!isTauri) throw new Error("浏览器演示模式不支持块标签回填");
  return invoke("blocks_label_backfill", { root, rel: rel ?? null });
}

/** 手动重建分页锚点：md + 同目录同名 .json → 插回 <!-- page N of M -->；返回页数 */
export async function rebuildPageMarks(root: string, rel: string): Promise<number> {
  if (!isTauri) throw new Error("浏览器演示模式不支持分页重建");
  return invoke<number>("rebuild_page_marks", { root, rel });
}

/** 调试日志追加：AI 质检/引用增强产出写入 <文章目录>/.log（隐藏文件，git 忽略） */
export async function debugLogAppend(root: string, rel: string, op: string, content: string): Promise<void> {
  if (!isTauri) return;
  await invoke<void>("debug_log_append", { root, rel, op, content });
}

/** 转换收尾检查（v0.10.19）：引擎原始 JSON 长期保留在文章目录不再删除；
 *  仅清理 <stem>.style.json 中间产物。返回 true = 分页标记看起来正常；
 *  false = 疑似异常（前端提示用户对照保留的 JSON 诊断） */
export async function pdfCheckPagination(root: string, rel: string): Promise<boolean> {
  if (!isTauri) return true;
  return invoke<boolean>("pdf_check_pagination", { root, rel });
}

/**
 * AI 校对：手写稿照片 + OCR Markdown + 原始 JSON → 多模态大模型 → 修正稿 Markdown。
 * 全程 Rust 侧发请求（WebView fetch 有 CORS/混合内容限制）。
 */
export async function llmProofread(
  root: string,
  imageRel: string,
  cfg: LlmConfig,
  ocrMd: string,
  pageImages: string[] = [],
): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 校对");
  return invoke<string>("llm_proofread", {
    root,
    rel: imageRel,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
    ocrMd,
    pageImages,
  });
}

/** 手写笔记 AI 结构化（v0.10.59）：给 OCR 转写稿加结构标记（标题/节/定理·定义围栏块/证明块），
 *  模型只加结构不改文字，Rust 侧行级/引用/页锚点不变式校验不过则原稿不动。返回摘要。 */
export async function noteStructure(root: string, rel: string, cfg: LlmConfig): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 结构化");
  return invoke<string>("note_structure", {
    root,
    rel,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  });
}

// —— AI 助理（v0.10.74：库内问答/读写/联网/Python 执行 + 人工放行） ——

export interface AgentPendingAction {
  id: number;
  tool: string;
  title: string;
  detail: string;
}

export interface AgentResponse {
  kind: "final" | "approval" | "error";
  /** 序列化后的对话状态（messages+pending），原样回传以继续对话 */
  state: string;
  answer?: string;
  pending?: AgentPendingAction[];
  message?: string;
}

/** @ 提及的项目文件；后端按 root 边界读取正文并注入本轮消息。 */
export interface AgentContext {
  rel: string;
}

export interface AgentChatReq {
  root: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  cseKey: string;
  cseCx: string;
  /** 首次传 undefined；之后回传上次响应的 state */
  state?: string;
  /** 新用户消息（与 approvals 二选一） */
  message?: string;
  /** 与 message 同轮提交的 @ 文件上下文；放行续跑时不要重复传 */
  contexts?: AgentContext[];
  /** 放行决定（与 message 二选一） */
  approvals?: { id: number; approve: boolean; note?: string }[];
  /** 放行档位：strict 逐项确认 / lenient 写自动·跑代码确认 / yolo 全放行 */
  mode: "strict" | "lenient" | "yolo";
}

export async function agentChat(req: AgentChatReq): Promise<AgentResponse> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 助理");
  return invoke<AgentResponse>("agent_chat", { ...req });
}

/** v0.11.65：AI 对话导出纯 Markdown 存档（ai-chats/，同一会话覆盖同一文件） */
export async function chatExportMarkdown(
  root: string,
  title: string,
  messages: { role: string; content: string }[],
): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持对话导出");
  return invoke<string>("chat_export_markdown", { root, title, messagesJson: JSON.stringify(messages) });
}

/** 把选区类快捷动作的回答写入当前文档 bundle 的 `ai-notes.md`，供未来 fusion 渲染。 */
export async function chatAppendDocNote(
  root: string,
  docRel: string,
  action: string,
  question: string,
  answer: string,
  selection?: string,
): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持文档 AI 批注");
  return invoke<string>("chat_append_doc_note", {
    root,
    docRel,
    action,
    question,
    answer,
    selection: selection || null,
  });
}

/** v0.11.65：手写笔记结构化完成后，目录按「YY-MM-DD-短标题」改名（LLM 短标题，失败回退 # 标题） */
export async function noteDatedRename(root: string, mdRel: string, cfg: LlmConfig | null): Promise<string | null> {
  if (!isTauri) throw new Error("浏览器演示模式不支持笔记改名");
  return invoke<string | null>("note_dated_rename", {
    root,
    mdRel,
    baseUrl: cfg?.baseUrl ?? "",
    apiKey: cfg?.apiKey ?? "",
    model: cfg?.model ?? "",
  });
}

// —— git ——

export async function gitInit(root: string): Promise<void> {
  if (isTauri) return invoke<void>("git_init", { root });
}

export async function gitStatus(root: string): Promise<GitStatus> {
  if (isTauri) return invoke<GitStatus>("git_status", { root });
  return {
    available: true,
    dirty: false,
    lastSnapshotAt: null,
    totalCommits: 0,
    currentBranch: "main",
  };
}

/** v0.12.26：项目打开时迁移 notes bundle 命名（yy-mm-dd-短标题；目录与主文件同 stem）。
 *  幂等；返回改动数与被改名目录的 [旧 rel, 新 rel] 映射。 */
export async function notesNormalize(root: string): Promise<{ changed: number; dirs: [string, string][] }> {
  if (!isTauri) return { changed: 0, dirs: [] };
  const r = await invoke<{ changed: number; dirs?: [string, string][] }>("notes_normalize", { root });
  return { changed: r.changed ?? 0, dirs: r.dirs ?? [] };
}

/** 库文件命名规范化（v0.10.60）：literature 按引用名-短标题、手写笔记按「YYMMDD-标题」统一重命名；调用前应先打 git 快照 */
export async function normalizeLibraryNames(root: string): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持命名规范化");
  return invoke<string>("normalize_library_names", { root });
}

export async function gitSnapshot(root: string, message?: string): Promise<GitStatus> {
  if (isTauri) return invoke<GitStatus>("git_snapshot", { root, message });
  return gitStatus(root);
}

/** v0.13.32：老项目 .gitignore 幂等补 cas/ 规则（CAS 产物不进 git 快照）。 */
export async function ensureGitignoreCas(root: string): Promise<boolean> {
  if (isTauri) return invoke<boolean>("ensure_gitignore_cas", { root });
  return false;
}

/** v0.13.32：清理项目内所有 CAS 产物目录（<bundle>/cas/<id>/），返回删除数与释放字节。 */
export async function cleanCasArtifacts(root: string): Promise<{ removed: number; bytes: number }> {
  if (!isTauri) throw new Error("浏览器演示模式不支持清理 CAS 产物");
  return invoke<{ removed: number; bytes: number }>("clean_cas_artifacts", { root });
}

/** v0.13.32：可选目录规范化——literature/notes 目录改名为 <name>.md/ 并重写路径引用（调用前先 git 快照）。 */
export async function normalizeBundleDirs(root: string): Promise<{ renamed: [string, string][]; rewritten: number }> {
  if (!isTauri) throw new Error("浏览器演示模式不支持目录规范化");
  return invoke<{ renamed: [string, string][]; rewritten: number }>("normalize_bundle_dirs", { root });
}

// —— 派生索引（FTS5）与 git 历史 ——

export async function indexRebuild(root: string): Promise<IndexStats> {
  if (isTauri) return invoke<IndexStats>("index_rebuild", { root });
  return { files: 0, docs: 0 };
}

export async function indexSearch(root: string, query: string, limit = 20): Promise<SearchHit[]> {
  if (isTauri) return invoke<SearchHit[]>("index_search", { root, query, limit });
  return [];
}

export async function gitLog(root: string, limit = 100): Promise<GitCommit[]> {
  if (isTauri) return invoke<GitCommit[]>("git_log", { root, limit });
  return [];
}

/** v0.14.0：单篇文档的 git 历史（Rust 侧 `git log --follow`，包含重命名前路径）。 */
export async function gitLogFile(root: string, rel: string, limit = 100): Promise<GitCommit[]> {
  if (isTauri) return invoke<GitCommit[]>("git_log_file", { root, rel, limit });
  return [];
}

export async function gitShowNames(root: string, rev: string): Promise<string[]> {
  if (isTauri) return invoke<string[]>("git_show_names", { root, rev });
  return [];
}

export async function gitShowFile(root: string, rev: string, rel: string): Promise<string> {
  if (isTauri) return invoke<string>("git_show_file", { root, rev, rel });
  return "";
}

export async function gitRestoreFile(root: string, rev: string, rel: string): Promise<void> {
  if (isTauri) return invoke<void>("git_restore_file", { root, rev, rel });
}

export async function bibtexConsolidate(root: string): Promise<BibConsolidateResult> {
  if (isTauri) return invoke<BibConsolidateResult>("bibtex_consolidate", { root });
  return { relPath: "references.bib", entries: 0, files: 0 };
}

export async function refsPull(root: string, zoteroDir: string): Promise<RefsPullResult> {
  if (isTauri) return invoke<RefsPullResult>("refs_pull", { root, zoteroDir });
  return { scanned: 0, pulled: [], skipped: [], missing: [] };
}

/** v0.11.58：扫描所有笔记/文档里的 @ 引用名，把不在项目、但 Zotero 里有的批量拉取（本地 sqlite 优先，Web API 兜底；cfg 为 null 则只用本地） */
export async function noteRefsPull(root: string, zoteroDir: string, cfg: ZotWebConfig | null): Promise<NoteRefsPullResult> {
  if (!isTauri) return { scanned: 0, found: 0, pulled: [], skipped: [], missing: [] };
  const empty = { apiKey: "", userId: "", webdavUrl: "", webdavUser: "", webdavPass: "" };
  return invoke<NoteRefsPullResult>("note_refs_pull", { root, zoteroDir, ...(cfg ? zotwebArgs(cfg) : empty) });
}

export async function convertAudit(root: string): Promise<AuditIssue[]> {
  if (isTauri) return invoke<AuditIssue[]>("convert_audit", { root });
  return [];
}

export async function refBacklinks(root: string, slug: string): Promise<Backlink[]> {
  if (isTauri) return invoke<Backlink[]>("ref_backlinks", { root, slug });
  return [];
}

export async function refFusion(root: string, slug: string): Promise<FusionNote[]> {
  if (isTauri) return invoke<FusionNote[]>("ref_fusion", { root, slug });
  return [];
}

/** v0.12.29：笔记自动链接结果（规则启发式，气泡写入融合稿「读书笔记」段，笔记原文不动） */
export interface AutolinkNoteResult {
  noteRel: string;
  paper: string | null;
  bubbles: number;
  changed: boolean;
  /** v0.13.0：已生成待审提案（未直接写盘） */
  proposed?: boolean;
  reason: string;
}

export interface AutolinkReport {
  notes: AutolinkNoteResult[];
  linked: number;
  bubbles: number;
  /** v0.13.0：本次生成/复用的待审提案数 */
  proposals?: number;
}

/** v0.13.0：AI 提案（AI 永不直接改文件；审阅通过且目标未被改动才原子写回）。 */
export interface Proposal {
  id: string;
  status: "pending" | "accepted" | "rejected" | "conflict";
  kind: string;
  target_rel: string;
  base_hash: string;
  before: string;
  after: string;
  diff: string;
  sources: EvidenceRef[];
  model?: string | null;
  usage?: unknown;
  created: number;
  decided?: number | null;
  latest_diff?: string;
}

export async function listProposals(root: string): Promise<Proposal[]> {
  if (isTauri) return invoke<Proposal[]>("proposal_list", { root });
  return [];
}

/** v0.13.13：把项目内旧 `_research/` 迁到隐藏的 `.research/`（幂等；旧、新目录同时存在时保留新内容）。 */
export async function migrateResearchDir(root: string): Promise<boolean> {
  if (!isTauri) return false;
  return invoke<boolean>("research_dir_migrate", { root });
}

export async function decideProposal(root: string, id: string, accept: boolean): Promise<Proposal> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 提案箱");
  return invoke<Proposal>("proposal_decide", { root, id, accept });
}

export async function createProposal(
  root: string,
  kind: string,
  targetRel: string,
  after: string,
  sources?: EvidenceRef[],
  model?: string,
): Promise<Proposal> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 提案箱");
  return invoke<Proposal>("proposal_create", {
    root,
    kind,
    targetRel,
    after,
    sources: sources ?? null,
    model: model ?? null,
  });
}

/** 自动链接：不传 rel = 全项目 notes/；传 rel = 单篇（其内容须为 notes/ 下笔记） */
export async function notesAutolink(
  root: string,
  rel?: string,
  asProposal = true,
): Promise<AutolinkReport> {
  if (isTauri) return invoke<AutolinkReport>("notes_autolink", { root, rel: rel ?? null, asProposal });
  return { notes: [], linked: 0, bubbles: 0, proposals: 0 };
}

/** v0.13.0：统一任务注册表快照（`.researchfusion/jobs.json`，重启后可读上次失败原因）。 */
export interface JobSnapshot {
  id: string;
  kind: string;
  key: string;
  scope: string;
  state: "queued" | "running" | "done" | "failed" | "cancelled";
  phase: string;
  done: number;
  total: number;
  message: string;
  created: number;
  updated: number;
  errorReason?: string;
  nextActions: string[];
}

export async function listJobs(root: string): Promise<JobSnapshot[]> {
  if (isTauri) return invoke<JobSnapshot[]>("job_list", { root });
  return [];
}

export async function cancelJob(root: string, id: string): Promise<boolean> {
  if (isTauri) return invoke<boolean>("job_cancel", { root, id });
  return false;
}

/** v0.13.33：清除已结束的任务记录（done/failed/cancelled），返回清除数量。 */
export async function clearJobs(root: string): Promise<number> {
  if (isTauri) return invoke<number>("jobs_clear", { root });
  return 0;
}

// ——— CAS 内核执行（Wolfram）：与统一任务注册表配套，execKey 既作任务去重键也作终止定位键 ———

/** 内核执行结果：type=text 正常输出，type=error 错误（前端在代码块输出区原位展示）。
 *  artifacts：本次落入 cas/<id>/ 的媒体产物（项目相对路径：png/gif/mp4 等），供卡片内展示。 */
export interface KernelOutput {
  type: "text" | "error";
  text: string;
  artifacts?: string[];
  /** 本次执行对应的运行账本 id（.researchfusion/runs/<id>.json）。 */
  runId?: string | null;
}

/** 内核可用性探测：resolved 为自动解析后的可执行路径，exists 表示是否找到。 */
export interface KernelDetect {
  path: string;
  resolved: string;
  exists: boolean;
}

/** 执行一段 CAS 代码。root/rel 供任务注册表登记，execKey 供同 key 去重与终止定位。
 *  artifactDir：bundle 内 cas/<id>/ 相对路径——内核 cwd 与输出落盘位置（空串则 cwd=root，不落盘）。 */
export async function kernelExec(
  root: string,
  rel: string,
  lang: string,
  code: string,
  path: string,
  execKey: string,
  artifactDir = "",
): Promise<KernelOutput> {
  if (isTauri) return invoke<KernelOutput>("kernel_exec", { root, rel, lang, code, path, execKey, artifactDir });
  return { type: "error", text: "浏览器演示模式不支持 CAS 执行" };
}

/** 终止某次执行（按 execKey 杀子进程）；无运行进程时返回 false。 */
export async function kernelKill(execKey: string): Promise<boolean> {
  if (isTauri) return invoke<boolean>("kernel_kill", { execKey });
  return false;
}

/** 探测某内核可执行路径是否可用（设置页按内核 id 展示）。 */
export async function kernelDetect(id: string, path: string): Promise<KernelDetect> {
  if (isTauri) return invoke<KernelDetect>("kernel_detect", { id, path });
  return { path, resolved: "", exists: false };
}

/** 单个 CAS 代码块的临时 AI 对话请求参数。history 旧→新，仅取最近若干条。 */
export interface CasBlockChatReq {
  baseUrl: string;
  apiKey: string;
  model: string;
  lang: string;
  code: string;
  output: string;
  history: { role: string; content: string }[];
  question: string;
}

/** 就某个 CAS 代码块（代码 + 输出上下文）向 LLM 提问，返回回答文本。Rust 侧发请求避开 CORS。 */
export async function casBlockChat(req: CasBlockChatReq): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 对话");
  return invoke<string>("cas_block_chat", {
    baseUrl: req.baseUrl,
    apiKey: req.apiKey,
    model: req.model,
    lang: req.lang,
    code: req.code,
    output: req.output,
    history: req.history,
    question: req.question,
  });
}

/**
 * v0.11.40：手写导入支持 多张图片 或 扫描 PDF——系统对话框（Rust）选文件后按类型分流：
 * 图片走原管线（按拍摄时间分组）；PDF 由 pdf.js 逐页渲染为 JPEG（长边≈2200、短边≥736、≤4x），
 * 交 Rust 走与图片完全相同的 build_note_group 管线（归一化/相邻剔重/合成 note.pdf/占位）。
 */
export async function handwritingImport(root: string): Promise<HandwritingImportResult> {
  if (!isTauri) throw new Error("浏览器演示模式不支持手写照片导入");
  const files = await invoke<string[]>("handwriting_pick_files");
  const images = files.filter((f) => /\.(png|jpe?g)$/i.test(f));
  const pdfs = files.filter((f) => /\.pdf$/i.test(f));
  const merged: HandwritingImportResult = { groups: [], skipped: [] };
  if (images.length) {
    const r = await invoke<HandwritingImportResult>("handwriting_import_files", { root, files: images });
    merged.groups.push(...r.groups);
    merged.skipped.push(...r.skipped);
  }
  for (const pdf of pdfs) {
    const pages = await renderPdfToJpegs(pdf);
    const name = pdf.split("/").pop() ?? pdf;
    const r = await invoke<HandwritingImportResult>("handwriting_import_pdf", { root, name, pages });
    merged.groups.push(...r.groups);
    merged.skipped.push(...r.skipped);
  }
  return merged;
}

/** 扫描 PDF → 每页一张 JPEG（base64）：pdf.js 渲染，分辨率对齐照片管线的归一化口径 */
async function renderPdfToJpegs(path: string): Promise<string[]> {
  const b64 = await invoke<string>("read_abs_file_b64", { path });
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const pdfjs = await import("pdfjs-dist");
  const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await pdfjs.getDocument({ data: bytes }).promise;
  const out: string[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const base = page.getViewport({ scale: 1 });
      const longSide = Math.max(base.width, base.height);
      const shortSide = Math.min(base.width, base.height);
      let scale = 2200 / longSide;
      if (shortSide * scale < 736) scale = 736 / shortSide;
      scale = Math.min(scale, 4);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport }).promise;
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.92));
      if (!blob) throw new Error(`第 ${p} 页渲染失败`);
      const dataUrl = await new Promise<string>((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(fr.result as string);
        fr.onerror = () => rej(new Error(`第 ${p} 页编码失败`));
        fr.readAsDataURL(blob);
      });
      out.push(dataUrl.slice(dataUrl.indexOf(",") + 1));
      page.cleanup();
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    void doc.destroy();
  }
  return out;
}

/** 对项目中已有图像重新扫描增强 */
/** 图像 → data URL（应用内预览用） */
export async function imageDataUrl(root: string, rel: string): Promise<string> {
  if (isTauri) return invoke("image_data_url", { root, rel });
  // 浏览器演示模式：1×1 PNG
  return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
}

/** v0.12.16：PDF 首页缩略图快速通道（macOS 原生，带磁盘缓存）；不可用时返回 null 由调用方回退 pdf.js。 */
export async function pdfThumbDataUrl(root: string, rel: string, maxPx = 460): Promise<string | null> {
  if (!isTauri) return null;
  try {
    return await invoke<string>("pdf_thumb_data_url", { root, rel, maxPx });
  } catch {
    return null;
  }
}

/** 手写翻牌对照：原图页列表与 PDF 回退源 */
export async function noteCompareAssets(root: string, rel: string): Promise<NoteCompareAssets> {
  if (isTauri) return invoke<NoteCompareAssets>("note_compare_assets", { root, rel });
  // 演示模式提供内置单页 PDF，便于完整走通分页稿的翻面交互。
  return { images: [], pdf: rel.replace(/\.md$/i, ".pdf") };
}

/** PDF → data URL（应用内 pdf.js 浏览用） */
export async function pdfDataUrl(root: string, rel: string): Promise<string> {
  if (isTauri) return invoke("pdf_data_url", { root, rel });
  // 浏览器演示模式：单页空白 PDF（pdf.js 可渲染）
  return "data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA1NCA+PgpzdHJlYW0KQlQgL0YxIDI0IFRmIDcyIDcyMCBUZCAoUmVzZWFyY2hGdXNpb24gRGVtbyBQREYpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMTUgMDAwMDAgbiAKMDAwMDAwMDI0MSAwMDAwMCBuIAowMDAwMDAwMzQ1IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKNDE1CiUlRU9G";
}

/** v0.12.1：视频 facet 转 data URL（仅用于卡片首帧缩略图；>32MB 拒绝） */
export async function mediaDataUrl(root: string, rel: string): Promise<string> {
  if (isTauri) return invoke<string>("media_data_url", { root, rel });
  throw new Error("演示模式不支持视频预览");
}

/** mode: "color" 彩色增强版 .enhanced.png（保色去噪/去阴影/纠偏）；"ink" 笔迹提取 .ink.png（纸底色/阴影透明，仅保留笔写颜色）；"gray"（默认）灰度清晰版 .clean.png */
export async function imageEnhance(root: string, rel: string, mode: "color" | "ink" | "gray" = "gray"): Promise<ImageEnhanceResult> {
  if (isTauri) return invoke<ImageEnhanceResult>("image_enhance", { root, rel, mode });
  throw new Error("浏览器演示模式不支持图像增强");
}

// —— 浏览器演示模式假数据 ——

function demoTree(): FsItem[] {
  const mk = (id: string, rel: string, name: string, kind: "dir" | "file", children?: FsItem[]): FsItem => ({
    id,
    rel,
    name,
    kind,
    children,
  });
  return [
    mk("d1", "literature", "literature", "dir", [mk("f2", "literature/attention.md", "attention.md", "file")]),
    mk("d2", "notes", "notes", "dir", [mk("f3", "notes/reading.md", "reading.md", "file")]),
    mk("d3", "ai-chats", "ai-chats", "dir"),
    mk("d4", "ideas", "ideas", "dir", [mk("f4", "ideas/research-plan.md", "research-plan.md", "file")]),
    mk("d5", "computation", "computation", "dir"),
    mk("d6", "writing", "writing", "dir", [mk("f5", "writing/outline.md", "outline.md", "file")]),
    mk("f1", "project.md", "project.md", "file"),
  ];
}

// ---------- v0.10.54 手写笔记 @引用 ----------

export interface RefCandidate {
  slug: string;
  rel: string;
  title: string;
  kind: string; // literature | note | file
}

export interface RefAnchor {
  kind: string; // page | sec | thm | eq
  value: string; // 形如 thm:2.1
  label: string;
}

/** 可引用文件候选（@ 补全第一阶段）：文献 slug / 手写笔记 / 项目内其他 md */
export async function refCandidates(root: string): Promise<RefCandidate[]> {
  if (!isTauri) return [];
  return invoke<RefCandidate[]>("ref_candidates", { root });
}

/** 某文件的锚点清单（@ 补全第二阶段：页/节/定理/公式坐标） */
export async function refAnchors(root: string, rel: string): Promise<RefAnchor[]> {
  if (!isTauri) return [];
  return invoke<RefAnchor[]>("ref_anchors", { root, rel });
}

/** 手动同步手写笔记的 front matter refs 字段（落盘会自动同步，此为兜底/排查入口） */
export async function refsSync(root: string, rel: string): Promise<{ refs: string[]; changed: boolean }> {
  if (!isTauri) return { refs: [], changed: false };
  return invoke("refs_sync", { root, rel });
}


// ---------- v0.10.55 被引卡片栏 ----------

/** v0.13.0：跨端统一证据锚点（与 Rust `refanchor::EvidenceRef` 同构）。 */
export interface EvidenceRef {
  v: number;
  source_rel: string;
  block_id: string;
  kind: string;
  quote: string;
  prefix: string;
  suffix: string;
  text_hash: string;
  page?: number;
  bbox?: number[];
}

export interface NoteCard {
  note_rel: string;
  /** 笔记 refs 里的原始条目（@slug 或 @slug#coord） */
  entry: string;
  /** 解析到的目标锚点 kind:value（thm:2.1 等）；null = 文件级引用（置顶） */
  anchor: string | null;
  anchor_label: string;
  /** 目标位置已变动（坐标未命中，降级） */
  drifted: boolean;
  /** 引用所在块（≤12 行 markdown） */
  excerpt: string;
  /** v0.13.0：统一证据（quote/prefix/suffix/text_hash）；旧数据在读取时按当前锚点补齐。 */
  evidence?: EvidenceRef;
}

/** 哪些手写笔记引用了 rel 这篇文档（卡片栏数据源；只扫各笔记 front matter 的 refs 行） */
export async function noteCards(root: string, rel: string): Promise<NoteCard[]> {
  if (!isTauri) return [];
  return invoke<NoteCard[]>("note_cards", { root, rel });
}

/** v0.13.0（PaperRead 借鉴 Phase 1）：类型化研究笔记模板。 */
export interface NoteTemplate {
  kind: "topic" | "concept" | "question" | "hypothesis" | "paper-note" | "comparison";
  label: string;
  sections: string[];
  guidance: string;
}

export async function noteTemplates(): Promise<NoteTemplate[]> {
  if (!isTauri) return [];
  return invoke<NoteTemplate[]>("note_templates");
}

export async function noteTemplateSkeleton(kind: string, title: string): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持模板笔记");
  return invoke<string>("note_template_skeleton", { kind, title });
}

/** v0.13.1（PaperRead 借鉴 M1）：AI 按六类模板起草研究笔记（只生成提案，接受后才写入）。 */
export async function noteDraft(
  root: string,
  kind: string,
  title: string,
  instruction: string | undefined,
  cfg: LlmConfig,
): Promise<Proposal> {
  if (!isTauri) throw new Error("浏览器演示模式不支持 AI 起草笔记");
  return invoke<Proposal>("note_draft", {
    root,
    kind,
    title,
    instruction: instruction || null,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  });
}

/** v0.13.0（PaperRead 借鉴 Phase 1）：对一篇论文跑证明体检，结果进入 AI 提案箱。 */
export async function proofAudit(
  root: string,
  rel: string,
  focus: string | undefined,
  cfg: LlmConfig,
): Promise<Proposal> {
  if (!isTauri) throw new Error("浏览器演示模式不支持证明体检");
  return invoke<Proposal>("proof_audit", {
    root,
    rel,
    focus: focus || null,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  });
}

/** v0.13.52：研究复盘（Fresh-eyes Review）——四问复盘项目进展 → AI 提案箱。 */
export async function researchReview(
  root: string,
  rel: string | undefined,
  goal: string | undefined,
  cfg: LlmConfig,
): Promise<Proposal> {
  if (!isTauri) throw new Error("浏览器演示模式不支持研究复盘");
  return invoke<Proposal>("research_review", {
    root,
    rel: rel || null,
    goal: goal || null,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  });
}

// ---------- v0.13.52：研究运行账本（Run Ledger）与项目技能（Skills） ----------

export interface RunRecord {
  id: string;
  kind: string;
  title: string;
  state: "running" | "done" | "error" | "cancelled" | string;
  created: number;
  finished?: number | null;
  durationMs?: number | null;
  rel: string;
  lang: string;
  codeHash: string;
  execKey: string;
  artifactDir: string;
  artifacts: string[];
  summary: string;
  model?: string | null;
  parentId?: string | null;
  meta?: Record<string, unknown> | null;
}

export async function runsList(root: string, limit = 50): Promise<RunRecord[]> {
  if (!isTauri) return [];
  return invoke<RunRecord[]>("runs_list", { root, limit });
}

export async function runsGet(root: string, id: string): Promise<RunRecord | null> {
  if (!isTauri) return null;
  return invoke<RunRecord | null>("runs_get", { root, id });
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "project" | string;
  body: string;
}

export async function skillList(root: string): Promise<Skill[]> {
  if (!isTauri) return [];
  return invoke<Skill[]>("skill_list", { root });
}

export async function skillGet(root: string, id: string): Promise<Skill | null> {
  if (!isTauri) return null;
  return invoke<Skill | null>("skill_get", { root, id });
}

// ---------- v0.13.52：文献在线检索（arXiv 为主，OpenAlex / PubMed 补充）与证据图 ----------

export interface LitHit {
  source: string;
  id: string;
  title: string;
  authors: string;
  year: string;
  venue: string;
  url: string;
  doi: string;
  abstractText: string;
  citedBy?: number | null;
}

export interface LitSearchResult {
  hits: LitHit[];
  errors: string[];
  sources: string[];
}

export type LitSearchBudget = "fast" | "balanced" | "deep";

export interface LitSearchStep {
  iteration: number;
  action: "initial" | "broaden" | "narrow" | string;
  query: string;
  purpose: string;
  resultCount: number;
  added: number;
  total: number;
}

/** 带本地融合评分（可选 LLM 相关性评分）的文献结果。 */
export interface RankedLitHit extends LitHit {
  score: number;
  reasons: string[];
}

export interface SmartLitSearchResult {
  hits: RankedLitHit[];
  steps: LitSearchStep[];
  errors: string[];
  notes: string[];
  sources: string[];
  budget: string;
  usedLlm: boolean;
  candidateCount: number;
}

export interface LitSearchLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export async function litSearch(query: string, limit = 10): Promise<LitSearchResult> {
  if (!isTauri) return { hits: [], errors: ["浏览器演示模式不支持在线文献检索"], sources: [] };
  return invoke<LitSearchResult>("lit_search", { query, limit });
}

/** v0.16.0：问题驱动多轮检索 + 融合评分；llm 为 null 时纯本地排序。 */
export async function litSearchSmart(
  query: string,
  limit = 10,
  budget: LitSearchBudget = "balanced",
  llm: LitSearchLlmConfig | null = null,
): Promise<SmartLitSearchResult> {
  if (!isTauri) {
    return {
      hits: [],
      steps: [],
      errors: ["浏览器演示模式不支持在线文献检索"],
      notes: [],
      sources: [],
      budget,
      usedLlm: false,
      candidateCount: 0,
    };
  }
  return invoke<SmartLitSearchResult>("lit_search_smart", { query, limit, budget, llm });
}

/** 保存 canvas 裁剪出的 PNG data URL 到项目内相对路径（如 bundle/evidence/figure-p3-xxx.png）。 */
export async function savePngDataUrl(root: string, rel: string, dataUrl: string): Promise<string> {
  if (!isTauri) throw new Error("浏览器演示模式不支持保存证据图");
  return invoke<string>("write_png_data_url", { root, rel, dataUrl });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauri) {
    window.open(url, "_blank", "noopener");
    return;
  }
  await invoke("open_external_url", { url });
}

/** v0.13.0（PaperRead 借鉴 Phase 1）：统一 RAG 上下文组装。 */
export interface GatherSource {
  rel: string;
  snippet: string;
  kind: "current" | "search" | "note";
  /** 1-based source line for clickable [S#] links. */
  line: number;
}

export interface GatherResult {
  text: string;
  sources: GatherSource[];
}

export async function ragGather(
  root: string,
  query: string,
  rel?: string,
  line?: number,
): Promise<GatherResult> {
  if (!isTauri) return { text: "", sources: [] };
  return invoke<GatherResult>("rag_gather", { root, query, rel: rel ?? null, line: line ?? null });
}

/** v0.13.0 Phase 1：选区「加笔记」——后端直接追加引用块 + 评注 + EvidenceRef。 */
export interface ParagraphNoteAdded {
  note_rel: string;
  anchor: string;
}

export async function paragraphNoteAdd(
  root: string,
  rel: string,
  anchor: string,
  quote: string,
  comment: string,
  noteRel?: string,
): Promise<ParagraphNoteAdded> {
  if (!isTauri) throw new Error("浏览器演示模式不支持直接写入阅读笔记");
  return invoke<ParagraphNoteAdded>("paragraph_note_add", {
    root,
    rel,
    anchor,
    quote,
    comment,
    noteRel: noteRel ?? null,
  });
}

/** v0.13.36 P2: 问 AI 的 macOS 原生语音输入（长按说话）。 */
export type SpeechEvent =
  | { event: "status"; state: "authorizing" | "recording" | "stopping" }
  | { event: "partial" | "final"; text: string }
  | { event: "canceled" }
  | { event: "error"; message: string };

export async function speechStart(): Promise<void> {
  if (!isTauri) throw new Error("语音输入目前仅支持 macOS 桌面版");
  return invoke("speech_start");
}

export async function speechPoll(): Promise<SpeechEvent[]> {
  if (!isTauri) return [];
  return invoke<SpeechEvent[]>("speech_poll");
}

export async function speechStop(): Promise<void> {
  if (!isTauri) return;
  return invoke("speech_stop");
}

export async function speechCancel(): Promise<void> {
  if (!isTauri) return;
  return invoke("speech_cancel");
}

/** v0.15.0：参考文献核验（PaperSeek 思路的原生确定性移植；不调用 LLM）。 */
export interface CitationFieldCheck {
  field: string;
  cited: string;
  found: string;
  status: "match" | "partial" | "mismatch" | "missing";
  note?: string;
}

export interface CitationCandidate {
  sources: string[];
  via: string[];
  title: string;
  authors: string;
  year: string;
  venue: string;
  volume: string;
  issue: string;
  pages: string;
  publisher: string;
  doi: string;
  arxiv: string;
  pmid: string;
  kind: string;
  url: string;
  titleSimilarity: number;
  strongMatch: boolean;
  fields: CitationFieldCheck[];
  matchedFields: string[];
  differences: string[];
  missing: string[];
}

export interface CitationParsedReference {
  style: string;
  title: string;
  authors: string;
  year: string;
  venue: string;
  doi: string;
  arxiv: string;
  pmid: string;
  volume: string;
  issue: string;
  pages: string;
  publisher: string;
  isbn: string;
  kind: string;
  uncertain: boolean;
}

export interface CitationLookupCheck {
  source: string;
  via: string;
  query: string;
  status: "found" | "no_match" | "unavailable";
  count: number;
  note?: string;
}

export type CitationVerdict = "verified" | "needs_review" | "not_found";

export interface ReferenceVerification {
  row: number;
  raw: string;
  parsed: CitationParsedReference;
  verdict: CitationVerdict;
  summary: string;
  issues: string[];
  candidates: CitationCandidate[];
  checks: CitationLookupCheck[];
}

export interface CitationVerifyResult {
  total: number;
  verified: number;
  needsReview: number;
  notFound: number;
  references: ReferenceVerification[];
}

export async function citationVerify(references: string[]): Promise<CitationVerifyResult> {
  if (!isTauri) throw new Error("浏览器演示模式不支持联网引用核验");
  return invoke<CitationVerifyResult>("citation_verify", { references });
}
