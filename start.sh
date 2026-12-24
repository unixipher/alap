#!/bin/sh
# Builds and starts Alap at http://localhost:5173
cd "$(dirname "$0")" || exit 1
PATH="/opt/homebrew/opt/rustup/bin:$PATH"
exec cargo run --release --manifest-path server/Cargo.toml
