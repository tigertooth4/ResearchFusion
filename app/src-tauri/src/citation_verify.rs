//! 引用核验（v0.15.0）：把 PaperSeek 的核心思路移植成 ResearchFusion 原生 Rust 模块。
//!
//! 只做确定性、可追溯的核验：
//!  1. 解析常见参考文献文本（APA / GB/T 7714 / 引号式 / 标识符式，尽力而为）；
//!  2. 按 DOI / arXiv / PMID 精确查找，并按题名查询 Crossref / OpenAlex / arXiv / PubMed；
//!  3. 逐字段比对题名、作者、年份、出处、卷期页与标识符；
//!  4. 总结为 verified / needs_review / not_found 三态，并保留每个候选与查询轨迹。
//!
//! 不调用 LLM、不联网搜索网页、不编造字段。解析不确定时宁可变黄让人复核。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ParsedReference {
    pub style: String,
    pub title: String,
    pub authors: String,
    pub year: String,
    pub venue: String,
    pub doi: String,
    pub arxiv: String,
    pub pmid: String,
    pub volume: String,
    pub issue: String,
    pub pages: String,
    pub publisher: String,
    pub isbn: String,
    pub kind: String,
    pub uncertain: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldCheck {
    pub field: String,
    pub cited: String,
    pub found: String,
    /// match | partial | mismatch | missing
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitationCandidate {
    pub sources: Vec<String>,
    pub via: Vec<String>,
    pub title: String,
    pub authors: String,
    pub year: String,
    pub venue: String,
    pub volume: String,
    pub issue: String,
    pub pages: String,
    pub publisher: String,
    pub doi: String,
    pub arxiv: String,
    pub pmid: String,
    pub kind: String,
    pub url: String,
    pub title_similarity: f64,
    pub strong_match: bool,
    pub fields: Vec<FieldCheck>,
    pub matched_fields: Vec<String>,
    pub differences: Vec<String>,
    pub missing: Vec<String>,
}

impl Default for CitationCandidate {
    fn default() -> Self {
        Self {
            sources: Vec::new(), via: Vec::new(), title: String::new(), authors: String::new(),
            year: String::new(), venue: String::new(), volume: String::new(), issue: String::new(),
            pages: String::new(), publisher: String::new(), doi: String::new(), arxiv: String::new(),
            pmid: String::new(), kind: String::new(), url: String::new(), title_similarity: 0.0,
            strong_match: false, fields: Vec::new(), matched_fields: Vec::new(), differences: Vec::new(),
            missing: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupCheck {
    pub source: String,
    pub via: String,
    pub query: String,
    /// found | no_match | unavailable
    pub status: String,
    pub count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceVerification {
    pub row: usize,
    pub raw: String,
    pub parsed: ParsedReference,
    /// verified | needs_review | not_found
    pub verdict: String,
    pub summary: String,
    pub issues: Vec<String>,
    pub candidates: Vec<CitationCandidate>,
    pub checks: Vec<LookupCheck>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitationVerifyResult {
    pub total: usize,
    pub verified: usize,
    pub needs_review: usize,
    pub not_found: usize,
    pub references: Vec<ReferenceVerification>,
}

fn clean_text(input: &str) -> String {
    input.replace('\u{00a0}', " ").replace('\u{2009}', " ").split_whitespace().collect::<Vec<_>>().join(" ")
}

fn norm_key(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect()
}

fn norm_doi(raw: &str) -> String {
    let mut s = raw.trim().trim_end_matches(['.', ',', ';', ':']).to_lowercase();
    for p in ["https://doi.org/", "http://doi.org/", "https://dx.doi.org/", "http://dx.doi.org/", "doi:"] {
        if let Some(rest) = s.strip_prefix(p) { s = rest.to_string(); break; }
    }
    s.trim().to_string()
}

fn doi_from_text(raw: &str) -> String {
    let re = regex::Regex::new(r#"(?i)10\.\d{4,9}/[^\s<>"']+"#).unwrap();
    let Some(m) = re.find(raw) else { return String::new(); };
    let mut s = m.as_str().to_string();
    loop {
        while let Some(c) = s.chars().last() {
            if matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | '。' | '，' | '；' | '：' | ')' | ']' | '}' | '”' | '\'' | '"') {
                if c == ')' && s.matches('(').count() >= s.matches(')').count() { break; }
                if c == ']' && s.matches('[').count() >= s.matches(']').count() { break; }
                s.pop();
            } else { break; }
        }
        break;
    }
    norm_doi(&s)
}

fn arxiv_from_text(raw: &str) -> String {
    let re = regex::Regex::new(r"(?i)(?:arxiv\s*[:.]\s*|arxiv\.org/(?:abs|pdf)/|10\.48550/arxiv\.)([a-z][a-z.-]+/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?").unwrap();
    if let Some(c) = re.captures(raw) { return c[1].to_lowercase(); }
    let bare = regex::Regex::new(r"(?i)^\s*(?:arxiv\s*[:.]\s*)?([a-z][a-z.-]+/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?\s*$").unwrap();
    bare.captures(raw).map(|c| c[1].to_lowercase()).unwrap_or_default()
}

fn pmid_from_text(raw: &str) -> String {
    let re = regex::Regex::new(r"(?i)(?:\\bPMID\s*:?\s*|pubmed\.ncbi\.nlm\.nih\.gov/)(\d{1,9})\b").unwrap();
    re.captures(raw).map(|c| c[1].to_string()).unwrap_or_default()
}

fn isbn_from_text(raw: &str) -> String {
    let re = regex::Regex::new(r"(?i)\bISBN(?:-1[03])?[: ]+([\dXx][\dXx -]*[\dXx])").unwrap();
    re.captures(raw).map(|c| c[1].trim().to_string()).unwrap_or_default()
}

fn year_from_text(raw: &str) -> String {
    let re = regex::Regex::new(r"\b((?:1[5-9]|20)\d{2})[a-z]?\b").unwrap();
    re.captures(raw).map(|c| c[1].to_string()).unwrap_or_default()
}

fn first_phrase_tail(tail: &str) -> String {
    let t = tail.trim_start_matches(|c: char| c.is_whitespace() || c == '.' || c == '。' || c == ',' || c == '，');
    t.split(|c| c == ',' || c == '，' || c == ';' || c == '；' || c == '。').next().unwrap_or("").trim().to_string()
}

fn parse_locator(tail: &str) -> (String, String, String, String) {
    // Returns (year, volume, issue, pages). It is deliberately conservative.
    let year = year_from_text(tail);
    let after_year = if year.is_empty() { tail.to_string() } else {
        tail.find(&year).map(|i| tail[i + year.len()..].to_string()).unwrap_or_else(|| tail.to_string())
    };
    let pages_re = regex::Regex::new(r"(?i)\b([A-Za-z]?\d{1,6}\s*[-–—]\s*[A-Za-z]?\d{1,6})\b").unwrap();
    let pages = pages_re.captures(tail).map(|c| c[1].replace('–', "-").replace('—', "-")).unwrap_or_default();
    let vol_re = regex::Regex::new(r"(?:\bvol\.?\s*|[,，]\s*)(\d{1,4})\s*(?:\(\s*([0-9]+)\s*\)|,\s*(?:no\.?|issue)\s*([0-9]+))?").unwrap();
    let (volume, issue) = if let Some(c) = vol_re.captures(&after_year) {
        (c[1].to_string(), c.get(2).or_else(|| c.get(3)).map(|m| m.as_str().to_string()).unwrap_or_default())
    } else { (String::new(), String::new()) };
    (year, volume, issue, pages)
}

fn split_gb_front(front: &str) -> (String, String) {
    let f = front.trim().trim_end_matches(|c: char| c == '.' || c == '。' || c.is_whitespace());
    if let Some(i) = f.rfind(". ").or_else(|| f.rfind("。")) {
        let a = f[..i].trim().trim_end_matches(['.', '。']);
        let t = f[i..].trim_start_matches(['.', '。', ' ']).to_string();
        if !a.is_empty() && !t.is_empty() { return (a.to_string(), t); }
    }
    (String::new(), f.to_string())
}

pub fn parse_reference(raw: &str) -> ParsedReference {
    let value = clean_text(raw);
    let doi = doi_from_text(&value);
    let arxiv = arxiv_from_text(&value);
    let pmid = pmid_from_text(&value);
    let isbn = isbn_from_text(&value);
    let mut p = ParsedReference { doi, arxiv, pmid, isbn: isbn.clone(), ..Default::default() };

    let url_re = regex::Regex::new(r"(?i)https?://\S+").unwrap();
    let mut body = url_re.replace_all(&value, "").to_string();
    let doi_tok = regex::Regex::new(r"(?i)(?:doi\s*[:：]\s*)?10\.\d{4,9}/[^\s]+").unwrap();
    body = doi_tok.replace_all(&body, " ").to_string();
    let arxiv_tok = regex::Regex::new(r"(?i)(?:arxiv\s*[:.]\s*|arxiv\.org/(?:abs|pdf)/|10\.48550/arxiv\.)([a-z][a-z.-]+/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?").unwrap();
    body = arxiv_tok.replace_all(&body, " ").to_string();
    let pm_tok = regex::Regex::new(r"(?i)\bPMID\s*:?\s*\d{1,9}\b").unwrap();
    body = pm_tok.replace_all(&body, " ").to_string();
    let isbn_tok = regex::Regex::new(r"(?i)\bISBN(?:-1[03])?[: ]+[\dXx][\dXx -]*[\dXx]").unwrap();
    body = isbn_tok.replace_all(&body, " ").to_string();
    let label = regex::Regex::new(r"^\s*(?:\[\d+\]|\(\d+\)|\d{1,3}\s*(?:[.、)）])\s*)").unwrap();
    body = label.replace(&body, "").trim().to_string();

    if body.is_empty() && (!p.doi.is_empty() || !p.arxiv.is_empty() || !p.pmid.is_empty() || !isbn.is_empty()) {
        p.style = "identifier".into();
        return p;
    }

    // GB/T 7714 style marker such as [J], [M/OL], [C].
    let gb_re = regex::Regex::new(r"(?i)\[(?:J|M|C|D|A|R|DB|DS|CP|N|S|P|EB|Z|G)(?:/[A-Z]+)?\]").unwrap();
    let dated_re = regex::Regex::new(r"(?i)(?:\(((?:1[5-9]|20)\d{2})[a-z]?(?:,[^)]{1,36})?\)|(?:\s)((?:1[5-9]|20)\d{2})[a-z]?)\s*[.。]\s*").unwrap();
    let mut tail = String::new();
    let mut title = String::new();
    let mut authors = String::new();
    let mut uncertain = false;

    if let Some(m) = gb_re.find(&body) {
        p.style = "gb".into();
        p.kind = m.as_str().to_string();
        let front = body[..m.start()].trim();
        tail = body[m.end()..].trim().to_string();
        let (a, t) = split_gb_front(front);
        authors = a; title = t;
        let loc = parse_locator(&tail);
        if p.year.is_empty() { p.year = if loc.0.is_empty() { year_from_text(front) } else { loc.0.clone() }; }
        p.volume = loc.1; p.issue = loc.2; p.pages = loc.3;
        p.venue = first_phrase_tail(&tail);
    } else if let Some(q) = regex::Regex::new(r#"["“「]([^"”」]{2,})["”」]"#).unwrap().captures(&body) {
        p.style = "quoted".into();
        authors = body[..q.get(0).unwrap().start()].trim().trim_matches(['.', '。', ',']).to_string();
        title = q[1].trim().to_string();
        tail = body[q.get(0).unwrap().end()..].trim().to_string();
        p.year = year_from_text(&format!("{} {}", authors, tail));
        let loc = parse_locator(&tail);
        p.volume = loc.1; p.issue = loc.2; p.pages = loc.3;
        p.venue = first_phrase_tail(&tail);
    } else if let Some(c) = dated_re.captures(&body) {
        p.style = "author-year".into();
        authors = body[..c.get(0).unwrap().start()].trim().trim_end_matches(['.', '。']).to_string();
        p.year = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str().to_string()).unwrap_or_default();
        let rest = body[c.get(0).unwrap().end()..].trim();
        if let Some((t, tt)) = rest.split_once(". ").or_else(|| rest.split_once("。")) {
            title = t.trim().to_string(); tail = tt.trim().to_string();
        } else { title = rest.trim().to_string(); }
        let loc = parse_locator(&tail);
        p.volume = loc.1; p.issue = loc.2; p.pages = loc.3;
        p.venue = first_phrase_tail(&tail);
    } else {
        // Fallback: split on sentence boundaries. Default to the whole remaining text as title.
        p.style = "plain".into();
        let pieces: Vec<&str> = body.splitn(3, |c| c == '。' || c == '.').map(str::trim).collect();
        if pieces.len() == 3 && !year_from_text(&body).is_empty() {
            authors = pieces[0].trim_matches(' ').to_string();
            title = pieces[1].to_string();
            tail = pieces[2].to_string();
            p.year = year_from_text(&tail);
            let loc = parse_locator(&tail);
            p.volume = loc.1; p.issue = loc.2; p.pages = loc.3;
            p.venue = first_phrase_tail(&tail);
        } else {
            title = body.trim().trim_matches(['.', '。', ' ', ',']).to_string();
            uncertain = title.is_empty();
        }
    }

    p.authors = authors.trim_matches([' ', '.', '。', ',', '，']).to_string();
    p.title = title.trim_matches([' ', '.', '。', ',', '，', '"', '“', '”']).to_string();
    if p.year.is_empty() { p.year = year_from_text(&body); }
    p.uncertain = uncertain || p.title.is_empty();
    p
}

// ------------------------------ HTTP lookups ------------------------------

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(18))
        .user_agent("ResearchFusion/0.15.0 (reference verification)")
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))
}

fn encode_path(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn str_at<'a>(v: &'a Value, path: &[&str]) -> &'a str {
    let mut cur = v;
    for key in path {
        cur = match cur.get(*key) { Some(x) => x, None => return "" };
    }
    cur.as_str().unwrap_or("")
}

fn arr_str_at(v: &Value, path: &[&str]) -> String {
    let mut cur = v;
    for key in path {
        cur = match cur.get(*key) { Some(x) => x, None => return String::new() };
    }
    cur.as_array().and_then(|a| a.first()).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn strip_markup(s: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for ch in s.chars() {
        match ch { '<' => in_tag = true, '>' => in_tag = false, _ if !in_tag => out.push(ch), _ => {} }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn set_if_empty(dst: &mut String, src: &str) { if dst.trim().is_empty() && !src.trim().is_empty() { *dst = src.trim().to_string(); } }

fn add_source(c: &mut CitationCandidate, source: &str, via: &str) {
    if !c.sources.iter().any(|x| x == source) { c.sources.push(source.to_string()); }
    if !c.via.iter().any(|x| x == via) { c.via.push(via.to_string()); }
}

fn candidate_from_crossref(work: &Value, via: &str) -> Option<CitationCandidate> {
    let title = arr_str_at(work, &["title"]);
    if title.is_empty() { return None; }
    let authors = work.get("author").and_then(|a| a.as_array()).map(|arr| {
        arr.iter().filter_map(|a| {
            if let Some(n) = a.get("name").and_then(|x| x.as_str()) { return Some(n.to_string()); }
            let fam = a.get("family").and_then(|x| x.as_str()).unwrap_or("");
            let given = a.get("given").and_then(|x| x.as_str()).unwrap_or("");
            if fam.is_empty() && given.is_empty() { None } else if given.is_empty() { Some(fam.to_string()) } else { Some(format!("{} {}", given, fam)) }
        }).collect::<Vec<_>>().join(", ")
    }).unwrap_or_default();
    // Journal citations conventionally use the print issue year. Prefer it when Crossref
    // provides both print and online dates (otherwise normal online-first articles become
    // spurious "year mismatch" warnings).
    let year = work.get("published-print").or_else(|| work.get("issued")).or_else(|| work.get("published-online"))
        .and_then(|d| d.get("date-parts")).and_then(|p| p.get(0)).and_then(|p| p.get(0)).and_then(|y| y.as_u64())
        .map(|y| y.to_string()).unwrap_or_default();
    let doi = norm_doi(str_at(work, &["DOI"]));
    let mut c = CitationCandidate { title: strip_markup(&title), authors, year, venue: arr_str_at(work, &["container-title"]), doi: doi.clone(), publisher: str_at(work, &["publisher"]).to_string(), kind: str_at(work, &["type"]).to_string(), volume: str_at(work, &["volume"]).to_string(), issue: str_at(work, &["issue"]).to_string(), pages: str_at(work, &["page"]).replace('–', "-"), url: if doi.is_empty() { str_at(work, &["URL"]).to_string() } else { format!("https://doi.org/{doi}") }, ..Default::default() };
    add_source(&mut c, "crossref", via);
    Some(c)
}

fn candidate_from_datacite(attributes: &Value, via: &str) -> Option<CitationCandidate> {
    let title = attributes.get("titles").and_then(|x| x.as_array()).and_then(|a| a.first()).map(|x| str_at(x, &["title"])).unwrap_or("");
    if title.is_empty() { return None; }
    let authors = attributes.get("creators").and_then(|x| x.as_array()).map(|arr| {
        arr.iter().filter_map(|a| {
            let name = a.get("name").and_then(|x| x.as_str()).unwrap_or("");
            let fam = a.get("familyName").and_then(|x| x.as_str()).unwrap_or("");
            let given = a.get("givenName").and_then(|x| x.as_str()).unwrap_or("");
            if !name.is_empty() { Some(name.to_string()) } else if fam.is_empty() { None } else if given.is_empty() { Some(fam.to_string()) } else { Some(format!("{} {}", given, fam)) }
        }).collect::<Vec<_>>().join(", ")
    }).unwrap_or_default();
    let doi = norm_doi(str_at(attributes, &["doi"]));
    let mut c = CitationCandidate {
        title: strip_markup(title), authors, year: attributes.get("publicationYear").and_then(|y| y.as_u64()).or_else(|| attributes.get("publicationYear").and_then(|y| y.as_str()).and_then(|s| s.parse().ok())).map(|y| y.to_string()).unwrap_or_default(),
        venue: str_at(attributes, &["container", "title"]).to_string(), publisher: str_at(attributes, &["publisher"]).to_string(),
        doi: doi.clone(), kind: str_at(attributes, &["types", "resourceTypeGeneral"]).to_string(), url: if doi.is_empty() { str_at(attributes, &["url"]).to_string() } else { format!("https://doi.org/{doi}") }, ..Default::default()
    };
    add_source(&mut c, "datacite", via);
    Some(c)
}

fn fetch_json(c: &reqwest::blocking::Client, url: &str) -> Result<Option<Value>, String> {
    let resp = c.get(url).header("Accept", "application/json").send().map_err(|e| format!("网络错误：{e}"))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND { return Ok(None); }
    if !resp.status().is_success() { return Err(format!("HTTP {}", resp.status())); }
    resp.json::<Value>().map(Some).map_err(|e| format!("响应非 JSON：{e}"))
}

fn crossref_doi(c: &reqwest::blocking::Client, doi: &str) -> Result<Vec<CitationCandidate>, String> {
    let url = format!("https://api.crossref.org/works/{}", encode_path(doi));
    let Some(v) = fetch_json(c, &url)? else { return Ok(Vec::new()); };
    let Some(w) = v.get("message") else { return Ok(Vec::new()); };
    Ok(candidate_from_crossref(w, "doi").into_iter().collect())
}

fn datacite_doi(c: &reqwest::blocking::Client, doi: &str) -> Result<Vec<CitationCandidate>, String> {
    let url = format!("https://api.datacite.org/dois/{}", encode_path(doi));
    let Some(v) = fetch_json(c, &url)? else { return Ok(Vec::new()); };
    let a = v.pointer("/data/attributes").unwrap_or(&Value::Null);
    Ok(candidate_from_datacite(a, "doi").into_iter().collect())
}

fn pubmed_esummary(c: &reqwest::blocking::Client, pmid: &str) -> Result<Vec<CitationCandidate>, String> {
    let url = format!("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id={pmid}");
    let Some(v) = fetch_json(c, &url)? else { return Ok(Vec::new()); };
    let item = v.pointer(&format!("/result/{pmid}")).unwrap_or(&Value::Null);
    if item.is_null() || item.get("error").is_some() { return Ok(Vec::new()); }
    let title = str_at(item, &["title"]).to_string();
    if title.is_empty() { return Ok(Vec::new()); }
    let authors = item.get("authors").and_then(|a| a.as_array()).map(|arr| arr.iter().filter_map(|a| a.get("name").and_then(|x| x.as_str()).map(str::to_string)).collect::<Vec<_>>().join(", ")).unwrap_or_default();
    let doi = item.get("articleids").and_then(|a| a.as_array()).and_then(|arr| arr.iter().find(|a| a.get("idtype").and_then(|x| x.as_str()) == Some("doi"))).and_then(|a| a.get("value")).and_then(|x| x.as_str()).map(norm_doi).unwrap_or_default();
    let mut c = CitationCandidate {
        title: strip_markup(&title), authors, year: year_from_text(str_at(item, &["pubdate"])), venue: str_at(item, &["source"]).to_string(),
        volume: str_at(item, &["volume"]).to_string(), issue: str_at(item, &["issue"]).to_string(), pages: str_at(item, &["pages"]).replace('–', "-"),
        doi: doi.clone(), pmid: pmid.to_string(), url: format!("https://pubmed.ncbi.nlm.nih.gov/{pmid}/"), kind: str_at(item, &["pubtype"]).to_string(), ..Default::default()
    };
    add_source(&mut c, "pubmed", "pmid");
    Ok(vec![c])
}

fn arxiv_by_id(c: &reqwest::blocking::Client, id: &str) -> Result<Vec<CitationCandidate>, String> {
    let url = format!("https://export.arxiv.org/api/query?id_list={}", encode_path(id));
    let resp = c.get(&url).send().map_err(|e| format!("网络错误：{e}"))?;
    if !resp.status().is_success() { return Err(format!("HTTP {}", resp.status())); }
    let body = resp.text().map_err(|e| e.to_string())?;
    let hits = crate::litsearch::parse_arxiv(&body, 1).map_err(|e| e.to_string())?;
    Ok(hits.into_iter().map(|h| {
        let mut x = CitationCandidate { title: h.title, authors: h.authors, year: h.year, venue: h.venue, doi: h.doi, arxiv: id.to_string(), url: h.url, kind: "preprint".into(), ..Default::default() };
        add_source(&mut x, "arxiv", "arxiv"); x
    }).collect())
}

fn candidate_from_lithit(h: crate::litsearch::LitHit, via: &str) -> CitationCandidate {
    let mut c = CitationCandidate { title: h.title, authors: h.authors, year: h.year, venue: h.venue, doi: norm_doi(&h.doi), url: h.url, ..Default::default() };
    add_source(&mut c, &h.source, via);
    c
}

fn crossref_title(c: &reqwest::blocking::Client, title: &str) -> Result<Vec<CitationCandidate>, String> {
    let resp = c.get("https://api.crossref.org/works").query(&[("query.bibliographic", title), ("rows", "5")]).header("Accept", "application/json").send().map_err(|e| format!("网络错误：{e}"))?;
    if !resp.status().is_success() { return Err(format!("HTTP {}", resp.status())); }
    let v: Value = resp.json().map_err(|e| format!("响应非 JSON：{e}"))?;
    Ok(v.pointer("/message/items").and_then(|x| x.as_array()).map(|arr| arr.iter().filter_map(|w| candidate_from_crossref(w, "title")).collect()).unwrap_or_default())
}

fn openalex_title(c: &reqwest::blocking::Client, title: &str) -> Result<Vec<CitationCandidate>, String> {
    let resp = c.get("https://api.openalex.org/works").query(&[("search", title), ("per-page", "5")]).send().map_err(|e| format!("网络错误：{e}"))?;
    if !resp.status().is_success() { return Err(format!("HTTP {}", resp.status())); }
    let v: Value = resp.json().map_err(|e| format!("响应非 JSON：{e}"))?;
    Ok(v.get("results").and_then(|x| x.as_array()).map(|arr| arr.iter().filter_map(|w| {
        let title = str_at(w, &["display_name"]).to_string();
        if title.is_empty() { return None; }
        let authors = w.get("authorships").and_then(|a| a.as_array()).map(|arr| arr.iter().filter_map(|a| a.pointer("/author/display_name").and_then(|x| x.as_str()).map(str::to_string)).collect::<Vec<_>>().join(", ")).unwrap_or_default();
        let year = w.get("publication_year").and_then(|x| x.as_u64()).map(|x| x.to_string()).unwrap_or_default();
        let doi = norm_doi(str_at(w, &["doi"]).trim_start_matches("https://doi.org/"));
        let venue = str_at(w, &["primary_location", "source", "display_name"]).to_string();
        let b = w.get("biblio").unwrap_or(&Value::Null);
        let fp = str_at(b, &["first_page"]).to_string(); let lp = str_at(b, &["last_page"]).to_string();
        let mut c = CitationCandidate { title, authors, year, venue, doi: doi.clone(), volume: str_at(b, &["volume"]).to_string(), issue: str_at(b, &["issue"]).to_string(), pages: if fp.is_empty() { String::new() } else if lp.is_empty() { fp } else { format!("{fp}-{lp}") }, url: if doi.is_empty() { str_at(w, &["id"]).to_string() } else { format!("https://doi.org/{doi}") }, ..Default::default() };
        add_source(&mut c, "openalex", "title"); Some(c)
    }).collect()).unwrap_or_default())
}

fn arxiv_title(c: &reqwest::blocking::Client, title: &str) -> Result<Vec<CitationCandidate>, String> {
    let query = format!("ti:\"{}\"", title.replace('"', " "));
    let resp = c.get("https://export.arxiv.org/api/query").query(&[("search_query", query.as_str()), ("start", "0"), ("max_results", "4"), ("sortBy", "relevance")]).send().map_err(|e| format!("网络错误：{e}"))?;
    if !resp.status().is_success() { return Err(format!("HTTP {}", resp.status())); }
    let body = resp.text().map_err(|e| e.to_string())?;
    let hits = crate::litsearch::parse_arxiv(&body, 4).map_err(|e| e.to_string())?;
    Ok(hits.into_iter().map(|h| candidate_from_lithit(h, "title")).collect())
}

// ------------------------------ matching ------------------------------

fn title_similarity(a: &str, b: &str) -> f64 {
    let na = norm_key(a); let nb = norm_key(b);
    if na.is_empty() || nb.is_empty() { return 0.0; }
    if na == nb { return 1.0; }
    let ca: Vec<char> = na.chars().collect(); let cb: Vec<char> = nb.chars().collect();
    let mut ah: std::collections::HashMap<(char, char), usize> = std::collections::HashMap::new();
    for w in ca.windows(2) { *ah.entry((w[0], w[1])).or_default() += 1; }
    let mut inter = 0usize;
    for w in cb.windows(2) { if let Some(n) = ah.get_mut(&(w[0], w[1])) { if *n > 0 { inter += 1; *n -= 1; } } }
    let total = ca.len().saturating_sub(1) + cb.len().saturating_sub(1);
    if total == 0 { 0.0 } else { (2.0 * inter as f64) / (total as f64) }
}

fn author_ratio(cited: &str, found: &str) -> f64 {
    let cit_norm = norm_key(cited); let fnd_norm = norm_key(found);
    if cit_norm.is_empty() { return 1.0; }
    if fnd_norm.is_empty() { return 0.0; }
    let parts: Vec<&str> = cited.split(|c| c == ',' || c == ';' || c == '，' || c == '；' || c == '&' || c == '和').flat_map(|x| x.split(" and ")).map(str::trim).filter(|x| !x.is_empty()).collect();
    if parts.is_empty() { return 0.0; }
    let mut hit = 0usize; let mut total = 0usize;
    for p in &parts {
        if norm_key(p).is_empty() { continue; }
        let toks: Vec<String> = p.split_whitespace().filter(|t| t.chars().count() > 1 && !["et", "al", "等"].contains(&t.to_lowercase().as_str())).map(norm_key).filter(|t| !t.is_empty()).collect();
        if toks.is_empty() { continue; }
        total += 1;
        // Prefer family-name-like token; also accept the whole chunk for CJK names.
        if toks.iter().any(|t| fnd_norm.contains(t)) || fnd_norm.contains(&norm_key(p)) { hit += 1; }
    }
    if total == 0 { 0.0 } else { hit as f64 / total as f64 }
}

fn norm_pages(s: &str) -> String { s.replace('–', "-").replace('—', "-").replace(' ', "").to_lowercase() }

fn add_field(fields: &mut Vec<FieldCheck>, matched: &mut Vec<String>, differences: &mut Vec<String>, missing: &mut Vec<String>, field: &str, cited: &str, found: &str, status: &str, note: Option<&str>) {
    if cited.trim().is_empty() { return; }
    let f = FieldCheck { field: field.to_string(), cited: cited.trim().to_string(), found: found.trim().to_string(), status: status.to_string(), note: note.map(str::to_string) };
    fields.push(f);
    match status {
        "match" => matched.push(field.to_string()),
        "missing" => missing.push(field.to_string()),
        "mismatch" => differences.push(field.to_string()),
        _ => {}
    }
}

fn evaluate_candidate(p: &ParsedReference, c: &mut CitationCandidate) {
    let mut fields: Vec<FieldCheck> = Vec::new(); let mut matched: Vec<String> = Vec::new(); let mut diff: Vec<String> = Vec::new(); let mut missing: Vec<String> = Vec::new();
    let ts = title_similarity(&p.title, &c.title); c.title_similarity = (ts * 1000.0).round() / 1000.0;
    if !p.title.is_empty() {
        let status = if ts >= 0.86 { "match" } else if ts >= 0.62 { "partial" } else { "mismatch" };
        add_field(&mut fields, &mut matched, &mut diff, &mut missing, "title", &p.title, &c.title, status, None);
    }
    if !p.authors.is_empty() {
        let ar = author_ratio(&p.authors, &c.authors);
        let status = if ar >= 0.7 { "match" } else if ar > 0.0 { "partial" } else { "mismatch" };
        add_field(&mut fields, &mut matched, &mut diff, &mut missing, "authors", &p.authors, &c.authors, status, None);
    }
    if !p.year.is_empty() {
        let status = if c.year.is_empty() { "missing" } else if c.year == p.year { "match" } else { "mismatch" };
        add_field(&mut fields, &mut matched, &mut diff, &mut missing, "year", &p.year, &c.year, status, None);
    }
    if !p.venue.is_empty() {
        let vs = title_similarity(&p.venue, &c.venue);
        let status = if c.venue.is_empty() { "missing" } else if vs >= 0.6 || norm_key(&p.venue).contains(&norm_key(&c.venue)) || norm_key(&c.venue).contains(&norm_key(&p.venue)) { "match" } else if vs >= 0.35 { "partial" } else { "mismatch" };
        add_field(&mut fields, &mut matched, &mut diff, &mut missing, "venue", &p.venue, &c.venue, status, None);
    }
    for (field, cited, found) in [("volume", &p.volume, &c.volume), ("issue", &p.issue, &c.issue)] {
        if cited.trim().is_empty() { continue; }
        let status = if found.trim().is_empty() { "missing" } else if norm_key(cited) == norm_key(found) { "match" } else { "mismatch" };
        add_field(&mut fields, &mut matched, &mut diff, &mut missing, field, cited, found, status, None);
    }
    if !p.pages.is_empty() {
        let cp = norm_pages(&p.pages); let fp = norm_pages(&c.pages);
        let (status, note) = if fp.is_empty() { ("missing", None) } else if cp == fp { ("match", None) } else if cp.split('-').next() == fp.split('-').next() { ("partial", Some("起始页一致，尾页未确认")) } else { ("mismatch", None) };
        add_field(&mut fields, &mut matched, &mut diff, &mut missing, "pages", &p.pages, &c.pages, status, note);
    }
    for (field, cited, found) in [("doi", &p.doi, &c.doi), ("arxiv", &p.arxiv, &c.arxiv), ("pmid", &p.pmid, &c.pmid)] {
        if cited.trim().is_empty() { continue; }
        let status = if found.trim().is_empty() { "missing" } else if norm_key(cited) == norm_key(found) { "match" } else { "mismatch" };
        add_field(&mut fields, &mut matched, &mut diff, &mut missing, field, cited, found, status, None);
    }
    let has_title = matched.iter().any(|f| f == "title");
    let author_ok = !diff.iter().any(|f| f == "authors");
    c.strong_match = has_title && author_ok;
    c.fields = fields; c.matched_fields = matched; c.differences = diff; c.missing = missing;
}

fn merge_candidate(all: &mut Vec<CitationCandidate>, mut c: CitationCandidate) {
    let d = norm_doi(&c.doi);
    let key = if !d.is_empty() { format!("doi:{d}") } else { format!("title:{}|{}", norm_key(&c.title), c.year) };
    if let Some(existing) = all.iter_mut().find(|x| {
        if !d.is_empty() { norm_doi(&x.doi) == d } else { norm_key(&x.title) == norm_key(&c.title) && (x.year.is_empty() || c.year.is_empty() || x.year == c.year) }
    }) {
        for (a, b) in [(&mut existing.title, &c.title), (&mut existing.authors, &c.authors), (&mut existing.year, &c.year), (&mut existing.venue, &c.venue), (&mut existing.volume, &c.volume), (&mut existing.issue, &c.issue), (&mut existing.pages, &c.pages), (&mut existing.publisher, &c.publisher), (&mut existing.doi, &c.doi), (&mut existing.arxiv, &c.arxiv), (&mut existing.pmid, &c.pmid), (&mut existing.url, &c.url), (&mut existing.kind, &c.kind)] { set_if_empty(a, b); }
        for s in &c.sources { if !existing.sources.iter().any(|x| x == s) { existing.sources.push(s.clone()); } }
        for v in &c.via { if !existing.via.iter().any(|x| x == v) { existing.via.push(v.clone()); } }
        let _ = key;
    } else {
        all.push(c);
    }
}

fn has_id(p: &ParsedReference) -> bool { !p.doi.is_empty() || !p.arxiv.is_empty() || !p.pmid.is_empty() }

/// 对一条引文做确定性核验：主流程（便于测试/复用）不依赖 Tauri。
pub fn verify_reference(raw: &str, row: usize, c: &reqwest::blocking::Client) -> ReferenceVerification {
    let p = parse_reference(raw);
    let mut checks: Vec<LookupCheck> = Vec::new();
    let mut candidates: Vec<CitationCandidate> = Vec::new();
    let mut issues: Vec<String> = Vec::new();

    let mut record = |src: &str, via: &str, query: &str, res: Result<Vec<CitationCandidate>, String>, checks: &mut Vec<LookupCheck>, candidates: &mut Vec<CitationCandidate>| {
        match res {
            Ok(list) => {
                let n = list.len();
                for c in list { merge_candidate(candidates, c); }
                checks.push(LookupCheck { source: src.to_string(), via: via.to_string(), query: query.to_string(), status: if n > 0 { "found".into() } else { "no_match".into() }, count: n, note: None });
            }
            Err(e) => checks.push(LookupCheck { source: src.to_string(), via: via.to_string(), query: query.to_string(), status: "unavailable".into(), count: 0, note: Some(e) }),
        }
    };

    if !p.doi.is_empty() {
        let r = crossref_doi(c, &p.doi); record("crossref", "doi", &p.doi, r, &mut checks, &mut candidates);
        let r = datacite_doi(c, &p.doi); record("datacite", "doi", &p.doi, r, &mut checks, &mut candidates);
    }
    if !p.arxiv.is_empty() {
        let r = arxiv_by_id(c, &p.arxiv); record("arxiv", "arxiv", &p.arxiv, r, &mut checks, &mut candidates);
    }
    if !p.pmid.is_empty() {
        let r = pubmed_esummary(c, &p.pmid); record("pubmed", "pmid", &p.pmid, r, &mut checks, &mut candidates);
    }
    if !p.title.is_empty() && p.title.chars().count() >= 2 {
        let r = crossref_title(c, &p.title); record("crossref", "title", &p.title, r, &mut checks, &mut candidates);
        let r = openalex_title(c, &p.title); record("openalex", "title", &p.title, r, &mut checks, &mut candidates);
        let r = arxiv_title(c, &p.title); record("arxiv", "title", &p.title, r, &mut checks, &mut candidates);
    }

    for c in &mut candidates { evaluate_candidate(&p, c); }
    candidates.sort_by(|a, b| {
        b.strong_match.cmp(&a.strong_match)
            .then_with(|| b.title_similarity.partial_cmp(&a.title_similarity).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| b.matched_fields.len().cmp(&a.matched_fields.len()))
    });
    candidates.truncate(5);

    let best = candidates.first().cloned();
    let any_unavailable = checks.iter().any(|c| c.status == "unavailable");
    let any_found = checks.iter().any(|c| c.status == "found");
    let mut verdict;
    let mut summary;
    if p.title.is_empty() && has_id(&p) {
        if any_found {
            verdict = "verified".to_string();
            summary = "标识符有效；引文没有可解析的题名，未核对题名/作者等字段。".to_string();
            issues.push("identifier_only".into());
        } else if any_unavailable {
            verdict = "needs_review".to_string();
            summary = "部分来源不可用，未能确认该标识符。".to_string();
        } else {
            verdict = "not_found".to_string();
            summary = "按该标识符没有找到记录。".to_string();
        }
    } else if p.title.is_empty() {
        verdict = "needs_review".to_string();
        summary = "未能解析出题名或标识符，请检查引文格式或手动修正后重试。".to_string();
        issues.push("parse_failed".into());
    } else if let Some(b) = best.clone() {
        if b.strong_match && b.differences.is_empty() {
            verdict = "verified".to_string();
            summary = "已核实：题名、作者等关键字段与权威书目记录一致。".to_string();
            if b.missing.iter().any(|f| f == "year" || f == "authors") {
                verdict = "needs_review".to_string();
                summary = "候选题名匹配，但来源缺少作者或年份元数据。".to_string();
                issues.push("missing_metadata".into());
            }
        } else if b.strong_match {
            verdict = "needs_review".to_string();
            summary = format!("找到高度匹配的候选，但以下字段存在差异：{}。请人工核对。", b.differences.join("、"));
            issues.extend(b.differences.iter().map(|f| format!("field_{f}_differs")));
        } else if b.title_similarity >= 0.62 {
            verdict = "needs_review".to_string();
            summary = "存在题名相近的候选，但没有足够把握确认。请查看候选比对或修正引文。".to_string();
            issues.push("ambiguous_candidate".into());
        } else if !any_found && any_unavailable {
            verdict = "needs_review".to_string();
            summary = "所有可用查询都未找到匹配，但部分来源不可用，无法判断。".to_string();
            issues.push("incomplete_lookup".into());
        } else {
            verdict = "not_found".to_string();
            summary = "所有已完成的查询均未找到匹配记录，请核对引文题名、出处或是否为虚构引用。".to_string();
        }
    } else if !any_found && any_unavailable {
        verdict = "needs_review".to_string();
        summary = "没有找到匹配，且部分来源不可用；请稍后重试。".to_string();
        issues.push("incomplete_lookup".into());
    } else if !any_found {
        verdict = "not_found".to_string();
        summary = "所有已完成的查询均未找到匹配记录。".to_string();
    } else {
        verdict = "needs_review".to_string();
        summary = "已有来源找到记录，但未形成可核实的候选。".to_string();
    }
    if p.uncertain && !issues.iter().any(|x| x == "parse_failed") {
        issues.push("parse_uncertain".into());
        if verdict == "verified" { verdict = "needs_review".to_string(); summary = "候选匹配，但原引文解析不确定，请检查字段后再确认。".to_string(); }
    }
    ReferenceVerification { row, raw: clean_text(raw), parsed: p, verdict, summary, issues, candidates, checks }
}

/// 批量核验入口（Tauri 命令和测试共用）。
pub fn verify_references(references: &[String]) -> Result<CitationVerifyResult, String> {
    let lines: Vec<String> = references.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    if lines.is_empty() { return Err("没有可核验的参考文献".into()); }
    if lines.len() > 500 { return Err("单次最多核验 500 条参考文献".into()); }
    let c = client()?;
    let mut references = Vec::new();
    let mut verified = 0usize; let mut needs_review = 0usize; let mut not_found = 0usize;
    for (i, raw) in lines.iter().enumerate() {
        let r = verify_reference(raw, i + 1, &c);
        match r.verdict.as_str() { "verified" => verified += 1, "needs_review" => needs_review += 1, "not_found" => not_found += 1, _ => needs_review += 1 }
        references.push(r);
    }
    let total = references.len();
    Ok(CitationVerifyResult { total, verified, needs_review, not_found, references })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gb_reference_with_doi() {
        let p = parse_reference("陈晓红, 周源. 数智时代开源社区创新绩效的影响机制研究[J]. 科研管理, 2025, 46(6): 136-145. DOI: 10.19571/j.cnki.1000-2995.2025.06.014");
        assert_eq!(p.title, "数智时代开源社区创新绩效的影响机制研究");
        assert_eq!(p.year, "2025");
        assert_eq!(p.doi, "10.19571/j.cnki.1000-2995.2025.06.014");
        assert_eq!(p.venue, "科研管理");
    }

    #[test]
    fn parses_apa_and_identifier() {
        let p = parse_reference("P. Lorenzoni, S. Shadrin, R. Vitolo (2024). Miura-reciprocal transformations. Journal of Math, 46(2), 101-130. https://doi.org/10.1088/1361-6544/ad1494");
        assert_eq!(p.year, "2024");
        assert_eq!(p.title, "Miura-reciprocal transformations");
        assert_eq!(p.doi, "10.1088/1361-6544/ad1494");
        let id = parse_reference("arXiv:2301.01234");
        assert_eq!(id.style, "identifier");
        assert_eq!(id.arxiv, "2301.01234");
    }

    #[test]
    fn similarity_and_author_match_are_reasonable() {
        assert!(title_similarity("A test title", "A test title") > 0.99);
        assert!(title_similarity("Miura reciprocal transformations", "Miura-reciprocal transformations") > 0.8);
        assert!(author_ratio("P. Lorenzoni, S. Shadrin, R. Vitolo", "Paolo Lorenzoni, Stanislav Shadrin, Raffaele Vitolo") >= 0.7);
        assert!(author_ratio("Chen, Zhou", "Chen Xiaohong, Zhou Yuan") >= 0.7);
    }

    #[test]
    fn evaluates_matching_fields() {
        let p = parse_reference("P. Lorenzoni, S. Shadrin, R. Vitolo (2024). Miura-reciprocal transformations. Journal of Math, 46(2), 101-130. https://doi.org/10.1088/1361-6544/ad1494");
        let mut c = CitationCandidate { title: "Miura-reciprocal transformations".into(), authors: "Paolo Lorenzoni, Stanislav Shadrin, Raffaele Vitolo".into(), year: "2024".into(), venue: "Journal of Math".into(), volume: "46".into(), issue: "2".into(), pages: "101-130".into(), doi: "10.1088/1361-6544/ad1494".into(), ..Default::default() };
        evaluate_candidate(&p, &mut c);
        assert!(c.strong_match);
        assert!(c.differences.is_empty());
        assert!(c.missing.is_empty());
    }

    #[test]
    fn flags_field_difference() {
        let p = parse_reference("P. Lorenzoni, S. Shadrin, R. Vitolo (2024). Miura-reciprocal transformations. Journal of Math, 46(2), 101-130. doi:10.1088/1361-6544/ad1494");
        let mut c = CitationCandidate { title: "Miura-reciprocal transformations".into(), authors: "Paolo Lorenzoni, Stanislav Shadrin, Raffaele Vitolo".into(), year: "2023".into(), venue: "Journal of Math".into(), volume: "46".into(), issue: "2".into(), pages: "101-130".into(), doi: "10.1088/1361-6544/ad1494".into(), ..Default::default() };
        evaluate_candidate(&p, &mut c);
        assert!(c.strong_match);
        assert!(c.differences.contains(&"year".to_string()));
    }

    #[test]
    #[ignore = "hits live Crossref/arXiv/OpenAlex/PubMed/DataCite APIs"]
    fn live_verify_smoke() {
        let refs = vec![
            "Lorenzoni, P., Shadrin, S., Vitolo, R. (2024). Miura-reciprocal transformations and localizable Poisson pencils. Nonlinearity, 37(2), 025001. https://doi.org/10.1088/1361-6544/ad1494".to_string(),
            "Vaswani, A., Shazeer, N., Parmar, N., Uszkoreit, J., Jones, L., Gomez, A. N., Kaiser, Ł., Polosukhin, I. (2017). Attention is all you need. arXiv:1706.03762".to_string(),
        ];
        let result = verify_references(&refs).unwrap();
        for r in &result.references {
            eprintln!("row {} verdict={} summary={} candidates={} checks={}", r.row, r.verdict, r.summary, r.candidates.len(), r.checks.len());
            for c in &r.candidates {
                eprintln!("  via={:?} title={:?} year={:?} diff={:?}", c.via, c.title, c.year, c.differences);
            }
        }
        assert_eq!(result.total, 2);
        assert!(result.references.iter().all(|r| r.verdict == "verified"), "{:?}", result.references);
    }
}
