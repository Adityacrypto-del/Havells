"""Streaming loaders for the official UOEMD and ESTOGU motor datasets."""
from __future__ import annotations

import csv
import re
from dataclasses import dataclass
from datetime import datetime
from itertools import chain
from pathlib import Path
from statistics import median
from typing import Iterator

import numpy as np
from scipy.signal import resample

from feature_engineering import extract_feature_vector


@dataclass
class DatasetSample:
    features: dict[str, float]
    raw_signal: np.ndarray
    label: str
    recording_id: str
    operating_frequency: float | None = None
    operating_load: str | None = None


ESTOGU_LABELS = {
    "N": "healthy",
    "BB": "bearing",
    "BR": "bearing",
    "RB3": "rotor",
    "RB5": "rotor",
    "SW": "stator",
}

UOEMD_FAMILY_LABELS = {
    "R": "rotor",
    "S": "stator",
    "V": "electrical",
    "B": "imbalance",
    "K": "rotor",
}

UOEMD_SUBTYPE_LABELS = {
    "U": "imbalance",
    "M": "imbalance",
    "B": "bearing",
    "R": "rotor",
    "A": "rotor",
    "W": "stator",
}


def load_estogu(
    root: str | Path,
    setup: str = "both",
    window_seconds: float = 1.0,
    max_files_per_class: int = 8,
    max_windows_per_file: int = 10,
    sample_rate: float | None = None,
    raw_window_samples: int = 4096,
) -> Iterator[DatasetSample]:
    """Read ESTOGU CSVs from an extracted official archive."""
    root_path = Path(root)
    setup_dirs = {
        "with_driver": ["With_Driver", "With_Driver_Dataset"],
        "without_driver": ["Without_Driver"],
        "both": ["With_Driver", "With_Driver_Dataset", "Without_Driver"],
    }
    if setup not in setup_dirs:
        raise ValueError("ESTOGU setup must be with_driver, without_driver, or both")

    yield from _load_csv_tree(
        root_path,
        setup_dirs[setup],
        window_seconds,
        max_files_per_class,
        max_windows_per_file,
        sample_rate,
        _estogu_label,
        _estogu_channels,
        raw_window_samples,
    )


def load_uoemd(
    root: str | Path,
    window_seconds: float = 1.0,
    max_files_per_class: int = 8,
    max_windows_per_file: int = 10,
) -> Iterator[DatasetSample]:
    """Read UOEMD-VAFCVS CSV recordings from an extracted official archive."""
    yield from _load_csv_tree(
        Path(root),
        None,
        window_seconds,
        max_files_per_class,
        max_windows_per_file,
        42_000.0,
        _uoemd_label,
        _uoemd_channels,
        None,
    )


def _load_csv_tree(
    root: Path,
    included_dirs: list[str] | None,
    window_seconds: float,
    max_files_per_class: int,
    max_windows_per_file: int,
    sample_rate: float | None,
    label_for_path,
    channels_for_row,
    raw_window_samples: int | None,
) -> Iterator[DatasetSample]:
    if not root.exists():
        raise FileNotFoundError(f"Dataset directory does not exist: {root}")
    if window_seconds <= 0:
        raise ValueError("window_seconds must be greater than zero")
    if max_files_per_class < 0 or max_windows_per_file < 0:
        raise ValueError("file and window limits must be zero (unlimited) or positive")

    search_roots = [root]
    if included_dirs is not None:
        search_roots = []
        for folder in included_dirs:
            if root.name.casefold() == folder.casefold():
                search_roots.append(root)
            search_roots.extend(
                path for path in root.rglob(folder) if path.is_dir()
            )
        if not search_roots:
            raise FileNotFoundError(
                f"No expected dataset folders found under {root}: {', '.join(included_dirs)}"
            )

    files_by_label: dict[str, dict[str, list[Path]]] = {}
    for search_root in search_roots:
        for path in sorted(search_root.rglob("*.csv")):
            label = label_for_path(path)
            if label is not None:
                setup_name = next(
                    (name for name in (included_dirs or [])
                     if name.casefold() in {part.casefold() for part in path.parts}),
                    "dataset",
                )
                files_by_label.setdefault(label, {}).setdefault(setup_name, []).append(path)

    if not files_by_label:
        raise ValueError(
            f"No recognized CSV recordings found under {root}. Check the extracted archive "
            "and the official filename conventions."
        )

    selected_files = []
    for label, setup_files in sorted(files_by_label.items()):
        setup_names = sorted(setup_files)
        ordered_paths = [
            setup_files[setup_name][index]
            for index in range(max((len(paths) for paths in setup_files.values()), default=0))
            for setup_name in setup_names
            if index < len(setup_files[setup_name])
        ]
        selected_paths = ordered_paths[:max_files_per_class or None]
        selected_files.extend((label, path) for path in selected_paths)

    for label, path in selected_files:
        yield from _read_recording(
            path,
            label,
            window_seconds,
            max_windows_per_file,
            sample_rate,
            channels_for_row,
            raw_window_samples,
        )


def _read_recording(
    path: Path,
    label: str,
    window_seconds: float,
    max_windows: int,
    configured_sample_rate: float | None,
    channels_for_row,
    raw_window_samples: int | None,
) -> Iterator[DatasetSample]:
    with path.open("r", newline="", encoding="utf-8-sig") as stream:
        rows = csv.reader(stream)
        first_rows = []
        timestamps = []
        for row in rows:
            parsed = _numeric_row(row)
            if parsed is None:
                continue
            first_rows.append(parsed)
            if len(parsed) >= 8:
                timestamps.append(parsed[0])
            if len(first_rows) >= 256:
                break

        if not first_rows:
            return
        if configured_sample_rate is None:
            intervals = np.diff(timestamps)
            intervals = intervals[np.isfinite(intervals) & (intervals > 0)]
            if not len(intervals):
                raise ValueError(
                    f"Could not infer sample rate from timestamps in {path}; "
                    "pass --sample-rate explicitly."
                )
            rate = 1.0 / median(intervals.tolist())
        else:
            rate = configured_sample_rate

        window_size = max(1, int(round(rate * window_seconds)))
        buffered: list[list[float]] = []
        windows_read = 0
        for row in chain(first_rows, (_numeric_row(row) for row in rows)):
            if row is None:
                continue
            channel_values = channels_for_row(row)
            if channel_values is None:
                continue
            buffered.append(channel_values)
            if len(buffered) == window_size:
                channels = _columns_to_channels(buffered, path)
                feature_vector = extract_feature_vector(channels, rate)
                raw_signal = np.asarray(list(channels.values()), dtype=np.float32)
                if raw_window_samples is not None and raw_signal.shape[1] != raw_window_samples:
                    raw_signal = resample(raw_signal, raw_window_samples, axis=-1).astype(np.float32)
                frequency, load = _estogu_operating_condition(path)
                yield DatasetSample(
                    features={
                        name: float(value) if np.isfinite(value) else 0.0
                        for name, value in feature_vector.items()
                    },
                    raw_signal=raw_signal,
                    label=label,
                    recording_id=str(path.resolve()),
                    operating_frequency=frequency,
                    operating_load=load,
                )
                windows_read += 1
                buffered.clear()
                if max_windows and windows_read >= max_windows:
                    return


def _numeric_row(row: list[str]) -> list[float] | None:
    try:
        values = [float(value.strip()) for value in row]
    except (ValueError, TypeError):
        if not row:
            return None
        try:
            timestamp = datetime.fromisoformat(row[0].strip()).timestamp()
            values = [timestamp, *(float(value.strip()) for value in row[1:])]
        except (ValueError, TypeError, OverflowError):
            return None
    if not values or not np.all(np.isfinite(values)):
        return None
    return values


def _estogu_label(path: Path) -> str | None:
    match = re.match(r"^(N|BB|BR|RB3|RB5|SW)_", path.stem, flags=re.IGNORECASE)
    return ESTOGU_LABELS.get(match.group(1).upper()) if match else None


def _estogu_operating_condition(path: Path) -> tuple[float | None, str | None]:
    match = re.match(r"^(?:N|BB|BR|RB3|RB5|SW)_(\d+)_(\d+(?:\.\d+)?)$",
                     path.stem, flags=re.IGNORECASE)
    if not match:
        return None, None
    return float(match.group(2)), match.group(1)


def _uoemd_label(path: Path) -> str | None:
    match = re.search(r"([A-Z])-([A-Z])-([1-8])-([01])", path.stem.upper())
    if not match:
        return None
    first_code, second_code = match.group(1), match.group(2)
    if first_code == "H" and second_code == "H":
        return "healthy"
    return UOEMD_SUBTYPE_LABELS.get(second_code) or UOEMD_FAMILY_LABELS.get(first_code)


def _estogu_channels(row: list[float]) -> list[float] | None:
    if len(row) < 8:
        return None
    return row[1:8]


def _uoemd_channels(row: list[float]) -> list[float] | None:
    if len(row) < 5:
        return None
    return row[:5]


def _columns_to_channels(rows: list[list[float]], path: Path) -> dict[str, np.ndarray]:
    values = np.asarray(rows, dtype=float)
    if values.shape[1] == 7:
        names = (
            "vibration_x", "vibration_y", "vibration_z",
            "current_a", "current_b", "current_c", "voltage_ab",
        )
    elif values.shape[1] == 5:
        names = ("vibration_x", "acoustic", "vibration_y", "vibration_z", "temperature")
    else:
        raise ValueError(f"Unexpected signal-column count in {path}: {values.shape[1]}")
    return {name: values[:, index] for index, name in enumerate(names)}