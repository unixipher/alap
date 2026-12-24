#!/bin/sh
# Gets the big files of the live captions: the speech engine and what it knows of English, 88 MB together.
# They are too big for git. Without them, everything except the captions works.
set -e
cd "$(dirname "$0")/web/captions"
SUMS="$(cat <<'EOF'
9c3a0caf3091c02b0027c5dfae4253bf9acecee3cd239008a46c0d6afe700b6a  english/engine.wasm
d4881c57449d581e0770fd53fa66c2fdc6cd167d92ece7c715e603defc96d9d4  english/encoder.onnx
455ba38466fce8d5a57e7db68a323b684079ca4d9e1dd93a740d9b2429aae3b1  english/decoder.onnx
d406f616736350e2a7df3e39398b78eb2fc1a2ca6973a19d3853fa3227e25b52  english/joiner.onnx
396dbeb5f4858875690716084f54e90d339679d0ba3e6b5b584f3d7589254d2d  english/tokens.txt
EOF
)"
right() { echo "$SUMS" | shasum -a 256 -c - >/dev/null 2>&1; }
right && exit 0

echo "Getting the files for live captions (about 60 MB)..."
new="$(mktemp -d)"
trap 'rm -rf "$new"' EXIT
MODEL=sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06
curl -fsSL -o "$new/engine.tgz" https://registry.npmjs.org/sherpa-onnx/-/sherpa-onnx-2.0.4.tgz
curl -fsSL -o "$new/model.tar.bz2" "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$MODEL.tar.bz2"
tar -xzf "$new/engine.tgz" -C "$new" package/sherpa-onnx-wasm-nodejs.wasm
tar -xjf "$new/model.tar.bz2" -C "$new"
mkdir -p english
cp "$new/package/sherpa-onnx-wasm-nodejs.wasm" english/engine.wasm
for file in encoder.onnx decoder.onnx joiner.onnx tokens.txt; do cp "$new/$MODEL/$file" english/; done
chmod 644 english/*
right || { echo "The files for live captions are not what we expected."; rm -r english; exit 1; }
