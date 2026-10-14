"""Test package: put the repo root and "py files/" on sys.path, matching how the code is laid out."""
import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
for _p in (_ROOT, _ROOT / "py files"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))
