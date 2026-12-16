#!/usr/bin/env python3
"""
Fetch and pack official open Doom 2D Forever assets (https://github.com/Doom2D/DF-Assets)
into ZIP/PK3 archives and a JSON manifest for the WebAssembly browser port.

Archive layout matches Doom2DF's SFS/WAD expectations (sfsZipFS.pas + wadreader.pas):
  - data/game.pk3
  - data/models/doomer.pk3
  - wads/standart.pk3
  - wads/shrshade.pk3
  - maps/megawads/doom2d.pk3
  - data/botlist.txt
  - data/botnames.txt
"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

DF_ASSETS_REPO = "https://github.com/Doom2D/DF-Assets.git"
# Matches official 0.667b-2026.01.03-1 release (Doom2D-Forever c97e369441)
DF_ASSETS_REF = "7130ffa585bf79d912de45bccf9243b6ecfb9cec"

# (lst_file, vfs_rel_path, compress)
PACK_SPECS = [
    ("game.lst", "data/game.pk3", True),
    ("doomer.lst", "data/models/doomer.pk3", True),
    ("standart.lst", "wads/standart.pk3", True),
    ("shrshade.lst", "wads/shrshade.pk3", True),
    ("doom2d.lst", "maps/megawads/doom2d.pk3", True),
]

PLAIN_FILES = [
    ("plain/botlist.txt", "data/botlist.txt"),
    ("plain/botnames.txt", "data/botnames.txt"),
]


def resolve_ci_path(base: Path, rel: str) -> Path:
    """Resolve a Windows-style relative path case-insensitively on Linux."""
    parts = [p for p in rel.replace("\\", "/").split("/") if p]
    cur = base
    for part in parts:
        candidate = cur / part
        if candidate.exists():
            cur = candidate
            continue
        found = None
        if cur.is_dir():
            lower = part.lower()
            for entry in cur.iterdir():
                if entry.name.lower() == lower:
                    found = entry
                    break
        if found is None:
            raise FileNotFoundError(f"Asset file not found: {base / rel}")
        cur = found
    return cur


def pack_lst_to_pk3(repo_dir: Path, lst_name: str, out_path: Path, compress: bool) -> int:
    lst_path = resolve_ci_path(repo_dir, lst_name)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    comp = zipfile.ZIP_DEFLATED if compress else zipfile.ZIP_STORED

    section = ""
    count = 0
    seen = set()

    with zipfile.ZipFile(out_path, "w", compression=comp, compresslevel=6) as zf:
        raw_lines = lst_path.read_bytes().decode("cp1251", errors="replace").splitlines()
        for raw_line in raw_lines:
            line = raw_line.strip()
            if not line or line.startswith("#") or line.startswith(";"):
                continue
            if line.startswith(":"):
                section = line[1:].strip().replace("\\", "/").strip("/")
                continue

            if "|" in line:
                src_rel, entry_name = line.split("|", 1)
                src_rel = src_rel.strip()
                entry_name = entry_name.strip()
            else:
                src_rel = line
                entry_name = Path(line.replace("\\", "/")).stem

            src_file = resolve_ci_path(repo_dir, src_rel)
            arc_name = f"{section}/{entry_name}" if section else entry_name
            arc_key = arc_name.lower()
            if arc_key in seen:
                continue
            seen.add(arc_key)

            # Use fixed timestamp for reproducible builds
            zi = zipfile.ZipInfo(arc_name, date_time=(2024, 1, 1, 0, 0, 0))
            zi.compress_type = comp
            zf.writestr(zi, src_file.read_bytes())
            count += 1

    return count


def build_nested_lsts(repo_dir: Path) -> int:
    """Mirror DF-Assets make.cmd: walk subdirectories bottom-up and pack every *.lst into <stem>.wad (ZIP)."""
    built = 0
    for root, _dirs, files in os.walk(repo_dir, topdown=False):
        root_path = Path(root)
        if root_path == repo_dir:
            continue
        for fname in sorted(files):
            if fname.lower().endswith(".lst"):
                lst_path = root_path / fname
                wad_out = root_path / (lst_path.stem + ".wad")
                pack_lst_to_pk3(root_path, fname, wad_out, compress=True)
                built += 1
    return built


def sha256_short(path: Path) -> str:
    h = hashlib.sha256()
    h.update(path.read_bytes())
    return h.hexdigest()[:16]


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch and pack Doom 2D Forever open DF-Assets")
    parser.add_argument("--out", default="web/public/assets", help="Output directory")
    parser.add_argument("--source", default="", help="Optional existing local DF-Assets checkout")
    parser.add_argument("--repo", default=DF_ASSETS_REPO, help="Git repository URL")
    parser.add_argument("--ref", default=DF_ASSETS_REF, help="Git commit/branch/tag to fetch from DF-Assets")
    args = parser.parse_args()

    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    tmp_dir = None
    try:
        if args.source:
            src_dir = Path(args.source).resolve()
            if not src_dir.is_dir():
                print(f"ERROR: --source directory does not exist: {src_dir}", file=sys.stderr)
                return 1
            tmp_dir = Path(tempfile.mkdtemp(prefix="d2df-assets-"))
            repo_dir = tmp_dir / "DF-Assets"
            shutil.copytree(src_dir, repo_dir, ignore=shutil.ignore_patterns(".git"))
        else:
            tmp_dir = Path(tempfile.mkdtemp(prefix="d2df-assets-"))
            repo_dir = tmp_dir / "DF-Assets"
            print(f"Fetching {args.repo} @ {args.ref} ...")
            repo_dir.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "init", "-q", str(repo_dir)], check=True)
            subprocess.run(["git", "-C", str(repo_dir), "remote", "add", "origin", args.repo], check=True)
            subprocess.run(
                ["git", "-C", str(repo_dir), "fetch", "--depth", "1", "origin", args.ref],
                check=True,
            )
            subprocess.run(["git", "-C", str(repo_dir), "checkout", "-q", "FETCH_HEAD"], check=True)

        nested_count = build_nested_lsts(repo_dir)
        print(f"  built {nested_count} nested sub-WADs (animated textures/sprites)")

        manifest_files = []

        for lst_name, rel_out, compress in PACK_SPECS:
            dest = out_dir / rel_out
            n_entries = pack_lst_to_pk3(repo_dir, lst_name, dest, compress)
            size = dest.stat().st_size
            print(f"  packed {rel_out:30s} ({n_entries:4d} entries, {size / 1024:8.1f} KB)")
            manifest_files.append({
                "vfsPath": "/" + rel_out,
                "url": rel_out,
                "size": size,
                "sha256": sha256_short(dest),
                "entries": n_entries,
            })

        for src_rel, rel_out in PLAIN_FILES:
            try:
                src_file = resolve_ci_path(repo_dir, src_rel)
            except FileNotFoundError:
                print(f"  warning: optional file missing: {src_rel}")
                continue
            dest = out_dir / rel_out
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_file, dest)
            size = dest.stat().st_size
            print(f"  copied {rel_out:30s} ({size:8d} bytes)")
            manifest_files.append({
                "vfsPath": "/" + rel_out,
                "url": rel_out,
                "size": size,
                "sha256": sha256_short(dest),
            })

        total_bytes = sum(item["size"] for item in manifest_files)
        manifest = {
            "version": 1,
            "source": args.repo,
            "totalBytes": total_bytes,
            "files": manifest_files,
        }
        manifest_path = out_dir / "manifest.json"
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        print(f"Done! Wrote {manifest_path} ({len(manifest_files)} files, {total_bytes / (1024 * 1024):.2f} MB total)")
        return 0
    finally:
        if tmp_dir and tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
