"""Export a PNG from the desktop app's SVG mark.

Usage: python scripts/make-icon.py <output.png> [size]
Regenerate native icons with the UI's Tauri CLI using ui/public/xitter-dl.svg.
"""

from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    source = root / "ui/public/xitter-dl.svg"
    tauri = root / "ui/node_modules/@tauri-apps/cli/tauri.js"
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("icon.png")
    size = int(sys.argv[2]) if len(sys.argv) > 2 else 1024
    with TemporaryDirectory() as directory:
        subprocess.run(
            ["node", tauri, "icon", source, "-o", directory, "-p", str(size)],
            check=True,
        )
        shutil.copyfile(Path(directory) / f"{size}x{size}.png", output)


if __name__ == "__main__":
    main()
