"""Check the Git index before sharing the bridge. No network, no file content in messages."""
import os
import re
import subprocess
import sys
from pathlib import Path
from unicodedata import normalize
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
ALLOWED = frozenset("""
.gitignore README.md README.ko.md SECURITY.md LICENSE LICENSE.md
bridge.ts catalog.ts dag-files.ts dag-model.ts dag-panel.ts integration.ts workflow.ts
coordinator.ts coordinator.test.ts validation.ts
bridge.test.ts bridge.process.test.ts dag-panel.test.ts integration.test.ts routing.test.ts workflow.test.ts
package.json bun.lock tsconfig.json install-bridge.py scripts/check-public.py
support/install-lsp.sh support/lsp/package.json support/lsp/package-lock.json tests/installer.py
""".split())
REQUIRED = ALLOWED - {"LICENSE", "LICENSE.md"}
RULES = {
    "local user path": r"(?i)(?:/(?:Users|home|private/var/folders|var/folders|root)/[^/\s]+|[a-z]:\\+Users\\+[^\\\s]+)",
    "T3 run link or private thread": r"(?i)(?:t3-thread://v\d+/|mcp:launch:[0-9a-f]{12,}|omo-thread://v\d+/|(?:node|thread):delegated-task:command%3Amcp%3A[0-9a-f]{8})",
    "specific device or session ID": r"(?i)\b(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{32})\b",
    "machine or LAN address": r"(?i)\b(?:[a-z0-9-]+\.local\b|(?:10|192\.168|172\.(?:1[6-9]|2[0-9]|3[01]))\.[0-9]{1,3}\.[0-9]{1,3}(?:\.[0-9]{1,3})?)",
    "email": r"(?i)[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}",
    "credential": r"(?:-----BEGIN (?:\w+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{20,}|(?i:bearer)\s+[A-Za-z0-9_=-]{12,})",
    "embedded credentials in URL": r"(?i)\w+://[^/\s@:]+:[^/\s@]+@",
}


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def decoded(text):
    # Paths in Markdown, JSON and exported URLs can be escaped more than once.
    for _ in range(3):
        text = normalize("NFKC", text).replace(r"\/", "/")
        yield text
        updated = unquote(text)
        if updated == text:
            break
        text = updated


def main():
    if Path(os.fsdecode(git("rev-parse", "--show-toplevel").strip())).resolve() != ROOT:
        sys.exit("Run in a Git checkout of the bridge.")
    files = set()
    errors = []
    for entry in git("ls-files", "--stage", "-z").split(b"\0"):
        if not entry:
            continue
        meta, raw_name = entry.split(b"\t", 1)
        mode, oid, stage = meta.split()
        name = os.fsdecode(raw_name)
        if name not in ALLOWED:
            errors.append("An unexpected path was staged. Inspect git status locally.")
            continue
        if mode not in (b"100644", b"100755") or stage != b"0":
            errors.append(name + " has an unexpected mode or merge conflict")
            continue
        files.add(name)
        content = git("cat-file", "blob", oid.decode("ascii"))
        if b"\0" in content or len(content) > 500_000:
            errors.append(name + " is binary or unexpectedly large")
            continue
        try:
            text = content.decode("utf-8")
        except UnicodeError:
            errors.append(name + " is not UTF-8 text")
            continue
        variants = tuple(decoded(text))
        for reason, pattern in RULES.items():
            if any(re.search(pattern, variant) for variant in variants):
                errors.append(name + " contains a possible " + reason)
    if REQUIRED - files:
        errors.append("Missing required sources: " + ", ".join(sorted(REQUIRED - files)))
    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        return 1
    print(f"Checked {len(files)} staged files. Scan history and review changes separately.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
