#!/usr/bin/env bash
# Deploy one worker: ensure its KV namespace exists, deploy, then push secrets.
# Usage: scripts/deploy.sh <dir> <SECRET_NAME>=<ENV_VAR> ...
set -euo pipefail
dir="$1"; shift
cd "$dir"
name=$(node -e "const s=require('fs').readFileSync('wrangler.jsonc','utf8').replace(/^\s*\/\/.*$/mg,'');console.log(JSON.parse(s).name)")
kv_title="${name}-oauth"

npm ci --no-audit --no-fund

# 1. KV namespace for OAuth grants (created once, then reused).
kv_id=$(npx wrangler kv namespace list | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const n=JSON.parse(d.slice(d.indexOf('['))).find(x=>x.title==='$kv_title');console.log(n?n.id:'')})")
if [ -z "$kv_id" ]; then
  echo "Creating KV namespace $kv_title"
  npx wrangler kv namespace create "$kv_title" >/dev/null
  kv_id=$(npx wrangler kv namespace list | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const n=JSON.parse(d.slice(d.indexOf('['))).find(x=>x.title==='$kv_title');console.log(n?n.id:'')})")
fi
sed -i "s/\"id\": \"[^\"]*\"/\"id\": \"$kv_id\"/" wrangler.jsonc

# 2. Deploy the code.
npx wrangler deploy

# 3. Secrets (only the ones that are set).
node -e '
const out = {};
for (const pair of process.argv.slice(1)) {
  const [secret, envName] = pair.split("=");
  if (process.env[envName]) out[secret] = process.env[envName];
}
require("fs").writeFileSync("/tmp/secrets.json", JSON.stringify(out));
console.log("Secrets to set:", Object.keys(out).join(", ") || "(none)");
' "$@"
if [ "$(cat /tmp/secrets.json)" != "{}" ]; then npx wrangler secret bulk /tmp/secrets.json; fi
rm -f /tmp/secrets.json
