use std::{env, fs, path::PathBuf};

fn main() {
    // 单一事实来源：直接复用桌面端模块，仅剥离 Tauri 命令标注。
    // 算法与数据格式不在 iOS 端复制维护；桌面的 AppHandle / Emitter 由 lib.rs
    // 提供无事件适配，网络、文件与审批逻辑保持原样。
    let modules = [
        "search", "dav", "davsync", "zotweb", "agent", "engine", "imaging", "templates", "terms",
        "refanchor", "proposals", "jobs", "audit", "research_dir", "ocr_quality", "runs", "skills",
        "litsearch", "citation_verify",
    ];
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    for module in modules {
        let source = PathBuf::from(format!("../../app/src-tauri/src/{module}.rs"));
        println!("cargo:rerun-if-changed={}", source.display());
        let text = fs::read_to_string(&source)
            .unwrap_or_else(|e| panic!("无法读取桌面端 {module}.rs：{e}"));
        let stripped = text
            .lines()
            .filter(|line| line.trim() != "#[tauri::command]")
            // include! 展开的模块不接受 //! 内部文档注释；注释语义不变，仅改成普通行注释。
            .map(|line| line.strip_prefix("//!").map(|rest| format!("//{rest}")).unwrap_or_else(|| line.to_string()))
            .collect::<Vec<_>>()
            .join("\n");
        let output = out_dir.join(format!("shared_{module}.rs"));
        fs::write(output, stripped).unwrap_or_else(|e| panic!("无法生成共享 {module} 模块：{e}"));
    }

    // engine.rs 用 include_str!("../tools/pdf_emphasis.py") 内嵌桌面强调恢复脚本。
    // 生成文件位于 OUT_DIR，因此把同一脚本复制到 OUT_DIR/../tools，保持原引用不变。
    let script = PathBuf::from("../../app/src-tauri/tools/pdf_emphasis.py");
    println!("cargo:rerun-if-changed={}", script.display());
    let tools = out_dir.parent().unwrap().join("tools");
    fs::create_dir_all(&tools).expect("无法创建共享工具目录");
    fs::copy(&script, tools.join("pdf_emphasis.py")).expect("无法复制 PDF 强调恢复脚本");
}
