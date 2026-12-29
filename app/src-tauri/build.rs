use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/speech_helper.swift");

    // v0.13.36 P2: 语音输入由 Swift Speech/AVAudioEngine helper 完成。
    // 编译产物嵌入 Rust 二进制，运行时解到缓存目录并按内容指纹复用；
    // 这样不依赖用户机器上是否保留源码，也不用手动维护 sidecar 路径。
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let helper = out_dir.join("researchfusion-speech-helper");

    if target_os == "macos" {
        let status = Command::new("xcrun")
            .args([
                "swiftc",
                "-O",
                "-framework",
                "Speech",
                "-framework",
                "AVFoundation",
                "-o",
            ])
            .arg(&helper)
            .arg("src/speech_helper.swift")
            .status()
            .expect("无法运行 xcrun swiftc（需要 macOS 命令行工具/Xcode）");
        assert!(status.success(), "编译语音 helper 失败");
    } else {
        // 非 macOS 目标仍要保持 `include_bytes!(env!(...))` 的构建可解析。
        std::fs::write(&helper, b"").expect("write placeholder helper");
    }

    println!(
        "cargo:rustc-env=RF_SPEECH_HELPER_BIN={}",
        helper.display()
    );
    tauri_build::build()
}
