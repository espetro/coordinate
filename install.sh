#!/bin/sh
# Install a coordinate release binary into ~/.local/bin (or --prefix).
# Usage: install.sh [--prefix DIR] [--version vX.Y.Z] [--no-scripts]
# Requires: sh, curl (or wget), sha256sum (or shasum). No other dependencies.
# Also installs the helper scripts (seat, seat-install, guard, guard-install)
# from the same tag unless --no-scripts is given.
set -eu

REPO="espetro/coordinate"
PREFIX="${COORDINATE_PREFIX:-$HOME/.local/bin}"
VERSION=""
BASE_URL="${COORDINATE_DOWNLOAD_URL:-https://github.com/$REPO/releases/download}"
RAW_URL="${COORDINATE_RAW_URL:-https://raw.githubusercontent.com/$REPO}"
SCRIPTS="coordinate-seat coordinate-seat-install coordinate-guard coordinate-guard-install"

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --no-scripts) SCRIPTS=""; shift ;;
    -h|--help)
      echo "usage: install.sh [--prefix DIR] [--version vX.Y.Z] [--no-scripts]"
      exit 0 ;;
    *) echo "install.sh: unknown option: $1" >&2; exit 2 ;;
  esac
done

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS-$ARCH" in
  Darwin-arm64) TARGET="darwin-arm64" ;;
  Darwin-x86_64) TARGET="darwin-x64" ;;
  Linux-x86_64)
    # musl static binary runs everywhere, including glibc systems, and
    # avoids loader version requirements; prefer it unless asked otherwise
    TARGET="${COORDINATE_TARGET:-linux-x64-musl}" ;;
  *) echo "install.sh: unsupported platform: $OS $ARCH" >&2; exit 1 ;;
esac

fetch_stdout() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- "$1"
  else
    echo "install.sh: need curl or wget" >&2; exit 1
  fi
}

if [ -z "$VERSION" ]; then
  # resolve the latest release tag through the GitHub API; no gh needed
  LATEST="$(fetch_stdout "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
  if [ -z "$LATEST" ]; then
    echo "install.sh: could not resolve latest release; pass --version vX.Y.Z" >&2
    exit 2
  fi
  VERSION="$LATEST"
fi

NAME="coordinate-${VERSION#v}-${TARGET}"
URL="$BASE_URL/$VERSION/$NAME"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    echo "install.sh: need curl or wget" >&2; exit 1
  fi
}

echo "fetching $URL"
fetch "$URL" "$TMP/$NAME"
fetch "$URL.sha256" "$TMP/$NAME.sha256"

VERIFY="$(cd "$TMP" && sha256sum -c -- "$NAME.sha256" 2>/dev/null)" || VERIFY="$(cd "$TMP" && shasum -a 256 -c "$NAME.sha256")"
echo "${VERIFY:-checksum verified}"

mkdir -p "$PREFIX"
# Never overwrite the binary in place: macOS SIGKILLs new execs of a binary
# whose pages are rewritten while a running process still has it mapped.
# Copy the old binary aside for rollback, then swap in the new one with an
# atomic rename from the same directory.
if [ -x "$PREFIX/coordinate" ]; then
  OLDVER="$("$PREFIX/coordinate" --version 2>/dev/null | sed 's/^coordinate //' | tr -c 'A-Za-z0-9._-' '_' || true)"
  cp "$PREFIX/coordinate" "$PREFIX/coordinate-${OLDVER:-unknown}.bak" 2>/dev/null || true
fi
cp "$TMP/$NAME" "$PREFIX/.coordinate.staged.$$"
chmod 0755 "$PREFIX/.coordinate.staged.$$"
mv -f "$PREFIX/.coordinate.staged.$$" "$PREFIX/coordinate"
echo "installed: $PREFIX/coordinate"

# Helper scripts ship from the same tag via raw.githubusercontent.com. They
# are best-effort: the binary stands alone, scripts only add the seat wrapper
# and guard hook installers.
if [ -n "$SCRIPTS" ]; then
  for s in $SCRIPTS; do
    if fetch "$RAW_URL/$VERSION/scripts/$s" "$TMP/$s" 2>/dev/null && [ -s "$TMP/$s" ]; then
      cp "$TMP/$s" "$PREFIX/.coordinate-script.staged.$$"
      chmod 0755 "$PREFIX/.coordinate-script.staged.$$"
      mv -f "$PREFIX/.coordinate-script.staged.$$" "$PREFIX/$s"
      echo "installed: $PREFIX/$s"
    else
      echo "install.sh: warning: could not fetch $s (helper scripts optional; retry with --version or fetch from the repo)" >&2
    fi
  done
fi

"$PREFIX/coordinate" --help >/dev/null
echo "coordinate --help: ok"
echo "next: run '$PREFIX/coordinate setup' to see what is left to wire up"
