#!/bin/sh
# Xcode Cloud：克隆后、xcodebuild 前重建共享 Rust 核心。
# 工程链接的是 ios/ResearchFusionCore/build/ResearchFusionCore.xcframework，
# 该目录被 .gitignore 忽略，云端全新克隆里不存在；不在这里生成就会报
# "There is no XCFramework found at ..."。
set -eu

REPO_ROOT="${CI_PRIMARY_REPOSITORY_PATH:-$(cd "$(dirname "$0")/../.." && pwd)}"

if ! command -v cargo >/dev/null 2>&1; then
  echo "安装 Rust 工具链（rustup，minimal stable）…"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --profile minimal --default-toolchain stable
fi
# shellcheck disable=SC1091
. "$HOME/.cargo/env"

# Xcode Cloud 构建机在境外：预先放一个不含镜像的 cargo 配置，
# 避免 ios/scripts/build-rust.sh 自动写入国内 rsproxy 镜像。
mkdir -p "$HOME/.cargo"
if [ ! -f "$HOME/.cargo/config.toml" ] && [ ! -f "$HOME/.cargo/config" ]; then
  printf '[net]\ngit-fetch-with-cli = true\n' > "$HOME/.cargo/config.toml"
fi

cd "$REPO_ROOT/ios"
zsh scripts/build-rust.sh