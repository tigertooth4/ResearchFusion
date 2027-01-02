#ifndef RESEARCH_FUSION_CORE_H
#define RESEARCH_FUSION_CORE_H

#include <stdint.h>

/// 所有返回字符串均为 UTF-8 JSON；调用方负责用 rf_free_string 释放。
/// 任一接口失败时返回 {"error":"…"}，不会把密码或 API Key 写入返回值。
char *rf_search_json(const char *root, const char *query, uint32_t limit);
char *rf_rebuild_index_json(const char *root);

/// config_json: {"url":"…","user":"…","pass":"…"}
char *rf_webdav_test_json(const char *config_json);
char *rf_webdav_sync_json(const char *root, const char *config_json);
/// 列出远端 ResearchFusion/ 下的项目目录名（排除 .settings 与隐藏目录）。
char *rf_webdav_remote_projects_json(const char *config_json);
/// mode: mirrorLocal / mirrorRemote。镜像执行前必须预览；核心在执行时仍会重新检查 50% 删除保护。
char *rf_webdav_mirror_preview_json(const char *root, const char *config_json, const char *mode);
char *rf_webdav_mirror_execute_json(const char *root, const char *config_json, const char *mode);
/// 应用设置独立同步；settings_json 不含 WebDAV url/user/pass。
char *rf_settings_upload_json(const char *config_json, const char *settings_json);
char *rf_settings_download_json(const char *config_json);

/// v0.12.39 无感同步：只读检查（不写文件），失败返回 {"error":"…"}。
char *rf_webdav_sync_check_json(const char *root, const char *config_json);
/// v0.12.39 无感同步：mode 为 push / pull / auto；hold_paths_json 是未保存编辑的相对路径 JSON 数组（可传空串）。
char *rf_webdav_sync_apply_json(const char *root, const char *config_json, const char *mode, const char *hold_paths_json);
/// v0.12.39：iOS 本地 git 初始化 / 快照 / 状态（内嵌 libgit2，不依赖系统 git）。
char *rf_git_init_json(const char *root);
char *rf_git_snapshot_json(const char *root, const char *message);
char *rf_git_status_json(const char *root);

/// config_json: {"apiKey":"…","userId":"…","webdavUrl":"…","webdavUser":"…","webdavPass":"…"}
char *rf_zotero_list_json(const char *config_json);
char *rf_zotero_import_json(const char *root, const char *config_json, const char *key);

/// v0.6.14：WebDAV 备份直取（不经 Zotero Web API）；path 来自 rf_zotero_dav_list_json 返回项
char *rf_zotero_dav_list_json(const char *config_json);
char *rf_zotero_dav_import_json(const char *root, const char *config_json, const char *path);

/// 手写 PaddleOCR：config_json: {"url":"…","token":"…"}；返回 {md,json}。
char *rf_paddle_ocr_doc_json(const char *root, const char *pdf_rel, const char *config_json);

/// 手写速记后处理：AI 校对（page-*.jpg + OCR 文本）与 LLM 结构化。
char *rf_note_proofread_json(const char *root, const char *pdf_rel, const char *ocr_md, const char *config_json);
char *rf_note_structure_json(const char *root, const char *md_rel, const char *config_json);

/// LLM 短标题：返回 {"title": string|null}。
char *rf_note_title_json(const char *root, const char *md_rel, const char *config_json);
/// 笔记目录按「YY-MM-DD-短标题」改名；title_json 为 JSON 字符串或 "null"；返回 {"rel": string|null}。
char *rf_note_rename_dated_json(const char *root, const char *md_rel, const char *title_json);
/// @引文查 Zotero Web API；返回 {"item": ZoteroItem|null}。
char *rf_zotero_lookup_json(const char *config_json, const char *slug);

/// 文本落盘；notes/ 下的 Markdown 同步维护 front matter refs，返回 {"content": 实际落盘文本}。
char *rf_text_save_json(const char *root, const char *rel, const char *content);
/// 补全定理块标签并迁移旧 exa 键；rel 为空串时处理全项目，否则只处理单个 Markdown。
char *rf_blocks_label_backfill_json(const char *root, const char *rel);

/// 项目封面：data_url 为 PNG/JPEG data URL；统一裁切并写入项目根 .cover.jpg（旧版 cover.jpg 自动迁移）。
char *rf_cover_save_base64_json(const char *root, const char *data_url);
char *rf_cover_clear_json(const char *root);
/// config_json: {"baseUrl":"…","apiKey":"…","model":"gpt-image-1"}；prompt 为项目主题描述。
char *rf_cover_generate_ai_json(const char *root, const char *config_json, const char *prompt);

/// config_json: {"oxrUrl":"https://somark.cn","oxrKey":"…"}；仅开放 SoMark OXR。
char *rf_pdf_convert_json(const char *root, const char *rel, const char *config_json);

/// request_json 使用 camelCase，含 baseUrl/apiKey/model/state/message/approvals/mode 等字段。
char *rf_agent_chat_json(const char *root, const char *request_json);

/// v0.13.1 / v0.9.1：iPad 笔记抽屉（NoteCard + note meta + 全局提案箱），返回 JSON。
char *rf_note_drawer_json(const char *root, const char *rel);
/// v0.13.13：把旧 `_research/` 迁到隐藏的 `.research/`；返回 {"migrated": bool}。
char *rf_migrate_research_dir_json(const char *root);
/// 选区「加笔记」→ 追加带 EvidenceRef 的读者评注；note_rel 可为 NULL（沿用或新建）。
char *rf_paragraph_note_add_json(const char *root, const char *rel, const char *anchor,
                                const char *quote, const char *comment, const char *note_rel);
/// 选区划线 sidecar（<stem>.rfhl.json）读取/添加/取消；返回 highlights 数组或 {added/removed, highlights}。
char *rf_highlights_json(const char *root, const char *rel);
char *rf_add_highlight_json(const char *root, const char *rel, const char *quote);
char *rf_add_highlight_color_json(const char *root, const char *rel, const char *quote, const char *color,
                                  const char *locator_json);
char *rf_set_highlight_color_json(const char *root, const char *rel, const char *quote, const char *color);
char *rf_remove_highlight_json(const char *root, const char *rel, const char *quote);
/// v0.9.1：iPad 笔记抽屉内审阅 AI 提案（接受/拒绝）；返回决定后的 Proposal JSON。
char *rf_proposal_decide_json(const char *root, const char *id, int accept);
/// v0.9.1：Proof Audit——六维证明体检，结果作为 proof-audit 提案返回（不直接写 notes/）。
/// focus 可为 NULL；LLM 连接参数由调用方从 AppSettings 传入。
char *rf_proof_audit_json(const char *root, const char *rel, const char *focus,
                         const char *base_url, const char *api_key, const char *model);

/// v0.9.19 / 桌面 v0.15.0：参考文献多源核验。references_json 是字符串数组，返回 CitationVerifyResult JSON。
char *rf_citation_verify_json(const char *references_json);
/// v0.9.19 / 桌面 v0.16.0：问题驱动多轮文献检索。request_json 含 query/limit/budget/sources/llm，返回 SmartLitSearchResult JSON。
char *rf_lit_search_smart_json(const char *request_json);

void rf_free_string(char *value);

#endif
