<<comment
Generate GIFs from a media file and upload them to Giphy in one step.

Example:
./generate_and_upload.sh \
  "/mnt/d/movies/1. No Gifs Created/Speed Racer (2008) {tmdb-7459}/Speed Racer (2008) {tmdb-7459} [Bluray-1080p][Opus 5.1][AV1]-GanG.mkv" \
  7459

With reverse upload order:
./generate_and_upload.sh --reverse \
  "/mnt/d/movies/1. No Gifs Created/Speed Racer (2008) {tmdb-7459}/Speed Racer (2008) {tmdb-7459} [Bluray-1080p][Opus 5.1][AV1]-GanG.mkv" \
  7459

All generate_gifs.sh options are supported (--subtitles, --subtitle-track, --skip-gifs, etc.)
comment

#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Separate --reverse flag from the rest (it's for upload only)
REVERSE=""
GEN_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --reverse) REVERSE="--reverse" ;;
    *) GEN_ARGS+=("$arg") ;;
  esac
done

if [ "${#GEN_ARGS[@]}" -lt 2 ]; then
  echo "Usage: $0 [--reverse] <media_file> <tmdb_id> [generate_gifs options...]"
  echo ""
  echo "Runs generate_gifs.sh then upload_to_giphy.sh."
  echo "All generate_gifs.sh options are passed through."
  echo "Use --reverse to upload GIFs in reverse order."
  exit 1
fi

# The media file is always the first positional arg
MEDIA_FILE="${GEN_ARGS[0]}"

# Convert Windows paths to WSL if needed (same logic as generate_gifs.sh)
if [[ "$MEDIA_FILE" =~ ^[A-Za-z]:\\ ]]; then
  drive="${MEDIA_FILE:0:1}"
  drive=$(echo "$drive" | tr '[:upper:]' '[:lower:]')
  MEDIA_FILE="/mnt/$drive/${MEDIA_FILE:3}"
  MEDIA_FILE="${MEDIA_FILE//\\//}"
fi

MOVIE_DIR="$(dirname "$MEDIA_FILE")"

# --- Step 1: Generate GIFs ---
echo "=========================================="
echo " Step 1: Generating GIFs"
echo "=========================================="
"$SCRIPT_DIR/generate_gifs.sh" "${GEN_ARGS[@]}"

# --- Step 2: Upload to Giphy ---
echo ""
echo "=========================================="
echo " Step 2: Uploading to Giphy"
echo "=========================================="

MOVIE_INFO="$MOVIE_DIR/movie_info.json"
METADATA_JSON="$MOVIE_DIR/gifs_output/gifs_metadata.json"
GIFS_DIR="$MOVIE_DIR/gifs_output"

# Verify expected output files exist
if [ ! -f "$MOVIE_INFO" ]; then
  echo "Error: movie_info.json not found at: $MOVIE_INFO"
  exit 1
fi
if [ ! -f "$METADATA_JSON" ]; then
  echo "Error: gifs_metadata.json not found at: $METADATA_JSON"
  exit 1
fi

"$SCRIPT_DIR/upload_to_giphy.sh" $REVERSE "$MOVIE_INFO" "$METADATA_JSON" "$GIFS_DIR"

echo ""
echo "=========================================="
echo " Done! GIFs generated and uploaded."
echo "=========================================="
