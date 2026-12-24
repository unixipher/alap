#!/bin/sh
# Builds and starts Alap at http://localhost:5173
cd "$(dirname "$0")" || exit 1
PATH="/opt/homebrew/opt/rustup/bin:$PATH"
./get-captions.sh || echo "Live captions will not work until this can be loaded."
# Each account gets its own key for recordings, made from this secret. Keep it: without it, old recordings stay locked.
if ! grep -q "^RECORDING_SECRET=" .env 2>/dev/null; then
  printf '\nRECORDING_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
fi
exec cargo run --release --manifest-path server/Cargo.toml
