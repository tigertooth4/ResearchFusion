//! 文献在线检索连接器（v0.13.52）：arXiv 为主，另查 OpenAlex + PubMed，统一结果结构与去重排序。
//!
//! - 只读公开 REST API（reqwest blocking，桌面与 iOS 共享核心都有依赖）；
//! - 不编造条目：所有字段来自 API 原始响应，失败按来源收集错误而不丢其它来源结果；
//! - 去重规则：DOI（小写忽略前缀）优先，其次规范化标题（去空白/标点/小写）；
//! - 解析函数与网络调用分离，单元测试使用离线 JSON 样例。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LitHit {
    /// arxiv | openalex | pubmed
    pub source: String,
    /// 来源内 id（OpenAlex work id / PubMed PMID / DOI）
    pub id: String,
    pub title: String,
    pub authors: String,
    pub year: String,
    pub venue: String,
    pub url: String,
    pub doi: String,
    pub abstract_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cited_by: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LitSearchResult {
    pub hits: Vec<LitHit>,
    pub errors: Vec<String>,
    pub sources: Vec<String>,
}

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("ResearchFusion/0.13.52 (literature search)")
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))
}

fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(s: &str, max: usize) -> String {
    let t = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.chars().count() <= max {
        return t;
    }
    let mut out: String = t.chars().take(max).collect();
    out.push('…');
    out
}

fn norm_doi(raw: &str) -> String {
    raw.trim()
        .trim_start_matches("https://doi.org/")
        .trim_start_matches("http://doi.org/")
        .trim_start_matches("https://dx.doi.org/")
        .trim_start_matches("doi:")
        .trim()
        .to_lowercase()
}

fn norm_title(title: &str) -> String {
    title
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn rebuild_abstract(inv: &serde_json::Value) -> String {
    let Some(map) = inv.as_object() else {
        return String::new();
    };
    let mut pairs: Vec<(usize, &str)> = Vec::new();
    for (word, pos) in map {
        let Some(arr) = pos.as_array() else { continue };
        for p in arr {
            if let Some(i) = p.as_u64() {
                pairs.push((i as usize, word.as_str()));
            }
        }
    }
    pairs.sort_by_key(|(i, _)| *i);
    let mut out = String::new();
    for (_, w) in pairs {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(w);
    }
    out
}

/// 解析 OpenAlex `/works` 响应 JSON。
pub fn parse_openalex(body: &str, limit: usize) -> Result<Vec<LitHit>, String> {
    let data: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("OpenAlex 响应非 JSON：{e}"))?;
    let Some(results) = data.get("results").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };
    let mut hits = Vec::new();
    for w in results.iter().take(limit) {
        let title = w
            .get("display_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if title.is_empty() {
            continue;
        }
        let authors: Vec<String> = w
            .get("authorships")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| {
                        a.pointer("/author/display_name")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                    })
                    .collect()
            })
            .unwrap_or_default();
        let authors_text = if authors.len() > 6 {
            format!("{}, et al.", authors[..6].join(", "))
        } else {
            authors.join(", ")
        };
        let year = w
            .get("publication_year")
            .and_then(|v| v.as_u64())
            .map(|y| y.to_string())
            .unwrap_or_default();
        let venue = w
            .pointer("/primary_location/source/display_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let doi = norm_doi(w.get("doi").and_then(|v| v.as_str()).unwrap_or(""));
        let raw_id = w.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let short_id = raw_id.rsplit('/').next().unwrap_or("").to_string();
        let url = if !doi.is_empty() {
            format!("https://doi.org/{doi}")
        } else if !short_id.is_empty() {
            format!("https://openalex.org/{short_id}")
        } else {
            String::new()
        };
        let abstract_text = w
            .get("abstract_inverted_index")
            .map(|inv| clip(&rebuild_abstract(inv), 700))
            .unwrap_or_default();
        let cited_by = w.get("cited_by_count").and_then(|v| v.as_u64());
        hits.push(LitHit {
            source: "openalex".to_string(),
            id: if !short_id.is_empty() {
                format!("openalex:{short_id}")
            } else {
                short_id
            },
            title,
            authors: authors_text,
            year,
            venue,
            url,
            doi,
            abstract_text,
            cited_by,
        });
    }
    Ok(hits)
}

fn fetch_openalex(query: &str, limit: usize) -> Result<Vec<LitHit>, String> {
    let c = client()?;
    let resp = c
        .get("https://api.openalex.org/works")
        .query(&[
            ("search", query.to_string()),
            ("per-page", limit.clamp(1, 25).to_string()),
        ])
        .send()
        .map_err(|e| format!("OpenAlex 请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("OpenAlex HTTP {}", resp.status()));
    }
    let body = resp.text().map_err(|e| format!("OpenAlex 读取失败：{e}"))?;
    parse_openalex(&body, limit)
}

/// 解析 PubMed esearch 响应的 id 列表。
pub fn parse_pubmed_ids(body: &str) -> Result<Vec<String>, String> {
    let data: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("PubMed esearch 响应非 JSON：{e}"))?;
    Ok(data
        .pointer("/esearchresult/idlist")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default())
}

/// 解析 PubMed esummary 响应。
pub fn parse_pubmed_summary(body: &str, ids: &[String]) -> Result<Vec<LitHit>, String> {
    let data: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("PubMed esummary 响应非 JSON：{e}"))?;
    let Some(result) = data.get("result") else {
        return Ok(Vec::new());
    };
    let order: Vec<String> = result
        .get("uids")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_else(|| ids.to_vec());
    let mut hits = Vec::new();
    for uid in order {
        let Some(item) = result.get(&uid) else {
            continue;
        };
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if title.is_empty() {
            continue;
        }
        let title = strip_tags(&title);
        let year = item
            .get("pubdate")
            .and_then(|v| v.as_str())
            .and_then(|s| s.get(0..4))
            .map(|s| s.to_string())
            .unwrap_or_default();
        let authors: Vec<String> = item
            .get("authors")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| {
                        a.get("name")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                    })
                    .collect()
            })
            .unwrap_or_default();
        let authors_text = if authors.len() > 6 {
            format!("{}, et al.", authors[..6].join(", "))
        } else {
            authors.join(", ")
        };
        let venue = item
            .get("fulljournalname")
            .or_else(|| item.get("source"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let doi = item
            .get("articleids")
            .and_then(|v| v.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find(|a| a.get("idtype").and_then(|v| v.as_str()) == Some("doi"))
                    .and_then(|a| a.get("value").and_then(|v| v.as_str()))
                    .map(norm_doi)
            })
            .unwrap_or_default();
        hits.push(LitHit {
            source: "pubmed".to_string(),
            id: format!("PMID:{uid}"),
            title,
            authors: authors_text,
            year,
            venue,
            url: format!("https://pubmed.ncbi.nlm.nih.gov/{uid}/"),
            doi,
            abstract_text: String::new(),
            cited_by: None,
        });
    }
    Ok(hits)
}

fn fetch_pubmed(query: &str, limit: usize) -> Result<Vec<LitHit>, String> {
    let c = client()?;
    let n = limit.clamp(1, 25);
    let resp = c
        .get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi")
        .query(&[
            ("db", "pubmed".to_string()),
            ("retmode", "json".to_string()),
            ("retmax", n.to_string()),
            ("sort", "relevance".to_string()),
            ("term", query.to_string()),
        ])
        .send()
        .map_err(|e| format!("PubMed 检索请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("PubMed esearch HTTP {}", resp.status()));
    }
    let body = resp
        .text()
        .map_err(|e| format!("PubMed esearch 读取失败：{e}"))?;
    let ids = parse_pubmed_ids(&body)?;
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let resp = c
        .get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi")
        .query(&[
            ("db", "pubmed".to_string()),
            ("retmode", "json".to_string()),
            ("id", ids.join(",")),
        ])
        .send()
        .map_err(|e| format!("PubMed 详情请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("PubMed esummary HTTP {}", resp.status()));
    }
    let body = resp
        .text()
        .map_err(|e| format!("PubMed esummary 读取失败：{e}"))?;
    parse_pubmed_summary(&body, &ids)
}

fn xml_unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let tail = &rest[amp..];
        let Some(semi) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        let ent = &tail[1..semi];
        let decoded = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                u32::from_str_radix(&ent[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        if let Some(ch) = decoded {
            out.push(ch);
        } else {
            out.push_str(&tail[..=semi]);
        }
        rest = &tail[semi + 1..];
    }
    out.push_str(rest);
    out
}

fn tag_text(block: &str, tag: &str) -> Option<String> {
    let re = regex::Regex::new(&format!(r"(?s)<{tag}(?:\s[^>]*)?>(.*?)</{tag}>")).ok()?;
    re.captures(block)
        .and_then(|c| c.get(1))
        .map(|m| xml_unescape(m.as_str()).trim().to_string())
}

fn attr_value(block: &str, tag: &str, attr: &str) -> Option<String> {
    let re = regex::Regex::new(&format!(r#"(?s)<{tag}\b[^>]*\b{attr}\s*=\s*"([^"]*)""#)).ok()?;
    re.captures(block)
        .and_then(|c| c.get(1))
        .map(|m| xml_unescape(m.as_str()).trim().to_string())
}

/// 解析 arXiv Atom API 响应。
pub fn parse_arxiv(body: &str, limit: usize) -> Result<Vec<LitHit>, String> {
    if !body.contains("<feed") {
        return Err("arXiv 响应不是 Atom feed".to_string());
    }
    let entry_re = regex::Regex::new(r"(?s)<entry>(.*?)</entry>").map_err(|e| e.to_string())?;
    let mut hits = Vec::new();
    for cap in entry_re.captures_iter(body) {
        if hits.len() >= limit {
            break;
        }
        let block = &cap[1];
        let Some(raw_title) = tag_text(block, "title") else {
            continue;
        };
        let title = raw_title.split_whitespace().collect::<Vec<_>>().join(" ");
        if title.is_empty() {
            continue;
        }
        let raw_id = tag_text(block, "id").unwrap_or_default();
        let arxiv_id = raw_id
            .trim_start_matches("https://arxiv.org/abs/")
            .trim_start_matches("http://arxiv.org/abs/")
            .trim()
            .to_string();
        let base_id = arxiv_id
            .rsplit_once('v')
            .filter(|(_, v)| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()))
            .map(|(b, _)| b.to_string())
            .unwrap_or_else(|| arxiv_id.clone());
        let authors: Vec<String> = {
            let author_re =
                regex::Regex::new(r"(?s)<author>(.*?)</author>").map_err(|e| e.to_string())?;
            author_re
                .captures_iter(block)
                .filter_map(|c| tag_text(&c[1], "name"))
                .collect()
        };
        let authors_text = if authors.len() > 6 {
            format!("{}, et al.", authors[..6].join(", "))
        } else {
            authors.join(", ")
        };
        let year = tag_text(block, "published")
            .and_then(|p| p.get(0..4).map(|s| s.to_string()))
            .unwrap_or_default();
        let summary = tag_text(block, "summary").unwrap_or_default();
        let abstract_text = clip(&summary, 700);
        let primary_cat = attr_value(block, "arxiv:primary_category", "term")
            .or_else(|| attr_value(block, "category", "term"))
            .unwrap_or_default();
        let doi = tag_text(block, "arxiv:doi")
            .map(|d| norm_doi(&d))
            .unwrap_or_default();
        let url = if !base_id.is_empty() {
            format!("https://arxiv.org/abs/{base_id}")
        } else {
            raw_id
        };
        hits.push(LitHit {
            source: "arxiv".to_string(),
            id: if base_id.is_empty() {
                String::new()
            } else {
                format!("arXiv:{base_id}")
            },
            title,
            authors: authors_text,
            year,
            venue: if primary_cat.is_empty() {
                "arXiv".to_string()
            } else {
                format!("arXiv · {primary_cat}")
            },
            url,
            doi,
            abstract_text,
            cited_by: None,
        });
    }
    Ok(hits)
}

fn fetch_arxiv(query: &str, limit: usize) -> Result<Vec<LitHit>, String> {
    let c = client()?;
    let n = limit.clamp(1, 25);
    // 只查 all: 字段；用引号包住短语避免被拆成过宽条件，控制字符去掉。
    let cleaned: String = query
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .replace('"', " ");
    let q = format!("all:\"{}\"", cleaned.trim());
    let resp = c
        .get("https://export.arxiv.org/api/query")
        .query(&[
            ("search_query", q.as_str()),
            ("start", "0"),
            ("max_results", &n.to_string()),
            ("sortBy", "relevance"),
            ("sortOrder", "descending"),
        ])
        .send()
        .map_err(|e| format!("arXiv 请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("arXiv HTTP {}", resp.status()));
    }
    let body = resp.text().map_err(|e| format!("arXiv 读取失败：{e}"))?;
    parse_arxiv(&body, n)
}

fn fetch_source(source: &str, query: &str, limit: usize) -> Result<Vec<LitHit>, String> {
    match source {
        "arxiv" => fetch_arxiv(query, limit),
        "openalex" => fetch_openalex(query, limit),
        "pubmed" => fetch_pubmed(query, limit),
        _ => Err(format!("未知文献来源：{source}")),
    }
}

fn normalize_sources(sources: Option<&[String]>) -> Vec<String> {
    let mut wanted: Vec<String> = sources
        .map(|s| {
            s.iter()
                .map(|x| x.trim().to_lowercase())
                .filter(|x| !x.is_empty())
                .collect()
        })
        .unwrap_or_default();
    if wanted.is_empty() {
        wanted = vec![
            "arxiv".to_string(),
            "openalex".to_string(),
            "pubmed".to_string(),
        ];
    }
    // 无论调用方给什么顺序，统一为 arXiv 优先的展示顺序。
    ["arxiv", "openalex", "pubmed"]
        .into_iter()
        .filter(|s| wanted.iter().any(|x| x == *s))
        .map(str::to_string)
        .collect()
}

fn dedupe_keep_best(hits: Vec<LitHit>) -> Vec<LitHit> {
    let mut out: Vec<LitHit> = Vec::new();
    let mut index_doi: HashMap<String, usize> = HashMap::new();
    let mut index_title: HashMap<String, usize> = HashMap::new();
    for h in hits {
        let d = if h.doi.is_empty() {
            String::new()
        } else {
            norm_doi(&h.doi)
        };
        let t = norm_title(&h.title);
        let existing = if !d.is_empty() {
            index_doi.get(&d).copied()
        } else {
            None
        }
        .or_else(|| {
            if !t.is_empty() {
                index_title.get(&t).copied()
            } else {
                None
            }
        });
        match existing {
            Some(i) => {
                // 合并：补齐缺失字段，摘要更长者优先，被引次数取最大。
                let cur = &mut out[i];
                if cur.abstract_text.is_empty() && !h.abstract_text.is_empty() {
                    cur.abstract_text = h.abstract_text.clone();
                }
                if cur.doi.is_empty() && !h.doi.is_empty() {
                    cur.doi = h.doi.clone();
                }
                if cur.venue.is_empty() && !h.venue.is_empty() {
                    cur.venue = h.venue.clone();
                }
                if cur.url.is_empty() && !h.url.is_empty() {
                    cur.url = h.url.clone();
                }
                if let Some(c) = h.cited_by {
                    cur.cited_by = Some(cur.cited_by.map_or(c, |x| x.max(c)));
                }
                // 合并后补齐索引：低引文条目可能补上 DOI（或来自另一来源的同题名），
                // 后续同 DOI/同标题的条目必须重新命中这条记录，避免重复。
                let merged_doi = norm_doi(&out[i].doi);
                if !merged_doi.is_empty() {
                    index_doi.insert(merged_doi, i);
                }
                if !t.is_empty() {
                    index_title.insert(t, i);
                }
            }
            None => {
                let i = out.len();
                if !d.is_empty() {
                    index_doi.insert(d, i);
                }
                if !t.is_empty() {
                    index_title.insert(t, i);
                }
                out.push(h);
            }
        }
    }
    out
}

/// 检索文献：默认并发查询 arXiv（主）+ OpenAlex + PubMed，合并去重后按被引次数（有则）与来源顺序排序。
pub fn search_literature(query: &str, limit: usize, sources: Option<&[String]>) -> LitSearchResult {
    let q = query.trim();
    let limit = limit.clamp(1, 25);
    let mut errors: Vec<String> = Vec::new();
    if q.is_empty() {
        return LitSearchResult {
            hits: Vec::new(),
            errors: vec!["检索词为空".into()],
            sources: Vec::new(),
        };
    }
    // arXiv 优先的展示顺序；真正发请求时各来源并行，耗时取决于最慢的一个。
    let want = normalize_sources(sources);
    let results = std::thread::scope(|scope| {
        let handles: Vec<(String, _)> = want
            .iter()
            .cloned()
            .map(|source| {
                let worker_source = source.clone();
                (
                    source,
                    scope.spawn(move || fetch_source(&worker_source, q, limit)),
                )
            })
            .collect();
        handles
            .into_iter()
            .map(|(source, handle)| {
                let result = handle
                    .join()
                    .unwrap_or_else(|_| Err(format!("{source} 检索线程异常终止")));
                (source, result)
            })
            .collect::<Vec<_>>()
    });
    let mut hits: Vec<LitHit> = Vec::new();
    for (_, result) in results {
        match result {
            Ok(mut h) => hits.append(&mut h),
            Err(e) => errors.push(e),
        }
    }
    let mut merged = dedupe_keep_best(hits);
    // 有被引数据的条目优先（按被引次数降序），其余保持来源返回顺序
    merged.sort_by(|a, b| match (a.cited_by, b.cited_by) {
        (Some(x), Some(y)) => y.cmp(&x),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    merged.truncate(limit * 2);
    LitSearchResult {
        hits: merged,
        errors,
        sources: want,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openalex_parse_reconstructs_abstract_and_fields() {
        let body = r#"{"results":[{"id":"https://openalex.org/W123","display_name":"Schouten brackets","publication_year":2024,"doi":"https://doi.org/10.1000/ABC","cited_by_count":12,"authorships":[{"author":{"display_name":"A. One"}},{"author":{"display_name":"B. Two"}}],"primary_location":{"source":{"display_name":"Journal X"}},"abstract_inverted_index":{"Hello":[0],"world":[1],"again":[2]}}]}"#;
        let hits = parse_openalex(body, 5).unwrap();
        assert_eq!(hits.len(), 1);
        let h = &hits[0];
        assert_eq!(h.source, "openalex");
        assert_eq!(h.title, "Schouten brackets");
        assert_eq!(h.doi, "10.1000/abc");
        assert_eq!(h.authors, "A. One, B. Two");
        assert_eq!(h.venue, "Journal X");
        assert_eq!(h.url, "https://doi.org/10.1000/abc");
        assert_eq!(h.abstract_text, "Hello world again");
        assert_eq!(h.cited_by, Some(12));
    }

    #[test]
    fn pubmed_parse_ids_and_summary() {
        let ids = parse_pubmed_ids(r#"{"esearchresult":{"idlist":["111","222"]}}"#).unwrap();
        assert_eq!(ids, vec!["111", "222"]);
        let body = r#"{"result":{"uids":["111"],"111":{"title":"A <i>test</i> title","pubdate":"2023 Jan","authors":[{"name":"Doe J"}],"fulljournalname":"Lancet","articleids":[{"idtype":"doi","value":"10.5555/xyz"}]}}}"#;
        let hits = parse_pubmed_summary(body, &ids).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "A test title");
        assert_eq!(hits[0].year, "2023");
        assert_eq!(hits[0].authors, "Doe J");
        assert_eq!(hits[0].id, "PMID:111");
        assert_eq!(hits[0].doi, "10.5555/xyz");
        assert_eq!(hits[0].url, "https://pubmed.ncbi.nlm.nih.gov/111/");
    }

    #[test]
    fn dedupe_prefers_doi_then_title_and_merges_fields() {
        let mk = |source: &str, title: &str, doi: &str, abs: &str, cited: Option<u64>| LitHit {
            source: source.into(),
            id: "x".into(),
            title: title.into(),
            authors: String::new(),
            year: "2024".into(),
            venue: String::new(),
            url: String::new(),
            doi: doi.into(),
            abstract_text: abs.into(),
            cited_by: cited,
        };
        let merged = dedupe_keep_best(vec![
            mk("pubmed", "A Study of Things", "", "", None),
            mk(
                "openalex",
                "A study of things.",
                "10.1/ABC",
                "abstract text",
                Some(5),
            ),
            mk("openalex", "Other paper", "", "", Some(1)),
        ]);
        assert_eq!(merged.len(), 2);
        let first = merged.iter().find(|h| h.title.contains("Study")).unwrap();
        assert_eq!(first.abstract_text, "abstract text");
        assert_eq!(first.doi, "10.1/ABC");
        assert_eq!(first.cited_by, Some(5));
    }

    #[test]
    fn dedupe_reindexes_backfilled_doi_and_title_aliases() {
        let mk = |source: &str, title: &str, doi: &str, abs: &str| LitHit {
            source: source.into(),
            id: "x".into(),
            title: title.into(),
            authors: String::new(),
            year: "2024".into(),
            venue: String::new(),
            url: String::new(),
            doi: doi.into(),
            abstract_text: abs.into(),
            cited_by: None,
        };
        // First a title-match backfills a DOI; later records with that DOI (or the
        // title learned via merge) must resolve to the same record, not a duplicate.
        let merged = dedupe_keep_best(vec![
            mk("pubmed", "A Study of Things", "", ""),
            mk(
                "openalex",
                "A study of things.",
                "10.1/ABC",
                "abstract text",
            ),
            mk("arxiv", "A completely different title", "10.1/ABC", ""),
            mk("pubmed", "a completely different title", "", ""),
        ]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].doi, "10.1/ABC");
        assert_eq!(merged[0].abstract_text, "abstract text");
    }

    #[test]
    fn default_sources_are_arxiv_first_and_unknown_are_dropped() {
        assert_eq!(normalize_sources(None), vec!["arxiv", "openalex", "pubmed"]);
        let explicit = vec![
            "pubmed".to_string(),
            "arxiv".to_string(),
            "unknown".to_string(),
        ];
        assert_eq!(normalize_sources(Some(&explicit)), vec!["arxiv", "pubmed"]);
    }

    #[test]
    fn arxiv_parse_extracts_atom_fields_and_strips_version() {
        let body = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2401.12345v2</id>
    <published>2024-01-22T00:00:00Z</published>
    <title>Schouten Brackets &amp;
      Quantization</title>
    <summary>We study Schouten brackets in formal geometry.</summary>
    <author><name>Alice Smith</name></author>
    <author><name>Bob Lee</name></author>
    <arxiv:doi>10.1000/XYZ</arxiv:doi>
    <arxiv:primary_category xmlns:arxiv="http://arxiv.org/schemas/atom" term="math.DG" />
    <category term="math.DG" />
    <link href="http://arxiv.org/abs/2401.12345v2" rel="alternate" type="text/html"/>
  </entry>
</feed>"#;
        let hits = parse_arxiv(body, 5).unwrap();
        assert_eq!(hits.len(), 1);
        let h = &hits[0];
        assert_eq!(h.source, "arxiv");
        assert_eq!(h.id, "arXiv:2401.12345");
        assert_eq!(h.title, "Schouten Brackets & Quantization");
        assert_eq!(h.authors, "Alice Smith, Bob Lee");
        assert_eq!(h.year, "2024");
        assert_eq!(h.venue, "arXiv · math.DG");
        assert_eq!(h.url, "https://arxiv.org/abs/2401.12345");
        assert_eq!(h.doi, "10.1000/xyz");
        assert!(h.abstract_text.contains("formal geometry"));
        assert_eq!(
            parse_arxiv("<html>not feed</html>", 5).unwrap_err(),
            "arXiv 响应不是 Atom feed"
        );
    }

    #[test]
    fn empty_query_returns_error() {
        let r = search_literature("   ", 5, None);
        assert!(r.hits.is_empty());
        assert_eq!(r.errors.len(), 1);
    }
}
