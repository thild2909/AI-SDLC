"""Print the ```bash setup fenced blocks of a Markdown file (in order); exit 1 when there is none."""
from __future__ import annotations

import re
import sys
from pathlib import Path

text = Path(sys.argv[1]).read_text(encoding="utf-8").replace("\r\n", "\n")
blocks = re.findall(r"^```bash[ \t]+setup[ \t]*\n(.*?)^```[ \t]*$", text, flags=re.M | re.S)
if not blocks:
    sys.exit(1)
print("\n".join(b.rstrip("\n") for b in blocks))
