// v0.11.94：子目录导入 + 转换流程（Sidebar 菜单与目录画廊共用，避免两处复制）
import { imageOcrSmart, literatureImportFiles, pdfConvert, pickFiles, projImportFiles } from "./bridge";
import { kindForRel } from "./bundleModel";
import { stampImportedMetadata } from "./bundleMeta";
import { convertFinish, convertStart, emitPdfConverted } from "./convertBus";
import { emitOcrDone } from "./proofreadBus";
import type { PdfEngine } from "./types";

export interface ImportHooks {
  onMutate: () => void;
  onOpenFile: (rel: string) => void;
  onError: (msg: string) => void;
  onInfo: (msg: string) => void;
}

/** PDF → Markdown（后台任务，进度走右下角气泡；完成后通知 App 层编排 AI 质检） */
export async function convertPdfItem(root: string, rel: string, pdfEngine: PdfEngine, hooks: ImportHooks): Promise<void> {
  convertStart(rel, "准备转换…");
  try {
    const r = await pdfConvert(root, rel, pdfEngine);
    convertFinish(rel, true, `${r.mdPath}（约 ${r.pages} 页，图片 ${r.images} 张）`, root);
    hooks.onInfo(`转换完成：${r.mdPath}（正文 ${r.textChars} 字）`);
    emitPdfConverted({ root, rel, mdPath: r.mdPath, jsonRel: r.jsonRel ?? null });
    hooks.onMutate();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    convertFinish(rel, false, msg, root);
    hooks.onError(`PDF 转换失败：${msg}`);
  }
}

/** 图像 → 手写识别 Markdown（后台任务；完成后通知 App 层编排校对/结构化） */
export async function ocrImageItem(root: string, rel: string, hooks: ImportHooks, openResult = true): Promise<void> {
  convertStart(rel, "手写识别中…");
  try {
    const r = await imageOcrSmart(root, rel);
    convertFinish(rel, true, r.mdPath, root);
    emitOcrDone({
      root,
      imageRel: r.imageRel ?? rel,
      noteRel: r.mdPath,
      engine: r.paddleJsonRel ? "paddleocr" : "mineru",
      ocrMd: r.ocrMd,
      jsonRel: r.paddleJsonRel,
      scanPages: r.scanPages ?? [],
    });
    hooks.onInfo(`识别完成：${r.mdPath}（约 ${r.pages} 页，正文 ${r.textChars} 字）`);
    hooks.onMutate();
    if (openResult) hooks.onOpenFile(r.mdPath);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    convertFinish(rel, false, msg, root);
    hooks.onError(`手写识别失败：${msg}`);
  }
}

/**
 * v0.11.94：在项目的任意子目录里导入文件（多选 → 拷贝进目录 → 按类型自动渲染为 MD）。
 * PDF 走全文转换管线，图像走手写识别管线，其余类型仅拷贝入库。
 */
export async function importFilesIntoDir(root: string, relDir: string, pdfEngine: PdfEngine, hooks: ImportHooks): Promise<void> {
  let files: string[];
  try {
    files = await pickFiles("all");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg !== "未选择文件") hooks.onError(`打开文件选择失败：${msg}`);
    return;
  }
  let rels: string[];
  try {
    // v0.12.27：导入到 literature 容器 → 同 stem 文件收进一个 bundle，PDF 在 bundle 内转换
    rels = relDir === "literature" ? await literatureImportFiles(root, files) : await projImportFiles(root, relDir, files);
  } catch (e) {
    hooks.onError(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (relDir === "literature") {
    hooks.onMutate();
    // 元信息盖在 bundle 目录上（每个导入文档一个）
    for (const dir of new Set(rels.map((rel) => rel.split("/").slice(0, 2).join("/")))) {
      void stampImportedMetadata(root, dir, "literature", true).catch(() => {});
    }
    for (const rel of rels) {
      if (rel.toLowerCase().endsWith(".pdf")) {
        void convertPdfItem(root, rel, pdfEngine, hooks);
      } else {
        hooks.onInfo(`已导入：${rel}`);
      }
    }
    return;
  }
  hooks.onMutate();
  for (const rel of rels) {
    // v0.12.1：导入即记录精确 importedAt（已有 metadata 不覆盖）；转换失败也不影响已写入的导入时间。
    void stampImportedMetadata(root, rel, kindForRel(rel), false).catch(() => {});
    const lower = rel.toLowerCase();
    if (lower.endsWith(".pdf")) {
      void convertPdfItem(root, rel, pdfEngine, hooks);
    } else if (/\.(png|jpe?g|webp)$/i.test(rel)) {
      // 批量导入不逐个打开结果（避免标签页爆炸），转换气泡里可见进度
      void ocrImageItem(root, rel, hooks, false);
    } else {
      hooks.onInfo(`已导入：${rel}（暂不支持的类型，仅拷贝入库）`);
    }
  }
}
