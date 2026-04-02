#!/usr/bin/env python3
"""
Detect which actors appear in each GIF using face_recognition + TMDB actor photos.

Downloads reference photos of the cast from TMDB, then scans each GIF to identify
which actors appear in it. Results are stored in the 'actors' field of gifs_metadata.json.

Prerequisites:
    pip install face_recognition requests Pillow

Usage:
    python add_gif_actors.py --folder gifs_output --movie-info movie_info.json
    python add_gif_actors.py --folder gifs_output --movie-info movie_info.json --skip-existing
    python add_gif_actors.py --folder gifs_output --movie-info movie_info.json --tolerance 0.55
"""

import os
import sys
import json
import argparse
import requests
import io
import tempfile
from PIL import Image

try:
    import face_recognition
except ImportError:
    print("Error: face_recognition not installed. Install with:")
    print("  pip install face_recognition")
    print("  (requires dlib — see https://github.com/ageitgey/face_recognition#installation)")
    sys.exit(1)

TMDB_BASE_URL = "https://api.themoviedb.org/3"
TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/w185"


def get_cast_with_photos(movie_info_path, api_key):
    """Load cast from movie_info.json and fetch their TMDB profile photo URLs."""
    with open(movie_info_path, "r", encoding="utf-8") as f:
        movie_info = json.load(f)

    tmdb_id = movie_info.get("tmdb_id")
    cast_names = movie_info.get("cast", [])

    if not tmdb_id:
        print("Error: movie_info.json missing tmdb_id")
        return []

    # Fetch credits from TMDB to get profile_path for each cast member
    url = f"{TMDB_BASE_URL}/movie/{tmdb_id}/credits"
    params = {"api_key": api_key, "language": "en-US"}
    resp = requests.get(url, params=params, timeout=15)
    resp.raise_for_status()
    credits = resp.json()

    cast_photos = []
    tmdb_cast = {c["name"]: c for c in credits.get("cast", [])}

    for name in cast_names:
        entry = tmdb_cast.get(name)
        if entry and entry.get("profile_path"):
            photo_url = TMDB_IMAGE_BASE + entry["profile_path"]
            cast_photos.append({"name": name, "photo_url": photo_url})
        else:
            print(f"  No photo found for {name}, skipping face reference.")

    return cast_photos


def download_and_encode_faces(cast_photos, cache_dir):
    """Download actor photos and compute face encodings. Returns list of (name, encoding)."""
    encodings = []
    os.makedirs(cache_dir, exist_ok=True)

    for actor in cast_photos:
        name = actor["name"]
        safe_name = name.replace(" ", "_").replace("/", "_")
        cache_path = os.path.join(cache_dir, f"{safe_name}.jpg")

        # Download if not cached
        if not os.path.exists(cache_path):
            print(f"  Downloading reference photo for {name}...")
            resp = requests.get(actor["photo_url"], timeout=15)
            resp.raise_for_status()
            with open(cache_path, "wb") as f:
                f.write(resp.content)

        # Load and encode face
        img = face_recognition.load_image_file(cache_path)
        face_encs = face_recognition.face_encodings(img)
        if face_encs:
            encodings.append((name, face_encs[0]))
            print(f"  Encoded face for {name}")
        else:
            print(f"  WARNING: No face detected in reference photo for {name}")

    return encodings


def extract_frames_from_gif(gif_path, max_frames=5):
    """Extract evenly-spaced frames from a GIF as numpy arrays."""
    frames = []
    try:
        with Image.open(gif_path) as img:
            n_frames = getattr(img, "n_frames", 1)
            if n_frames <= max_frames:
                indices = range(n_frames)
            else:
                step = n_frames / max_frames
                indices = [int(i * step) for i in range(max_frames)]

            for idx in indices:
                img.seek(idx)
                rgb = img.convert("RGB")
                # Save to temp file for face_recognition (it needs a file path or numpy array)
                import numpy as np
                frames.append(np.array(rgb))
    except Exception as e:
        print(f"  Error reading {gif_path}: {e}")
    return frames


def detect_actors_in_gif(gif_path, known_encodings, tolerance=0.6):
    """Detect which known actors appear in a GIF. Returns list of actor names."""
    frames = extract_frames_from_gif(gif_path, max_frames=5)
    if not frames:
        return []

    found_actors = set()
    known_names = [name for name, _ in known_encodings]
    known_encs = [enc for _, enc in known_encodings]

    for frame in frames:
        face_locations = face_recognition.face_locations(frame, model="hog")
        if not face_locations:
            continue

        face_encs = face_recognition.face_encodings(frame, face_locations)
        for face_enc in face_encs:
            matches = face_recognition.compare_faces(known_encs, face_enc, tolerance=tolerance)
            for i, match in enumerate(matches):
                if match:
                    found_actors.add(known_names[i])

    return sorted(found_actors)


def find_gif_path(filename, folder_path):
    """Find a GIF file, checking root and batch subfolders."""
    direct = os.path.join(folder_path, filename)
    if os.path.exists(direct):
        return direct

    for item in os.listdir(folder_path):
        subfolder = os.path.join(folder_path, item)
        if os.path.isdir(subfolder):
            candidate = os.path.join(subfolder, filename)
            if os.path.exists(candidate):
                return candidate

    return None


def process_gifs(folder_path, movie_info_path, api_key, tolerance=0.6, skip_existing=False):
    """Main processing: load cast faces, scan GIFs, update metadata."""
    # Load metadata
    json_path = os.path.join(folder_path, "gifs_metadata.json")
    if not os.path.exists(json_path):
        print(f"Error: gifs_metadata.json not found in {folder_path}")
        return

    with open(json_path, "r", encoding="utf-8") as f:
        metadata = json.load(f)

    # Get cast photos from TMDB
    print("Fetching cast photos from TMDB...")
    cast_photos = get_cast_with_photos(movie_info_path, api_key)
    if not cast_photos:
        print("No cast photos available. Cannot perform face recognition.")
        return

    # Download and encode reference faces
    cache_dir = os.path.join(folder_path, ".face_cache")
    print("Building face encodings for cast...")
    known_encodings = download_and_encode_faces(cast_photos, cache_dir)
    if not known_encodings:
        print("No face encodings could be generated. Aborting.")
        return

    print(f"\nReady to scan {len(metadata)} GIFs with {len(known_encodings)} actor references.")
    print(f"Tolerance: {tolerance}")
    print("-" * 60)

    total = len(metadata)
    processed = 0
    skipped = 0

    for filename, data in metadata.items():
        if skip_existing and data.get("actors"):
            skipped += 1
            continue

        gif_path = find_gif_path(filename, folder_path)
        if not gif_path:
            print(f"  GIF not found: {filename}")
            continue

        processed += 1
        print(f"[{processed}/{total}] {filename[:60]}...")

        actors = detect_actors_in_gif(gif_path, known_encodings, tolerance)
        data["actors"] = actors

        if actors:
            print(f"    -> {', '.join(actors)}")
        else:
            print(f"    -> (no actors detected)")

        # Save after each update
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(metadata, f, indent=2, ensure_ascii=False)

    print("-" * 60)
    print(f"Done! Processed: {processed}, Skipped: {skipped}")
    print(f"Metadata saved to: {json_path}")


def main():
    parser = argparse.ArgumentParser(
        description="Detect actors in GIFs using face recognition + TMDB cast photos."
    )
    parser.add_argument("--folder", required=True, help="Path to GIFs folder with gifs_metadata.json")
    parser.add_argument("--movie-info", required=True, help="Path to movie_info.json")
    parser.add_argument("--api-key", default=None, help="TMDB API key (or set TMDB_API_KEY env var)")
    parser.add_argument("--tolerance", type=float, default=0.6,
                        help="Face matching tolerance — lower is stricter (default: 0.6)")
    parser.add_argument("--skip-existing", action="store_true",
                        help="Skip GIFs that already have actors detected")
    args = parser.parse_args()

    api_key = args.api_key or os.environ.get("TMDB_API_KEY")
    if not api_key:
        print("Error: TMDB API key required. Set TMDB_API_KEY env var or use --api-key.")
        sys.exit(1)

    if not os.path.exists(args.folder):
        print(f"Error: Folder not found: {args.folder}")
        sys.exit(1)

    if not os.path.exists(args.movie_info):
        print(f"Error: movie_info.json not found: {args.movie_info}")
        sys.exit(1)

    process_gifs(args.folder, args.movie_info, api_key, args.tolerance, args.skip_existing)


if __name__ == "__main__":
    main()
