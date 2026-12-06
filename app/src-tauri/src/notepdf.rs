// 手写笔记 PDF 合成：每页一张灰度 JPEG（DCTDecode 直接内嵌，零依赖手写 PDF 写入器）。
// 用途：OCR 输入载体 + 阅读/归档/iPad 批注载体（DESIGN：note.pdf 为 page-*.jpg 的派生物）。
//
// 结构：1 Catalog / 2 Pages / 每页 3 个对象（Page、Image XObject、Content stream）。
// JPEG 以完整 JFIF 字节流嵌入 /Filter /DCTDecode，灰度 /DeviceGray 8bit——
// 与 image crate JpegEncoder(Luma8) 的输出完全对应。

use std::path::Path;

pub struct PdfPage {
    pub width: u32,
    pub height: u32,
    pub jpeg: Vec<u8>,
}

/// 探测 JPEG 的组件数（SOF 段）：1=灰度 3=YCbCr/RGB 4=CMYK。
/// v0.11.23：write_jpeg_pdf 旧版无条件标 /DeviceGray——导入管线产出的 page-*.jpg 是
/// 彩色（3 组件），按灰度声明后各渲染器行为未定义：poppler 叠影、部分查看器/应用内预览
/// 直接空白（用户实测 note.pdf「是空白」）。按真实组件数声明 ColorSpace。
fn jpeg_components(jpeg: &[u8]) -> u8 {
    if jpeg.len() < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return 1; // 不是标准 SOI 开头：保守按灰度
    }
    let mut i = 2usize;
    while i + 9 < jpeg.len() {
        if jpeg[i] != 0xFF {
            i += 1;
            continue;
        }
        let marker = jpeg[i + 1];
        // SOF0–SOF15（排除 DHT/JPG/DAC 这些非帧标记）
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            return jpeg[i + 9];
        }
        let len = ((jpeg[i + 2] as usize) << 8) | jpeg[i + 3] as usize;
        if len < 2 {
            break;
        }
        i += 2 + len;
    }
    1
}

/// 写入多页 PDF。页尺寸按 200 DPI 换算（2400px 长边 → 864pt），阅读与 OCR 都舒适。
pub fn write_jpeg_pdf(pages: &[PdfPage], dst: &Path) -> Result<(), String> {
    if pages.is_empty() {
        return Err("没有页面可写入 PDF".into());
    }
    const DPI: f32 = 200.0;
    let mut buf: Vec<u8> = Vec::new();
    let mut offsets: Vec<usize> = Vec::new();
    let mut next_id = 1usize;

    // 普通对象：编号顺序即写入顺序
    macro_rules! obj {
        ($body:expr) => {{
            let n = next_id;
            next_id += 1;
            offsets.push(buf.len());
            buf.extend_from_slice(format!("{n} 0 obj\n").as_bytes());
            buf.extend_from_slice($body);
            buf.extend_from_slice(b"\nendobj\n");
            n
        }};
    }
    buf.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

    let catalog_id = obj!(b"<< /Type /Catalog /Pages 2 0 R >>");

    // 先预定 Pages 对象 id = 2（写 Catalog 时已引用），这里手动写
    offsets.push(buf.len());
    let pages_id = next_id;
    debug_assert_eq!(pages_id, 2);
    let kids: Vec<String> = (0..pages.len()).map(|i| format!("{} 0 R", 3 + i * 3)).collect();
    buf.extend_from_slice(
        format!("{pages_id} 0 obj\n<< /Type /Pages /Kids [{}] /Count {} >>\nendobj\n", kids.join(" "), pages.len())
            .as_bytes(),
    );
    next_id = pages_id + 1;

    for (i, p) in pages.iter().enumerate() {
        let pw = ((p.width as f32 * 72.0 / DPI).round() as u32).max(1);
        let ph = ((p.height as f32 * 72.0 / DPI).round() as u32).max(1);
        let page_no = 3 + i * 3;
        let img_no = page_no + 1;
        let content_no = page_no + 2;

        // Page 对象（引用尚未写入的 2 号 Pages 是 PDF 常规做法）
        offsets.push(buf.len());
        buf.extend_from_slice(
            format!(
                "{page_no} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {pw} {ph}] \
                 /Resources << /XObject << /Im{i} {img_no} 0 R >> >> /Contents {content_no} 0 R >>\nendobj\n"
            )
            .as_bytes(),
        );

        // Image XObject：完整 JFIF 字节流（ColorSpace 按 JPEG 真实组件数声明，v0.11.23）
        let color_space = match jpeg_components(&p.jpeg) {
            3 => "/DeviceRGB",
            4 => "/DeviceCMYK",
            _ => "/DeviceGray",
        };
        offsets.push(buf.len());
        buf.extend_from_slice(
            format!(
                "{img_no} 0 obj\n<< /Type /XObject /Subtype /Image /Width {} /Height {} \
                 /ColorSpace {} /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
                p.width,
                p.height,
                color_space,
                p.jpeg.len()
            )
            .as_bytes(),
        );
        buf.extend_from_slice(&p.jpeg);
        buf.extend_from_slice(b"\nendstream\nendobj\n");

        // Content stream：把图像按页尺寸铺满
        let content = format!("q {pw} 0 0 {ph} 0 0 cm /Im{i} Do Q\n");
        offsets.push(buf.len());
        buf.extend_from_slice(
            format!("{content_no} 0 obj\n<< /Length {} >>\nstream\n{content}endstream\nendobj\n", content.len())
                .as_bytes(),
        );
        next_id = content_no + 1;
    }

    let xref_at = buf.len();
    let count = next_id - 1; // 对象 1..=count（next_id 是下一个空闲编号）
    buf.extend_from_slice(format!("xref\n0 {}\n", count + 1).as_bytes());
    buf.extend_from_slice(b"0000000000 65535 f \n");
    for off in &offsets {
        buf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
    }
    buf.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root {} 0 R >>\nstartxref\n{}\n%%EOF\n",
            count + 1,
            catalog_id,
            xref_at
        )
        .as_bytes(),
    );

    std::fs::write(dst, &buf).map_err(|e| format!("写入 PDF 失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_page() -> PdfPage {
        let img = image::GrayImage::from_pixel(64, 32, image::Luma([200u8]));
        PdfPage { width: 64, height: 32, jpeg: crate::imaging::encode_jpeg(&img, 90).unwrap() }
    }

    #[test]
    fn write_jpeg_pdf_declares_colorspace_by_jpeg_components() {
        // v0.11.23 回归：彩色 JPEG（导入管线 page-*.jpg）必须标 /DeviceRGB——
        // 旧版无条件 /DeviceGray 导致 poppler 叠影、应用内预览空白（用户实测）
        // 条纹图案（非纯色）：FN_NOTEPDF_KEEP=1 保留样例，可用 poppler/预览实渲核对
        let mut rgb = image::RgbImage::from_pixel(480, 640, image::Rgb([245u8, 245, 245]));
        for y in 0..640 {
            for x in 0..480 {
                if (y / 40) % 2 == 0 && (x / 60) % 2 == 0 {
                    rgb.put_pixel(x, y, image::Rgb([20u8, 20, 20]));
                }
            }
        }
        let jpg = crate::imaging::encode_jpeg_rgb(&rgb, 90).unwrap();
        assert_eq!(jpeg_components(&jpg), 3, "彩色 JPEG 应探测为 3 组件");
        // 独立命名（不与灰度样例共用 build_pdf 的路径互相覆盖）；FN_NOTEPDF_KEEP=1 保留实渲
        let path = std::env::temp_dir().join(format!("fn-notepdf-color-test-{}.pdf", std::process::id()));
        write_jpeg_pdf(&[PdfPage { width: 480, height: 640, jpeg: jpg }], &path).unwrap();
        let pdf = std::fs::read(&path).unwrap();
        if std::env::var("FN_NOTEPDF_KEEP").is_err() {
            let _ = std::fs::remove_file(&path);
        }
        let text = String::from_utf8_lossy(&pdf);
        assert!(text.contains("/DeviceRGB"), "彩色 JPEG 必须声明 /DeviceRGB：{text}");
        // 灰度仍走 /DeviceGray（旧行为不回归）
        let gray_pdf = build_pdf(&[tiny_page()]);
        let gray_text = String::from_utf8_lossy(&gray_pdf);
        assert!(gray_text.contains("/DeviceGray"), "灰度 JPEG 应声明 /DeviceGray：{gray_text}");
        assert!(!gray_text.contains("/DeviceRGB"), "灰度 JPEG 不应标 RGB");
    }

    #[test]
    fn pdf_structure_and_offsets_are_valid() {
        let pages = vec![tiny_page(), tiny_page(), tiny_page()];
        let pdf = build_pdf(&pages);
        assert!(pdf.starts_with(b"%PDF-1.4"), "文件头异常");
        assert!(pdf.ends_with(b"%%EOF\n"), "文件尾异常");
        let text = String::from_utf8_lossy(&pdf);
        assert!(text.contains("/Count 3"), "页数不对");

        // xref 偏移自检（纯字节解析：内嵌 JPEG 二进制使 lossy 文本的字符偏移不可信）：
        // 第 N 项应指向 "N 0 obj" 的字节位置
        let sx = pdf.windows(b"startxref\n".len()).position(|w| w == b"startxref\n").unwrap();
        let num_line = pdf[sx + b"startxref\n".len()..]
            .split(|&b| b == b'\n')
            .next()
            .unwrap();
        let xref_at: usize = String::from_utf8_lossy(num_line).trim().parse().unwrap();
        let count = 2 + pages.len() * 3; // 对象 1..=count
        // 跳过 "xref"、"0 N" 表头、对象 0 的 free 条目，其后依次是对象 1..=count
        let mut lines = pdf[xref_at..].split(|&b| b == b'\n').skip(3);
        for i in 1..=count {
            let line = lines.next().unwrap();
            let off: usize = String::from_utf8_lossy(&line[..10]).trim().parse().unwrap();
            let expect = format!("{i} 0 obj");
            assert_eq!(&pdf[off..off + expect.len()], expect.as_bytes(), "xref 第 {i} 项偏移错误");
        }
    }

    fn build_pdf(pages: &[PdfPage]) -> Vec<u8> {
        let path = std::env::temp_dir().join(format!("fn-notepdf-test-{}-{}.pdf", std::process::id(), pages.len()));
        write_jpeg_pdf(pages, &path).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        // FN_NOTEPDF_KEEP=1 时保留样例文件，便于用外部工具（pypdf/pdf.js）验证
        if std::env::var("FN_NOTEPDF_KEEP").is_err() {
            let _ = std::fs::remove_file(&path);
        }
        bytes
    }
}
