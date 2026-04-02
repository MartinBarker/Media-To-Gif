<<comment
Generate GIFs from a media file with AI descriptions and actor face recognition.

Example:
./generate_gifs.sh \
  "/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/Spider-Man.mkv" \
  557

With subtitle track selection:
./generate_gifs.sh \
  "/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/Spider-Man.mkv" \
  557 \
  --subtitle-track 3

With external SRT file:
./generate_gifs.sh \
  "/mnt/q/movies/2. Ready to Upload/Spiderman (2002) 1440p DTS 35mm Open Matte ENGLISH GERMAN/Spider-Man.mkv" \
  557 \
  --subtitles "/path/to/subtitles.srt"
comment

#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Load .env file from repo root (export vars, handles special characters in values)
if [ -f "$SCRIPT_DIR/.env" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    # Skip comments and blank lines
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ -z "${line// }" ]] && continue
    # Only process lines with KEY=VALUE format
    line="${line//$'\r'/}"
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*) ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      export "$key=$val"
    fi
  done < "$SCRIPT_DIR/.env"
fi

# --- Parse arguments ---
MEDIA_FILE=""
TMDB_ID=""
SUBTITLES_ARG=""
SUBTITLE_TRACK_ARG=""
SKIP_GIFS=false
SKIP_DESCRIPTIONS=false
SKIP_ACTORS=false

usage() {
  echo "Usage: $0 <media_file> <tmdb_id> [options]"
  echo ""
  echo "Arguments:"
  echo "  media_file              - Path to the movie/video file"
  echo "  tmdb_id                 - TMDB movie ID (e.g. 557 for Spider-Man)"
  echo ""
  echo "Options:"
  echo "  --subtitles <path>      - Path to external SRT subtitle file"
  echo "  --subtitle-track <n>    - Use embedded subtitle track by index"
  echo "  --skip-gifs             - Skip GIF generation (use existing GIFs)"
  echo "  --skip-descriptions     - Skip AI description generation"
  echo "  --skip-actors           - Skip actor face recognition"
  echo ""
  echo "Environment variables:"
  echo "  TMDB_API_KEY            - Required for fetching movie info and actor photos"
  exit 1
}

# Parse positional + optional args
POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --subtitles) SUBTITLES_ARG="$2"; shift 2 ;;
    --subtitle-track) SUBTITLE_TRACK_ARG="$2"; shift 2 ;;
    --skip-gifs) SKIP_GIFS=true; shift ;;
    --skip-descriptions) SKIP_DESCRIPTIONS=true; shift ;;
    --skip-actors) SKIP_ACTORS=true; shift ;;
    --help|-h) usage ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done

if [ "${#POSITIONAL[@]}" -lt 2 ]; then
  usage
fi

MEDIA_FILE="${POSITIONAL[0]}"
TMDB_ID="${POSITIONAL[1]}"

# Convert Windows paths to WSL if needed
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

MEDIA_FILE="$(convert_path "$MEDIA_FILE")"
if [ -n "$SUBTITLES_ARG" ]; then
  SUBTITLES_ARG="$(convert_path "$SUBTITLES_ARG")"
fi

# Verify media file exists
if [ ! -f "$MEDIA_FILE" ]; then
  echo "Error: Media file not found: $MEDIA_FILE"
  exit 1
fi

# Check TMDB API key
if [ -z "${TMDB_API_KEY:-}" ]; then
  echo "Error: TMDB_API_KEY environment variable is required."
  echo "Export it with: export TMDB_API_KEY=your_key_here"
  exit 1
fi

# Determine output paths
MOVIE_DIR="$(dirname "$MEDIA_FILE")"
OUTPUT_DIR="$MOVIE_DIR/gifs_output"
MOVIE_INFO="$MOVIE_DIR/movie_info.json"
METADATA_JSON="$OUTPUT_DIR/gifs_metadata.json"

# Activate venv if it exists
if [ -d "$SCRIPT_DIR/venv" ]; then
  source "$SCRIPT_DIR/venv/bin/activate"
fi

# ==========================================================================
# Preflight checks — verify all AI services work BEFORE doing any real work
# ==========================================================================
echo "Running preflight checks..."
echo ""

# Check 1: TMDB API
echo -n "  TMDB API... "
TMDB_TEST=$(python -c "
import requests, sys
r = requests.get('https://api.themoviedb.org/3/movie/550', params={'api_key': '$TMDB_API_KEY'}, timeout=10)
if r.status_code == 200:
    print('OK')
else:
    print(f'FAIL (HTTP {r.status_code})')
    sys.exit(1)
" 2>&1) || { echo "$TMDB_TEST"; echo "FATAL: TMDB API check failed. Check your TMDB_API_KEY."; exit 1; }
echo "$TMDB_TEST"

# Check 2: Ollama AI descriptions (skip check if --skip-descriptions)
if [ "$SKIP_DESCRIPTIONS" = true ]; then
  echo "  Ollama AI... SKIPPED (--skip-descriptions)"
else
  echo -n "  Ollama AI... "
  OLLAMA_TEST=$(python -c "
import requests, sys
try:
    r = requests.get('http://localhost:11434/api/tags', timeout=5)
    r.raise_for_status()
    models = [m.get('name','').split(':')[0] for m in r.json().get('models', [])]
    if 'llava' in models:
        print('OK (llava model found)')
    else:
        print(f'FAIL: llava model not found. Available: {models}')
        print('Run: ollama pull llava')
        sys.exit(1)
except requests.exceptions.ConnectionError:
    print('FAIL: Ollama not running. Start with: ollama serve')
    sys.exit(1)
" 2>&1) || { echo "$OLLAMA_TEST"; echo "FATAL: Ollama check failed. Fix the issue above and retry."; exit 1; }
  echo "$OLLAMA_TEST"
fi

# Check 3: face_recognition library (skip check if --skip-actors)
if [ "$SKIP_ACTORS" = true ]; then
  echo "  face_recognition... SKIPPED (--skip-actors)"
else
  echo -n "  face_recognition... "
  FACE_TEST=$(python -c "
import sys
try:
    import face_recognition
    print('OK')
except ImportError:
    print('FAIL: face_recognition not installed.')
    print('Run: pip install face_recognition')
    sys.exit(1)
" 2>&1) || { echo "$FACE_TEST"; echo "FATAL: face_recognition check failed. Fix the issue above and retry."; exit 1; }
  echo "$FACE_TEST"
fi

echo ""
echo "All preflight checks passed."
echo ""

echo "=========================================="
echo "Media2Gif — Full Pipeline"
echo "=========================================="
echo "Media:       $MEDIA_FILE"
echo "TMDB ID:     $TMDB_ID"
echo "Output dir:  $OUTPUT_DIR"
echo "Movie info:  $MOVIE_INFO"
echo "Metadata:    $METADATA_JSON"
echo "=========================================="
echo ""

# --- Step 1: Fetch movie info from TMDB ---
if [ -f "$MOVIE_INFO" ]; then
  echo "Step 1: movie_info.json already exists, skipping TMDB fetch."
  echo "        (Delete $MOVIE_INFO to re-fetch.)"
else
  echo "Step 1: Fetching movie info from TMDB..."
  echo "------------------------------------------"
  python "$SCRIPT_DIR/fetch_movie_info.py" \
    --tmdb-id "$TMDB_ID" \
    --output "$MOVIE_INFO"
  echo ""
  echo "Step 1 complete: movie_info.json created."
fi
echo ""

# --- Step 2: Generate GIFs ---
if [ "$SKIP_GIFS" = true ]; then
  echo "Step 2: Skipping GIF generation (--skip-gifs)."
else
  echo "Step 2: Generating GIFs (resumes from where it left off)..."
  echo "------------------------------------------"

  # Build subtitle args
  SUB_ARGS=""
  if [ -n "$SUBTITLES_ARG" ]; then
    SUB_ARGS="--subtitles $SUBTITLES_ARG"
  elif [ -n "$SUBTITLE_TRACK_ARG" ]; then
    SUB_ARGS="--subtitleTrack $SUBTITLE_TRACK_ARG"
  fi

  python "$SCRIPT_DIR/make_gifs.py" \
    --movie "$MEDIA_FILE" \
    $SUB_ARGS \
    --outputFolder "gifs_output" \
    --maxFilesize "15mb" \
    --quotes true \
    --saveJson \
    --checkHistory \
    --subtitleColor "white" \
    --textBorder 3 \
    --textPadding 15 \
    --bottomPadding 20 \
    --uppercase

  echo ""
  echo "Step 2 complete: GIFs generated."
fi
echo ""

# Verify gifs_metadata.json exists
if [ ! -f "$METADATA_JSON" ]; then
  echo "Error: gifs_metadata.json not found at $METADATA_JSON"
  echo "GIF generation may have failed or --saveJson was not used."
  exit 1
fi

# Verify that at least some GIFs have quotes (meaning subtitles were found)
QUOTE_COUNT=$(python -c "
import json, sys
with open('$METADATA_JSON', 'r', encoding='utf-8') as f:
    data = json.load(f)
count = sum(1 for v in data.values() if v.get('quote', '').strip())
print(count)
" 2>/dev/null || echo "0")

if [ "$QUOTE_COUNT" = "0" ]; then
  echo ""
  echo "Error: No quotes found in any GIF. Subtitles were not loaded."
  echo "Provide subtitles with one of:"
  echo "  --subtitles /path/to/file.srt"
  echo "  --subtitle-track <index>"
  echo ""
  echo "To list embedded subtitle tracks:"
  echo "  python $SCRIPT_DIR/make_gifs.py --movie \"$MEDIA_FILE\" --listSubtitleTracks"
  exit 1
fi
echo "Found quotes in $QUOTE_COUNT GIFs."

# --- Step 3: Add AI descriptions ---
if [ "$SKIP_DESCRIPTIONS" = true ]; then
  echo "Step 3: Skipping AI descriptions (--skip-descriptions)."
else
  echo "Step 3: Adding AI descriptions (skips already-described GIFs)..."
  echo "------------------------------------------"
  python "$SCRIPT_DIR/add_gif_descriptions.py" \
    --folder "$OUTPUT_DIR" \
    --skip-existing
  echo ""
  echo "Step 3 complete: AI descriptions added."
fi
echo ""

# --- Step 4: Actor face recognition ---
if [ "$SKIP_ACTORS" = true ]; then
  echo "Step 4: Skipping actor face recognition (--skip-actors)."
else
  echo "Step 4: Running actor face recognition (skips already-processed GIFs)..."
  echo "------------------------------------------"
  python "$SCRIPT_DIR/add_gif_actors.py" \
    --folder "$OUTPUT_DIR" \
    --movie-info "$MOVIE_INFO" \
    --skip-existing
  echo ""
  echo "Step 4 complete: Actor faces detected."
fi
echo ""

echo "=========================================="
echo "Pipeline complete!"
echo ""
echo "Output files:"
echo "  Movie info:  $MOVIE_INFO"
echo "  GIF metadata: $METADATA_JSON"
echo "  GIFs:        $OUTPUT_DIR/"
echo ""
echo "To upload to Giphy:"
echo "  $SCRIPT_DIR/upload_to_giphy.sh \\"
echo "    \"$MOVIE_INFO\" \\"
echo "    \"$METADATA_JSON\" \\"
echo "    \"$OUTPUT_DIR\""
echo "=========================================="
