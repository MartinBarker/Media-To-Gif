#!/usr/bin/env python3
"""
Fetch movie metadata from TMDB and generate movie_info.json.

Usage:
    python fetch_movie_info.py --tmdb-id 557 --output /path/to/movie_info.json
    python fetch_movie_info.py --tmdb-id 557 --output /path/to/movie_info.json --api-key YOUR_KEY

Requires TMDB API key set as TMDB_API_KEY environment variable or passed via --api-key.
"""

import os
import sys
import json
import argparse
import requests

TMDB_BASE_URL = "https://api.themoviedb.org/3"


def fetch_movie_details(tmdb_id, api_key):
    """Fetch movie details from TMDB."""
    url = f"{TMDB_BASE_URL}/movie/{tmdb_id}"
    params = {"api_key": api_key, "language": "en-US"}
    resp = requests.get(url, params=params, timeout=15)
    resp.raise_for_status()
    return resp.json()


def fetch_movie_credits(tmdb_id, api_key):
    """Fetch movie credits (cast) from TMDB."""
    url = f"{TMDB_BASE_URL}/movie/{tmdb_id}/credits"
    params = {"api_key": api_key, "language": "en-US"}
    resp = requests.get(url, params=params, timeout=15)
    resp.raise_for_status()
    return resp.json()


def build_movie_info(tmdb_id, api_key, max_cast=10):
    """Build the movie_info.json structure from TMDB data."""
    details = fetch_movie_details(tmdb_id, api_key)
    credits = fetch_movie_credits(tmdb_id, api_key)

    title = details.get("title", "")
    release_date = details.get("release_date", "")
    year = release_date[:4] if release_date else ""
    genres = [g["name"] for g in details.get("genres", [])]
    cast = [c["name"] for c in credits.get("cast", [])[:max_cast]]

    # Director(s) from crew
    directors = [
        c["name"]
        for c in credits.get("crew", [])
        if c.get("job") == "Director"
    ]

    # Build essential tags: title, title + year
    title_lower = title.lower().replace(":", "").strip()
    essential_tags = [title_lower]
    if year:
        essential_tags.append(f"{title_lower} {year}")

    # Build general tags: director(s) + "movie"
    tags = [d.lower() for d in directors] + ["movie"]

    info = {
        "tmdb_id": tmdb_id,
        "title": title,
        "release_date": release_date,
        "genres": genres,
        "cast": cast,
        "essential tags": essential_tags,
        "tags": tags,
    }

    return info


def main():
    parser = argparse.ArgumentParser(
        description="Fetch movie metadata from TMDB and generate movie_info.json"
    )
    parser.add_argument("--tmdb-id", type=int, required=True, help="TMDB movie ID")
    parser.add_argument("--output", required=True, help="Output path for movie_info.json")
    parser.add_argument("--api-key", default=None, help="TMDB API key (or set TMDB_API_KEY env var)")
    parser.add_argument("--max-cast", type=int, default=10, help="Max number of cast members (default: 10)")
    args = parser.parse_args()

    api_key = args.api_key or os.environ.get("TMDB_API_KEY")
    if not api_key:
        print("Error: TMDB API key required. Set TMDB_API_KEY env var or use --api-key.")
        sys.exit(1)

    print(f"Fetching movie info for TMDB ID {args.tmdb_id}...")
    info = build_movie_info(args.tmdb_id, api_key, args.max_cast)

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(info, f, indent=2, ensure_ascii=False)

    print(f"Title:    {info['title']}")
    print(f"Year:     {info['release_date'][:4]}")
    print(f"Genres:   {', '.join(info['genres'])}")
    print(f"Cast:     {', '.join(info['cast'])}")
    print(f"Saved to: {args.output}")


if __name__ == "__main__":
    main()
