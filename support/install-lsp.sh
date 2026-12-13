#!/bin/sh
# Only the bridge's PATH is changed. Never replace a global wrapper or attach
# to a different application's existing daemon.
set -eu
umask 077
base=$(cd "$(dirname "$0")" && pwd)
root="$HOME/.local/share/omo-t3-bridge"
mkdir -p "$root"
version=5.3.0
dir="$root/typescript-$version"
node -e 'if (Number(process.versions.node.split(".")[0]) < 20) throw Error("Node 20 or newer required")'
test ! -L "$root" && test ! -L "$dir" || exit 1
if [ ! -e "$dir" ]; then
  staging=$(mktemp -d "$root/.typescript-XXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  cp "$base/lsp/package.json" "$base/lsp/package-lock.json" "$staging/"
  (cd "$staging" && npm ci --registry=https://registry.npmjs.org --ignore-scripts --no-audit --no-fund --fetch-retries 1 --fetch-timeout 20000)
  test ! -e "$dir"
  mv "$staging" "$dir"
  trap - EXIT
fi
cmp "$base/lsp/package-lock.json" "$dir/package-lock.json"
server="$dir/node_modules/typescript-language-server/lib/cli.mjs"
test -f "$server"
node="$dir/node_modules/.bin/tsserver"
test -x "$node"
"$dir/node_modules/.bin/typescript-language-server" --version
"$dir/node_modules/.bin/tsc" --version
mkdir -p "$dir/bin"
if [ ! -e "$dir/bin/typescript-language-server" ]; then
  python3 - "$dir" "$server" "$(command -v node)" <<'PY'
from pathlib import Path
import sys,shlex
out=Path(sys.argv[1])/'bin/typescript-language-server'
with out.open('x') as f:
    f.write('#!/bin/sh\nexec '+shlex.quote(sys.argv[3])+' '+shlex.quote(sys.argv[2])+' "$@"\n')
out.chmod(0o700)
PY
fi
test "$("$dir/bin/typescript-language-server" --version)" = "$version"
