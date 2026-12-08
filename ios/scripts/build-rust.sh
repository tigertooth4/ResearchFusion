#!/bin/zsh
# 在 macOS 上构建真机 + 模拟器共用的 ResearchFusionCore.xcframework。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORE="$ROOT/ResearchFusionCore"
BUILD="$CORE/build"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$CORE/target}"

# 与 Xcode 工程的 IPHONEOS_DEPLOYMENT_TARGET 保持一致，避免依赖对象文件以更高 SDK 版本链接。
export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-17.0}"

# 沿用用户要求的国内镜像；已配置的本地 ~/.cargo/config.toml 优先。
if [[ ! -f "$HOME/.cargo/config.toml" && ! -f "$HOME/.cargo/config" ]]; then
  mkdir -p "$HOME/.cargo"
  cat > "$HOME/.cargo/config.toml" <<'EOF'
[source.crates-io]
replace-with = "rsproxy-sparse"
[source.rsproxy-sparse]
registry = "sparse+https://rsproxy.cn/index/"
[registries.rsproxy]
index = "sparse+https://rsproxy.cn/index/"
[net]
git-fetch-with-cli = true
EOF
fi

rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios

cargo build --manifest-path "$CORE/Cargo.toml" --release --target aarch64-apple-ios
cargo build --manifest-path "$CORE/Cargo.toml" --release --target aarch64-apple-ios-sim
cargo build --manifest-path "$CORE/Cargo.toml" --release --target x86_64-apple-ios

mkdir -p "$BUILD/simulator"
xcrun lipo -create \
  "$CARGO_TARGET_DIR/aarch64-apple-ios-sim/release/libresearchfusion_core.a" \
  "$CARGO_TARGET_DIR/x86_64-apple-ios/release/libresearchfusion_core.a" \
  -output "$BUILD/simulator/libresearchfusion_core.a"

rm -rf "$BUILD/ResearchFusionCore.xcframework"
xcodebuild -create-xcframework \
  -library "$CARGO_TARGET_DIR/aarch64-apple-ios/release/libresearchfusion_core.a" \
  -headers "$CORE/include" \
  -library "$BUILD/simulator/libresearchfusion_core.a" \
  -headers "$CORE/include" \
  -output "$BUILD/ResearchFusionCore.xcframework"

echo ""
echo "完成：$BUILD/ResearchFusionCore.xcframework"
echo "现在可以打开 $ROOT/ResearchFusion.xcodeproj"
