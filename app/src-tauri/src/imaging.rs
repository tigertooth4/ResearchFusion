// 手写笔记管线 · 本地前置：图像扫描增强（纯 Rust，无云端）
//  灰度 → 3×3 中值去噪 → 百分位对比度拉伸 → Otsu 二值（仅用于测倾角）
//  → 投影方差法估计倾斜角 → 双线性旋转纠偏 → PNG 落盘
//  DESIGN 阶段 3：导入/拍摄图像 → 扫描增强（去噪、纠偏）→ PaddleOCR（后续接入）

use base64::Engine as _;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GrayImage, ImageBuffer, Luma};
use std::io::Cursor;
use std::path::Path;

/// 读取 JPEG EXIF 方向标记（0x0112）：1 正常，3 旋转180°，6 需顺时针90°，8 需逆时针90°。
/// iPhone 竖拍照片物理存储为横图 + EXIF 方向标记；不解方向会让导入页横躺、纠偏失效。
/// 只认 JPEG APP1 Exif 段（iPhone/相机直出均在此），无段或解析失败一律按 1（不旋转）。
pub fn exif_orientation(path: &Path) -> u8 {
    std::fs::read(path)
        .ok()
        .and_then(|b| jpeg_exif_orientation(&b))
        .unwrap_or(1)
}

fn jpeg_exif_orientation(bytes: &[u8]) -> Option<u8> {
    // JPEG 以 SOI(FFD8) 开头，随后是若干带长度前缀的段
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut pos = 2usize;
    while pos + 4 <= bytes.len() {
        if bytes[pos] != 0xFF {
            return None;
        }
        let marker = bytes[pos + 1];
        // 独立标记（无长度字段）
        if marker == 0x01 || marker == 0xD8 || marker == 0xD9 || (0xD0..=0xD7).contains(&marker) {
            pos += 2;
            continue;
        }
        let len = u16::from_be_bytes([bytes[pos + 2], bytes[pos + 3]]) as usize;
        if len < 2 || pos + 2 + len > bytes.len() {
            return None;
        }
        if marker == 0xE1 {
            let seg = &bytes[pos + 4..pos + 2 + len];
            if seg.len() > 6 && &seg[..6] == b"Exif\x00\x00" {
                return tiff_orientation(&seg[6..]);
            }
        }
        pos += 2 + len;
    }
    None
}

/// 解析 TIFF（EXIF 段内）IFD0 的方向标签；IFD0 没有 0x0112 视为 1
fn tiff_orientation(tiff: &[u8]) -> Option<u8> {
    if tiff.len() < 8 {
        return None;
    }
    let le = match &tiff[..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let rd16 = |b: &[u8]| {
        if le {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        }
    };
    let rd32 = |b: &[u8]| {
        if le {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        }
    };
    if rd16(&tiff[2..4]) != 42 {
        return None;
    }
    let ifd0 = rd32(&tiff[4..8]) as usize;
    if ifd0 + 2 > tiff.len() {
        return None;
    }
    let count = rd16(&tiff[ifd0..ifd0 + 2]) as usize;
    for i in 0..count {
        let entry = ifd0 + 2 + i * 12;
        if entry + 12 > tiff.len() {
            break;
        }
        if rd16(&tiff[entry..entry + 2]) == 0x0112 {
            // 方向标签：type=SHORT count=1，值在 4 字节值域的前 2 字节
            return Some(rd16(&tiff[entry + 8..entry + 10]) as u8);
        }
    }
    Some(1)
}

/// 按 EXIF 方向把「存储姿态」的图像转成「视觉正确」姿态（image crate 解码不应用 EXIF）。
/// 6=存储图需顺时针90°（imageops::rotate270），8=需逆时针90°（rotate90），3=180°。
pub fn apply_exif_orientation(img: DynamicImage, orientation: u8) -> DynamicImage {
    // 本 crate 的 image 特性集下 rotate* 返回 Rgba ImageBuffer，包成 DynamicImage。
    // 注意：实测（与 PIL exif_transpose 对拍，imaging 测试）此特性集下 rotate90 = 顺时针90°、
    // rotate270 = 逆时针90°，与上游文档描述相反——6/8 的对应以此实测为准，勿照搬文档。
    match orientation {
        3 => DynamicImage::ImageRgba8(image::imageops::rotate180(&img)),
        6 => DynamicImage::ImageRgba8(image::imageops::rotate90(&img)),
        8 => DynamicImage::ImageRgba8(image::imageops::rotate270(&img)),
        _ => img,
    }
}

/// 打开图像并应用 EXIF 方向：入库/增强/上传的统一入口，保证下游看到的都是视觉正确姿态，
/// 重新编码后方向信息烘进像素，任何查看器显示一致。
pub fn open_with_orientation(src: &Path) -> Result<DynamicImage, String> {
    let img = image::open(src).map_err(|e| format!("读取图像失败（支持 PNG/JPEG）：{e}"))?;
    Ok(apply_exif_orientation(img, exif_orientation(src)))
}

pub struct EnhanceOutcome {
    pub width: u32,
    pub height: u32,
    /// 实际纠偏角度（度，顺时针为正；不足阈值时为 0）
    pub angle: f32,
}

/// PaddleOCR 识别推荐的 A4 分辨率带（百度云 API 实测/社区工程经验）：
/// 短边 ≥ 736（细节完整保留），长边 ≤ 2400（2000–2400 是清晰度与速度的平衡点，
/// 且远低于云端接口 8192px 的硬上限）
pub const OCR_MIN_SHORT: u32 = 736;
pub const OCR_MAX_LONG: u32 = 2400;

/// 计算把 (w,h) 归一化进推荐带所需的缩放系数（<1 缩小，>1 放大，1.0 无需缩放）。
/// 极端长宽比（如全景条）优先保长边 ≤ 2400，短边此时无法同时满足，属不可避免。
pub fn normalize_scale(w: u32, h: u32) -> f32 {
    let short = w.min(h) as f32;
    let long = w.max(h) as f32;
    let mut scale = 1.0f32;
    if short < OCR_MIN_SHORT as f32 {
        scale = scale.max(OCR_MIN_SHORT as f32 / short);
    }
    if long * scale > OCR_MAX_LONG as f32 {
        scale = OCR_MAX_LONG as f32 / long;
    }
    scale
}

/// 灰度 JPEG 编码（质量 1–100），返回完整 JFIF 字节流（可直接嵌 PDF 的 DCTDecode）。
/// v0.11.3 起非测试代码不再使用（导入管线直接复用 transcode_jpeg 落盘的字节流），
/// 测试仍在用；保留作公共工具。
#[allow(dead_code)]
pub fn encode_jpeg(gray: &GrayImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
        .encode_image(gray)
        .map_err(|e| format!("JPEG 编码失败：{e}"))?;
    Ok(out)
}

/// v0.11.25：64-bit 差值感知哈希（dHash）——导入前相邻重复照片剔除用。
/// 解码（含 EXIF 转正）→ 灰度 → 9×8 Lanczos → 横向相邻像素亮度比较生成 64 bit。
/// 同一张纸连拍两张（手抖/曝光微差）汉明距离通常个位数；相邻两页不同内容一般 ≥20。
/// 解码失败返回 None（调用方不剔，交给后续转码给出明确报错，不误伤）。
pub fn dhash(path: &Path) -> Option<u64> {
    let img = open_with_orientation(path).ok()?;
    let g = img
        .grayscale()
        .resize_exact(9, 8, image::imageops::FilterType::Lanczos3)
        .to_luma8();
    let mut h = 0u64;
    for y in 0..8 {
        for x in 0..8 {
            h = (h << 1) | u64::from(g.get_pixel(x + 1, y)[0] > g.get_pixel(x, y)[0]);
        }
    }
    Some(h)
}

/// v0.11.27：从 PaddleOCR 结果 JSON 提取单页的文本块信息（裁切框来源）。
/// 兼容两种落盘形态：
/// - 整份识别（doc 任务）：JSONL，每行 `{"result":{"layoutParsingResults":[…页…]}}`，行内可多页；
/// - 单页识别：`{"result":{"layoutParsingResults":[单页]}}` 单文件（整个文件即一行 JSON）。
/// page_index 按 layoutParsingResults 展开顺序取（与 md 页序一致）。
/// 坐标系是 prunedResult 的 width×height（服务端接收图的像素空间，可能经过去向/矫正——
/// 故同时返回 angle，angle≠0 时调用方不得直接套用坐标）。
pub struct PaddlePageBoxes {
    pub width: u32,
    pub height: u32,
    /// doc_preprocessor_res/angle：服务端方向分类（0/90/180/270）
    pub angle: i64,
    /// parsing_res_list 全部块的 block_bbox 并集原料 [x0,y0,x1,y1]（含 text/figure/table 等）
    pub boxes: Vec<[f64; 4]>,
}

pub fn paddle_page_boxes(json_text: &str, page_index: usize) -> Option<PaddlePageBoxes> {
    let mut collected = 0usize;
    for line in json_text.lines() {
        let line = line.trim();
        if line.is_empty() || !line.starts_with('{') {
            continue;
        }
        let v: serde_json::Value = serde_json::from_str(line).ok()?;
        let pages = v.pointer("/result/layoutParsingResults").and_then(|x| x.as_array())?;
        for p in pages {
            if collected == page_index {
                let pr = |ptr: &str| p.pointer(&format!("/prunedResult{ptr}"));
                let width = pr("/width").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
                let height = pr("/height").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
                if width == 0 || height == 0 {
                    return None;
                }
                let angle = pr("/doc_preprocessor_res/angle").and_then(|x| x.as_i64()).unwrap_or(0);
                let mut boxes: Vec<[f64; 4]> = Vec::new();
                if let Some(list) = pr("/parsing_res_list").and_then(|x| x.as_array()) {
                    for b in list {
                        if let Some(bb) = b.pointer("/block_bbox").and_then(|x| x.as_array()) {
                            if bb.len() == 4 {
                                let f: Vec<f64> = bb.iter().filter_map(|n| n.as_f64()).collect();
                                if f.len() == 4 {
                                    boxes.push([f[0], f[1], f[2], f[3]]);
                                }
                            }
                        }
                    }
                }
                // 兜底：版面检测框（parsing_res_list 为空时——如纯图页）
                if boxes.is_empty() {
                    if let Some(list) = pr("/layout_det_res/boxes").and_then(|x| x.as_array()) {
                        for b in list {
                            if let Some(bb) = b.pointer("/coordinate").and_then(|x| x.as_array()) {
                                if bb.len() == 4 {
                                    let f: Vec<f64> = bb.iter().filter_map(|n| n.as_f64()).collect();
                                    if f.len() == 4 {
                                        boxes.push([f[0], f[1], f[2], f[3]]);
                                    }
                                }
                            }
                        }
                    }
                }
                return Some(PaddlePageBoxes { width, height, angle, boxes });
            }
            collected += 1;
        }
    }
    None
}

/// v0.11.27：把 JSON 空间的块并集映射成原图像素的裁切框（向外扩边 + 钳制到图内）。
/// margin_json：扩边量（JSON 像素），调用方定（v0.11.28 用户裁定不扩边，传 0）。
/// 返回 None 表示并集无效（空框/越界全包），调用方应回退整页增强。
pub fn union_crop_bbox(
    boxes: &[[f64; 4]],
    json_w: u32,
    json_h: u32,
    img_w: u32,
    img_h: u32,
    margin_json: f64,
) -> Option<(u32, u32, u32, u32)> {
    let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for b in boxes {
        // 过滤明显垃圾框（负坐标过大/零面积），但不丢弃轻微越界——钳制阶段统一处理
        if b[2] <= b[0] || b[3] <= b[1] {
            continue;
        }
        x0 = x0.min(b[0]);
        y0 = y0.min(b[1]);
        x1 = x1.max(b[2]);
        y1 = y1.max(b[3]);
    }
    if x0 > x1 || y0 > y1 {
        return None;
    }
    let m = margin_json;
    let sx = img_w as f64 / json_w as f64;
    let sy = img_h as f64 / json_h as f64;
    let cx0 = ((x0 - m) * sx).round().clamp(0.0, img_w as f64) as u32;
    let cy0 = ((y0 - m) * sy).round().clamp(0.0, img_h as f64) as u32;
    let cx1 = ((x1 + m) * sx).round().clamp(0.0, img_w as f64) as u32;
    let cy1 = ((y1 + m) * sy).round().clamp(0.0, img_h as f64) as u32;
    if cx1.saturating_sub(cx0) < img_w / 20 || cy1.saturating_sub(cy0) < img_h / 20 {
        return None; // 并集过小，疑似框不全，别切出奇怪的小图
    }
    Some((cx0, cy0, cx1, cy1))
}

/// v0.11.27：扫描加工版单页处理——裁切（可选）→ 背景增白 → 锐化。
/// 用户裁定（v0.11.28 修订）：扫描版**不需要保留纸面背景**——背景尽量白、前景字符颜色
/// 尽量不失真、字符尽可能锐。做法：大半径高斯估计每点局部背景色（低频光照/纸色），
/// 逐通道「像素 ÷ 背景 × 255」把背景拉白——除法是逐通道的比例运算，字形与背景的
/// 颜色比例（色相）保持，仅整体明度归一到白；随后 unsharp 锐化字形边缘。
pub fn enhance_scan_page(img: &DynamicImage, crop: Option<(u32, u32, u32, u32)>) -> image::RgbImage {
    let img = match crop {
        Some((x, y, w, h)) => img.crop_imm(x, y, w, h),
        None => img.clone(),
    };
    let rgb = img.to_rgb8();
    let (w, h) = (rgb.width(), rgb.height());
    // 背景估计：σ≈短边 6% 的高斯把字形（高频）滤掉，只剩光照/纸色低频
    let sigma = (w.min(h) as f32) * 0.06;
    let bg = image::DynamicImage::ImageRgba8(image::imageops::blur(
        &image::DynamicImage::ImageRgb8(rgb.clone()),
        sigma,
    ))
    .to_rgb8();
    let mut out = image::RgbImage::new(w, h);
    for y in 0..h {
        for x in 0..w {
            let p = rgb.get_pixel(x, y);
            let b = bg.get_pixel(x, y);
            let mut o = [0u8; 3];
            for c in 0..3 {
                let v = f32::from(p[c]);
                let bgv = f32::from(b[c]);
                // 背景估计过暗处（深笔画拖影）限制增益，防噪声爆炸
                let g = if bgv > 16.0 { 255.0 / bgv } else { 4.0 };
                o[c] = (v * g).min(255.0) as u8;
            }
            out.put_pixel(x, y, image::Rgb(o));
        }
    }
    let rgba = image::imageops::unsharpen(&image::DynamicImage::ImageRgb8(out), 1.6, 4);
    image::DynamicImage::ImageRgba8(rgba).to_rgb8()
}

/// v0.11.30：按 PaddleOCR 服务端检测角把图转正（逆时针 angle 度）。
/// 实测（用户 2026-11-23 样本：横躺原图 + angle=90，逆时针 90° 后文字直立，
/// 与 PIL exif_transpose(8) 同向）——Paddle doc_preprocessor_res.angle 的语义是
/// 「原图相对正立姿态逆时针偏了多少」，纠正 = 再逆时针转同样角度。
/// 旋转约定与 apply_exif_orientation 同（本特性集 rotate90=顺时针90°、rotate270=逆时针90°）。
/// 非 90 的倍数原样返回。
pub fn rotate_ccw(img: &DynamicImage, angle: i64) -> DynamicImage {
    match angle.rem_euclid(360) {
        90 => DynamicImage::ImageRgba8(image::imageops::rotate270(img)),
        180 => DynamicImage::ImageRgba8(image::imageops::rotate180(img)),
        270 => DynamicImage::ImageRgba8(image::imageops::rotate90(img)),
        _ => img.clone(),
    }
}

/// v0.11.32：裁切框「墨迹触边自救」——服务端 block_bbox 偶尔漏框住块内尾行
/// （用户 2026-11-23 实测：display_formula 块内容含 \text{forms a basis...} 行，
/// 但 block_bbox 只到公式第一行底，按框并集裁切把整行切掉）。
/// 对并集框四边在整图灰度上向外探测：框外连续行/列仍有墨迹（暗像素占比 ≥0.4%）说明
/// 刀口切在字迹中间，顺延到下一处空白（<0.15%）为止；各方向上限为该方向尺寸的 1/8。
/// 正常情况（框底=行间距空白）框外首行即空白 → 不扩展，不产生可见白边。
fn extend_crop_to_ink(luma: &GrayImage, crop: (u32, u32, u32, u32)) -> (u32, u32, u32, u32) {
    let (w, h) = (luma.width(), luma.height());
    let (mut x0, mut y0, mut x1, mut y1) = crop;
    let ink_row = |y: u32| -> f32 {
        let (mut dark, mut total) = (0u32, 0u32);
        for x in 0..w {
            total += 1;
            if luma.get_pixel(x, y)[0] < 140 {
                dark += 1;
            }
        }
        if total == 0 { 0.0 } else { dark as f32 / total as f32 }
    };
    let ink_col = |x: u32| -> f32 {
        let mut dark = 0u32;
        let mut total = 0u32;
        for y in 0..h {
            total += 1;
            if luma.get_pixel(x, y)[0] < 140 {
                dark += 1;
            }
        }
        if total == 0 { 0.0 } else { dark as f32 / total as f32 }
    };
    // 探测规则：从框边向外逐行/列扫描，连续 3 行/列空白（<0.15% 暗像素）才算「真的到底」——
    // 服务端框与字迹间常留 1–2px 缝，见到单行长空白就停会把漏框行漏过去；
    // 空白缝 ≥3 行即停（正常行间距），曾见墨迹则裁到墨迹末行。模糊带（两阈值之间）跳过不计。
    let cap = (h / 8).max(8);
    // 向下（底边）
    let mut seen_ink = false;
    let mut last_ink = y1;
    let mut gap_run = 0u32;
    let mut y = y1;
    while y < h.min(y1 + cap) && gap_run < 3 {
        let f = ink_row(y);
        if f >= 0.004 {
            seen_ink = true;
            last_ink = y + 1;
            gap_run = 0;
        } else if f < 0.0015 {
            gap_run += 1;
        }
        y += 1;
    }
    if seen_ink {
        y1 = last_ink.min(h);
    }
    // 向上（顶边）
    let mut seen_ink = false;
    let mut first_ink = y0;
    let mut gap_run = 0u32;
    let mut y = y0;
    while y > 0 && y + cap > y0 && gap_run < 3 {
        let f = ink_row(y - 1);
        if f >= 0.004 {
            seen_ink = true;
            first_ink = y - 1;
            gap_run = 0;
        } else if f < 0.0015 {
            gap_run += 1;
        }
        y -= 1;
    }
    if seen_ink {
        y0 = first_ink;
    }
    // 向右（右边）
    let capx = (w / 8).max(8);
    let mut seen_ink = false;
    let mut last_ink = x1;
    let mut gap_run = 0u32;
    let mut x = x1;
    while x < w.min(x1 + capx) && gap_run < 3 {
        let f = ink_col(x);
        if f >= 0.004 {
            seen_ink = true;
            last_ink = x + 1;
            gap_run = 0;
        } else if f < 0.0015 {
            gap_run += 1;
        }
        x += 1;
    }
    if seen_ink {
        x1 = last_ink.min(w);
    }
    // 向左（左边）
    let mut seen_ink = false;
    let mut first_ink = x0;
    let mut gap_run = 0u32;
    let mut x = x0;
    while x > 0 && x + capx > x0 && gap_run < 3 {
        let f = ink_col(x - 1);
        if f >= 0.004 {
            seen_ink = true;
            first_ink = x - 1;
            gap_run = 0;
        } else if f < 0.0015 {
            gap_run += 1;
        }
        x -= 1;
    }
    if seen_ink {
        x0 = first_ink;
    }
    (x0, y0, x1, y1)
}

/// v0.11.29：扫描加工页的统一构建——note_scan_enhance（.scan.pdf）与 AI 校对输入共用，
/// 保证两者像素逐字节一致（同一 JSON 框、同一增强参数）。返回 JPEG 字节与是否裁了边。
/// v0.11.30：angle≠0 的页不再放弃裁边——Paddle 坐标空间就是转正后的空间，
/// 未预先转正的输入（单图流程、直接调本函数）在这里先按 angle 转正再裁；
/// 已预先转正的输入（多照片流程，note_apply_orientation 已回写 page-*.jpg/note.pdf）
/// 必须传 pre_oriented=true，否则会二次旋转。
/// json_text 为 None / 页索引取不到 / 无框时：不裁边、整页增强（cropped=false）。
pub struct ScanPage {
    pub jpeg: Vec<u8>,
    pub w: u32,
    pub h: u32,
    pub cropped: bool,
}

pub fn build_scan_page(
    img: &DynamicImage,
    json_text: Option<&str>,
    json_idx: usize,
    pre_oriented: bool,
) -> Result<ScanPage, String> {
    let page = json_text.and_then(|jt| paddle_page_boxes(jt, json_idx));
    let rotated;
    let img = match page {
        Some(ref p) if p.angle != 0 && !pre_oriented => {
            rotated = rotate_ccw(img, p.angle);
            &rotated
        }
        _ => img,
    };
    let crop = page
        .and_then(|p| {
            if p.boxes.is_empty() {
                return None;
            }
            union_crop_bbox(&p.boxes, p.width, p.height, img.width(), img.height(), 0.0)
        })
        // v0.11.32：墨迹触边自救——服务端框漏框尾行时，沿刀口把真实墨迹找回来
        .map(|corners| {
            let luma = img.to_luma8();
            extend_crop_to_ink(&luma, corners)
        })
        // union_crop_bbox 返回角点 (x0,y0,x1,y1)，crop_imm 要 (x,y,w,h)
        .map(|(x0, y0, x1, y1)| (x0, y0, x1 - x0, y1 - y0));
    let rgb = enhance_scan_page(img, crop);
    let (w, h) = (rgb.width(), rgb.height());
    let jpeg = encode_jpeg_rgb(&rgb, 90)?;
    Ok(ScanPage { jpeg, w, h, cropped: crop.is_some() })
}

/// 原稿转码（保彩色）——手写页真相源 page-*.jpg 的入库方式（JPG 质量 90，方向烘进像素）。
/// v0.11.3 精简管线（用户裁定）：本地只做 EXIF 转正 + 分辨率归一化进 OCR 推荐带
/// （短边 ≥736、长边 ≤2400），**不裁切、不去噪、不拉伸、不美白、不纠偏**——
/// 偏斜/倒置交给识别引擎的服务端预处理（PaddleOCR 的 useDocOrientationClassify /
/// useDocUnwarping）；纸面裁切/去阴影/背景增白 PaddleOCR 并不提供，也不再本地做。
pub fn transcode_jpeg(src: &Path, dst: &Path, quality: u8) -> Result<(u32, u32), String> {
    let img = open_with_orientation(src)?;
    let (w0, h0) = (img.width(), img.height());
    let scale = normalize_scale(w0, h0);
    let img = if (scale - 1.0).abs() > f32::EPSILON {
        img.resize_exact(
            ((w0 as f32 * scale).round() as u32).max(1),
            ((h0 as f32 * scale).round() as u32).max(1),
            image::imageops::FilterType::Lanczos3,
        )
    } else {
        img
    };
    let rgb = img.to_rgb8();
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
        .encode_image(&rgb)
        .map_err(|e| format!("JPEG 编码失败：{e}"))?;
    std::fs::write(dst, out).map_err(|e| format!("保存 JPEG 失败：{e}"))?;
    Ok((img.width(), img.height()))
}

/// 分辨率归一化 + 扫描增强：先 Lanczos 缩放进推荐带，再 去噪 → 对比度拉伸 → 纠偏。
/// 返回（增强后的灰度图，纠偏角）。供「合成 OCR 用 PDF」与单图增强共用。
pub fn enhance_normalized(src: &Path) -> Result<(GrayImage, f32), String> {
    // 方向转正必须在分辨率归一化与纠偏之前：整页横躺会让投影方差法测倾完全失效
    let img = open_with_orientation(src)?;
    let (w0, h0) = (img.width(), img.height());
    let scale = normalize_scale(w0, h0);
    let img = if (scale - 1.0).abs() > f32::EPSILON {
        img.resize_exact(
            ((w0 as f32 * scale).round() as u32).max(1),
            ((h0 as f32 * scale).round() as u32).max(1),
            image::imageops::FilterType::Lanczos3,
        )
    } else {
        img
    };
    let mut gray = to_gray(img);
    // v0.11.4 规整版面：纸拍成梯形时先透视拉正（失败自动回退），再走红带裁边兜底
    gray = perspectify(&gray);
    // v0.10.63：先裁纸面边缘（桌面/手指等暗边），再去噪——边缘暗区会拉低百分位拉伸的黑点参考
    gray = crop_to_paper(&gray);
    // v0.11.4 去颗粒第二遍：拍摄噪点/传感器灰尘点在第一遍去噪后仍可能残留细点
    gray = median3x3(&gray);
    gray = median3x3(&gray);
    percentile_stretch(&mut gray, 2.0, 2.0);
    // v0.10.62：纸面美白 + 墨迹加重——用户实测灰扑扑的纸面（纹理/阴影/泛黄）经 2% 拉伸后仍然发灰，
    // 而墨迹偏淡。先用粗粒背景估计做除法归一（阴影/灰斑被拉白、墨迹相对变深），再对暗部做 gamma 压深。
    whiten_background(&mut gray);
    // v0.11.4 淡字补强：按与局部纸面的相对偏离放大笔画——浅笔明显加深、深笔顶到黑
    boost_ink(&mut gray, 1.2);
    darken_ink(&mut gray, 1.30);
    let thr = otsu(&gray);
    let binary = binarize(&gray, thr);
    let angle = estimate_skew(&binary, 5.0);
    let final_angle = if angle.abs() >= 0.3 { angle } else { 0.0 };
    let out = if final_angle != 0.0 {
        rotate_bilinear(&gray, final_angle, 255)
    } else {
        gray
    };
    Ok((out, final_angle))
}

fn to_gray(img: image::DynamicImage) -> GrayImage {
    img.to_luma8()
}

/// 3×3 中值滤波去噪（椒盐噪声友好；边界取原值）
fn median3x3(img: &GrayImage) -> GrayImage {
    let (w, h) = (img.width() as i64, img.height() as i64);
    let src = img.as_raw();
    let mut out = img.clone();
    for y in 1..h - 1 {
        for x in 1..w - 1 {
            let mut v = [0u8; 9];
            let mut k = 0;
            for dy in -1..=1i64 {
                for dx in -1..=1i64 {
                    v[k] = src[((y + dy) as usize) * (w as usize) + ((x + dx) as usize)];
                    k += 1;
                }
            }
            v.sort_unstable();
            out.put_pixel(x as u32, y as u32, Luma([v[4]]));
        }
    }
    out
}

/// 百分位对比度拉伸：把 lo/hi 百分位映射到 0/255
fn percentile_stretch(img: &mut GrayImage, lo_pct: f32, hi_pct: f32) {
    let mut hist = [0u32; 256];
    for p in img.pixels() {
        hist[p.0[0] as usize] += 1;
    }
    let total = img.pixels().len() as f32;
    let mut lo = 0usize;
    let mut acc = 0u32;
    let lo_target = total * lo_pct / 100.0;
    while lo < 255 && (acc as f32) < lo_target {
        acc += hist[lo];
        lo += 1;
    }
    let mut hi = 255usize;
    acc = 0;
    let hi_target = total * hi_pct / 100.0;
    while hi > 0 && (acc as f32) < hi_target {
        acc += hist[hi];
        hi -= 1;
    }
    if hi <= lo {
        return;
    }
    let span = (hi - lo) as f32;
    for p in img.pixels_mut() {
        let v = p.0[0] as f32;
        let nv = ((v - lo as f32) * 255.0 / span).clamp(0.0, 255.0);
        p.0[0] = nv as u8;
    }
}

/// 裁掉照片边缘的暗区（桌面/手指/阴影）：返回 None 时保持原图。
fn crop_to_paper(gray: &GrayImage) -> GrayImage {
    match paper_band_bbox(gray) {
        Some((x, y, cw, ch)) => image::imageops::crop_imm(gray, x, y, cw, ch).to_image(),
        None => gray.clone(),
    }
}

/// 纸面检测统一入口（灰度清晰版 / 彩色增强 / 提取笔迹三路共用同一个框）。
/// 检测不可靠（纸面充满画面、亮区过小、剩余面积过小）时返回 None。
///
/// v0.11.2 重写（用户实测：旧版 0.72×max 一刀切 + 裁完内缩 6px，光照不均时
/// 把偏暗一侧的纸面连同字迹一起裁掉，手写识别整段丢失）：
/// 1) 纸芯：行/列均值 ≥0.72×max 的最长亮带（闭运算填 ≤3% 短暗缝）——只负责可靠定位；
/// 2) 自适应外扩：从纸芯逐列/行向外吞并，每侧阈值 = 带外均值 + 30%×(纸芯−带外)——
///    偏暗但仍是纸面的区域（光照渐变/阴影）被收回，暗桌面/手指仍被挡在外面；
/// 3) 墨迹护栏：边界外 6% 窗口内若某列/行含稀疏墨迹（暗像素占比 0.05%..60%，
///    整列纯暗是桌面不是字），边界直接推到最外墨迹处——字写到哪，纸面保到哪；
/// 4) 不再内缩 6px：保住写到纸边的字优先于裁掉纸面暗角。
fn paper_band_bbox(gray: &GrayImage) -> Option<(u32, u32, u32, u32)> {
    let (w, h) = (gray.width() as usize, gray.height() as usize);
    if w < 64 || h < 64 {
        return None;
    }
    let mut col_mean = vec![0f32; w];
    let mut row_mean = vec![0f32; h];
    for (i, p) in gray.pixels().enumerate() {
        col_mean[i % w] += p.0[0] as f32;
        row_mean[i / w] += p.0[0] as f32;
    }
    for v in col_mean.iter_mut() {
        *v /= h as f32;
    }
    for v in row_mean.iter_mut() {
        *v /= w as f32;
    }
    // 1) 纸芯：亮区阈值 0.72 × 该方向最大均值（纸面列均值 ~180-230，桌面边缘列 ~10-60）。
    //    形态学闭运算：先填掉短暗缝（手写粗行/图块会让该行均值短暂跌破阈值，
    //    缝宽 ≤ 3% 视为纸面内部），再取最长亮带——否则一条粗笔道会把纸面切成两截。
    let longest_run = |mean: &[f32]| -> (usize, usize) {
        let thr = mean.iter().cloned().fold(0f32, f32::max) * 0.72;
        let n = mean.len();
        let gap_max = (n * 3 / 100).max(4);
        let bright: Vec<bool> = mean.iter().map(|&m| m >= thr).collect();
        // 填短暗缝
        let mut filled = bright.clone();
        let mut i = 0usize;
        while i < n {
            if bright[i] {
                i += 1;
                continue;
            }
            let start = i;
            while i < n && !bright[i] {
                i += 1;
            }
            // 缝两端都是亮区且缝够短 → 填上
            if start > 0 && i < n && i - start <= gap_max {
                for f in filled.iter_mut().take(i).skip(start) {
                    *f = true;
                }
            }
        }
        // 最长亮带
        let mut best = (0usize, 0usize); // (start, len)
        let mut cur = (0usize, 0usize);
        for (i, &b) in filled.iter().enumerate() {
            if b {
                if cur.1 == 0 {
                    cur = (i, 1);
                } else {
                    cur.1 += 1;
                }
                if cur.1 > best.1 {
                    best = cur;
                }
            } else {
                cur = (0, 0);
            }
        }
        best
    };
    let (cx, cw) = longest_run(&col_mean);
    let (ry, rh) = longest_run(&row_mean);
    // 可靠性：亮带至少占该方向 30%（否则整张图明暗杂乱，不裁）
    if cw < w * 30 / 100 || rh < h * 30 / 100 {
        return None;
    }
    // 2) 自适应外扩：每侧阈值 = 该侧带外均值 + 30%×(纸芯均值−带外均值)。
    //    纸芯 215 / 桌面 35 → 阈值 89（偏暗纸面 140 收回，桌面 35 挡外）；
    //    带外不比纸芯暗（白桌面/亮背景）时亮度无法区分，不外扩。
    let expand = |mean: &[f32], start: usize, len: usize| -> (usize, usize) {
        let core_mean = mean[start..start + len].iter().sum::<f32>() / len as f32;
        let mut s = start;
        let mut e = start + len;
        if start > 0 {
            let side_mean = mean[..start].iter().sum::<f32>() / start as f32;
            if side_mean < core_mean {
                let thr = side_mean + (core_mean - side_mean) * 0.30;
                while s > 0 && mean[s - 1] >= thr {
                    s -= 1;
                }
            }
        }
        if e < mean.len() {
            let side_mean = mean[e..].iter().sum::<f32>() / (mean.len() - e) as f32;
            if side_mean < core_mean {
                let thr = side_mean + (core_mean - side_mean) * 0.30;
                while e < mean.len() && mean[e] >= thr {
                    e += 1;
                }
            }
        }
        (s, e - s)
    };
    let (ex, ew) = expand(&col_mean, cx, cw);
    let (ey, eh) = expand(&row_mean, ry, rh);
    // 3) 墨迹护栏：边界外窗口内找「稀疏墨迹」列/行（暗像素占比 0.05%..60%——
    //    整列纯暗 ≈100% 是桌面/手指，零星暗点才是写在暗处的字），边界推到最外墨迹处。
    // v0.11.14：窗口 4%→6%、下限 8→24px（用户实测第一页左侧被切 ~5%，4% 窗口够不着贴边字）。
    let core_luma = col_mean[ex..ex + ew].iter().sum::<f32>() / ew as f32;
    let ink_thr = (core_luma * 0.25).max(30.0) as u8;
    let raw = gray.as_raw();
    let ink_guard = |horizontal: bool, from: usize, outward: bool, window: usize| -> usize {
        // horizontal=true 扫列（x 方向），false 扫行（y 方向）；返回新的边界坐标
        let (outer, inner) = if horizontal { (w, h) } else { (h, w) };
        let mut farthest: Option<usize> = None;
        for k in 0..window {
            let idx = if outward {
                from + k
            } else {
                if from <= k {
                    break;
                }
                from - 1 - k
            };
            if idx >= outer {
                break;
            }
            let mut dark = 0usize;
            for j in 0..inner {
                let v = if horizontal {
                    raw[j * w + idx]
                } else {
                    raw[idx * w + j]
                };
                if v < ink_thr {
                    dark += 1;
                }
            }
            let frac = dark as f32 / inner as f32;
            if (0.0005..=0.60).contains(&frac) {
                farthest = Some(idx);
            }
        }
        match (farthest, outward) {
            (Some(f), true) => (f + 1).min(outer),
            (Some(f), false) => f,
            (None, _) => from,
        }
    };
    let wx = (w * 6 / 100).max(24);
    let wy = (h * 6 / 100).max(24);
    let x0 = ink_guard(true, ex, false, wx) as u32;
    let x1 = ink_guard(true, ex + ew, true, wx) as u32;
    let y0 = ink_guard(false, ey, false, wy) as u32;
    let y1 = ink_guard(false, ey + eh, true, wy) as u32;
    if x1 <= x0 || y1 <= y0 || (x1 - x0) * (y1 - y0) < (w as u32 * h as u32) / 4 {
        return None;
    }
    // 横竖都覆盖 ≥98% 视为「纸面充满画面」→ 不裁
    if (x1 - x0) as usize >= w * 98 / 100 && (y1 - y0) as usize >= h * 98 / 100 {
        return None;
    }
    Some((x0, y0, x1 - x0, y1 - y0))
}

// ---------- 透视矫正（规整版面，v0.11.4，纯经典算法无 AI） ----------
// 原理：透视投影保持直线性——纸的四条直边在照片里仍是直线。亮暗二值掩码取每行/列
// 的纸面边界点 → RANSAC 拟合四条纸缘直线 → 求交得四角 → 单应矩阵反采样拉正。
// 检测不可靠（纸充满画面/拟合不稳/角点畸形）时返回 None，调用方回退亮带裁剪。

/// 3×3 矩阵求逆（伴随矩阵法）；奇异时 None。
fn mat3_inv(m: &[[f32; 3]; 3]) -> Option<[[f32; 3]; 3]> {
    let a = m[0][0];
    let b = m[0][1];
    let c = m[0][2];
    let d = m[1][0];
    let e = m[1][1];
    let f = m[1][2];
    let g = m[2][0];
    let h = m[2][1];
    let i = m[2][2];
    let det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if det.abs() < 1e-12 {
        return None;
    }
    let inv = 1.0 / det;
    Some([
        [(e * i - f * h) * inv, (c * h - b * i) * inv, (b * f - c * e) * inv],
        [(f * g - d * i) * inv, (a * i - c * g) * inv, (c * d - a * f) * inv],
        [(d * h - e * g) * inv, (b * g - a * h) * inv, (a * e - b * d) * inv],
    ])
}

/// DLT 解 4 点对应的单应矩阵（src → dst），两边角点顺序均为 [左上, 右上, 右下, 左下]。
/// 4 对对应点恰定 8 个自由度，直接解线性方程组（高斯消元）。
fn homography4(src: [(f32, f32); 4], dst: [(f32, f32); 4]) -> Option<[[f32; 3]; 3]> {
    // 未知量 h00..h21（h22 归一为 1），每对点两行方程
    let mut a = [[0f32; 9]; 8];
    for k in 0..4 {
        let (x, y) = src[k];
        let (u, v) = dst[k];
        a[k * 2] = [x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y, u];
        a[k * 2 + 1] = [0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y, v];
    }
    // 高斯消元（8 行 9 列，求 h）
    for col in 0..8 {
        let mut piv = col;
        for r in col + 1..8 {
            if a[r][col].abs() > a[piv][col].abs() {
                piv = r;
            }
        }
        if a[piv][col].abs() < 1e-12 {
            return None;
        }
        a.swap(col, piv);
        let d = a[col][col];
        for c in col..9 {
            a[col][c] /= d;
        }
        for r in 0..8 {
            if r == col {
                continue;
            }
            let f = a[r][col];
            if f == 0.0 {
                continue;
            }
            for c in col..9 {
                a[r][c] -= f * a[col][c];
            }
        }
    }
    let h: Vec<f32> = (0..8).map(|r| a[r][8]).collect();
    Some([
        [h[0], h[1], h[2]],
        [h[3], h[4], h[5]],
        [h[6], h[7], 1.0],
    ])
}

/// RANSAC 拟合边界点共线模型：vertical=true 拟合 x = a·y + b（左/右缘），
/// false 拟合 y = a·x + b（上/下缘）。采样用确定性 LCG（测试可复现），
/// 内点距离 ≤2.5px，内点占比 <40% 或点太少视为拟合失败。
/// prefer_low：该缘的边界点只会被墨迹往纸面「内」推（左/上缘点偏大、右/下缘点偏小），
/// 真缘是点的保守侧包络。拟合前先按 v 值做保守侧分位过滤（左/上缘保最低 20%、
/// 右/下缘保最高 20%）——干净行（行间空白）给出的点取值精确一致，过滤后它们重新成为
/// 多数派，被贴边笔画系统性右推的点簇（数学稿首列文字贴左边距）不再左右拟合结果。
fn fit_edge_line(pts: &[(f32, f32)], vertical: bool, prefer_low: bool) -> Option<(f32, f32)> {
    const INLIER_DIST: f32 = 2.5;
    let n = pts.len();
    if n < 24 {
        return None;
    }
    let tv = |p: (f32, f32)| if vertical { (p.1, p.0) } else { (p.0, p.1) };
    let pts: Vec<(f32, f32)> = {
        let mut vs: Vec<f32> = pts.iter().map(|&p| tv(p).1).collect();
        vs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let thr_v = if prefer_low {
            vs[vs.len() * 20 / 100]
        } else {
            vs[vs.len() * 80 / 100]
        };
        pts.iter()
            .copied()
            .filter(|&p| {
                let v = tv(p).1;
                if prefer_low {
                    v <= thr_v
                } else {
                    v >= thr_v
                }
            })
            .collect()
    };
    let n = pts.len();
    if n < 12 {
        return None;
    }
    let mut best: Vec<usize> = Vec::new();
    let mut seed = 0x9E37_79B9u32;
    for _ in 0..220 {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let i = (seed as usize) % n;
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let j = (seed as usize) % n;
        if i == j {
            continue;
        }
        let (t1, v1) = tv(pts[i]);
        let (t2, v2) = tv(pts[j]);
        if (t1 - t2).abs() < 1e-3 {
            continue;
        }
        let a = (v1 - v2) / (t1 - t2);
        let b = v1 - a * t1;
        let mut inl = Vec::with_capacity(n);
        for (k, &p) in pts.iter().enumerate() {
            let (t, v) = tv(p);
            if (v - (a * t + b)).abs() <= INLIER_DIST {
                inl.push(k);
            }
        }
        if inl.len() > best.len() {
            best = inl;
        }
    }
    if best.len() < n * 2 / 5 {
        return None;
    }
    // 内点上 TLSQ 精修
    let (mut mt, mut mv) = (0f32, 0f32);
    for &k in &best {
        let (t, v) = tv(pts[k]);
        mt += t;
        mv += v;
    }
    mt /= best.len() as f32;
    mv /= best.len() as f32;
    let (mut stt, mut stv) = (0f32, 0f32);
    for &k in &best {
        let (t, v) = tv(pts[k]);
        stt += (t - mt) * (t - mt);
        stv += (t - mt) * (v - mv);
    }
    if stt < 1e-6 {
        return None;
    }
    let a = stv / stt;
    Some((a, mv - a * mt))
}

/// v0.11.14 墨迹安全网：把拟合边线沿外法线方向逐 1px 条带外扩复查。
/// vertical=true：线为 x = a·y + b，outward_low=true 向 x 减小方向扩（左缘），false 向右（右缘）；
/// vertical=false：线为 y = a·x + b，outward_low=true 向上扩（顶缘），false 向下（底缘）。
/// 条带内「很暗」（v<50）像素占比 ≥92% 视为桌面/密影，立即停止——拟合线正确时第一步就停；
/// 占比 <92%（纸面、淡影、字迹——再密的手写行暗占比也到不了 92%）则继续扩，直到贴到
/// 桌面缘或达上限。只外扩、不内缩：外扩最多多留纸边/背景，永远不可能把字切掉。
fn expand_edge_outward(gray: &GrayImage, line: (f32, f32), vertical: bool, outward_low: bool, max_margin: f32) -> (f32, f32) {
    let (w, h) = (gray.width() as usize, gray.height() as usize);
    let raw = gray.as_raw();
    let n = if vertical { h } else { w };
    let dir = if outward_low { -1.0f32 } else { 1.0 };
    let mut d = 0.0f32;
    while d < max_margin {
        let nd = d + 1.0;
        let (mut dark, mut total) = (0usize, 0usize);
        let mut t = 0usize;
        while t < n {
            let (px, py) = if vertical {
                (line.0 * t as f32 + line.1 + dir * nd, t as f32)
            } else {
                (t as f32, line.0 * t as f32 + line.1 + dir * nd)
            };
            let xi = px.round() as i64;
            let yi = py.round() as i64;
            if xi >= 0 && xi < w as i64 && yi >= 0 && yi < h as i64 {
                total += 1;
                if raw[yi as usize * w + xi as usize] < 50 {
                    dark += 1;
                }
            }
            t += 2;
        }
        if total == 0 || dark * 25 >= total * 23 {
            break;
        }
        d = nd;
    }
    (line.0, line.1 + dir * d)
}

/// 求两条边线的交点：left/right 用 x = a·y + b，top/bottom 用 y = a·x + b。
fn edge_intersect(lr: (f32, f32), tb: (f32, f32)) -> Option<(f32, f32)> {
    let (al, bl) = lr;
    let (at, bt) = tb;
    let den = 1.0 - al * at;
    if den.abs() < 1e-9 {
        return None;
    }
    let x = (al * bt + bl) / den;
    let y = at * x + bt;
    Some((x, y))
}

/// 点是否在四边形内（射线法，角点序 [tl,tr,br,bl]）。仅测试的梯形铺色用。
#[cfg(test)]
fn point_in_quad(p: (f32, f32), q: [(f32, f32); 4]) -> bool {
    let mut inside = false;
    let mut j = 3;
    for i in 0..4 {
        let (xi, yi) = q[i];
        let (xj, yj) = q[j];
        if (yi > p.1) != (yj > p.1)
            && p.0 < (xj - xi) * (p.1 - yi) / (yj - yi) + xi
        {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// 纸面四角检测。返回 [左上, 右上, 右下, 左下]；不可靠时 None。
fn paper_quad(gray: &GrayImage) -> Option<[(f32, f32); 4]> {
    let (w, h) = (gray.width() as usize, gray.height() as usize);
    if w < 64 || h < 64 {
        return None;
    }
    // Otsu 只保证类间方差最大：阈值落在两类之间的任意位置都一样好，best_t 会停在
    // 第一类边缘（实测 40/215 双峰时 thr=40，桌面被一起点亮、边界退化成整图）。
    // 取两类均值的中点作掩码阈值。
    let thr = {
        let t = otsu(gray);
        let (mut lo_n, mut lo_s, mut hi_n, mut hi_s) = (0u64, 0f64, 0u64, 0f64);
        for &v in gray.as_raw() {
            if v < t {
                lo_n += 1;
                lo_s += v as f64;
            } else {
                hi_n += 1;
                hi_s += v as f64;
            }
        }
        if lo_n == 0 || hi_n == 0 {
            return None;
        }
        ((lo_s / lo_n as f64 + hi_s / hi_n as f64) / 2.0) as u8
    };
    let raw = gray.as_raw();
    let bright_at = |x: usize, y: usize| raw[y * w + x] >= thr;
    // v0.11.13 边界抗墨迹（用户实测「每次裁切总是左边裁到文字」）：
    // ① 行/列「首亮像素」会被贴边笔画顶到字的右侧——数学稿首列文字紧贴左边距，
    //    从首亮出发向外跳 ≤G 的暗缝（笔画/字间隙），遇 >G 的暗带（桌面）即停，纸缘不被右推；
    // ② 贴边笔画与桌面连成一体暗带时该行无解，真缘只能来自干净行——而干净行的点取值
    //    精确一致，拟合前先做保守侧分位过滤（左/上缘保低分位、右/下缘保高分位），
    //    让有偏点形不成多数派（fit_edge_line 的 prefer_low 参数）。
    let gap_x = (w / 300).max(6);
    let gap_y = (h / 300).max(6);
    let edge_jump = |bright: &[bool], from_left: bool, g: usize| -> usize {
        let n = bright.len();
        let mut i = if from_left { 0usize } else { n - 1 };
        if from_left {
            while i < n && !bright[i] {
                i += 1;
            }
            if i >= n {
                return 0;
            }
        } else {
            while i > 0 && !bright[i] {
                i -= 1;
            }
        }
        loop {
            if from_left {
                if i == 0 {
                    break;
                }
                let mut j = i;
                while j > 0 && !bright[j - 1] {
                    j -= 1;
                }
                if i - j <= g {
                    i = j;
                } else {
                    break;
                }
            } else {
                if i + 1 >= n {
                    break;
                }
                let mut j = i;
                while j + 1 < n && !bright[j + 1] {
                    j += 1;
                }
                if j - i <= g {
                    i = j;
                } else {
                    break;
                }
            }
        }
        i
    };
    // 行边界点：纸面亮区占比 ≥40% 的行才取左右边界（防纸外孤立亮点）
    let mut left_pts: Vec<(f32, f32)> = Vec::with_capacity(h);
    let mut right_pts: Vec<(f32, f32)> = Vec::with_capacity(h);
    let y0 = h / 50;
    let y1 = h - h / 50;
    for y in y0..y1 {
        let mut row = vec![false; w];
        let mut cnt = 0usize;
        for x in 0..w {
            row[x] = bright_at(x, y);
            cnt += row[x] as usize;
        }
        if cnt < w * 2 / 5 {
            continue;
        }
        let first = edge_jump(&row, true, gap_x);
        let last = edge_jump(&row, false, gap_x);
        left_pts.push((first as f32, y as f32));
        right_pts.push((last as f32, y as f32));
    }
    // 列边界点（上/下缘）
    let mut top_pts: Vec<(f32, f32)> = Vec::with_capacity(w);
    let mut bot_pts: Vec<(f32, f32)> = Vec::with_capacity(w);
    let x0 = w / 50;
    let x1 = w - w / 50;
    for x in x0..x1 {
        let mut col = vec![false; h];
        let mut cnt = 0usize;
        for y in 0..h {
            col[y] = bright_at(x, y);
            cnt += col[y] as usize;
        }
        if cnt < h * 2 / 5 {
            continue;
        }
        let first = edge_jump(&col, true, gap_y);
        let last = edge_jump(&col, false, gap_y);
        top_pts.push((x as f32, first as f32));
        bot_pts.push((x as f32, last as f32));
    }
    if left_pts.len() < 24 || right_pts.len() < 24 || top_pts.len() < 24 || bot_pts.len() < 24 {
        return None;
    }
    let left = fit_edge_line(&left_pts, true, true)?;
    let right = fit_edge_line(&right_pts, true, false)?;
    let top = fit_edge_line(&top_pts, false, true)?;
    let bottom = fit_edge_line(&bot_pts, false, false)?;
    // 左右缘应在图像两侧（中线之左/之右），否则大概率拟合到了内容
    let (xl, _) = edge_intersect(left, top)?;
    let (xr, _) = edge_intersect(right, top)?;
    if !((xl < w as f32 * 0.5) && (xr > w as f32 * 0.5)) {
        return None;
    }
    let tl = edge_intersect(left, top)?;
    let tr = edge_intersect(right, top)?;
    let br = edge_intersect(right, bottom)?;
    let bl = edge_intersect(left, bottom)?;
    let quad = [tl, tr, br, bl];
    // 角点须有限且在图外扩 8% 以内
    for &(x, y) in &quad {
        if !x.is_finite()
            || !y.is_finite()
            || x < -(w as f32) * 0.08
            || x > w as f32 * 1.08
            || y < -(h as f32) * 0.08
            || y > h as f32 * 1.08
        {
            return None;
        }
    }
    // 面积：不小于图 25%（纸太小不可靠），不大于 105%；接近满幅（>98%）视为无需矫正
    let area = quad_area(quad);
    let img_area = w as f32 * h as f32;
    if !(0.25..=1.05).contains(&(area / img_area)) || area / img_area >= 0.98 {
        return None;
    }
    // 四边长度与凸性
    let edge_len = |a: (f32, f32), b: (f32, f32)| ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt();
    let min_edge = (w.min(h) as f32) * 0.3;
    for k in 0..4 {
        let a = quad[k];
        let b = quad[(k + 1) % 4];
        if edge_len(a, b) < min_edge {
            return None;
        }
    }
    let cross = |o: (f32, f32), a: (f32, f32), b: (f32, f32)| {
        (a.0 - o.0) * (b.1 - o.1) - (a.1 - o.1) * (b.0 - o.0)
    };
    let c0 = cross(quad[0], quad[1], quad[2]);
    let c1 = cross(quad[1], quad[2], quad[3]);
    let c2 = cross(quad[2], quad[3], quad[0]);
    let c3 = cross(quad[3], quad[0], quad[1]);
    if !((c0 > 0.0 && c1 > 0.0 && c2 > 0.0 && c3 > 0.0)
        || (c0 < 0.0 && c1 < 0.0 && c2 < 0.0 && c3 < 0.0))
    {
        return None;
    }
    // v0.11.14 墨迹安全网（用户实测：第一页左侧整列文字被切掉）：
    // 贴边笔画仍可能让拟合线系统性落在纸内，点过滤不是充分保险。四边各自向外复查——
    // 沿边线外法线逐 1px 条带扫描原图，条带内暗占比 <75%（纸面/字迹）就继续外扩，
    // 遇密暗带（桌面）或达上限即停。拟合线恰好正确时第一步就停在真缘；
    // 拟合线落在纸内时自动外扩到桌面缘——外扩只可能多留纸边/背景，不可能切字。
    let mx = (w as f32 * 0.035).max(16.0);
    let my = (h as f32 * 0.035).max(16.0);
    let left = expand_edge_outward(gray, left, true, true, mx);
    let right = expand_edge_outward(gray, right, true, false, mx);
    let top = expand_edge_outward(gray, top, false, true, my);
    let bottom = expand_edge_outward(gray, bottom, false, false, my);
    let tl = edge_intersect(left, top)?;
    let tr = edge_intersect(right, top)?;
    let br = edge_intersect(right, bottom)?;
    let bl = edge_intersect(left, bottom)?;
    Some([tl, tr, br, bl])
}

fn quad_area(q: [(f32, f32); 4]) -> f32 {
    let mut s = 0f32;
    let mut j = 3;
    for i in 0..4 {
        s += q[j].0 * q[i].1 - q[i].0 * q[j].1;
        j = i;
    }
    s.abs() * 0.5
}

/// 由四角计算透视拉正后的输出尺寸（四边长度取大者，长边超 2400 时按比例缩回）。
fn quad_out_size(q: [(f32, f32); 4]) -> (u32, u32, f32) {
    let dist = |a: (f32, f32), b: (f32, f32)| ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt();
    let w = dist(q[0], q[1]).max(dist(q[3], q[2]));
    let h = dist(q[0], q[3]).max(dist(q[1], q[2]));
    let scale = if w.max(h) > OCR_MAX_LONG as f32 {
        OCR_MAX_LONG as f32 / w.max(h)
    } else {
        1.0
    };
    (
        (w * scale).round().max(1.0) as u32,
        (h * scale).round().max(1.0) as u32,
        scale,
    )
}

/// 透视矫正：四角拉正为 (ow,oh) 矩形，白填充，双线性反采样。变换不可逆区域取白。
fn warp_perspective(gray: &GrayImage, quad: [(f32, f32); 4], ow: u32, oh: u32) -> GrayImage {
    let (w, h) = (gray.width(), gray.height());
    let dst: [(f32, f32); 4] = [(0.0, 0.0), (ow as f32 - 1.0, 0.0), (ow as f32 - 1.0, oh as f32 - 1.0), (0.0, oh as f32 - 1.0)];
    // 先求 src→dst 的单应，再求逆用于反采样
    let h_fwd = homography4(quad, dst).unwrap_or_else(|| {
        [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    });
    let h_inv = mat3_inv(&h_fwd).unwrap_or(h_fwd);
    let src = gray.as_raw();
    let mut out = GrayImage::from_pixel(ow, oh, Luma([255u8]));
    let sample = |x: f32, y: f32| -> f32 {
        if x < 0.0 || y < 0.0 || x > w as f32 - 1.001 || y > h as f32 - 1.001 {
            return 255.0; // 图外取白（旋转/矫正的常见填充语义）
        }
        let x0 = x as u32;
        let y0 = y as u32;
        let fx = x - x0 as f32;
        let fy = y - y0 as f32;
        let x1 = (x0 + 1).min(w - 1) as usize;
        let y1 = (y0 + 1).min(h - 1) as usize;
        let x0 = x0 as usize;
        let y0 = y0 as usize;
        let p00 = src[y0 * w as usize + x0] as f32;
        let p01 = src[y0 * w as usize + x1] as f32;
        let p10 = src[y1 * w as usize + x0] as f32;
        let p11 = src[y1 * w as usize + x1] as f32;
        let top = p00 + (p01 - p00) * fx;
        let bot = p10 + (p11 - p10) * fx;
        top + (bot - top) * fy
    };
    for oy in 0..oh {
        for ox in 0..ow {
            // dst(四角) → src：四角坐标已按 scale 缩到输出系，反采样点要除回 scale
            let dx = ox as f32;
            let dy = oy as f32;
            let den = h_inv[2][0] * dx + h_inv[2][1] * dy + h_inv[2][2];
            if den.abs() < 1e-9 {
                continue;
            }
            let sx = (h_inv[0][0] * dx + h_inv[0][1] * dy + h_inv[0][2]) / den;
            let sy = (h_inv[1][0] * dx + h_inv[1][1] * dy + h_inv[1][2]) / den;
            out.put_pixel(ox, oy, Luma([sample(sx, sy).clamp(0.0, 255.0) as u8]));
        }
    }
    out
}

/// 检测纸面四角并透视拉正；检测失败时原样返回，调用方再走红带裁剪兜底。
fn perspectify(gray: &GrayImage) -> GrayImage {
    if let Some(q) = paper_quad(gray) {
        let (ow, oh, _scale) = quad_out_size(q);
        if ow >= 64 && oh >= 64 {
            return warp_perspective(gray, q, ow, oh);
        }
    }
    gray.clone()
}

/// v0.11.4 淡字补强：以低频纸面色为参考，把「比纸面暗」的偏离按比例放大——
/// 深笔画顶到黑、浅笔画明显加深，纸面（偏离≈0）几乎不动。gain=1.2 即偏离放大 2.2×。
/// 比全局 gamma 压深（darken_ink）更对症「淡字」：它按相对偏离增强，亮处淡笔与暗处浓笔被拉平。
fn boost_ink(img: &mut GrayImage, gain: f32) {
    let bg = estimate_background(img);
    let raw_bg = bg.as_raw();
    for (i, p) in img.pixels_mut().enumerate() {
        let b = raw_bg[i] as f32;
        let d = b - p.0[0] as f32;
        let k = if d >= 0.0 { 1.0 + gain } else { 1.0 + gain * 0.5 };
        p.0[0] = (b - d * k).clamp(0.0, 255.0) as u8;
    }
}

/// 粗粒背景估计：长边压到 ~1/48 再放大回原尺寸（三角滤波下采样 + 双线性上采样），
/// 近似超大核均值模糊，但 O(n) 与核大小无关。
fn estimate_background(img: &GrayImage) -> GrayImage {
    let (w, h) = (img.width(), img.height());
    let div = 48u32;
    let sw = (w / div).max(1);
    let sh = (h / div).max(1);
    let small = image::imageops::resize(img, sw, sh, image::imageops::FilterType::Triangle);
    image::imageops::resize(&small, w, h, image::imageops::FilterType::Triangle)
}

/// 纸面美白：v' = min(255, v * 255 / bg)。纸面灰斑/阴影处 bg 偏低 → 背景被拉白；
/// 墨迹处 v 远小于 bg → 除法后保持深色（相对对比度反而增强）。
fn whiten_background(img: &mut GrayImage) {
    let bg = estimate_background(img);
    for (p, b) in img.pixels_mut().zip(bg.pixels()) {
        let v = p.0[0] as u32;
        let b = b.0[0] as u32;
        p.0[0] = ((v * 255) / b.max(32)).min(255) as u8;
    }
}

/// 3×3 高斯模糊（σ≈0.85，核 [1,2,1;2,4,2;1,2,1]/16；边界取原值），供 unsharp 用。
fn gauss3x3(img: &GrayImage) -> GrayImage {
    let (w, h) = (img.width() as i64, img.height() as i64);
    let src = img.as_raw();
    let mut out = img.clone();
    for y in 1..h - 1 {
        for x in 1..w - 1 {
            let mut acc = 0u32;
            for (dy, wy) in [(-1i64, 1u32), (0, 2), (1, 1)] {
                for (dx, wx) in [(-1i64, 1u32), (0, 2), (1, 1)] {
                    let v = src[((y + dy) as usize) * (w as usize) + ((x + dx) as usize)] as u32;
                    acc += v * wy * wx;
                }
            }
            out.put_pixel(x as u32, y as u32, Luma([(acc / 16) as u8]));
        }
    }
    out
}

/// 轻度 unsharp masking：v' = v + amount·(v − blur)，文字边缘变利落，色相不变（逐通道同式）。
fn unsharp(img: &mut GrayImage, amount: f32) {
    let blur = gauss3x3(img);
    for (p, b) in img.pixels_mut().zip(blur.pixels()) {
        let v = p.0[0] as f32;
        let nv = (v + amount * (v - b.0[0] as f32)).clamp(0.0, 255.0);
        p.0[0] = nv as u8;
    }
}

/// 墨迹压深：v' = 255·(v/255)^γ，γ>1 把中灰推向黑端，而贴近 255 的纸面几乎不动（幂曲线性质）。
fn darken_ink(img: &mut GrayImage, gamma: f32) {
    let lut: [u8; 256] = std::array::from_fn(|i| {
        ((i as f32 / 255.0).powf(gamma) * 255.0).round() as u8
    });
    for p in img.pixels_mut() {
        p.0[0] = lut[p.0[0] as usize];
    }
}

/// Otsu 阈值
fn otsu(img: &GrayImage) -> u8 {
    let mut hist = [0u32; 256];
    for p in img.pixels() {
        hist[p.0[0] as usize] += 1;
    }
    let total: u32 = hist.iter().sum();
    let mut sum_all = 0f64;
    for (i, &c) in hist.iter().enumerate() {
        sum_all += i as f64 * c as f64;
    }
    let mut sum_b = 0f64;
    let mut w_b = 0u32;
    let mut best_var = -1f64;
    let mut best_t = 128u8;
    for t in 0..256usize {
        w_b += hist[t];
        if w_b == 0 || w_b == total {
            continue;
        }
        sum_b += t as f64 * hist[t] as f64;
        let m_b = sum_b / w_b as f64;
        let m_f = (sum_all - sum_b) / (total - w_b) as f64;
        let between = w_b as f64 * (total - w_b) as f64 * (m_b - m_f).powi(2);
        if between > best_var {
            best_var = between;
            best_t = t as u8;
        }
    }
    best_t
}

fn binarize(img: &GrayImage, thr: u8) -> GrayImage {
    let mut out = img.clone();
    for p in out.pixels_mut() {
        p.0[0] = if p.0[0] < thr { 0 } else { 255 };
    }
    out
}

/// 双线性旋转（白底，画布尺寸不变；angle 为度，顺时针）
pub fn rotate_bilinear(img: &GrayImage, angle_deg: f32, fill: u8) -> GrayImage {
    let (w, h) = (img.width() as f32, img.height() as f32);
    let rad = angle_deg.to_radians();
    let (sin, cos) = rad.sin_cos();
    let (cx, cy) = (w / 2.0, h / 2.0);
    let src = img.as_raw();
    let mut out = ImageBuffer::from_pixel(img.width(), img.height(), Luma([fill]));
    for y in 0..img.height() {
        for x in 0..img.width() {
            let dx = x as f32 - cx;
            let dy = y as f32 - cy;
            // 逆映射：目标 → 源（旋转 -angle）
            let sx = cx + cos * dx + sin * dy;
            let sy = cy - sin * dx + cos * dy;
            if sx < 0.0 || sy < 0.0 || sx >= w - 1.0 || sy >= h - 1.0 {
                continue;
            }
            let x0 = sx as usize;
            let y0 = sy as usize;
            let fx = sx - x0 as f32;
            let fy = sy - y0 as f32;
            let w_us = img.width() as usize;
            let p00 = src[y0 * w_us + x0] as f32;
            let p10 = src[y0 * w_us + x0 + 1] as f32;
            let p01 = src[(y0 + 1) * w_us + x0] as f32;
            let p11 = src[(y0 + 1) * w_us + x0 + 1] as f32;
            let v = p00 * (1.0 - fx) * (1.0 - fy)
                + p10 * fx * (1.0 - fy)
                + p01 * (1.0 - fx) * fy
                + p11 * fx * fy;
            out.put_pixel(x, y, Luma([v as u8]));
        }
    }
    out
}

/// 投影方差法估计**纠偏角**：在 ±max_angle 度内使二值图行投影方差最大的旋转角，
/// 即把图像转正所需的旋转角（内容顺时针倾 +2° 时返回约 -2°，可直接传给 rotate_bilinear）
pub fn estimate_skew(binary: &GrayImage, max_angle: f32) -> f32 {
    // 降采样加速：宽 ≤ 640
    let scale = if binary.width() > 640 {
        640.0 / binary.width() as f32
    } else {
        1.0
    };
    let small = if scale < 1.0 {
        image::imageops::resize(
            binary,
            (binary.width() as f32 * scale) as u32,
            (binary.height() as f32 * scale) as u32,
            image::imageops::FilterType::Nearest,
        )
    } else {
        binary.clone()
    };

    fn projection_variance(img: &GrayImage, angle: f32) -> f64 {
        let r = rotate_bilinear(img, angle, 255);
        let mut sums = vec![0u32; r.height() as usize];
        for (y, row) in r.rows().enumerate() {
            for p in row {
                if p.0[0] < 128 {
                    sums[y] += 1;
                }
            }
        }
        let n = sums.len() as f64;
        let mean = sums.iter().map(|&v| v as f64).sum::<f64>() / n;
        sums.iter().map(|&v| (v as f64 - mean).powi(2)).sum::<f64>() / n
    }

    // 粗扫 0.5°，细扫 0.1°
    let mut best_a = 0f32;
    let mut best_v = -1f64;
    let steps = (max_angle * 2.0 / 0.5) as i32;
    for i in 0..=steps {
        let a = -max_angle + i as f32 * 0.5;
        let v = projection_variance(&small, a);
        if v > best_v {
            best_v = v;
            best_a = a;
        }
    }
    let mut best_a2 = best_a;
    let mut best_v2 = best_v;
    let start = (best_a - 0.5).max(-max_angle);
    let steps2 = (1.0 / 0.1) as i32;
    for i in 0..=steps2 {
        let a = start + i as f32 * 0.1;
        let v = projection_variance(&small, a);
        if v > best_v2 {
            best_v2 = v;
            best_a2 = a;
        }
    }
    best_a2
}

/// v0.11.0 彩色扫描增强：保留色彩的去噪 / 去阴影 / 纠偏（用户决策：不要黑白，尽量保留色彩）。
/// 与灰度版同管线，但作用在 R/G/B 三个通道上（逐通道复用同一批纯函数），
/// 不做二值化、不做墨迹压深——颜色的深浅本身就是信息。
/// 产出 `<stem>.enhanced.png`。
/// RGB 图编码为 JPEG 字节（note.pdf 重组用）
pub fn encode_jpeg_rgb(rgb: &image::RgbImage, quality: u8) -> Result<Vec<u8>, String> {
    let mut buf = std::io::Cursor::new(Vec::new());
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality);
    enc.encode_image(&image::DynamicImage::ImageRgb8(rgb.clone()))
        .map_err(|e| format!("编码 JPEG 失败：{e}"))?;
    Ok(buf.into_inner())
}

/// v0.11.11：彩色增强管线本体（enhance_color_file 的纯计算部分，不落盘），
/// 供「扫描增强」落盘与 OCR 后的裁切管线（重组 note.pdf / 单图原位增强）共用。
/// 返回增强后 RGB 图与纠偏角（角度 <0.3° 视为 0）。
pub fn enhance_color_image(src: &Path) -> Result<(image::RgbImage, f32), String> {
    // 1) EXIF 方向转正 + 分辨率归一化（与灰度版同规则）
    let img = open_with_orientation(src)?;
    let (w0, h0) = (img.width(), img.height());
    let scale = normalize_scale(w0, h0);
    let img = if (scale - 1.0).abs() > f32::EPSILON {
        img.resize_exact(
            ((w0 as f32 * scale).round() as u32).max(1),
            ((h0 as f32 * scale).round() as u32).max(1),
            image::imageops::FilterType::Lanczos3,
        )
    } else {
        img
    };
    let mut rgb = img.to_rgb8();
    // v0.11.4 规整版面：纸面四角透视拉正（失败自动回退原图），与灰度版同一检测
    {
        let probe0 = image::imageops::grayscale(&rgb);
        if let Some(q) = paper_quad(&probe0) {
            let (ow, oh, _scale) = quad_out_size(q);
            if ow >= 64 && oh >= 64 {
                let chans0: Vec<GrayImage> = (0..3)
                    .map(|c| {
                        let mut g = GrayImage::new(rgb.width(), rgb.height());
                        for (i, p) in rgb.pixels().enumerate() {
                            g.as_mut()[i] = p.0[c];
                        }
                        g
                    })
                    .collect();
                let warped: Vec<GrayImage> = chans0.iter().map(|c| warp_perspective(c, q, ow, oh)).collect();
                let mut wrgb = image::RgbImage::new(ow, oh);
                for (i, p) in wrgb.pixels_mut().enumerate() {
                    p.0 = [warped[0].as_raw()[i], warped[1].as_raw()[i], warped[2].as_raw()[i]];
                }
                rgb = wrgb;
            }
        }
    }
    // 2) 纸面裁剪：亮度探针找纸面 bbox（与灰度版同一亮带算法），同一框裁彩色图
    let luma_probe = image::imageops::grayscale(&rgb);
    let (x0, y0, cw2, ch2) = paper_bbox(&luma_probe);
    let rgb = image::imageops::crop_imm(&rgb, x0, y0, cw2, ch2).to_image();
    let (w, h) = rgb.dimensions();

    // 3) 逐通道：中值去噪 → 背景除法去阴影 → 轻度锐化。
    // 注意：不做灰度版的百分位拉伸（那是 OCR 前置的黑点/白点拉满，逐通道做会把纸面洗白、色相漂移）；
    // 除法归一化逐通道作用近似 illumination normalization，三通道同比例缩放 → 色相保持。
    let mut chans: Vec<GrayImage> = (0..3)
        .map(|c| {
            let mut g = GrayImage::new(w, h);
            for (i, p) in rgb.pixels().enumerate() {
                g.as_mut()[i] = p.0[c];
            }
            g
        })
        .collect();
    for c in chans.iter_mut() {
        *c = median3x3(c);
        whiten_background(c);
        // v0.11.4 淡字补强（保色版用小增益：逐通道同比例放大偏离，色相基本不动）
        boost_ink(c, 0.8);
        unsharp(c, 0.6);
    }
    // 4) 合成 RGB
    let mut out_rgb = image::RgbImage::new(w, h);
    for (i, p) in out_rgb.pixels_mut().enumerate() {
        p.0 = [chans[0].as_raw()[i], chans[1].as_raw()[i], chans[2].as_raw()[i]];
    }

    // 5) 纠偏：亮度副本 → Otsu → 投影方差测倾（角度估计与灰度版同口径）
    let probe = image::imageops::grayscale(&out_rgb);
    let thr = otsu(&probe);
    let binary = binarize(&probe, thr);
    let angle = estimate_skew(&binary, 5.0);
    let final_angle = if angle.abs() >= 0.3 { angle } else { 0.0 };

    // 6) 旋转：几何操作逐通道等价，白填充
    let out_rgb = if final_angle != 0.0 {
        let rotated: Vec<GrayImage> = chans
            .iter()
            .map(|c| rotate_bilinear(c, final_angle, 255))
            .collect();
        let mut rimg = image::RgbImage::new(w, h);
        for (i, p) in rimg.pixels_mut().enumerate() {
            p.0 = [
                rotated[0].as_raw()[i],
                rotated[1].as_raw()[i],
                rotated[2].as_raw()[i],
            ];
        }
        rimg
    } else {
        out_rgb
    };
    Ok((out_rgb, final_angle))
}

pub fn enhance_color_file(src: &Path, dst: &Path) -> Result<EnhanceOutcome, String> {
    let (out_rgb, final_angle) = enhance_color_image(src)?;
    out_rgb.save(dst).map_err(|e| format!("保存增强图像失败：{e}"))?;
    Ok(EnhanceOutcome {
        width: out_rgb.width(),
        height: out_rgb.height(),
        angle: final_angle,
    })
}

/// 与灰度版同一检测（v0.11.2 起共用 `paper_band_bbox`：纸芯亮带 + 自适应外扩 + 墨迹护栏），
/// 供彩色图复用同一裁剪框。检测不可靠（纸面充满画面或亮区过小）时返回整图。
fn paper_bbox(gray: &GrayImage) -> (u32, u32, u32, u32) {
    paper_band_bbox(gray).unwrap_or((0, 0, gray.width(), gray.height()))
}

/// 扫描增强主流程（灰度版）：去噪 → 对比度拉伸 → 纸面美白 → 纠偏 → 保存 PNG
pub fn enhance_file(src: &Path, dst: &Path) -> Result<EnhanceOutcome, String> {
    let (out, final_angle) = enhance_normalized(src)?;
    out.save(dst).map_err(|e| format!("保存增强图像失败：{e}"))?;
    Ok(EnhanceOutcome {
        width: out.width(),
        height: out.height(),
        angle: final_angle,
    })
}

/// v0.11.1 笔迹提取（用户决策：纸的底色和阴影都去掉，只留笔写的颜色）。
/// 原理：逐通道估计局部纸面色（低频背景，阴影被它建模）→ 每个像素算与纸色的
/// 偏离度 strength = max_c |1 − p_c/bg_c|（纸面≈0，墨迹显著 >0）→ 对 strength 图
/// Otsu 自适应定阈值 → 软阈值生成 alpha：墨迹保留原色不透明，纸面/阴影全透明。
/// 输出 RGBA PNG（透明底），黑笔/蓝笔/红章等颜色原样保留。
pub fn ink_extract_file(src: &Path, dst: &Path) -> Result<EnhanceOutcome, String> {
    // 1) EXIF 转正 + 分辨率归一化 + 纸面裁剪（纸面外背景直接裁掉）
    let img = open_with_orientation(src)?;
    let (w0, h0) = (img.width(), img.height());
    let scale = normalize_scale(w0, h0);
    let img = if (scale - 1.0).abs() > f32::EPSILON {
        img.resize_exact(
            ((w0 as f32 * scale).round() as u32).max(1),
            ((h0 as f32 * scale).round() as u32).max(1),
            image::imageops::FilterType::Lanczos3,
        )
    } else {
        img
    };
    let mut rgb = img.to_rgb8();
    // v0.11.4 规整版面：纸面四角透视拉正（失败自动回退），与灰度/彩色版同一检测
    {
        let probe0 = image::imageops::grayscale(&rgb);
        if let Some(q) = paper_quad(&probe0) {
            let (ow, oh, _scale) = quad_out_size(q);
            if ow >= 64 && oh >= 64 {
                let chans0: Vec<GrayImage> = (0..3)
                    .map(|c| {
                        let mut g = GrayImage::new(rgb.width(), rgb.height());
                        for (i, p) in rgb.pixels().enumerate() {
                            g.as_mut()[i] = p.0[c];
                        }
                        g
                    })
                    .collect();
                let warped: Vec<GrayImage> = chans0.iter().map(|c| warp_perspective(c, q, ow, oh)).collect();
                let mut wrgb = image::RgbImage::new(ow, oh);
                for (i, p) in wrgb.pixels_mut().enumerate() {
                    p.0 = [warped[0].as_raw()[i], warped[1].as_raw()[i], warped[2].as_raw()[i]];
                }
                rgb = wrgb;
            }
        }
    }
    let luma_probe = image::imageops::grayscale(&rgb);
    let (x0, y0, cw, ch) = paper_bbox(&luma_probe);
    let rgb = image::imageops::crop_imm(&rgb, x0, y0, cw, ch).to_image();
    let (w, h) = rgb.dimensions();

    // 2) 逐通道去噪 + 低频纸面色估计
    let chans: Vec<GrayImage> = (0..3)
        .map(|c| {
            let mut g = GrayImage::new(w, h);
            for (i, p) in rgb.pixels().enumerate() {
                g.as_mut()[i] = p.0[c];
            }
            median3x3(&g)
        })
        .collect();
    let bgs: Vec<GrayImage> = chans.iter().map(|c| estimate_background(c)).collect();

    // 3) 偏离度图：纸面（含阴影）≈0，墨迹 >0
    let mut strength = GrayImage::new(w, h);
    for y in 0..h as usize {
        for x in 0..w as usize {
            let mut s = 0f32;
            for c in 0..3 {
                let p = chans[c].as_raw()[y * w as usize + x] as f32;
                let b = (bgs[c].as_raw()[y * w as usize + x] as f32).max(16.0);
                s = s.max((1.0 - p / b).abs());
            }
            strength.as_mut()[y * w as usize + x] = (s.clamp(0.0, 1.0) * 255.0) as u8;
        }
    }

    // 4) Otsu 自适应阈值 + 软阈值 alpha（边缘抗锯齿）
    let t = otsu(&strength) as f32;
    let lo = t * 0.75;
    let hi = t * 1.05;
    let mut rgba = image::RgbaImage::new(w, h);
    for (i, p) in rgba.pixels_mut().enumerate() {
        let s = strength.as_raw()[i] as f32;
        let a = if s <= lo {
            0.0
        } else if s >= hi {
            1.0
        } else {
            (s - lo) / (hi - lo)
        };
        p.0 = [rgb.as_raw()[i * 3], rgb.as_raw()[i * 3 + 1], rgb.as_raw()[i * 3 + 2], (a * 255.0) as u8];
    }

    // 5) 纠偏：strength 二值图测倾，RGBA 四通道同角旋转（透明填充）
    let binary = binarize(&strength, t as u8);
    let angle = estimate_skew(&binary, 5.0);
    let final_angle = if angle.abs() >= 0.3 { angle } else { 0.0 };
    let out = if final_angle != 0.0 {
        let rotated: Vec<GrayImage> = (0..4)
            .map(|c| {
                let g = GrayImage::from_fn(w, h, |x, y| Luma([rgba.get_pixel(x, y).0[c]]));
                rotate_bilinear(&g, final_angle, if c == 3 { 0 } else { 255 })
            })
            .collect();
        let mut rimg = image::RgbaImage::new(w, h);
        for (i, p) in rimg.pixels_mut().enumerate() {
            p.0 = [
                rotated[0].as_raw()[i],
                rotated[1].as_raw()[i],
                rotated[2].as_raw()[i],
                rotated[3].as_raw()[i],
            ];
        }
        image::DynamicImage::ImageRgba8(rimg)
    } else {
        image::DynamicImage::ImageRgba8(rgba)
    };
    out.save(dst).map_err(|e| format!("保存笔迹图像失败：{e}"))?;
    Ok(EnhanceOutcome {
        width: out.width(),
        height: out.height(),
        angle: final_angle,
    })
}


// ---------- 项目封面 ----------

pub const COVER_REL: &str = ".cover.jpg";
/// v0.11.64 之前的可见封面名：只读兼容，读取时迁移为 .cover.jpg（此后不再出现在文件列表）。
pub const LEGACY_COVER_REL: &str = "cover.jpg";

/// 解析项目封面路径：优先 .cover.jpg；只剩旧版 cover.jpg 时改名迁移；都没有返回 None。
pub fn cover_resolve(root: &str) -> Result<Option<std::path::PathBuf>, String> {
    let current = crate::proj_abs(root, COVER_REL)?;
    if current.is_file() {
        return Ok(Some(current));
    }
    let legacy = crate::proj_abs(root, LEGACY_COVER_REL)?;
    if !legacy.is_file() {
        return Ok(None);
    }
    std::fs::rename(&legacy, &current).map_err(|e| format!("迁移旧封面失败：{e}"))?;
    Ok(Some(current))
}

fn cover_image(bytes: &[u8]) -> Result<DynamicImage, String> {
    let img = image::load_from_memory(bytes).map_err(|e| format!("封面图片无法解码：{e}"))?;
    let (w, h) = (img.width().max(1), img.height().max(1));
    let target_ratio = 3.0_f32;
    let ratio = w as f32 / h as f32;
    let (cw, ch) = if ratio > target_ratio {
        ((h as f32 * target_ratio) as u32, h)
    } else {
        (w, (w as f32 / target_ratio) as u32)
    };
    let x = (w - cw) / 2;
    let y = (h - ch) / 2;
    Ok(img.crop_imm(x, y, cw.max(1), ch.max(1)).resize(1800, 600, FilterType::Lanczos3))
}

fn encode_cover(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let rgb = img.to_rgb8();
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(Cursor::new(&mut out), 90);
    encoder.encode_image(&rgb).map_err(|e| format!("封面编码失败：{e}"))?;
    Ok(out)
}

/// 把任意可解码图片转为项目根 .cover.jpg（3:1 居中裁切，1800×600）。
pub fn cover_set_bytes(root: &str, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > 40 * 1024 * 1024 {
        return Err("封面图片超过 40 MB，已拒绝。".into());
    }
    let img = cover_image(bytes)?;
    let encoded = encode_cover(&img)?;
    let path = crate::proj_abs(root, COVER_REL)?;
    std::fs::write(path, encoded).map_err(|e| format!("写入封面失败：{e}"))?;
    if let Ok(legacy) = crate::proj_abs(root, LEGACY_COVER_REL) {
        let _ = std::fs::remove_file(legacy);
    }
    Ok(COVER_REL.into())
}

pub fn cover_set_data_url(root: &str, data_url: &str) -> Result<String, String> {
    let payload = data_url.split_once(',').map(|(_, data)| data).unwrap_or(data_url);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|e| format!("封面 base64 无效：{e}"))?;
    cover_set_bytes(root, &bytes)
}

pub fn cover_clear(root: &str) -> Result<(), String> {
    for rel in [COVER_REL, LEGACY_COVER_REL] {
        let path = crate::proj_abs(root, rel)?;
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("删除封面失败：{e}")),
        }
    }
    Ok(())
}

fn image_api_endpoint(base: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    if base.ends_with("/images/generations") {
        base.to_string()
    } else {
        format!("{base}/images/generations")
    }
}

/// 用 OpenAI 兼容的 /images/generations 接口生成项目封面。
pub fn cover_generate_ai(root: &str, base_url: &str, api_key: &str, model: &str, prompt: &str) -> Result<String, String> {
    if base_url.trim().is_empty() || api_key.trim().is_empty() {
        return Err("图像生成服务未配置：请在设置 → AI 服务填写图像生成 Base URL 与 API Key。".into());
    }
    if prompt.trim().len() > 4000 {
        return Err("封面提示词过长。".into());
    }
    let endpoint = image_api_endpoint(base_url);
    let model = if model.trim().is_empty() { "gpt-image-1" } else { model.trim() };
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| format!("创建图像生成客户端失败：{e}"))?;
    let resp = client
        .post(&endpoint)
        .bearer_auth(api_key.trim())
        .json(&serde_json::json!({
            "model": model,
            "prompt": prompt,
            "n": 1,
            "size": "1536x1024"
        }))
        .send()
        .map_err(|e| format!("图像生成请求失败：{e}"))?;
    let status = resp.status();
    let value: serde_json::Value = resp.json().map_err(|e| format!("图像生成响应无效：{e}"))?;
    if !status.is_success() {
        let msg = value["error"]["message"].as_str()
            .or_else(|| value["message"].as_str())
            .unwrap_or("未知错误");
        return Err(format!("图像生成失败 HTTP {status}：{msg}"));
    }
    let item = value["data"].get(0).ok_or("图像生成响应缺少 data[0]")?;
    let bytes = if let Some(b64) = item["b64_json"].as_str() {
        base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("图像生成 base64 无效：{e}"))?
    } else if let Some(url) = item["url"].as_str() {
        let download = client.get(url).send().map_err(|e| format!("下载生成图片失败：{e}"))?;
        if !download.status().is_success() {
            return Err(format!("下载生成图片 HTTP {}", download.status()));
        }
        download.bytes().map_err(|e| format!("读取生成图片失败：{e}"))?.to_vec()
    } else {
        return Err("图像生成响应既没有 b64_json 也没有 url。".into());
    };
    cover_set_bytes(root, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 合成"文字页"：若干水平黑条，已知倾斜角旋转后估计值应接近该角
    fn synthetic_text_image(w: u32, h: u32) -> GrayImage {
        let mut img = ImageBuffer::from_pixel(w, h, Luma([255u8]));
        for row in 0..12 {
            let y = 40 + row * 60;
            for x in 30..(w - 30) {
                for dy in 0..6 {
                    img.put_pixel(x, y + dy, Luma([0u8]));
                }
            }
        }
        img
    }

    #[test]
    fn skew_estimation_recovers_known_angle() {
        let orig = synthetic_text_image(800, 800);
        // 内容顺时针倾 2° → 纠偏角应约为 -2°（把图转正所需的旋转角）
        let rotated = rotate_bilinear(&orig, 2.0, 255);
        let binary = binarize(&rotated, 128);
        let est = estimate_skew(&binary, 5.0);
        assert!(
            (est + 2.0).abs() <= 0.4,
            "纠偏角 {est} 与预期 -2.0° 偏差过大"
        );
        // 用估计角旋转后应接近正页
        let deskewed = rotate_bilinear(&rotated, est, 255);
        let re = estimate_skew(&binarize(&deskewed, 128), 3.0);
        assert!(re.abs() <= 0.4, "纠偏后仍残余倾斜：{re}");
    }

    /// v0.11.25：dHash 判重——同图加微噪声应 ≤8，不同内容应 ≥20
    #[test]
    fn dhash_separates_duplicates_from_distinct_pages() {
        let mut a = ImageBuffer::from_pixel(120, 160, Luma([245u8]));
        for row in 0..20 {
            for x in 20..(100 + row * 2).min(112) {
                a.put_pixel(x, 30 + row * 6, Luma([20u8]));
            }
        }
        // b = a + 微噪声（模拟同一张纸连拍的手抖/曝光差）
        let mut b = a.clone();
        let mut k = 7u32;
        for p in b.pixels_mut() {
            k = k.wrapping_mul(1103515245).wrapping_add(12345);
            let d = ((k >> 16) % 7) as i32 - 3;
            p[0] = (p[0] as i32 + d).clamp(0, 255) as u8;
        }
        // c = 完全不同的排布（模拟另一页）
        let mut c = ImageBuffer::from_pixel(120, 160, Luma([245u8]));
        for col in 0..12 {
            for y in 20..(140 - col * 4) {
                c.put_pixel(30 + col * 6, y, Luma([20u8]));
            }
        }
        let pid = std::process::id();
        let pa = std::env::temp_dir().join(format!("fn-dhash-a-{pid}.jpg"));
        let pb = std::env::temp_dir().join(format!("fn-dhash-b-{pid}.jpg"));
        let pc = std::env::temp_dir().join(format!("fn-dhash-c-{pid}.jpg"));
        std::fs::write(&pa, encode_jpeg(&a, 90).unwrap()).unwrap();
        std::fs::write(&pb, encode_jpeg(&b, 90).unwrap()).unwrap();
        std::fs::write(&pc, encode_jpeg(&c, 90).unwrap()).unwrap();
        let (ha, hb, hc) = (dhash(&pa).unwrap(), dhash(&pb).unwrap(), dhash(&pc).unwrap());
        let _ = (std::fs::remove_file(&pa), std::fs::remove_file(&pb), std::fs::remove_file(&pc));
        let dab = (ha ^ hb).count_ones();
        let dac = (ha ^ hc).count_ones();
        assert!(dab <= 8, "同图+噪声 dHash 距离 {dab} 应 ≤8");
        assert!(dac >= 20, "不同页 dHash 距离 {dac} 应 ≥20");
    }

    #[test]
    fn paddle_page_boxes_parses_single_and_jsonl_multi_page() {
        // 单页形态（per-image 路径落盘格式）
        let single = concat!(
            r#"{"result":{"layoutParsingResults":[{"prunedResult":{"#,
            r#""width":1500,"height":2000,"#,
            r#""doc_preprocessor_res":{"angle":0},"#,
            r#""parsing_res_list":["#,
            r#"{"block_label":"text","block_bbox":[242,100,1300,180]},"#,
            r#"{"block_label":"text","block_bbox":[200,300,1200,420]}"#,
            r#"]}}]}}"#
        );
        let p0 = paddle_page_boxes(single, 0).expect("单页 JSON 应解析");
        assert_eq!((p0.width, p0.height), (1500, 2000));
        assert_eq!(p0.angle, 0);
        assert_eq!(p0.boxes.len(), 2);
        assert_eq!(p0.boxes[0], [242.0, 100.0, 1300.0, 180.0]);
        assert!(paddle_page_boxes(single, 1).is_none(), "只有一页，索引 1 应 None");
        // JSONL 多页形态（doc 任务落盘格式：一行内多页 / 多行）
        let jsonl = concat!(
            r#"{"result":{"layoutParsingResults":[{"prunedResult":{"width":1500,"height":2000,"doc_preprocessor_res":{"angle":0},"parsing_res_list":[{"block_bbox":[10,10,100,50]}]}}]}}"#,
            "\n",
            r#"{"result":{"layoutParsingResults":[{"prunedResult":{"width":1500,"height":2000,"doc_preprocessor_res":{"angle":90},"parsing_res_list":[{"block_bbox":[20,20,200,80]}]}},{"prunedResult":{"width":1500,"height":2000,"doc_preprocessor_res":{"angle":0},"parsing_res_list":[]}}]}}"#,
            "\n"
        );
        let q1 = paddle_page_boxes(jsonl, 1).expect("第二页（行内第二元素）");
        assert_eq!(q1.angle, 90, "应取到第二页的 angle");
        assert_eq!(q1.boxes[0], [20.0, 20.0, 200.0, 80.0]);
        let q2 = paddle_page_boxes(jsonl, 2).expect("第三页（第二行第一元素）");
        assert!(q2.boxes.is_empty(), "parsing_res_list 空 → 走 layout_det 兜底，仍无则空");
    }

    #[test]
    fn union_crop_bbox_scales_expands_and_clamps() {
        // JSON 空间 1500×2000（2000px 档），原图 1800×2400（2400px 档）：比例 1.2
        let boxes = [[242.0, 100.0, 1300.0, 180.0], [200.0, 300.0, 1200.0, 420.0]];
        let (x0, y0, x1, y1) = union_crop_bbox(&boxes, 1500, 2000, 1800, 2400, 10.0).unwrap();
        // x0=(200-10)*1.2=228, y0=(100-10)*1.2=108, x1=(1300+10)*1.2=1572, y1=(420+10)*1.2=516
        assert_eq!((x0, y0, x1, y1), (228, 108, 1572, 516));
        // 越界钳制：框贴边 + 扩边出界 → 钳到图内
        let edge = [[0.0, 0.0, 1500.0, 2000.0]];
        let c = union_crop_bbox(&edge, 1500, 2000, 1800, 2400, 10.0).unwrap();
        assert_eq!(c, (0, 0, 1800, 2400));
        // 空框 / 零面积框 → None（回退整页）
        assert!(union_crop_bbox(&[], 1500, 2000, 1800, 2400, 10.0).is_none());
        assert!(union_crop_bbox(&[[10.0, 10.0, 10.0, 50.0]], 1500, 2000, 1800, 2400, 10.0).is_none());
    }

    #[test]
    fn enhance_scan_page_crops_and_keeps_dimensions() {
        let img = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(400, 600, image::Rgb([200u8, 180, 150])));
        let out = enhance_scan_page(&img, Some((50, 60, 200, 300)));
        assert_eq!((out.width(), out.height()), (200, 300), "裁切后尺寸应等于框尺寸");
        let full = enhance_scan_page(&img, None);
        assert_eq!((full.width(), full.height()), (400, 600));
    }

    #[test]
    fn enhance_scan_page_whitens_bg_and_preserves_ink_hue() {
        // v0.11.28：灰纸面（190,180,160）+ 稀疏深红笔迹（100,30,25）——背景应变白、
        // 字迹与背景保持对比、红相比例保持。笔画要稀疏（真实笔记墨点占比 ~5%），
        // 粗块会把背景估计染暗导致字迹被一起拉白（算法固有特性，测试用真实占比）。
        let mut img = ImageBuffer::from_pixel(600, 600, image::Rgb([190u8, 180, 160]));
        for y in 296..304 {
            for x in 60..540 {
                img.put_pixel(x, y, image::Rgb([100u8, 30, 25]));
            }
        }
        let out = enhance_scan_page(&DynamicImage::ImageRgb8(img), None);
        let bg = out.get_pixel(20, 20);
        assert!(bg[0] >= 245 && bg[1] >= 245 && bg[2] >= 240, "背景应收白：{bg:?}");
        let ink = out.get_pixel(300, 300);
        assert!(ink[0] < 200 && ink[0] as i32 + 40 < bg[0] as i32, "字迹应保持与背景的对比：{ink:?} vs {bg:?}");
        assert!(ink[0] > ink[1], "字色比例（红相）应保持：{ink:?}");
    }

    #[test]
    fn build_scan_page_crops_by_json_and_whitens() {
        // 纸面 + 稀疏深色笔画，JSON 空间 1500×2000、单页单框 → 应按比例裁边且背景收白
        let mut img = ImageBuffer::from_pixel(450, 600, image::Rgb([200u8, 190, 170]));
        for y in 290..300 {
            for x in 60..380 {
                img.put_pixel(x, y, image::Rgb([90u8, 40, 30]));
            }
        }
        let json = concat!(
            r#"{"result":{"layoutParsingResults":[{"prunedResult":{"#,
            r#""width":1500,"height":2000,"#,
            r#""doc_preprocessor_res":{"angle":0},"#,
            r#""parsing_res_list":[{"block_bbox":[200,760,1300,1020]}"#,
            r#"]}}]}}"#
        );
        let sp = build_scan_page(&DynamicImage::ImageRgb8(img), Some(json), 0, false).unwrap();
        assert!(sp.cropped, "应判定为裁切页");
        // 框 (200,760)-(1300,1020) @1500×2000 → ×0.3 → (60,228)-(390,306) → 330×78
        assert_eq!((sp.w, sp.h), (330, 78), "裁切尺寸应等于框尺寸：{}x{}", sp.w, sp.h);
        let back = image::load_from_memory(&sp.jpeg).unwrap().to_rgb8();
        let bg = back.get_pixel(10, 10);
        assert!(bg[0] >= 245, "裁后背景应收白：{bg:?}");
        // v0.11.30：angle≠0 且未预先转正 → 先逆时针转正再裁（坐标空间=转正后空间）
        let json_rot = json.replace(r#""angle":0"#, r#""angle":90"#);
        let sp2 = build_scan_page(
            &DynamicImage::ImageRgb8(ImageBuffer::from_pixel(450, 600, image::Rgb([200u8, 190, 170]))),
            Some(&json_rot),
            0,
            false,
        )
        .unwrap();
        assert!(sp2.cropped, "angle≠0 转正后应正常裁边");
        // 450×600 逆时针 90° → 600×450；框 @1500×2000 → ×(0.4,0.225) → (80,171)-(520,230) → 440×59
        assert_eq!((sp2.w, sp2.h), (440, 59), "转正后裁切尺寸：{}x{}", sp2.w, sp2.h);
        // 已预先转正（note_apply_orientation 回写过）→ 不得二次旋转，直接按框裁
        let sp3 = build_scan_page(
            &DynamicImage::ImageRgb8(ImageBuffer::from_pixel(450, 600, image::Rgb([200u8, 190, 170]))),
            Some(&json_rot),
            0,
            true,
        )
        .unwrap();
        assert!(sp3.cropped);
        assert_eq!((sp3.w, sp3.h), (330, 78), "预先转正后裁切尺寸：{}x{}", sp3.w, sp3.h);
    }

    #[test]
    fn extend_crop_to_ink_recovers_undercut_line() {
        // 400×300 灰纸，行 A(100..118) 与行 B(150..168)；裁切框底边 160 切进行 B 中部
        let mut img = ImageBuffer::from_pixel(400, 300, Luma([220u8]));
        for y in 100..118 {
            for x in 50..350 {
                img.put_pixel(x, y, Luma([40u8]));
            }
        }
        for y in 150..168 {
            for x in 60..340 {
                img.put_pixel(x, y, Luma([40u8]));
            }
        }
        let out = extend_crop_to_ink(&img, (50, 100, 350, 160));
        assert_eq!((out.0, out.1), (50, 100), "左右与顶边无触墨迹，不应动");
        assert!(out.3 > 160, "底边应顺到行 B 末行之下：{}", out.3);
        assert!(out.3 <= 175, "遇空白即停，不应无限延伸：{}", out.3);
        // 干净间隙：框底在行 B 之上的空白区 → 原样不动
        let out2 = extend_crop_to_ink(&img, (50, 100, 350, 140));
        assert_eq!(out2, (50, 100, 350, 140), "空白处不得扩展");
    }

    #[test]
    fn build_scan_page_recovers_server_undercut_formula_tail() {
        // 用户 2026-11-23 真实案例：第 4 页 display_formula 块框 [224,478,1186,666]
        // 漏框住 \text{forms a basis...} 行（块内容里有、框外还有墨迹）。
        // 图 972×1296（JSON 1296×1728 的 0.75 倍），并集底 = 666×0.75 = 500。
        let mut img = ImageBuffer::from_pixel(972, 1296, image::Rgb([210u8, 205, 195]));
        // 被漏框的行：JSON y 668..712 → 图 y 501..534
        for y in 501..534 {
            for x in 200..800 {
                img.put_pixel(x, y, image::Rgb([50u8, 40, 40]));
            }
        }
        // 前 3 页仅占位（对应真实 JSON 的多页数组），第 4 页用真实 6 块框
        let json = concat!(
            r#"{"result":{"layoutParsingResults":["#,
            r#"{"prunedResult":{"width":1296,"height":1728,"doc_preprocessor_res":{"angle":0},"parsing_res_list":[{"block_label":"text","block_bbox":[10,10,1200,1700]}]}},"#,
            r#"{"prunedResult":{"width":1296,"height":1728,"doc_preprocessor_res":{"angle":0},"parsing_res_list":[{"block_label":"text","block_bbox":[10,10,1200,1700]}]}},"#,
            r#"{"prunedResult":{"width":1296,"height":1728,"doc_preprocessor_res":{"angle":0},"parsing_res_list":[{"block_label":"text","block_bbox":[10,10,1200,1700]}]}},"#,
            r#"{"prunedResult":{"width":1296,"height":1728,"doc_preprocessor_res":{"angle":0},"parsing_res_list":["#,
            r#"{"block_label":"text","block_bbox":[69,0,1124,60]},"#,
            r#"{"block_label":"display_formula","block_bbox":[208,79,532,132]},"#,
            r#"{"block_label":"text","block_bbox":[71,176,1009,241]},"#,
            r#"{"block_label":"text","block_bbox":[92,274,1217,419]},"#,
            r#"{"block_label":"text","block_bbox":[163,437,439,482]},"#,
            r#"{"block_label":"display_formula","block_bbox":[224,478,1186,666]}"#,
            r#"]}}"#,
            r#"]}}"#,
            "\n"
        );
        let sp = build_scan_page(&DynamicImage::ImageRgb8(img), Some(json), 3, true).unwrap();
        assert!(sp.cropped);
        assert!(sp.h >= 534, "应把漏框行救回来：h={}", sp.h);
        // 对照：没有那行墨迹时底边就是 500
        let img2 = ImageBuffer::from_pixel(972, 1296, image::Rgb([210u8, 205, 195]));
        let sp2 = build_scan_page(&DynamicImage::ImageRgb8(img2), Some(json), 3, true).unwrap();
        assert_eq!(sp2.h, 500, "无触边墨迹时底边=并集底：{}", sp2.h);
    }

    #[test]
    fn rotate_ccw_turns_counterclockwise() {
        // 2×1 图：左红右绿。逆时针 90° → 1×2 上绿下红（(x,y)→(y, w-1-x)）
        let mut img = ImageBuffer::from_pixel(2, 1, image::Rgb([255u8, 0, 0]));
        img.put_pixel(1, 0, image::Rgb([0u8, 255, 0]));
        let out = rotate_ccw(&DynamicImage::ImageRgb8(img), 90).to_rgb8();
        assert_eq!((out.width(), out.height()), (1, 2));
        assert_eq!(*out.get_pixel(0, 0), image::Rgb([0u8, 255, 0]), "左上应来自原右端");
        assert_eq!(*out.get_pixel(0, 1), image::Rgb([255u8, 0, 0]), "左下应来自原左端");
        // 270° = 顺时针 90° → 上红下绿；180° → 左绿右红
        let mut img = ImageBuffer::from_pixel(2, 1, image::Rgb([255u8, 0, 0]));
        img.put_pixel(1, 0, image::Rgb([0u8, 255, 0]));
        let out = rotate_ccw(&DynamicImage::ImageRgb8(img), 270).to_rgb8();
        assert_eq!(*out.get_pixel(0, 0), image::Rgb([255u8, 0, 0]));
        assert_eq!(*out.get_pixel(0, 1), image::Rgb([0u8, 255, 0]));
        let mut img = ImageBuffer::from_pixel(2, 1, image::Rgb([255u8, 0, 0]));
        img.put_pixel(1, 0, image::Rgb([0u8, 255, 0]));
        let out = rotate_ccw(&DynamicImage::ImageRgb8(img), 180).to_rgb8();
        assert_eq!(*out.get_pixel(0, 0), image::Rgb([0u8, 255, 0]));
        assert_eq!(*out.get_pixel(1, 0), image::Rgb([255u8, 0, 0]));
    }

    #[test]
    fn skew_estimation_zero_for_straight() {
        let orig = synthetic_text_image(800, 800);
        let binary = binarize(&orig, 128);
        let est = estimate_skew(&binary, 5.0);
        assert!(est.abs() <= 0.4, "正页误判倾斜：{est}");
    }

    #[test]
    fn median_kills_salt_noise() {
        let mut img = ImageBuffer::from_pixel(60, 60, Luma([200u8]));
        for _ in 0..80 {
            let x = (xorshift() % 58) + 1;
            let y = (xorshift() % 58) + 1;
            img.put_pixel(x, y, Luma([0u8]));
        }
        let clean = median3x3(&img);
        // 原图中的孤立黑点（四周皆亮）应被滤掉
        let mut removed = 0;
        for y in 1..59u32 {
            for x in 1..59u32 {
                if img.get_pixel(x, y).0[0] == 0
                    && clean.get_pixel(x, y).0[0] > 100
                {
                    removed += 1;
                }
            }
        }
        assert!(removed >= 70, "中值滤波去除椒盐噪声不足：{removed}");
    }

    fn xorshift() -> u32 {
        use std::cell::Cell;
        thread_local! { static S: Cell<u32> = Cell::new(0x9E3779B9) }
        S.with(|s| {
            let mut x = s.get();
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            s.set(x);
            x
        })
    }

    #[test]
    fn normalize_scale_rules() {
        // A4 300dpi 扫描件：长边 3508 > 2400 → 缩进 2400 带内
        let s = normalize_scale(2481, 3508);
        assert!((s - 2400.0 / 3508.0).abs() < 1e-6, "{s}");
        // 小图：短边 500 < 736 → 放大到短边 736
        let s = normalize_scale(500, 800);
        assert!((s - 736.0 / 500.0).abs() < 1e-6, "{s}");
        // 带内不动
        assert_eq!(normalize_scale(1700, 2400), 1.0);
        // 极端全景条：短边放大需求被长边上限压回（保长边 ≤ 2400）
        let s = normalize_scale(2390, 170);
        assert!((s - 2400.0 / 2390.0).abs() < 1e-6, "{s}");
    }

    /// 照片带深色桌面边缘（左右各 60px、底部 40px）→ 裁边后边缘消失、纸面内容保留
    #[test]
    fn crop_to_paper_removes_dark_edges() {
        // 640×840 亮纸面（~215），左右 60px 桌面（~35），底部 40px 桌面
        let mut img = ImageBuffer::from_pixel(640, 840, Luma([215u8]));
        for y in 0..840 {
            for x in 0..60 {
                img.put_pixel(x, y, Luma([35u8]));
                img.put_pixel(640 - 1 - x, y, Luma([35u8]));
            }
        }
        for y in 800..840 {
            for x in 0..640 {
                img.put_pixel(x, y, Luma([35u8]));
            }
        }
        // 纸面上写两行黑字（裁边不能丢内容）
        for y in 100..106 {
            for x in 100..540 {
                img.put_pixel(x, y, Luma([20u8]));
            }
        }
        let out = crop_to_paper(&img);
        assert_eq!(out.width(), 520, "右缘未裁净：{}", out.width()); // 60..580 完整保留（v0.11.2 起无内缩）
        assert_eq!(out.height(), 800, "底缘未裁净：{}", out.height());
        // 内容仍在：黑字 100..106 行 / x 100..540 → 输出坐标 y 不变、x 左移 60
        assert!(out.get_pixel(120, 102).0[0] < 60);
        // 纸面充满画面（无边缘）→ 不裁
        let full = ImageBuffer::from_pixel(400, 500, Luma([210u8]));
        let keep = crop_to_paper(&full);
        assert_eq!(keep.width(), 400);
        assert_eq!(keep.height(), 500);
    }

    /// v0.11.2 回归（用户实测「裁切把文字也裁掉了」）：纸面光照渐变（左亮 230 → 右暗 150），
    /// 暗侧写着字——旧版 0.72×max 一刀切把暗侧纸面带字裁掉；自适应外扩必须把字保回来。
    #[test]
    fn crop_to_paper_keeps_text_on_dim_side() {
        // 800×1000：左 20px / 右 50px 深色桌面（35），纸面 20..750 亮度 230→150 线性渐变
        let mut img = ImageBuffer::from_pixel(800, 1000, Luma([35u8]));
        for y in 0..1000 {
            for x in 20..750usize {
                let v = 230.0 - 80.0 * (x - 20) as f32 / 730.0;
                img.put_pixel(x as u32, y, Luma([v as u8]));
            }
        }
        // 暗侧（x 640..720，纸面亮度 ~157）一行黑字
        for y in 400..406 {
            for x in 640..720 {
                img.put_pixel(x, y, Luma([15u8]));
            }
        }
        let out = crop_to_paper(&img);
        // 旧版右界裁到 ~601（黑字整行丢失）；新版应外扩到纸面真右缘 750
        assert!(out.width() >= 720, "暗侧纸面被裁：输出宽 {}", out.width());
        // 黑字仍在（原坐标 640..720 − 左偏 20 → 输出坐标 620..700）
        assert!(out.get_pixel(650, 402).0[0] < 60, "暗侧字迹丢失");
    }

    /// v0.11.2 回归：字写到纸边（距纸缘 2px）也不得被啃掉（旧版裁完再内缩 6px）。
    #[test]
    fn crop_to_paper_keeps_text_at_paper_edge() {
        // 640×840：左右 60px 桌面（35），纸面 60..580（215）
        let mut img = ImageBuffer::from_pixel(640, 840, Luma([35u8]));
        for y in 0..840 {
            for x in 60..580 {
                img.put_pixel(x, y, Luma([215u8]));
            }
        }
        // 紧贴纸面右缘的字（x 566..578）
        for y in 100..106 {
            for x in 566..578 {
                img.put_pixel(x, y, Luma([20u8]));
            }
        }
        let out = crop_to_paper(&img);
        assert_eq!(out.width(), 520, "纸面应完整保留（无内缩）");
        // 字迹在输出坐标 566−60 .. 578−60
        assert!(out.get_pixel(570 - 60, 102).0[0] < 60, "纸边字迹被裁掉");
    }

    /// v0.11.2 墨迹护栏：纸面右缘深阴影区（亮度 ~95，低于外扩阈值）里写着字，
    /// 外扩吞不回时，护栏按稀疏墨迹把边界再推出去包住字；纯暗桌面不被误吞。
    #[test]
    fn crop_to_paper_ink_guard_covers_text_in_deep_shadow() {
        // 800×1000：左 20px 桌面（35），纸面 20..760（215），右缘 700..760 深阴影（95），右 40px 桌面（35）
        let mut img = ImageBuffer::from_pixel(800, 1000, Luma([35u8]));
        for y in 0..1000 {
            for x in 20..760usize {
                let v = if x >= 700 { 95u8 } else { 215u8 };
                img.put_pixel(x as u32, y, Luma([v]));
            }
        }
        // 阴影区里的字（x 720..728）
        for y in 400..406 {
            for x in 720..728 {
                img.put_pixel(x, y, Luma([15u8]));
            }
        }
        let out = crop_to_paper(&img);
        // 旧版右界裁到 ~694（阴影区的字丢失）；护栏应把右界推到 728（墨迹最右列 727 +1）
        assert!(
            20 + out.width() >= 728,
            "阴影区字迹被裁：右界 {}",
            20 + out.width()
        );
        // 纯暗桌面（760..800）不得被墨迹护栏误吞
        assert!(20 + out.width() < 760, "桌面被误吞：右界 {}", 20 + out.width());
        assert!(out.get_pixel(724 - 20, 402).0[0] < 60, "阴影区字迹丢失");
    }

    /// 灰扑扑纸面（背景 ~170 带斑驳）+ 淡墨迹（~90）：美白后背景应接近纯白、墨迹保持深色
    #[test]
    fn whiten_background_flattens_gray_paper() {
        let mut img = ImageBuffer::from_pixel(480, 640, Luma([170u8]));
        // 模拟纸面斑驳：叠加低频亮暗斑块
        for y in 0..640 {
            for x in 0..480 {
                let bump = (((x as f32) * 0.05).sin() * ((y as f32) * 0.04).cos() * 25.0) as i32;
                let v = (170i32 + bump).clamp(0, 255) as u8;
                img.put_pixel(x, y, Luma([v]));
            }
        }
        // 若干"墨迹"横条
        for row in 0..8 {
            let y0 = 60 + row * 70;
            for y in y0..y0 + 5 {
                for x in 40..440 {
                    img.put_pixel(x, y, Luma([90u8]));
                }
            }
        }
        whiten_background(&mut img);
        darken_ink(&mut img, 1.30);
        // 背景区（避开墨迹条带）应接近纯白
        let mut bg_samples = vec![];
        for y in (0..640).step_by(37) {
            for x in (0..480).step_by(53) {
                let on_stroke = (60..600).step_by(70).any(|y0| (y0..y0 + 5).contains(&y));
                if !on_stroke {
                    bg_samples.push(img.get_pixel(x, y).0[0]);
                }
            }
        }
        let bg_avg = bg_samples.iter().map(|&v| v as u32).sum::<u32>() / bg_samples.len() as u32;
        assert!(bg_avg >= 235, "背景均值 {bg_avg} 未达到接近纯白");
        // 墨迹应明显深于背景
        let ink = img.get_pixel(100, 62).0[0];
        assert!(ink < 120, "墨迹 {ink} 未保持深色");
        assert!(bg_avg as i32 - ink as i32 > 120, "前景背景对比不足");
    }

    /// v0.11.0 彩色版（用户决策：保留色彩）：带阴影渐变的彩色文字页 →
    /// 颜色关系保持（红章仍偏红、蓝笔仍偏蓝）、阴影被拉平、倾角被恢复。
    #[test]
    fn enhance_color_file_keeps_hue_and_removes_shadow() {
        let dir = std::env::temp_dir().join(format!("fn-img-color-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 800×1000：泛黄纸面（带横向阴影渐变，左亮右暗），黑字行，正中一枚红色印章块
        let mut img = image::RgbImage::new(800, 1000);
        for y in 0..1000 {
            for x in 0..800 {
                let shade = 1.0 - (x as f32 / 800.0) * 0.28; // 左 1.0 → 右 0.72
                img.put_pixel(
                    x,
                    y,
                    image::Rgb([
                        (235.0 * shade) as u8,
                        (225.0 * shade) as u8,
                        (190.0 * shade) as u8,
                    ]),
                );
            }
        }
        for row in 0..8 {
            let y0 = 100 + row * 110;
            for y in y0..y0 + 6 {
                for x in 80..720 {
                    img.put_pixel(x, y, image::Rgb([45, 45, 50]));
                }
            }
        }
        for y in 450..520 {
            for x in 360..430 {
                img.put_pixel(x, y, image::Rgb([180, 40, 40])); // 红章
            }
        }
        let src = dir.join("color.png");
        img.save(&src).unwrap();
        let dst = dir.join("color.enhanced.png");
        let r = enhance_color_file(&src, &dst).unwrap();
        assert_eq!((r.width, r.height), (800, 1000));
        let out = image::open(&dst).unwrap().to_rgb8();
        // 色彩保持：红章仍是画面里 R 明显高于 B 的区域
        let stamp = out.get_pixel(395, 485).0;
        assert!(stamp[0] as i32 - stamp[2] as i32 > 40, "红章色相丢失：{stamp:?}");
        // 阴影被拉平：右侧纸面（无字行间、避开红章）与左侧亮度差应显著缩小
        let lum = |p: image::Rgb<u8>| (p.0[0] as u32 + p.0[1] as u32 + p.0[2] as u32) / 3;
        let left = lum(*out.get_pixel(40, 960));
        let right = lum(*out.get_pixel(760, 960));
        assert!(
            left.abs_diff(right) < 30,
            "阴影未被拉平：左 {left} vs 右 {right}"
        );
        assert!(left > 200 && right > 200, "纸面未美白：左 {left} 右 {right}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 彩色版纠偏与灰度版同口径：内容顺时针倾 2° 应返回约 −2°
    #[test]
    fn enhance_color_file_recovers_skew() {
        let dir = std::env::temp_dir().join(format!("fn-img-color-skew-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut base = image::RgbImage::new(800, 800);
        for y in 0..800 {
            for x in 0..800 {
                base.put_pixel(x, y, image::Rgb([240, 235, 220]));
            }
        }
        for row in 0..10 {
            let y = 60 + row * 70;
            for x in 40..760 {
                for dy in 0..6 {
                    base.put_pixel(x, y + dy, image::Rgb([40, 40, 45]));
                }
            }
        }
        // 旋转 2° 后存盘（走图像文件路径，避免直接用内存图）
        let gray = image::imageops::grayscale(&base);
        let rotated = rotate_bilinear(&gray, 2.0, 255);
        let src = dir.join("skew.png");
        image::DynamicImage::ImageLuma8(rotated).save(&src).unwrap();
        let dst = dir.join("skew.enhanced.png");
        let r = enhance_color_file(&src, &dst).unwrap();
        assert!(
            (r.angle + 2.0).abs() <= 0.5,
            "彩色版纠偏角 {} 与预期 -2.0° 偏差过大",
            r.angle
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ink_extract_file_makes_paper_and_shadow_transparent() {
        let dir = std::env::temp_dir().join(format!("fn-img-ink-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 奶油纸 + 从左到右的横向阴影梯度 + 黑笔行 + 蓝笔行 + 红章
        let mut base = image::RgbImage::new(800, 800);
        for y in 0..800 {
            for x in 0..800 {
                // 左侧有真实阴影但不过深（纸面检测的纸芯亮带要求整列 ≥0.72×最亮，外扩后整列保留）
                let shade = 0.82 + 0.18 * (x as f32 / 800.0);
                base.put_pixel(
                    x,
                    y,
                    image::Rgb([
                        (235.0 * shade) as u8,
                        (225.0 * shade) as u8,
                        (190.0 * shade) as u8,
                    ]),
                );
            }
        }
        // 黑笔文字行（若干黑块，间隙模拟笔画）
        for row in 0..8 {
            let y0 = 60 + row * 80;
            for seg in 0..5 {
                let x0 = 60 + seg * 140;
                for y in y0..(y0 + 7) {
                    for x in x0..(x0 + 90) {
                        base.put_pixel(x, y, image::Rgb([35, 35, 40]));
                    }
                }
            }
        }
        // 蓝笔一行（整行像素蓝）
        for x in 60..740 {
            for y in 700..707 {
                base.put_pixel(x, y, image::Rgb([30, 60, 200]));
            }
        }
        // 红章（圆盘近似：实心方块即可——颜色判断不依赖形状）
        for y in 100..170 {
            for x in 600..670 {
                base.put_pixel(x, y, image::Rgb([210, 40, 40]));
            }
        }
        let src = dir.join("page.png");
        base.save(&src).unwrap();
        let dst = dir.join("page.ink.png");
        let r = ink_extract_file(&src, &dst).unwrap();
        assert_eq!((r.width, r.height), (800, 800), "墨迹提取不应改变画布尺寸");
        let out = image::open(&dst).unwrap().to_rgba8();
        let alpha = |x: u32, y: u32| out.get_pixel(x, y).0[3];
        let px = |x: u32, y: u32| out.get_pixel(x, y);
        // 纸面（左右两端，含阴影最深处）与阴影区全透明
        let paper_spots = [(400, 40), (20, 400), (40, 760), (780, 400), (150, 450)];
        for (x, y) in paper_spots {
            assert!(
                alpha(x, y) < 30,
                "纸面/阴影像素 ({x},{y}) 应透明，实际 alpha={}",
                alpha(x, y)
            );
        }
        // 黑笔墨迹不透明
        for (x, y) in [(100, 62), (380, 142), (100, 462), (660, 542)] {
            assert!(
                alpha(x, y) > 220,
                "黑笔墨迹像素 ({x},{y}) 应不透明，实际 alpha={}",
                alpha(x, y)
            );
        }
        // 蓝笔颜色保留（B > R）且不透明
        let blue = px(400, 703);
        assert!(blue[3] > 220, "蓝笔 alpha={} 应接近 255", blue[3]);
        assert!(
            blue[2] as i32 > blue[0] as i32 + 80,
            "蓝笔应保留蓝色（B={} > R={}）",
            blue[2],
            blue[0]
        );
        // 红章颜色保留（R > B）且不透明
        let stamp = px(635, 135);
        assert!(stamp[3] > 220, "红章 alpha={} 应接近 255", stamp[3]);
        assert!(
            stamp[0] as i32 > stamp[2] as i32 + 80,
            "红章应保留红色（R={} > B={}）",
            stamp[0],
            stamp[2]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enhance_normalized_brings_small_image_into_band() {
        let dir = std::env::temp_dir().join(format!("fn-img-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 500×800 亮底暗字小图
        let mut img = ImageBuffer::from_pixel(500, 800, Luma([230u8]));
        for y in 100..700 {
            for x in 50..450 {
                if (x + y) % 7 == 0 {
                    img.put_pixel(x, y, Luma([30u8]));
                }
            }
        }
        let src = dir.join("small.png");
        img.save(&src).unwrap();
        let (out, _angle) = enhance_normalized(&src).unwrap();
        let short = out.width().min(out.height());
        assert!(short >= OCR_MIN_SHORT, "短边 {short} 未达 {OCR_MIN_SHORT}");
        let long = out.width().max(out.height());
        assert!(long <= OCR_MAX_LONG, "长边 {long} 超出 {OCR_MAX_LONG}");
        // 灰度 JPEG 编码可用（PDF DCTDecode 内嵌的正是这个字节流）
        let jpg = encode_jpeg(&out, 90).unwrap();
        assert!(jpg.len() > 100 && jpg.starts_with(&[0xFF, 0xD8]), "JPEG 头异常");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn percentile_stretch_expands_contrast() {
        let mut img = ImageBuffer::from_pixel(100, 100, Luma([100u8]));
        for p in img.pixels_mut().take(200) {
            p.0[0] = 150;
        }
        percentile_stretch(&mut img, 2.0, 2.0);
        let lo = img.pixels().map(|p| p.0[0]).min().unwrap();
        let hi = img.pixels().map(|p| p.0[0]).max().unwrap();
        assert!(lo <= 5 && hi >= 250, "对比度拉伸不充分：{lo}..{hi}");
    }

    /// 合成最小合法 TIFF-EXIF 负载：字节序 + 魔数 + IFD0（仅方向标签）
    fn tiff_with_orientation(le: bool, orientation: u16) -> Vec<u8> {
        let mut t = Vec::new();
        t.extend_from_slice(if le { b"II" } else { b"MM" });
        let u16b = |v: u16| if le { v.to_le_bytes().to_vec() } else { v.to_be_bytes().to_vec() };
        let u32b = |v: u32| if le { v.to_le_bytes().to_vec() } else { v.to_be_bytes().to_vec() };
        t.extend(u16b(42));
        t.extend(u32b(8)); // IFD0 偏移
        t.extend(u16b(1)); // 1 个条目
        t.extend(u16b(0x0112)); // 方向标签
        t.extend(u16b(3)); // type SHORT
        t.extend(u32b(1)); // count 1
        t.extend(u16b(orientation)); // 值（前 2 字节）
        t.extend(u16b(0));
        t.extend(u32b(0)); // next IFD = 0
        t
    }

    /// 把 EXIF APP1 段注入 JPEG（紧跟 SOI），模拟 iPhone 直出
    fn jpeg_with_exif_orientation(le: bool, orientation: u16) -> Vec<u8> {
        let tiff = tiff_with_orientation(le, orientation);
        let mut payload = b"Exif\x00\x00".to_vec();
        payload.extend_from_slice(&tiff);
        let mut jpg = vec![0xFF, 0xD8]; // SOI
        let seg_len = (payload.len() + 2) as u16;
        jpg.extend_from_slice(&[0xFF, 0xE1]); // APP1
        jpg.extend_from_slice(&seg_len.to_be_bytes());
        jpg.extend_from_slice(&payload);
        jpg.extend_from_slice(&[0xFF, 0xD9]); // EOI
        jpg
    }

    #[test]
    fn exif_orientation_parses_both_byte_orders_and_values() {
        // 小端（Intel 风格）各方向值
        assert_eq!(jpeg_exif_orientation(&jpeg_with_exif_orientation(true, 6)), Some(6));
        assert_eq!(jpeg_exif_orientation(&jpeg_with_exif_orientation(true, 3)), Some(3));
        assert_eq!(jpeg_exif_orientation(&jpeg_with_exif_orientation(true, 8)), Some(8));
        assert_eq!(jpeg_exif_orientation(&jpeg_with_exif_orientation(true, 1)), Some(1));
        // 大端（Motorola 风格，部分相机）
        assert_eq!(jpeg_exif_orientation(&jpeg_with_exif_orientation(false, 6)), Some(6));
        // 无 EXIF 段 → None（调用方按 1 处理）
        assert_eq!(jpeg_exif_orientation(&[0xFF, 0xD8, 0xFF, 0xD9]), None);
        // 非 JPEG → None
        assert_eq!(jpeg_exif_orientation(b"PNG...."), None);
    }

    /// 造一张「物理存储 40×20、左上角 10×10 红块」的 JPEG，注入给定 EXIF 方向。
    /// 返回（文件路径, 临时目录）：调用方负责清理目录。
    fn make_tagged_photo(orientation: u16) -> (std::path::PathBuf, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("rh-exif-{orientation}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut rgb = ImageBuffer::from_pixel(40, 20, image::Rgb([128u8, 128, 128]));
        for y in 0..10 {
            for x in 0..10 {
                rgb.put_pixel(x, y, image::Rgb([255u8, 0, 0]));
            }
        }
        let mut base = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut base, 92)
            .encode_image(&DynamicImage::ImageRgb8(rgb))
            .unwrap();
        // 注入 APP1 EXIF（小端）到 SOI 之后
        let tiff = tiff_with_orientation(true, orientation);
        let mut payload = b"Exif\x00\x00".to_vec();
        payload.extend_from_slice(&tiff);
        let mut jpg = vec![0xFF, 0xD8, 0xFF, 0xE1];
        jpg.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
        jpg.extend_from_slice(&payload);
        jpg.extend_from_slice(&base[2..]);
        let src = dir.join("photo.jpg");
        std::fs::write(&src, &jpg).unwrap();
        (src, dir)
    }

    /// 方向 6/8 的像素级落点断言：与 PIL exif_transpose 地面真值对拍一致
    /// （存储姿态红块在左上：o=1→左上，o=3→右下，o=6→右上，o=8→左下）。只查宽高查不出 6/8 转反。
    /// v0.11.3：按输出图比例取点——转码现已含分辨率归一化，输出尺寸随归一化带变化。
    fn assert_red_quadrant(dst: &Path, quadrant: &str) {
        let img = image::open(dst).unwrap().to_rgb8();
        let (w, h) = img.dimensions();
        let reddish = |x: u32, y: u32| {
            let p = img.get_pixel(x, y);
            p[0] as i32 > p[1] as i32 + 40
        };
        // 四个象限代表点（左 1/4、右 7/10；上 1/8、下 17/20）
        let tl = reddish(w / 4, h / 8);
        let tr = reddish(w * 7 / 10, h / 8);
        let bl = reddish(w / 4, h * 17 / 20);
        let br = reddish(w * 7 / 10, h * 17 / 20);
        let got = match (tl, tr, bl, br) {
            (true, false, false, false) => "左上",
            (false, true, false, false) => "右上",
            (false, false, true, false) => "左下",
            (false, false, false, true) => "右下",
            _ => "无法判定（JPEG  artifacts？）",
        };
        assert_eq!(got, quadrant, "红块应在{quadrant}，实际落点：tl={tl} tr={tr} bl={bl} br={br}");
    }

    #[test]
    fn transcode_orientation6_puts_red_top_right() {
        let (src, dir) = make_tagged_photo(6);
        let dst = dir.join("page-01.jpg");
        let (w, h) = transcode_jpeg(&src, &dst, 90).unwrap();
        // 40×20 横存 → 方向 6 转成竖图 20×40 → 归一化放大进 736..2400 带（36.8× → 736×1472）
        assert_eq!((w, h), (736, 1472), "方向 6 应先转竖再归一化，实际 {w}×{h}");
        assert_red_quadrant(&dst, "右上"); // 与 PIL exif_transpose(o=6) 一致
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn transcode_orientation8_puts_red_bottom_left() {
        let (src, dir) = make_tagged_photo(8);
        let dst = dir.join("page-01.jpg");
        let (w, h) = transcode_jpeg(&src, &dst, 90).unwrap();
        assert_eq!((w, h), (736, 1472));
        assert_red_quadrant(&dst, "左下"); // 与 PIL exif_transpose(o=8) 一致
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn transcode_orientation3_puts_red_bottom_right() {
        let (src, dir) = make_tagged_photo(3);
        let dst = dir.join("page-01.jpg");
        let (w, h) = transcode_jpeg(&src, &dst, 90).unwrap();
        assert_eq!((w, h), (1472, 736)); // 180° 不改变横竖，归一化放大 36.8×
        // 180°：左上 → 右下（与 PIL exif_transpose(o=3) 一致；按输出比例取点）
        let img = image::open(&dst).unwrap().to_rgb8();
        let (iw, ih) = img.dimensions();
        let reddish = |x: u32, y: u32| {
            let p = img.get_pixel(x, y);
            p[0] as i32 > p[1] as i32 + 40
        };
        assert!(
            reddish(iw * 3 / 4, ih * 3 / 4) && !reddish(iw / 8, ih / 8),
            "方向 3 应把红块转到右下"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v0.11.3 精简管线核心回归（用户裁定）：转码只做 EXIF 转正 + 分辨率归一化，
    /// **绝不裁切**——带深色桌面边缘、字写到纸边的照片，桌面边框与纸边字迹都必须原样保留。
    #[test]
    fn transcode_jpeg_never_crops_dark_edges() {
        let dir = std::env::temp_dir().join(format!("fn-tr-crop-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // 640×900 彩色照片：四周 40px 深色桌面（35），纸面 230，纸边一行黑字（x 560..598）
        let mut img = image::RgbImage::from_pixel(640, 900, image::Rgb([35u8, 35, 35]));
        for y in 40..860 {
            for x in 40..600 {
                img.put_pixel(x, y, image::Rgb([230u8, 225, 210]));
            }
        }
        for y in 100..106 {
            for x in 560..598 {
                img.put_pixel(x, y, image::Rgb([20u8, 20, 20]));
            }
        }
        let src = dir.join("photo.png");
        img.save(&src).unwrap();
        let dst = dir.join("page-01.jpg");
        let (w, h) = transcode_jpeg(&src, &dst, 90).unwrap();
        // 短边 640 <736 → 放大 1.15× → 736×1035；整图保留（任何一侧都不裁）
        assert_eq!((w, h), (736, 1035), "分辨率归一化口径变了？实际 {w}×{h}");
        let out = image::open(&dst).unwrap().to_rgb8();
        // 四角仍是深色桌面（v0.11.2 及以前此处会被纸面裁剪切掉）
        let corner_lum = |x: u32, y: u32| {
            let p = out.get_pixel(x, y);
            (p[0] as u32 + p[1] as u32 + p[2] as u32) / 3
        };
        assert!(corner_lum(2, 2) < 100, "左上角桌面被裁/漂白了");
        assert!(corner_lum(733, 2) < 100, "右上角桌面被裁/漂白了");
        assert!(corner_lum(2, 1032) < 100, "左下角桌面被裁/漂白了");
        assert!(corner_lum(733, 1032) < 100, "右下角桌面被裁/漂白了");
        // 纸边字迹保留：原 x 560..598 → ×1.15 → 644..688；y 100..106 → 115..122
        let ink = out.get_pixel(660, 118);
        assert!(
            (ink[0] as u32 + ink[1] as u32 + ink[2] as u32) / 3 < 80,
            "纸边字迹被裁掉"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v0.11.4 透视矫正：纸面拍成梯形（上窄下宽 + 整体倾斜）时，四角检测还原纸缘直线、
    /// 拉正后输出四角为纸面亮区——写到纸角的字不再被行/列亮带裁边切掉。
    #[test]
    #[test]
    fn paper_quad_ignores_edge_touching_ink() {
        // v0.11.13 回归：数学稿首列文字紧贴纸的左边距（行尾留白），贴边横笔画会把
        // 「行首亮像素」顶到 x=451；若 3/4 的行都有笔画（密集手写），旧实现拟合出的
        // 左缘直接裁进字里——用户实测「每次裁切总是左边裁到文字」。
        let (w, h) = (1000usize, 1400usize);
        let mut img = ImageBuffer::from_pixel(w as u32, h as u32, Luma([40u8]));
        let (px0, py0, px1, py1) = (100usize, 100usize, 900usize, 1300usize);
        for y in py0..py1 {
            for x in px0..px1 {
                img.put_pixel(x as u32, y as u32, Luma([220u8]));
            }
        }
        // 密集横笔画：周期 4px、高 3px，从纸的左缘开始写（x 100..451，贴边）
        let mut y = py0 + 20;
        while y < py1 - 20 {
            for yy in y..(y + 3).min(py1) {
                for x in px0..451 {
                    img.put_pixel(x as u32, yy as u32, Luma([30u8]));
                }
            }
            y += 4;
        }
        let q = paper_quad(&img).expect("应检出纸面四角");
        // 左缘必须留在纸缘（≈100），绝不能跳进字列（≈451）
        let left_x = q[0].0.min(q[3].0);
        assert!(
            left_x < 200.0,
            "左缘被笔画顶进字里：{left_x}（字列从 451 开始，纸缘 100）"
        );
        // 四角仍贴近真值
        assert!((q[0].0 - 100.0).abs() <= 25.0 && (q[0].1 - 100.0).abs() <= 25.0, "TL {:?}", q[0]);
        assert!((q[1].0 - 900.0).abs() <= 25.0 && (q[1].1 - 100.0).abs() <= 25.0, "TR {:?}", q[1]);
        assert!((q[2].0 - 900.0).abs() <= 25.0 && (q[2].1 - 1300.0).abs() <= 25.0, "BR {:?}", q[2]);
        assert!((q[3].0 - 100.0).abs() <= 25.0 && (q[3].1 - 1300.0).abs() <= 25.0, "BL {:?}", q[3]);
    }

    /// v0.11.14 墨迹安全网：拟合线落在纸内（x=130，真缘 100）时，外扩应穿过纸面与
    /// 贴边字迹一路贴到桌面缘停下——把会被切掉的字救回来；模拟用户实测的「左侧整列被切」。
    #[test]
    fn expand_edge_outward_recovers_text_and_stops_at_desk() {
        let (w, h) = (1000usize, 1400usize);
        let mut img = ImageBuffer::from_pixel(w as u32, h as u32, Luma([40u8]));
        for y in 100..1300 {
            for x in 100..900usize {
                img.put_pixel(x as u32, y as u32, Luma([220u8]));
            }
        }
        // 贴边字：x 100..128 的稀疏墨点（每隔 6px 一个 2×2 点）
        for y in (200..1200).step_by(6) {
            for yy in y..y + 2 {
                for x in (100..128).step_by(5) {
                    img.put_pixel(x as u32, yy as u32, Luma([20u8]));
                }
            }
        }
        // 拟合线 x = 130（落在纸内 30px，字被切的情形）
        let (a, b) = expand_edge_outward(&img, (0.0, 130.0), true, true, 52.0);
        assert_eq!(a, 0.0);
        assert!(
            (b - 100.0).abs() <= 2.0,
            "外扩应贴回桌面缘 x≈100（把 100..129 的字救回），实际 b={b}"
        );
    }

    /// 拟合线恰好正确时（x=100 贴真缘），外扩第一步就撞桌面、原地不动。
    #[test]
    fn expand_edge_outward_keeps_correct_line() {
        let (w, h) = (1000usize, 1400usize);
        let mut img = ImageBuffer::from_pixel(w as u32, h as u32, Luma([40u8]));
        for y in 100..1300 {
            for x in 100..900usize {
                img.put_pixel(x as u32, y as u32, Luma([220u8]));
            }
        }
        let (a, b) = expand_edge_outward(&img, (0.0, 100.0), true, true, 52.0);
        assert_eq!(a, 0.0);
        assert!(b >= 99.0, "正确的拟合线不应被外扩：b={b}");
    }

    /// 亮桌面（暗占比不达标）无法区分纸缘：外扩只到上限为止，不会无限吞。
    #[test]
    fn expand_edge_outward_caps_on_bright_desk() {
        let (w, h) = (1000usize, 1400usize);
        let mut img = ImageBuffer::from_pixel(w as u32, h as u32, Luma([200u8]));
        for y in 100..1300 {
            for x in 100..900usize {
                img.put_pixel(x as u32, y as u32, Luma([225u8]));
            }
        }
        let (a, b) = expand_edge_outward(&img, (0.0, 130.0), true, true, 40.0);
        assert_eq!(a, 0.0);
        assert!(
            (b - 90.0).abs() <= 1.0,
            "亮桌面时外扩应停在上限 40px 处（b≈90），实际 b={b}"
        );
    }

    #[test]
    fn perspective_straightens_trapezoid() {
        // 900×1100 深色桌面（40），纸面梯形 tl(100,80) tr(750,140) br(700,1010) bl(150,970)，纸色 215
        let (w, h) = (900usize, 1100usize);
        let mut img = ImageBuffer::from_pixel(w as u32, h as u32, Luma([40u8]));
        let expect = [(100f32, 80f32), (750f32, 140f32), (700f32, 1010f32), (150f32, 970f32)];
        for y in 0..h {
            for x in 0..w {
                if point_in_quad((x as f32 + 0.5, y as f32 + 0.5), expect) {
                    img.put_pixel(x as u32, y as u32, Luma([215u8]));
                }
            }
        }
        // 纸角内侧的黑字（旧行/列亮带裁边在斜纸缘上必切）
        for y in 110..116 {
            for x in 130..430 {
                img.put_pixel(x, y, Luma([20u8]));
            }
        }
        let q = paper_quad(&img).expect("应检出纸面四角");
        for k in 0..4 {
            assert!(
                (q[k].0 - expect[k].0).abs() <= 10.0 && (q[k].1 - expect[k].1).abs() <= 10.0,
                "角点{k} 偏差过大：{:?} vs {:?}",
                q[k],
                expect[k]
            );
        }
        // 拉正：输出四角落在纸面上
        let (ow, oh, _scale) = quad_out_size(q);
        let out = warp_perspective(&img, q, ow, oh);
        assert!(out.get_pixel(2, 2).0[0] > 150, "左上应是纸面");
        assert!(out.get_pixel(ow - 3, 2).0[0] > 150, "右上应是纸面");
        assert!(out.get_pixel(2, oh - 3).0[0] > 150, "左下应是纸面");
        assert!(out.get_pixel(ow - 3, oh - 3).0[0] > 150, "右下应是纸面");
        // 左上字迹随纸角保留（输出上半区存在墨迹行）
        let mut found_ink = false;
        'outer: for y in 0..oh / 4 {
            for x in 0..ow {
                if out.get_pixel(x, y).0[0] < 60 {
                    found_ink = true;
                    break 'outer;
                }
            }
        }
        assert!(found_ink, "左上纸角字迹丢失");
    }

    /// v0.11.4 淡字补强：浅笔画（与纸面偏离小）按比例放大明显加深，纸面不动，深笔画顶到黑
    #[test]
    fn boost_ink_lifts_faint_strokes() {
        let mut img = ImageBuffer::from_pixel(400, 500, Luma([200u8]));
        for y in 100..105 {
            for x in 50..350 {
                img.put_pixel(x, y, Luma([175u8])); // 淡笔：偏离 25
            }
        }
        for y in 200..205 {
            for x in 50..350 {
                img.put_pixel(x, y, Luma([60u8])); // 浓笔：偏离 140
            }
        }
        boost_ink(&mut img, 1.2);
        // 纸面不动（低频背景估计不受细笔画影响）
        assert!(img.get_pixel(20, 20).0[0] >= 192, "纸面被污染");
        // 淡笔：偏离 25 × 2.2 = 55 → 200 − 55 = 145
        let faint = img.get_pixel(200, 102).0[0];
        assert!(faint <= 160, "淡笔未补强：{faint}");
        assert!(200 - faint as i32 >= 45, "淡笔偏离放大不足：{faint}");
        // 浓笔顶黑
        assert!(img.get_pixel(200, 202).0[0] < 40, "浓笔未顶黑");
    }
}


#[cfg(test)]
mod cover_tests {
    use super::*;

    #[test]
    fn cover_is_center_cropped_and_encoded_as_jpeg() {
        let root = std::env::temp_dir().join(format!("rf-cover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let img = image::RgbImage::from_pixel(900, 900, image::Rgb([30u8, 120u8, 200u8]));
        let mut src = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut src), image::ImageFormat::Png)
            .unwrap();
        let rel = cover_set_bytes(root.to_str().unwrap(), &src).unwrap();
        assert_eq!(rel, COVER_REL);
        assert!(root.join(COVER_REL).is_file());
        let saved = std::fs::read(root.join(COVER_REL)).unwrap();
        assert_eq!(&saved[..2], &[0xFF, 0xD8]);
        let decoded = image::load_from_memory(&saved).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (1800, 600));
    }

    /// 旧版可见封面 cover.jpg 在读取时迁移为 .cover.jpg（此后不再出现在文件列表）
    #[test]
    fn legacy_cover_is_migrated_on_resolve() {
        let root = std::env::temp_dir().join(format!("rf-cover-legacy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join(LEGACY_COVER_REL), b"old").unwrap();
        let resolved = cover_resolve(root.to_str().unwrap()).unwrap().unwrap();
        assert_eq!(resolved.file_name().unwrap(), COVER_REL);
        assert!(resolved.is_file());
        assert!(!root.join(LEGACY_COVER_REL).exists());
        // 再次解析不再迁移，直接命中
        assert_eq!(cover_resolve(root.to_str().unwrap()).unwrap().unwrap(), resolved);
        cover_clear(root.to_str().unwrap()).unwrap();
        assert!(cover_resolve(root.to_str().unwrap()).unwrap().is_none());
    }
}
