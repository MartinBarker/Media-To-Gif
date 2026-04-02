<<comment
Example run:
./upload_to_giphy.sh \
  "/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/movie_info.json" \
  "/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/gifs_output/gifs_metadata.json" \
  "/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/gifs_output"

Reverse order:
./upload_to_giphy.sh --reverse \
  "/mnt/q/movies/2. Ready to Upload/Avatar The Way Of Water (2022) [1080p] [WEBRip] [5.1] [YTS.MX]/movie_info.json" \
  "/mnt/q/movies/2. Ready to Upload/Avatar The Way Of Water (2022) [1080p] [WEBRip] [5.1] [YTS.MX]/gifs_output/gifs_metadata.json" \
  "/mnt/q/movies/2. Ready to Upload/Avatar The Way Of Water (2022) [1080p] [WEBRip] [5.1] [YTS.MX]/gifs_output"


comment

#
#!/bin/bash
set -euo pipefail

# Parse --reverse flag
REVERSE=""
POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    --reverse) REVERSE="--reverse" ;;
    *) POSITIONAL+=("$arg") ;;
  esac
done

if [ "${#POSITIONAL[@]}" -ne 3 ]; then
  echo "Usage: $0 [--reverse] <movie_info.json> <gifs_metadata.json> <gifs_output_dir>"
  echo ""
  echo "Arguments:"
  echo "  movie_info.json    - JSON file with movie title, tags, cast, etc."
  echo "  gifs_metadata.json - JSON file with subtitle/quote info per GIF"
  echo "  gifs_output_dir    - Directory containing the GIF files (with optional batch_* subfolders)"
  echo ""
  echo "Flags:"
  echo "  --reverse          - Process folders and GIFs in reverse order"
  echo ""
  echo "Example:"
  echo "  $0 \\"
  echo "    \"/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/movie_info.json\" \\"
  echo "    \"/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/gifs_output/gifs_metadata.json\" \\"
  echo "    \"/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/gifs_output\""
  exit 1
fi

MOVIE_INFO="${POSITIONAL[0]}"
METADATA="${POSITIONAL[1]}"
GIFS_DIR="${POSITIONAL[2]}"

# Convert Windows paths (Q:\...) to WSL paths (/mnt/q/...) if needed
convert_path() {
  local p="$1"
  if [[ "$p" =~ ^[A-Za-z]:\\ ]]; then
    local drive="${p:0:1}"
    drive=$(echo "$drive" | tr '[:upper:]' '[:lower:]')
    p="/mnt/$drive/${p:3}"
    p="${p//\\//}"
  fi
  echo "$p"
}

MOVIE_INFO="$(convert_path "$MOVIE_INFO")"
METADATA="$(convert_path "$METADATA")"
GIFS_DIR="$(convert_path "$GIFS_DIR")"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "Movie info:    $MOVIE_INFO"
echo "Metadata:      $METADATA"
echo "GIFs dir:      $GIFS_DIR"
echo "Reverse:       ${REVERSE:-no}"
echo "Collection:    (derived from movie_info.json)"
echo ""

cd "$SCRIPT_DIR/giphy_upload_bot"
node index.js $REVERSE "$MOVIE_INFO" "$METADATA" "$GIFS_DIR"
