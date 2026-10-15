"""Model artifact registry: artifacts/models/<kind>/<version>/ + registry.json (current versions).

Each version directory holds the model, its preprocessing, the feature schema, label mapping,
thresholds, training configuration, dataset / split identifiers and evaluation metrics, so the
serving process can load everything without retraining.
"""
from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from typing import Any

from ..config import resolve_path

ROOT = resolve_path("artifacts/models")


class MissingArtifact(FileNotFoundError):
    pass


def new_version(kind: str, payload: dict[str, Any]) -> str:
    h = hashlib.sha256(json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()[:8]
    return f"{kind}-{time.strftime('%Y%m%dT%H%M%S')}-{h}"


def _root(root: Path | None) -> Path:
    return Path(root) if root is not None else ROOT


def version_dir(kind: str, version: str, root: Path | None = None) -> Path:
    d = _root(root) / kind / version
    d.mkdir(parents=True, exist_ok=True)
    return d


def _registry_path(root: Path) -> Path:
    return root / "registry.json"


def set_current(kind: str, version: str, root: Path | None = None) -> None:
    p = _registry_path(_root(root))
    reg = json.loads(p.read_text()) if p.exists() else {}
    reg[kind] = version
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(reg, indent=1))


def current(kind: str, root: Path | None = None) -> Path:
    root = _root(root)
    p = _registry_path(root)
    if not p.exists():
        raise MissingArtifact(f"no model registry at {p}; train models first")
    reg = json.loads(p.read_text())
    if kind not in reg:
        raise MissingArtifact(f"no current '{kind}' model in {p}")
    d = root / kind / reg[kind]
    if not d.exists():
        raise MissingArtifact(f"registry points to missing directory {d}")
    return d


def write_json(d: Path, name: str, obj: Any) -> None:
    (d / name).write_text(json.dumps(obj, indent=1, default=str))


def read_json(d: Path, name: str) -> Any:
    p = d / name
    if not p.exists():
        raise MissingArtifact(f"missing artifact {p}")
    return json.loads(p.read_text())
