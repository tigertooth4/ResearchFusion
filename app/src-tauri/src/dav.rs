//! v0.10.67 WebDAV 客户端（最小子集）
//! 用途：① Zotero 全文 zip 下载（坚果云等）② 项目目录双向增量同步。
//! 只实现 PROPFIND(Depth 1) / GET / PUT / MKCOL，认证用 Basic。

use reqwest::blocking::Client;

#[derive(Clone, Debug)]
pub struct DavConfig {
    pub url: String,
    pub user: String,
    pub pass: String,
}

impl DavConfig {
    pub fn ok(&self) -> Result<(), String> {
        if self.url.trim().is_empty() {
            return Err("WebDAV 地址为空：请在 设置 → 通用 填写（如 https://dav.jianguoyun.com/dav/）".into());
        }
        if self.user.trim().is_empty() || self.pass.trim().is_empty() {
            return Err("WebDAV 账号/密码为空：请在 设置 → 通用 填写（坚果云用第三方应用密码）".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DavEntry {
    /// 相对于 PROPFIND 请求路径的解码后路径（去首尾 /）
    pub href: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime_ms: i64,
}

pub struct DavClient {
    client: Client,
    base: String,
    /// v0.10.71：base URL 的服务器侧路径前缀（如 /dav）。坚果云返回的 href 是绝对路径
    /// （/dav/ResearchFusion/…），PROPFIND 结果相对化必须带上它才能剥掉前缀。
    base_path: String,
    user: String,
    pass: String,
    /// v0.10.71：诊断日志（.webdav.log），每个请求记一行；None = 不记（如 Zotero 全文下载）
    log: Option<std::path::PathBuf>,
}

impl DavClient {
    pub fn new(cfg: &DavConfig) -> Result<Self, String> {
        cfg.ok()?;
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(120))
            // v0.10.69：禁止自动跟随重定向——坚果云会把无尾斜杠的目录 URL 301 到带斜杠版，
            // 而 301 对 MKCOL/PROPFIND 等非 GET 方法会被降级成 GET 跟随（MKCOL 静默失败、目录根本没建）。
            // 目录操作统一带尾斜杠（见 propfind/mkcol），若服务器仍返回 3xx 则让错误显形而非吞掉。
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("创建 WebDAV 客户端失败：{e}"))?;
        let base = cfg.url.trim().trim_end_matches('/').to_string();
        let base_path = {
            let after_host = base.find("://").map(|p| &base[p + 3..]).unwrap_or(&base);
            match after_host.find('/') {
                Some(p) => after_host[p..].trim_end_matches('/').to_string(),
                None => String::new(),
            }
        };
        Ok(Self {
            client,
            base,
            base_path,
            user: cfg.user.trim().to_string(),
            pass: cfg.pass.trim().to_string(),
            log: None,
        })
    }

    /// 挂诊断日志：之后每个请求追加一行到该文件（v0.10.71）
    pub fn with_log(mut self, path: &std::path::Path) -> Self {
        self.log = Some(path.to_path_buf());
        self
    }

    fn log_line(&self, line: String) {
        let Some(lp) = &self.log else { return };
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(lp) {
            use std::io::Write;
            let _ = writeln!(f, "[{}] {line}", chrono::Local::now().format("%H:%M:%S%.3f"));
        }
    }

    fn url(&self, path: &str) -> String {
        let p = path.trim_matches('/');
        if p.is_empty() {
            format!("{}/", self.base)
        } else {
            format!("{}/{}", self.base, p.split('/').map(url_encode_seg).collect::<Vec<_>>().join("/"))
        }
    }

    fn send(&self, req: reqwest::blocking::RequestBuilder) -> Result<reqwest::blocking::Response, String> {
        let resp = req.basic_auth(&self.user, Some(&self.pass)).send().map_err(|e| format!("WebDAV 请求失败：{e}"))?;
        Ok(resp)
    }

    /// 目录路径统一带尾斜杠（坚果云 301 规则；空路径=根，url() 已带斜杠）
    fn dir_path(path: &str) -> String {
        let p = path.trim_matches('/');
        if p.is_empty() {
            String::new()
        } else {
            format!("{p}/")
        }
    }

    /// PROPFIND Depth 1：返回目录自身 + 直接子项（不含递归）
    pub fn propfind(&self, path: &str) -> Result<Vec<DavEntry>, String> {
        let path = Self::dir_path(path);
        let body = r#"<?xml version="1.0" encoding="utf-8"?>
<propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/><getlastmodified/></prop></propfind>"#;
        let resp = self.send(
            self.client
                .request(reqwest::Method::from_bytes(b"PROPFIND").unwrap(), self.url(&path))
                .header("Depth", "1")
                .header("Content-Type", "application/xml")
                .body(body),
        )?;
        let status = resp.status();
        self.log_line(format!("PROPFIND {path} → {status}"));
        let text = resp.text().unwrap_or_default();
        if !status.is_success() && status.as_u16() != 207 {
            // v0.11.61：用户可见错误只给简短原因（坚果云 XML 整段倾倒既难看又没用）；
            // 完整响应体记进 .webdav.log 备查。
            self.log_line(format!("PROPFIND {path} 错误响应体：{}", text.chars().take(500).collect::<String>()));
            return Err(format!("WebDAV PROPFIND {path} HTTP {status}：{}", brief_error(&text)));
        }
        parse_multistatus(&text, &path, &self.base_path)
    }

    pub fn get(&self, path: &str) -> Result<Vec<u8>, String> {
        let resp = self.send(self.client.get(self.url(path)))?;
        let status = resp.status();
        self.log_line(format!("GET {path} → {status}"));
        if !status.is_success() {
            return Err(format!("WebDAV GET {path} HTTP {status}"));
        }
        let bytes = resp.bytes().map(|b| b.to_vec()).map_err(|e| format!("WebDAV GET 读流失败：{e}"))?;
        self.log_line(format!("GET {path} 收到 {} 字节", bytes.len()));
        Ok(bytes)
    }

    /// v0.11.90 / iOS v0.6.18：只取文件末尾 len 字节（HTTP Range: bytes=-N）。
    /// 服务器回 206 时返回应答体（文件不足 len 时是整个文件）；服务器无视 Range 回 200
    /// （应答体会是整个文件）时立即断开连接返回 Ok(None)，绝不整文件下载——
    /// 调用方据此回退到「探不到」而非付出全量流量。
    pub fn get_tail(&self, path: &str, len: u64) -> Result<Option<Vec<u8>>, String> {
        let resp = self.send(self.client.get(self.url(path)).header("Range", format!("bytes=-{len}")))?;
        let status = resp.status();
        self.log_line(format!("GET {path} (tail {len}) → {status}"));
        if status.as_u16() == 200 {
            return Ok(None);
        }
        if status.as_u16() != 206 {
            return Err(format!("WebDAV GET {path} HTTP {status}"));
        }
        let bytes = resp.bytes().map(|b| b.to_vec()).map_err(|e| format!("WebDAV GET 读流失败：{e}"))?;
        Ok(Some(bytes))
    }

    pub fn put(&self, path: &str, data: &[u8]) -> Result<(), String> {
        let resp = self.send(self.client.put(self.url(path)).body(data.to_vec()))?;
        let status = resp.status();
        self.log_line(format!("PUT {path} ({} 字节) → {status}", data.len()));
        if !(status.is_success() || status.as_u16() == 201 || status.as_u16() == 204) {
            let tail = brief_error(&resp.text().unwrap_or_default());
            return Err(format!("WebDAV PUT {path} HTTP {status}：{tail}"));
        }
        Ok(())
    }

    /// MKCOL；已存在（405）视为成功。目录路径带尾斜杠（坚果云 301 规则，见 propfind 注记）
    pub fn mkcol(&self, path: &str) -> Result<(), String> {
        self.mkcol_created(path).map(|_| ())
    }

    /// DELETE；404 视为已不存在。
    pub fn delete(&self, path: &str) -> Result<(), String> {
        let resp = self.send(self.client.delete(self.url(path)))?;
        let status = resp.status();
        self.log_line(format!("DELETE {path} → {status}"));
        if status.is_success() || status.as_u16() == 404 {
            Ok(())
        } else {
            let tail = brief_error(&resp.text().unwrap_or_default());
            Err(format!("WebDAV DELETE {path} HTTP {status}：{tail}"))
        }
    }

    /// v0.10.75：返回 true = 本次真正新建（201），false = 已存在（405）
    pub fn mkcol_created(&self, path: &str) -> Result<bool, String> {
        let path = Self::dir_path(path);
        let resp = self.send(self.client.request(reqwest::Method::from_bytes(b"MKCOL").unwrap(), self.url(&path)))?;
        let status = resp.status();
        self.log_line(format!("MKCOL {path} → {status}"));
        if status.is_success() {
            Ok(status.as_u16() == 201)
        } else if status.as_u16() == 405 {
            Ok(false)
        } else {
            Err(format!("WebDAV MKCOL {path} HTTP {status}"))
        }
    }
}

/// 从服务器错误响应体提取简短可读信息：坚果云返回 XML，取 <s:message> 的文本内容；
/// 其他情况取去控制字符后的前 80 字符。避免把整段 XML 抛给用户。
fn brief_error(text: &str) -> String {
    for tag in ["<s:message>", "<message>"] {
        if let Some(start) = text.find(tag) {
            let rest = &text[start + tag.len()..];
            if let Some(end) = rest.find("</") {
                let msg = rest[..end].trim();
                if !msg.is_empty() {
                    return msg.chars().take(120).collect();
                }
            }
        }
    }
    let plain: String = text.chars().filter(|c| !c.is_control()).collect();
    plain.chars().take(80).collect::<String>().trim().to_string()
}

fn url_encode_seg(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        let c = *b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~' | '%') {
            // % 放行：调用方传入已编码段不二次编码
            if c == '%' {
                out.push('%');
            } else {
                out.push(c);
            }
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

/// "https://host/dav/x" → "/dav/x"；无 scheme 的原样返回
fn strip_scheme_host(s: &str) -> &str {
    if let Some(p) = s.find("://") {
        let rest = &s[p + 3..];
        match rest.find('/') {
            Some(slash) => &rest[slash..],
            None => "",
        }
    } else {
        s
    }
}

/// 解析 multistatus XML（容忍 d: 前缀或无前缀）。
/// parent = 请求路径（相对 base，如 "ResearchFusion/Proj/"）；base_path = 服务器侧前缀（如 "/dav"）。
/// 坚果云返回的 href 是绝对路径（/dav/…）甚至全 URL，必须先剥 scheme://host 和 base_path 才能相对化。
pub fn parse_multistatus(xml: &str, parent: &str, base_path: &str) -> Result<Vec<DavEntry>, String> {
    let mut out = Vec::new();
    let mut href = String::new();
    let mut is_dir = false;
    let mut size = 0u64;
    let mut mtime_ms = 0i64;
    let mut in_href = false;
    let mut cur_local = String::new();
    let parent_clean = parent.trim_matches('/');
    let base_clean = base_path.trim_matches('/');
    // 完整父路径（服务器侧口径）：/dav/ResearchFusion/Proj；PROPFIND 根时前缀就是 base_path 本身
    let full_parent = if parent_clean.is_empty() {
        format!("/{base_clean}")
    } else if base_clean.is_empty() {
        format!("/{parent_clean}")
    } else {
        format!("/{base_clean}/{parent_clean}")
    };

    let mut reader = quick_xml::Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    loop {
        use quick_xml::events::Event;
        match reader.read_event().map_err(|e| format!("PROPFIND XML 解析失败：{e}"))? {
            Event::Start(e) | Event::Empty(e) => {
                cur_local = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                if cur_local == "href" && !e.is_empty() {
                    in_href = true;
                    href.clear();
                } else if cur_local == "collection" {
                    is_dir = true;
                }
                // getcontentlength / getlastmodified 的文本在后续 Text 事件按 cur_local 归属
            }
            Event::Text(t) => {
                let s = reader
                    .decoder()
                    .decode(t.as_ref())
                    .map_err(|e| format!("PROPFIND XML 解码失败：{e}"))?
                    .to_string();
                if in_href {
                    href.push_str(&s);
                } else if cur_local == "getcontentlength" {
                    size = s.trim().parse().unwrap_or(0);
                } else if cur_local == "getlastmodified" {
                    mtime_ms = parse_http_date_ms(&s);
                }
            }
            Event::End(e) => {
                let local = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                if local == "href" {
                    in_href = false;
                } else if local == "response" {
                    // 收尾一条：href 相对化（剥 scheme://host → 剥 base_path+parent → 剥 parent → 兜底原样）
                    let h_dec = percent_decode(href.trim());
                    let h = strip_scheme_host(h_dec.trim());
                    let rel = if let Some(r) = h.strip_prefix(&full_parent) {
                        r.trim_matches('/').to_string()
                    } else if let Some(r) = h.strip_prefix(&format!("/{parent_clean}")) {
                        r.trim_matches('/').to_string()
                    } else if !parent_clean.is_empty() {
                        match h.strip_prefix(parent_clean) {
                            Some(r) => r.trim_matches('/').to_string(),
                            None => h.trim_matches('/').to_string(),
                        }
                    } else {
                        h.trim_matches('/').to_string()
                    };
                    if !rel.is_empty() && rel != parent_clean {
                        out.push(DavEntry { href: rel, is_dir, size, mtime_ms });
                    }
                    href.clear();
                    is_dir = false;
                    size = 0;
                    mtime_ms = 0;
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(out)
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_http_date_ms(s: &str) -> i64 {
    chrono::DateTime::parse_from_rfc2822(s.trim())
        .map(|d| d.timestamp_millis())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/dav/zotero/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/dav/zotero/AB12CD34.zip</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>12345</d:getcontentlength>
    <d:getlastmodified>Mon, 16 Nov 2026 08:30:00 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/dav/zotero/%E6%96%87%E4%BB%B6.prop</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>10</d:getcontentlength>
    <d:getlastmodified>Tue, 17 Nov 2026 09:00:00 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
</d:multistatus>"#;

    #[test]
    fn parse_multistatus_basic() {
        let entries = parse_multistatus(SAMPLE, "zotero/", "/dav").unwrap();
        // 目录自身被跳过（rel == parent）
        assert_eq!(entries.len(), 2, "{entries:?}");
        assert_eq!(entries[0].href, "AB12CD34.zip");
        assert!(!entries[0].is_dir);
        assert_eq!(entries[0].size, 12345);
        assert!(entries[0].mtime_ms > 0);
        assert_eq!(entries[1].href, "文件.prop");
    }

    /// v0.10.71 回归：坚果云返回 /dav/ 前缀的绝对 href，parent 是不含 /dav 的请求路径
    /// （用户实测 404：relativize 失败导致把 dav/ 段拼进子目录路径再 PROPFIND）
    #[test]
    fn parse_multistatus_jianguoyun_absolute_hrefs() {
        const JGY: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/dav/ResearchFusion/NonlocalHamilton/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/dav/ResearchFusion/NonlocalHamilton/paper.md</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>100</d:getcontentlength>
    <d:getlastmodified>Mon, 16 Nov 2026 08:30:00 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/dav/ResearchFusion/NonlocalHamilton/literature/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
</d:multistatus>"#;
        let entries = parse_multistatus(JGY, "ResearchFusion/NonlocalHamilton/", "/dav").unwrap();
        assert_eq!(entries.len(), 2, "{entries:?}");
        assert_eq!(entries[0].href, "paper.md");
        assert!(!entries[0].is_dir);
        assert!(entries[0].mtime_ms > 0);
        assert_eq!(entries[1].href, "literature");
        assert!(entries[1].is_dir);
    }

    /// 服务器返回全 URL href 也要能相对化
    #[test]
    fn parse_multistatus_full_url_hrefs() {
        const FULL: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>https://dav.jianguoyun.com/dav/ResearchFusion/p/refs.bib</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>7</d:getcontentlength></d:prop></d:propstat>
  </d:response>
</d:multistatus>"#;
        let entries = parse_multistatus(FULL, "ResearchFusion/p/", "/dav").unwrap();
        assert_eq!(entries.len(), 1, "{entries:?}");
        assert_eq!(entries[0].href, "refs.bib");
    }

    #[test]
    fn percent_decode_roundtrip() {
        assert_eq!(percent_decode("a%20b%c3%a9"), "a bé");
    }

    #[test]
    fn strip_scheme_host_cases() {
        assert_eq!(strip_scheme_host("https://dav.jianguoyun.com/dav/x"), "/dav/x");
        assert_eq!(strip_scheme_host("https://host"), "");
        assert_eq!(strip_scheme_host("/dav/x"), "/dav/x");
        assert_eq!(strip_scheme_host("relative/x"), "relative/x");
    }
}
