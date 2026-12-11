#!/bin/sh
# Rebuild app.js from source (needs bun: https://bun.sh). Run from this folder.
set -e
bun build src/app.ts --outfile ../app.js --format esm --target browser --minify
bun build src/animate/main.ts --outfile ../animate.js --format esm --target browser --minify
echo "Built ../app.js — bump VERSION in ../sw.js so tablets pick up the update."
