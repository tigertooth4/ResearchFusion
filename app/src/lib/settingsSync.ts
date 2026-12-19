import type { PdfEngine, Preferences } from "./types";

/** 与 iOS `app-settings.json` 兼容的设置结构；WebDAV 凭据永不进入此对象。 */
export interface SyncableSettings {
  schemaVersion: 1;
  appearance: Preferences["theme"];
  oxrUrl: string;
  oxrApiKey: string;
  zoteroUserId: string;
  zoteroApiKey: string;
  llmBaseUrl: string;
  llmModel: string;
  llmApiKey: string;
  cseCx: string;
  cseApiKey: string;
  imageBaseUrl?: string;
  imageApiKey?: string;
  imageModel?: string;
  pdfEngine?: PdfEngine;
  handwritingEngine?: NonNullable<Preferences["handwritingEngine"]>;
  paddleApiUrl?: string;
  paddleApiKey?: string;
  llmAuditModel?: string;
  llmAuditEnabled?: boolean;
  embeddingModel?: string;
  embeddingApiKey?: string;
}

export function syncableSettingsFromPrefs(prefs: Preferences): SyncableSettings {
  return {
    schemaVersion: 1,
    appearance: prefs.theme,
    oxrUrl: prefs.apiKeys.oxrApiUrl,
    oxrApiKey: prefs.apiKeys.oxrApiKey,
    zoteroUserId: prefs.apiKeys.zoteroUserId,
    zoteroApiKey: prefs.apiKeys.zoteroApiKey,
    llmBaseUrl: prefs.apiKeys.llmBaseUrl,
    llmModel: prefs.apiKeys.llmModel,
    llmApiKey: prefs.apiKeys.llmApiKey,
    cseCx: prefs.apiKeys.googleCseCx,
    cseApiKey: prefs.apiKeys.googleCseKey,
    imageBaseUrl: prefs.apiKeys.imageBaseUrl,
    imageApiKey: prefs.apiKeys.imageApiKey,
    imageModel: prefs.apiKeys.imageModel,
    pdfEngine: prefs.pdfEngine ?? "mineru",
    handwritingEngine: prefs.handwritingEngine ?? "mineru",
    paddleApiUrl: prefs.apiKeys.paddleApiUrl,
    paddleApiKey: prefs.apiKeys.paddleApiKey,
    llmAuditModel: prefs.apiKeys.llmAuditModel ?? "",
    llmAuditEnabled: prefs.llmAuditEnabled ?? true,
    embeddingModel: prefs.apiKeys.embeddingModel,
    embeddingApiKey: prefs.apiKeys.embeddingApiKey,
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** 只覆盖远端实际提供的字段；本地 WebDAV、编辑器外观与 Zotero 数据目录保持不变。 */
export function applySyncableSettings(
  prefs: Preferences,
  remote: Record<string, unknown>,
): Preferences {
  const apiKeys = { ...prefs.apiKeys };
  const next: Preferences = { ...prefs, apiKeys };
  const setApi = (key: keyof Preferences["apiKeys"], value: unknown) => {
    const v = text(value);
    if (v !== undefined) apiKeys[key] = v;
  };

  const appearance = text(remote.appearance);
  if (appearance === "system" || appearance === "light" || appearance === "dark") {
    next.theme = appearance;
  }
  setApi("oxrApiUrl", remote.oxrUrl);
  setApi("oxrApiKey", remote.oxrApiKey);
  setApi("zoteroUserId", remote.zoteroUserId);
  setApi("zoteroApiKey", remote.zoteroApiKey);
  setApi("llmBaseUrl", remote.llmBaseUrl);
  setApi("llmModel", remote.llmModel);
  setApi("llmApiKey", remote.llmApiKey);
  setApi("googleCseCx", remote.cseCx);
  setApi("googleCseKey", remote.cseApiKey);
  setApi("imageBaseUrl", remote.imageBaseUrl);
  setApi("imageApiKey", remote.imageApiKey);
  setApi("imageModel", remote.imageModel);
  setApi("paddleApiUrl", remote.paddleApiUrl);
  setApi("paddleApiKey", remote.paddleApiKey);
  setApi("llmAuditModel", remote.llmAuditModel);
  setApi("embeddingModel", remote.embeddingModel);
  setApi("embeddingApiKey", remote.embeddingApiKey);

  const pdfEngine = text(remote.pdfEngine);
  if (pdfEngine === "mineru" || pdfEngine === "minicpm" || pdfEngine === "oxr" || pdfEngine === "paddleocr") {
    next.pdfEngine = pdfEngine;
  }
  const handwritingEngine = text(remote.handwritingEngine);
  if (
    handwritingEngine === "mineru"
    || handwritingEngine === "minicpm"
    || handwritingEngine === "oxr"
    || handwritingEngine === "paddleocr"
  ) {
    next.handwritingEngine = handwritingEngine;
  }
  if (typeof remote.llmAuditEnabled === "boolean") {
    next.llmAuditEnabled = remote.llmAuditEnabled;
  }
  return next;
}