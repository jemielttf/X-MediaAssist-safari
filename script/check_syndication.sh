#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/xma-canary.XXXXXXXX")
trap 'rm -rf "$work"' EXIT

# Compile only the resolver and its validation dependencies, without Xcode signing or gifski.
if ! xcrun swiftc -parse-as-library -target arm64-apple-macos14.0 \
    Shared/GIFConversionOptions.swift Native/MediaDownload.swift Native/SyndicationResolver.swift \
    script/SyndicationCanary.swift -o "$work/resolve"; then
    echo 'FAIL build_failed: Swift resolver compilation failed' >&2
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
        echo '### Syndication Canary — build_failed (Swift resolver)' >> "$GITHUB_STEP_SUMMARY"
    fi
    exit 1
fi

node script/check_syndication.mjs "$work/resolve"
