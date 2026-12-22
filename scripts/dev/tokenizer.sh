#!/bin/sh
# Downloads the tokenizer of DeepSeek at a fixed commit into tokenizers/, and checks it.
# Needed only to move to another version: the files are in the repository.
set -eu
cd "$(git rev-parse --show-toplevel)"
repo=https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214
commit=1589ebaad349c28fa53ee02584ff0b48c1728522
sha256=c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b
target=tokenizers/deepseek-v4.1-flash-1214
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for file in tokenizer.json tokenizer_config.json LICENSE; do
    curl -fsSL -o "$tmp/$file" "$repo/resolve/$commit/$file"
done
echo "$sha256  $tmp/tokenizer.json" | sha256sum -c -
mkdir -p "$target"
gzip -9n <"$tmp/tokenizer.json" >"$target/tokenizer.json.gz"
cp "$tmp/tokenizer_config.json" "$tmp/LICENSE" "$target/"
