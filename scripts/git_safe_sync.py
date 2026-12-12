#!/usr/bin/env python3
"""Crash-proof, conflict-free Git sync & 3-way JSON merge engine for daily-price-calc.

Designed to keep local automation (`add_products.py`, `auto_push.ps1`, `sync_muse_sheet.py`)
and GitHub Actions (`daily-update.yml`) in sync without ever producing detached HEADs,
rebase pauses, stale-price overwrites, or committed conflict markers.

Uses Python standard library only so it runs cleanly in GitHub Actions without pip installs.
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import ctypes
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable, Iterator, Sequence

PROJECT_ROOT = Path(__file__).resolve().parent.parent
TAIPEI_TZ = timezone(timedelta(hours=8))

PRODUCTS_REL = "src/data/products.json"
URLS_REL = "scripts/urls.txt"
PRICE_HEALTH_REL = "scripts/price_health.json"
DEFAULT_MANAGED_FILES: tuple[str, ...] = (PRODUCTS_REL, URLS_REL)
MANAGED_DATA_SET: frozenset[str] = frozenset((PRODUCTS_REL, URLS_REL, PRICE_HEALTH_REL))

LOCK_REL = Path("scripts") / ".sync.lock"
DEFAULT_LOCK_STALE_SECONDS = 15 * 60
DEFAULT_INDEX_LOCK_STALE_SECONDS = 5 * 60

CONFLICT_MARKER_PREFIXES: tuple[str, ...] = ("<<<<<<<", "=======", ">>>>>>>")

# Volatile fields updated by automated daily price refreshes (`update_prices.py`).
PRICE_BUNDLE_KEYS: frozenset[str] = frozenset(
    {
        "coupang_price",
        "regular_price",
        "previous_price",
        "promo_tag",
        "promo_until",
        "image_url",
        "updated_at",
        "checked_at",
    }
)


class SafeSyncError(RuntimeError):
    """Raised when validation or git synchronization cannot proceed safely."""


class SyncLockBusyError(SafeSyncError):
    """Raised when another active process holds scripts/.sync.lock."""


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def resolve_cli_tool(name: str) -> str | None:
    """Resolve git / npm binary even under minimal Windows Task Scheduler PATH."""
    found = shutil.which(name)
    if found:
        return found
    if os.name == "nt":
        candidates_map: dict[str, tuple[Path, ...]] = {
            "git": (
                Path(r"C:\Program Files\Git\cmd\git.exe"),
                Path(r"C:\Program Files\Git\bin\git.exe"),
                Path(r"C:\Program Files (x86)\Git\cmd\git.exe"),
                Path.home() / "AppData" / "Local" / "Programs" / "Git" / "cmd" / "git.exe",
            ),
            "npm": (
                Path(r"C:\Program Files\nodejs\npm.cmd"),
                Path(r"C:\Program Files (x86)\nodejs\npm.cmd"),
                Path.home() / "AppData" / "Roaming" / "npm" / "npm.cmd",
            ),
        }
        for candidate in candidates_map.get(name, ()):
            if candidate.is_file():
                return str(candidate)
    return None


def build_tool_env(*tool_paths: str | None) -> dict[str, str]:
    """Ensure git/npm/node parent folders are on PATH and disable Astro telemetry."""
    env = os.environ.copy()
    env.setdefault("ASTRO_TELEMETRY_DISABLED", "1")
    extra_dirs: list[str] = []
    for tool_path in tool_paths:
        if not tool_path:
            continue
        parent = str(Path(tool_path).parent)
        if parent and parent != "." and parent not in extra_dirs:
            extra_dirs.append(parent)
    if extra_dirs:
        current_path = env.get("PATH", "")
        env["PATH"] = os.pathsep.join([*extra_dirs, current_path]) if current_path else os.pathsep.join(extra_dirs)
    return env


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        try:
            kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if not handle:
                return False
            try:
                exit_code = ctypes.c_ulong(0)
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return False
                return exit_code.value == STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _read_lock_metadata(lock_path: Path) -> dict[str, Any]:
    try:
        raw = lock_path.read_text(encoding="utf-8").strip()
        if raw.startswith("{"):
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
    except (OSError, ValueError):
        pass
    return {}


@contextmanager
def repo_sync_lock(
    project_root: Path = PROJECT_ROOT,
    *,
    owner: str = "git_safe_sync",
    wait_seconds: float = 0.0,
    stale_seconds: float = DEFAULT_LOCK_STALE_SECONDS,
) -> Iterator[Path]:
    """Acquire an exclusive cross-process advisory lock at scripts/.sync.lock."""
    lock_path = Path(project_root) / LOCK_REL
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + max(0.0, float(wait_seconds))
    acquired = False

    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                payload = {
                    "pid": os.getpid(),
                    "owner": owner,
                    "acquired_at": time.time(),
                    "acquired_iso": datetime.now(TAIPEI_TZ).isoformat(timespec="seconds"),
                }
                os.write(fd, (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
            finally:
                os.close(fd)
            acquired = True
            break
        except FileExistsError:
            meta = _read_lock_metadata(lock_path)
            holder_pid = int(meta.get("pid") or 0)
            holder_owner = str(meta.get("owner") or "unknown")
            try:
                age = max(0.0, time.time() - lock_path.stat().st_mtime)
            except OSError:
                continue

            is_stale = age >= stale_seconds or (holder_pid > 0 and not _is_pid_alive(holder_pid))
            if is_stale:
                try:
                    lock_path.unlink()
                except OSError:
                    pass
                continue

            if time.monotonic() >= deadline:
                raise SyncLockBusyError(
                    f"Sync lock busy (owner={holder_owner}, pid={holder_pid}, age={age:.1f}s): {lock_path}"
                )
            time.sleep(0.5)

    try:
        yield lock_path
    finally:
        if acquired:
            try:
                lock_path.unlink()
            except OSError:
                pass


def has_conflict_markers(text: str) -> bool:
    for line in text.splitlines():
        if line.startswith(CONFLICT_MARKER_PREFIXES):
            return True
    return False


def validate_products_text(raw_text: str, *, source_label: str = PRODUCTS_REL) -> list[dict[str, Any]]:
    """Verify products.json text has no merge conflict markers and is a valid unique-slug JSON list."""
    if has_conflict_markers(raw_text):
        raise SafeSyncError(f"{source_label} 包含未解決的 Git 衝突標記（<<<<<<< / ======= / >>>>>>>）。")
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise SafeSyncError(f"{source_label} JSON 格式損毀（line {exc.lineno}, col {exc.colno}）：{exc.msg}") from exc
    if not isinstance(data, list):
        raise SafeSyncError(f"{source_label} 根節點必須為 JSON 陣列。")
    seen_slugs: set[str] = set()
    for idx, item in enumerate(data):
        if not isinstance(item, dict):
            raise SafeSyncError(f"{source_label}[{idx}] 不是合法物件。")
        slug = str(item.get("slug") or "").strip()
        if not slug:
            raise SafeSyncError(f"{source_label}[{idx}] 缺少 slug 欄位。")
        if slug in seen_slugs:
            raise SafeSyncError(f"{source_label} 出現重複 slug：{slug}")
        seen_slugs.add(slug)
    return data


def validate_products_file(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        raise SafeSyncError(f"找不到商品資料檔：{path}")
    return validate_products_text(path.read_text(encoding="utf-8"), source_label=str(path))


def validate_text_file_no_conflicts(path: Path) -> str:
    if not path.is_file():
        return ""
    text = path.read_text(encoding="utf-8")
    if has_conflict_markers(text):
        raise SafeSyncError(f"{path} 包含未解決的 Git 衝突標記。")
    return text


def validate_price_health_text(raw_text: str, *, source_label: str = PRICE_HEALTH_REL) -> dict[str, Any]:
    """Verify price_health.json text has no conflict markers and is a valid JSON object."""
    if has_conflict_markers(raw_text):
        raise SafeSyncError(f"{source_label} 包含未解決的 Git 衝突標記。")
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise SafeSyncError(f"{source_label} JSON 格式損毀（line {exc.lineno}, col {exc.colno}）：{exc.msg}") from exc
    if not isinstance(data, dict):
        raise SafeSyncError(f"{source_label} 根節點必須為 JSON 物件。")
    items = data.get("items")
    if items is not None and not isinstance(items, dict):
        raise SafeSyncError(f"{source_label} 的 items 欄位必須為物件。")
    return data


def merge_price_health_docs(
    remote_doc: dict[str, Any],
    local_doc: dict[str, Any],
    *,
    prefer_local: bool = False,
) -> dict[str, Any]:
    """Deterministically merge two price_health.json snapshots by keeping freshest per-slug probe data."""
    r_items = remote_doc.get("items") if isinstance(remote_doc.get("items"), dict) else {}
    l_items = local_doc.get("items") if isinstance(local_doc.get("items"), dict) else {}
    merged_items: dict[str, Any] = {}
    for slug in sorted(set(r_items.keys()) | set(l_items.keys())):
        r_entry = r_items.get(slug)
        l_entry = l_items.get(slug)
        if not isinstance(r_entry, dict):
            merged_items[slug] = dict(l_entry) if isinstance(l_entry, dict) else l_entry
        elif not isinstance(l_entry, dict):
            merged_items[slug] = dict(r_entry)
        else:
            r_key = (str(r_entry.get("last_probed_at") or ""), str(r_entry.get("last_hit_at") or ""))
            l_key = (str(l_entry.get("last_probed_at") or ""), str(l_entry.get("last_hit_at") or ""))
            if l_key > r_key:
                merged_items[slug] = dict(l_entry)
            elif r_key > l_key:
                merged_items[slug] = dict(r_entry)
            else:
                merged_items[slug] = dict(l_entry if prefer_local else r_entry)

    r_updated = str(remote_doc.get("updated_at") or "")
    l_updated = str(local_doc.get("updated_at") or "")
    primary = local_doc if (l_updated > r_updated or (l_updated == r_updated and prefer_local)) else remote_doc
    merged = dict(primary)
    merged["updated_at"] = max(r_updated, l_updated)
    merged["items"] = merged_items
    return merged


def write_text_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(tmp_name, path)
    except BaseException:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
        raise


def _price_bundle(item: dict[str, Any] | None) -> dict[str, Any]:
    if not item:
        return {}
    return {k: item[k] for k in PRICE_BUNDLE_KEYS if k in item}


def _merge_single_product(
    base: dict[str, Any] | None,
    remote: dict[str, Any],
    local: dict[str, Any],
    *,
    prefer_local_prices: bool = False,
) -> dict[str, Any]:
    """Field-level 3-way merge for a single product modified on both remote and local."""
    merged: dict[str, Any] = {}
    all_keys: list[str] = []
    for src in (remote, local):
        for key in src:
            if key not in all_keys:
                all_keys.append(key)

    # 1. Merge non-price curated/SEO fields independently.
    for key in all_keys:
        if key in PRICE_BUNDLE_KEYS:
            continue
        in_r = key in remote
        in_l = key in local
        in_b = base is not None and key in base
        r_val = remote.get(key)
        l_val = local.get(key)
        b_val = base.get(key) if base is not None else None

        if in_r and in_l:
            if r_val == l_val:
                merged[key] = r_val
            elif base is not None and l_val == b_val:
                merged[key] = r_val
            elif base is not None and r_val == b_val:
                merged[key] = l_val
            else:
                merged[key] = l_val if l_val not in (None, "", [], {}) else r_val
        elif in_l and not in_r:
            if not (in_b and l_val == b_val):
                merged[key] = l_val
        elif in_r and not in_l:
            if not (in_b and r_val == b_val):
                merged[key] = r_val

    # 2. Merge volatile price/promo/image bundle atomically so promo tags stay consistent with price.
    b_bundle = _price_bundle(base)
    r_bundle = _price_bundle(remote)
    l_bundle = _price_bundle(local)

    if r_bundle == l_bundle:
        chosen_bundle = r_bundle
    elif base is not None and l_bundle == b_bundle:
        chosen_bundle = r_bundle
    elif base is not None and r_bundle == b_bundle:
        chosen_bundle = l_bundle
    else:
        r_date = str(remote.get("updated_at") or "").strip()
        l_date = str(local.get("updated_at") or "").strip()
        r_chk = str(remote.get("checked_at") or "").strip()
        l_chk = str(local.get("checked_at") or "").strip()
        if l_date > r_date:
            chosen_bundle = l_bundle
        elif r_date > l_date:
            chosen_bundle = r_bundle
        elif l_chk and r_chk and l_chk != r_chk:
            chosen_bundle = l_bundle if l_chk > r_chk else r_bundle
        else:
            chosen_bundle = l_bundle if prefer_local_prices else r_bundle

    # Preserve non-empty image_url if the winning side lacks one.
    if not str(chosen_bundle.get("image_url") or "").strip():
        fallback_img = str(remote.get("image_url") or local.get("image_url") or "").strip()
        if fallback_img:
            chosen_bundle = {**chosen_bundle, "image_url": fallback_img}

    # Re-apply chosen price bundle keys in deterministic order.
    for key in all_keys:
        if key in PRICE_BUNDLE_KEYS and key in chosen_bundle:
            merged[key] = chosen_bundle[key]
    for key, val in chosen_bundle.items():
        if key not in merged:
            merged[key] = val

    return merged


def merge_products_3way(
    base_items: Sequence[dict[str, Any]] | None,
    remote_items: Sequence[dict[str, Any]],
    local_items: Sequence[dict[str, Any]],
    *,
    prefer_local_prices: bool = False,
) -> list[dict[str, Any]]:
    """Deterministic slug-level 3-way merge of src/data/products.json."""
    base_map = {str(p["slug"]): p for p in (base_items or ())}
    remote_map = {str(p["slug"]): p for p in remote_items}
    local_map = {str(p["slug"]): p for p in local_items}

    merged: list[dict[str, Any]] = []
    emitted: set[str] = set()

    for r_item in remote_items:
        slug = str(r_item["slug"])
        b_item = base_map.get(slug)
        l_item = local_map.get(slug)

        if l_item is None:
            # Respect explicit local deletion only if remote didn't modify the item.
            if b_item is not None and r_item == b_item:
                continue
            merged.append(dict(r_item))
            emitted.add(slug)
            continue

        if l_item == r_item:
            merged.append(dict(r_item))
        elif b_item is not None and l_item == b_item:
            merged.append(dict(r_item))
        elif b_item is not None and r_item == b_item:
            merged.append(dict(l_item))
        else:
            merged.append(
                _merge_single_product(
                    b_item,
                    r_item,
                    l_item,
                    prefer_local_prices=prefer_local_prices,
                )
            )
        emitted.add(slug)

    for l_item in local_items:
        slug = str(l_item["slug"])
        if slug in emitted or slug in remote_map:
            continue
        b_item = base_map.get(slug)
        # Keep brand-new local items; also keep if local modified an item remote deleted.
        if b_item is None or l_item != b_item:
            merged.append(dict(l_item))
            emitted.add(slug)

    return merged


def merge_urls_txt_3way(base_text: str | None, remote_text: str, local_text: str) -> str:
    """Line-union 3-way merge for scripts/urls.txt preserving comments and order."""
    base_lines = (base_text or "").splitlines()
    remote_lines = remote_text.splitlines()
    local_lines = local_text.splitlines()

    def _url_set(lines: Sequence[str]) -> set[str]:
        return {ln.strip() for ln in lines if ln.strip() and not ln.strip().startswith("#")}

    base_urls = _url_set(base_lines)
    remote_urls = _url_set(remote_lines)
    local_urls = _url_set(local_lines)

    out_lines: list[str] = []
    seen_urls: set[str] = set()

    for line in remote_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            out_lines.append(line)
            continue
        # Respect intentional local removal of an existing base URL.
        if stripped in base_urls and stripped not in local_urls:
            continue
        if stripped not in seen_urls:
            out_lines.append(stripped)
            seen_urls.add(stripped)

    for line in local_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped in seen_urls or stripped in remote_urls:
            continue
        # Append newly added local URLs (skip URLs intentionally deleted on remote).
        if stripped not in base_urls:
            out_lines.append(stripped)
            seen_urls.add(stripped)

    return ("\n".join(out_lines) + "\n") if out_lines else ""


def _run_cmd(
    cmd: Sequence[str],
    *,
    cwd: Path,
    env: dict[str, str],
    runner: Callable[..., subprocess.CompletedProcess[Any]] = subprocess.run,
    timeout: int = 120,
) -> subprocess.CompletedProcess[str]:
    return runner(
        list(cmd),
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
    )


def _git_dir_path(project_root: Path, git_bin: str, env: dict[str, str], runner: Callable[..., Any]) -> Path:
    proc = _run_cmd([git_bin, "rev-parse", "--git-dir"], cwd=project_root, env=env, runner=runner, timeout=15)
    if proc.returncode == 0 and proc.stdout.strip():
        raw = Path(proc.stdout.strip())
        return raw if raw.is_absolute() else (project_root / raw).resolve()
    return (project_root / ".git").resolve()


def _in_progress_git_op(git_dir: Path) -> str | None:
    if (git_dir / "rebase-merge").exists() or (git_dir / "rebase-apply").exists():
        return "rebase"
    if (git_dir / "MERGE_HEAD").exists():
        return "merge"
    if (git_dir / "CHERRY_PICK_HEAD").exists():
        return "cherry-pick"
    return None


def _is_sandbox_permission_error(proc: subprocess.CompletedProcess[str]) -> bool:
    combined = f"{proc.stdout or ''}\n{proc.stderr or ''}".lower()
    return "permission denied" in combined or "operation not permitted" in combined


def _git_show_file(
    git_bin: str,
    project_root: Path,
    env: dict[str, str],
    rev: str,
    rel_path: str,
    runner: Callable[..., Any],
) -> str | None:
    proc = _run_cmd([git_bin, "show", f"{rev}:{rel_path}"], cwd=project_root, env=env, runner=runner, timeout=30)
    if proc.returncode != 0:
        return None
    return proc.stdout


def _parse_porcelain_paths(porcelain_output: str) -> set[str]:
    paths: set[str] = set()
    for raw_line in porcelain_output.splitlines():
        if not raw_line.strip():
            continue
        # Format: "XY path" or "XY old -> new"
        body = raw_line[3:].strip()
        if " -> " in body:
            old_p, new_p = body.split(" -> ", 1)
            paths.add(old_p.strip().strip('"').replace("\\", "/"))
            paths.add(new_p.strip().strip('"').replace("\\", "/"))
        else:
            paths.add(body.strip('"').replace("\\", "/"))
    return paths


def _append_log(log_file: Path | None, message: str, *, quiet_log: bool = False) -> None:
    ts = datetime.now(TAIPEI_TZ).strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {message}"
    print(line, flush=True)
    if log_file is not None and not quiet_log:
        try:
            log_file.parent.mkdir(parents=True, exist_ok=True)
            # Cap log file around ~512 KB by keeping the last 200 lines when rotating.
            if log_file.is_file() and log_file.stat().st_size > 512 * 1024:
                tail_lines = log_file.read_text(encoding="utf-8", errors="replace").splitlines()[-200:]
                log_file.write_text("\n".join(tail_lines) + "\n", encoding="utf-8")
            with log_file.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        except OSError:
            pass


def _run_astro_build(
    project_root: Path,
    *,
    env: dict[str, str],
    log_file: Path | None = None,
    runner: Callable[..., Any] = subprocess.run,
) -> bool:
    npm_bin = resolve_cli_tool("npm")
    if not npm_bin:
        _append_log(log_file, "ERROR: 找不到 npm 指令，無法執行 Astro 建置驗證。")
        return False
    build_env = build_tool_env(npm_bin)
    build_env.update({k: v for k, v in env.items() if k != "PATH"})
    _append_log(log_file, "🔨 正在執行 `npm run build` 驗證網站建置...")
    proc = _run_cmd([npm_bin, "run", "build"], cwd=project_root, env=build_env, runner=runner, timeout=180)
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-600:]
        _append_log(log_file, f"❌ `npm run build` 建置失敗（exit={proc.returncode}）：{tail}")
        return False
    _append_log(log_file, "✅ Astro 靜態建置驗證通過！")
    return True


def safe_sync_and_push(
    project_root: Path = PROJECT_ROOT,
    *,
    files: Sequence[str] = DEFAULT_MANAGED_FILES,
    branch: str = "main",
    remote: str = "origin",
    commit_message: str | None = None,
    prefer_local_prices: bool = False,
    build_on_merge: bool = False,
    build_always_on_products_change: bool = False,
    auto_fast_forward: bool = True,
    max_retries: int = 3,
    retry_delay_seconds: float = 2.0,
    wait_lock_seconds: float = 0.0,
    already_locked: bool = False,
    owner: str = "git_safe_sync",
    log_file: Path | None = None,
    runner: Callable[..., subprocess.CompletedProcess[Any]] = subprocess.run,
) -> int:
    """Safely validate, self-heal, 3-way merge, commit, and push managed data files."""
    root = Path(project_root).resolve()
    managed_files = tuple(f.replace("\\", "/") for f in files)
    git_bin = resolve_cli_tool("git")
    if not git_bin:
        _append_log(log_file, "❌ 找不到 git 指令，無法同步與推送。")
        return 1

    env = build_tool_env(git_bin, resolve_cli_tool("npm"))

    lock_ctx = (
        contextmanager(lambda: (yield None))()
        if already_locked
        else repo_sync_lock(root, owner=owner, wait_seconds=wait_lock_seconds)
    )

    try:
        with lock_ctx:
            return _safe_sync_locked(
                root=root,
                git_bin=git_bin,
                env=env,
                managed_files=managed_files,
                branch=branch,
                remote=remote,
                commit_message=commit_message,
                prefer_local_prices=prefer_local_prices,
                build_on_merge=build_on_merge,
                build_always_on_products_change=build_always_on_products_change,
                auto_fast_forward=auto_fast_forward,
                max_retries=max(1, int(max_retries)),
                retry_delay_seconds=max(0.0, float(retry_delay_seconds)),
                log_file=log_file,
                runner=runner,
            )
    except SyncLockBusyError as exc:
        _append_log(log_file, f"⏭️  {exc}，本次略過避免與執行中的同步任務碰撞。")
        return 0
    except SafeSyncError as exc:
        _append_log(log_file, f"❌ {exc}")
        return 1


def _safe_sync_locked(
    *,
    root: Path,
    git_bin: str,
    env: dict[str, str],
    managed_files: tuple[str, ...],
    branch: str,
    remote: str,
    commit_message: str | None,
    prefer_local_prices: bool,
    build_on_merge: bool,
    build_always_on_products_change: bool,
    auto_fast_forward: bool,
    max_retries: int,
    retry_delay_seconds: float,
    log_file: Path | None,
    runner: Callable[..., subprocess.CompletedProcess[Any]],
) -> int:
    git_dir = _git_dir_path(root, git_bin, env, runner)

    # 1. Clean stale .git/index.lock if older than 5 minutes.
    index_lock = git_dir / "index.lock"
    if index_lock.is_file():
        try:
            age = time.time() - index_lock.stat().st_mtime
            if age >= DEFAULT_INDEX_LOCK_STALE_SECONDS:
                index_lock.unlink()
                _append_log(log_file, f"🧹 已移除過期的 .git/index.lock（存在 {age:.0f} 秒）。")
        except OSError:
            pass

    # 2. Self-heal any aborted/paused rebase, merge, or cherry-pick before reading data.
    in_op = _in_progress_git_op(git_dir)
    if in_op:
        _append_log(log_file, f"🛠️  偵測到殘留的 git {in_op} 狀態，自動執行 `git {in_op} --abort` 恢復正常分支...")
        abort_proc = _run_cmd([git_bin, in_op, "--abort"], cwd=root, env=env, runner=runner, timeout=30)
        if abort_proc.returncode != 0:
            if _is_sandbox_permission_error(abort_proc):
                _append_log(log_file, "⚠️  目前環境無權限修改 .git（沙盒限制），已停止 Git 修復。")
                return 1
            raise SafeSyncError(f"無法中止殘留的 git {in_op}：{abort_proc.stderr.strip()}")

    # 3. Ensure HEAD is on the target branch (recover from detached HEAD without losing valid local files).
    head_ref = _run_cmd([git_bin, "symbolic-ref", "--short", "-q", "HEAD"], cwd=root, env=env, runner=runner, timeout=15)
    current_branch = head_ref.stdout.strip() if head_ref.returncode == 0 else ""
    if current_branch != branch:
        _append_log(log_file, f"🛠️  目前不在 `{branch}` 分支（現為 {current_branch or 'detached HEAD'}），嘗試切回 `{branch}`...")
        co_proc = _run_cmd([git_bin, "checkout", branch], cwd=root, env=env, runner=runner, timeout=30)
        if co_proc.returncode != 0:
            if _is_sandbox_permission_error(co_proc):
                _append_log(log_file, "⚠️  目前環境無權限切換分支（沙盒限制）。")
                return 1
            raise SafeSyncError(f"無法切換回 `{branch}` 分支：{co_proc.stderr.strip()}")

    # 4. Validate managed files BEFORE any commit or merge (strictly block conflict markers / corrupt JSON).
    products_path = root / PRODUCTS_REL
    urls_path = root / URLS_REL
    price_health_path = root / PRICE_HEALTH_REL
    if PRODUCTS_REL in managed_files and products_path.is_file():
        validate_products_file(products_path)
    if URLS_REL in managed_files and urls_path.is_file():
        validate_text_file_no_conflicts(urls_path)
    if PRICE_HEALTH_REL in managed_files and price_health_path.is_file():
        validate_price_health_text(price_health_path.read_text(encoding="utf-8"), source_label=str(price_health_path))

    # 5. Inspect tracked working-tree status to make sure we never disturb manual code edits.
    wt_proc = _run_cmd(
        [git_bin, "status", "--porcelain", "--untracked-files=no"],
        cwd=root,
        env=env,
        runner=runner,
        timeout=20,
    )
    if wt_proc.returncode != 0:
        raise SafeSyncError(f"無法讀取 git status：{wt_proc.stderr.strip()}")
    wt_changed_paths = _parse_porcelain_paths(wt_proc.stdout)
    non_managed_wt = wt_changed_paths - MANAGED_DATA_SET
    managed_wt_changes = wt_changed_paths & set(managed_files)

    # Check if remote is configured.
    has_remote = (
        _run_cmd([git_bin, "remote", "get-url", remote], cwd=root, env=env, runner=runner, timeout=15).returncode == 0
    )

    # Snapshot current validated local data so retries never lose local edits.
    local_products_snapshot: list[dict[str, Any]] | None = (
        validate_products_file(products_path) if (PRODUCTS_REL in managed_files and products_path.is_file()) else None
    )
    local_urls_snapshot: str | None = (
        validate_text_file_no_conflicts(urls_path) if (URLS_REL in managed_files and urls_path.is_file()) else None
    )
    local_health_snapshot: dict[str, Any] | None = (
        validate_price_health_text(price_health_path.read_text(encoding="utf-8"), source_label=str(price_health_path))
        if (PRICE_HEALTH_REL in managed_files and price_health_path.is_file())
        else None
    )

    for attempt in range(1, max_retries + 1):
        remote_ref = f"{remote}/{branch}"
        ahead_count = 0
        behind_count = 0
        merged_from_remote = False

        if has_remote:
            fetch_proc = _run_cmd([git_bin, "fetch", remote, branch], cwd=root, env=env, runner=runner, timeout=60)
            if fetch_proc.returncode != 0:
                if _is_sandbox_permission_error(fetch_proc):
                    _append_log(log_file, "⚠️  沙盒環境阻擋 git fetch/push；已驗證的資料檔已保留於本機，等待主機自動同步。")
                    return 1
                err_txt = (fetch_proc.stderr or fetch_proc.stdout or "").strip()
                if attempt < max_retries:
                    _append_log(log_file, f"⚠️  git fetch 失敗（第 {attempt}/{max_retries} 次）：{err_txt}，稍後重試...")
                    time.sleep(retry_delay_seconds)
                    continue
                raise SafeSyncError(f"git fetch {remote} {branch} 失敗：{err_txt}")

            counts_proc = _run_cmd(
                [git_bin, "rev-list", "--left-right", "--count", f"{remote_ref}...HEAD"],
                cwd=root,
                env=env,
                runner=runner,
                timeout=15,
            )
            if counts_proc.returncode == 0:
                parts = counts_proc.stdout.strip().split()
                if len(parts) == 2:
                    behind_count = int(parts[0])
                    ahead_count = int(parts[1])

        # Re-check working tree managed diffs on each retry.
        wt_cur = _run_cmd(
            [git_bin, "status", "--porcelain", "--untracked-files=all", "--", *managed_files],
            cwd=root,
            env=env,
            runner=runner,
            timeout=15,
        )
        managed_wt_changes = _parse_porcelain_paths(wt_cur.stdout)

        # Case A: Nothing local to push.
        if not managed_wt_changes and ahead_count == 0:
            if behind_count > 0 and auto_fast_forward and not non_managed_wt:
                ff_proc = _run_cmd([git_bin, "merge", "--ff-only", remote_ref], cwd=root, env=env, runner=runner, timeout=30)
                if ff_proc.returncode == 0:
                    _append_log(log_file, f"⬇️  本地無變更，已自動快轉同步遠端 {behind_count} 筆最新提交。")
                    return 0
                if _is_sandbox_permission_error(ff_proc):
                    _append_log(log_file, "⚠️  沙盒環境阻擋 git merge --ff-only。")
                    return 1
                _append_log(log_file, f"⚠️  無法快轉同步遠端：{ff_proc.stderr.strip()}")
            else:
                _append_log(log_file, "ℹ️  沒有待提交或待推送的資料變更。", quiet_log=True)
            return 0

        # Check whether any unpushed local commits touch non-managed developer files.
        non_managed_committed: set[str] = set()
        if has_remote and ahead_count > 0:
            diff_proc = _run_cmd(
                [git_bin, "diff", "--name-only", f"{remote_ref}...HEAD"],
                cwd=root,
                env=env,
                runner=runner,
                timeout=20,
            )
            if diff_proc.returncode == 0:
                committed_paths = {ln.strip().replace("\\", "/") for ln in diff_proc.stdout.splitlines() if ln.strip()}
                non_managed_committed = committed_paths - MANAGED_DATA_SET

        # Case B: Remote has moved ahead (behind_count > 0) -> perform conflict-free 3-way semantic merge!
        if has_remote and behind_count > 0:
            if non_managed_wt or non_managed_committed:
                blocked = sorted(non_managed_wt | non_managed_committed)
                _append_log(
                    log_file,
                    f"⚠️  遠端已有新提交且本地包含非資料檔變更（{', '.join(blocked[:5])}），"
                    "為避免影響開發程式碼，本次略過自動合併，請手動整合後推送。",
                )
                return 1

            base_proc = _run_cmd([git_bin, "merge-base", "HEAD", remote_ref], cwd=root, env=env, runner=runner, timeout=15)
            base_rev = base_proc.stdout.strip() if base_proc.returncode == 0 else None

            merged_products: list[dict[str, Any]] | None = None
            if PRODUCTS_REL in managed_files and local_products_snapshot is not None:
                remote_raw = _git_show_file(git_bin, root, env, remote_ref, PRODUCTS_REL, runner)
                if remote_raw is not None:
                    remote_products = validate_products_text(remote_raw, source_label=f"{remote_ref}:{PRODUCTS_REL}")
                    base_products: list[dict[str, Any]] | None = None
                    if base_rev:
                        base_raw = _git_show_file(git_bin, root, env, base_rev, PRODUCTS_REL, runner)
                        if base_raw is not None:
                            try:
                                base_products = validate_products_text(base_raw, source_label=f"{base_rev}:{PRODUCTS_REL}")
                            except SafeSyncError:
                                base_products = None
                    merged_products = merge_products_3way(
                        base_products,
                        remote_products,
                        local_products_snapshot,
                        prefer_local_prices=prefer_local_prices,
                    )
                    # Validate merged payload before touching git state.
                    merged_serialized = json.dumps(merged_products, ensure_ascii=False, indent=2) + "\n"
                    validate_products_text(merged_serialized, source_label="merged products.json")

            merged_urls: str | None = None
            if URLS_REL in managed_files and local_urls_snapshot is not None:
                remote_urls_raw = _git_show_file(git_bin, root, env, remote_ref, URLS_REL, runner)
                if remote_urls_raw is not None:
                    base_urls_raw = _git_show_file(git_bin, root, env, base_rev, URLS_REL, runner) if base_rev else None
                    merged_urls = merge_urls_txt_3way(base_urls_raw, remote_urls_raw, local_urls_snapshot)

            merged_health: dict[str, Any] | None = None
            if PRICE_HEALTH_REL in managed_files and local_health_snapshot is not None:
                remote_health_raw = _git_show_file(git_bin, root, env, remote_ref, PRICE_HEALTH_REL, runner)
                if remote_health_raw is not None:
                    remote_health = validate_price_health_text(
                        remote_health_raw, source_label=f"{remote_ref}:{PRICE_HEALTH_REL}"
                    )
                    merged_health = merge_price_health_docs(
                        remote_health, local_health_snapshot, prefer_local=prefer_local_prices
                    )
                else:
                    merged_health = local_health_snapshot

            _append_log(
                log_file,
                f"🔀 遠端領先 {behind_count} 筆（本地領先 {ahead_count} 筆），執行無衝突 JSON 3-way 語意合併...",
            )
            reset_proc = _run_cmd([git_bin, "reset", "--hard", remote_ref], cwd=root, env=env, runner=runner, timeout=30)
            if reset_proc.returncode != 0:
                if _is_sandbox_permission_error(reset_proc):
                    _append_log(log_file, "⚠️  沙盒環境阻擋 git reset；已中止。")
                    return 1
                raise SafeSyncError(f"無法重置對齊 {remote_ref}：{reset_proc.stderr.strip()}")

            if merged_products is not None:
                write_text_atomic(products_path, json.dumps(merged_products, ensure_ascii=False, indent=2) + "\n")
                local_products_snapshot = merged_products
            if merged_urls is not None:
                write_text_atomic(urls_path, merged_urls)
                local_urls_snapshot = merged_urls
            if merged_health is not None:
                write_text_atomic(price_health_path, json.dumps(merged_health, ensure_ascii=False, indent=2) + "\n")
                local_health_snapshot = merged_health

            merged_from_remote = True
            ahead_count = 0
            behind_count = 0

        # Re-check managed working-tree changes after potential 3-way merge.
        post_wt = _run_cmd(
            [git_bin, "status", "--porcelain", "--untracked-files=all", "--", *managed_files],
            cwd=root,
            env=env,
            runner=runner,
            timeout=15,
        )
        post_changed = _parse_porcelain_paths(post_wt.stdout)

        # Validate Astro build when requested and products.json actually changed.
        if PRODUCTS_REL in post_changed and (
            build_always_on_products_change or (build_on_merge and merged_from_remote)
        ):
            if not _run_astro_build(root, env=env, log_file=log_file, runner=runner):
                return 1

        # Stage and commit if managed files changed in working tree.
        if post_changed:
            stage_targets = [f for f in managed_files if f in post_changed]
            add_proc = _run_cmd([git_bin, "add", "--", *stage_targets], cwd=root, env=env, runner=runner, timeout=30)
            if add_proc.returncode != 0:
                if _is_sandbox_permission_error(add_proc):
                    _append_log(log_file, "⚠️  沙盒環境阻擋 git add；已驗證的變更保留於本機工作目錄。")
                    return 1
                raise SafeSyncError(f"git add 失敗：{add_proc.stderr.strip()}")

            now_tw = datetime.now(TAIPEI_TZ)
            msg = commit_message or f"chore(data): auto-sync product updates ({now_tw.strftime('%Y-%m-%d %H:%M')})"
            commit_proc = _run_cmd(
                [git_bin, "commit", "-m", msg, "--only", "--", *stage_targets],
                cwd=root,
                env=env,
                runner=runner,
                timeout=30,
            )
            if commit_proc.returncode != 0:
                combined = f"{commit_proc.stdout}\n{commit_proc.stderr}".lower()
                if "nothing to commit" not in combined:
                    if _is_sandbox_permission_error(commit_proc):
                        _append_log(log_file, "⚠️  沙盒環境阻擋 git commit。")
                        return 1
                    raise SafeSyncError(f"git commit 失敗：{commit_proc.stderr.strip() or commit_proc.stdout.strip()}")
            else:
                _append_log(log_file, f"✅ 已建立乾淨提交：{msg}")
                ahead_count += 1

        if not has_remote:
            return 0

        if ahead_count == 0:
            _append_log(log_file, "✅ 合併後與遠端完全一致，無需額外推送。")
            return 0

        push_proc = _run_cmd([git_bin, "push", remote, branch], cwd=root, env=env, runner=runner, timeout=60)
        if push_proc.returncode == 0:
            _append_log(log_file, f"🎉 已成功推送至 {remote}/{branch}！")
            return 0

        if _is_sandbox_permission_error(push_proc):
            _append_log(log_file, "⚠️  沙盒環境阻擋 git push；已提交於本機，等待主機自動推送。")
            return 1

        err_msg = (push_proc.stderr or push_proc.stdout or "").strip()
        if attempt < max_retries:
            _append_log(
                log_file,
                f"⚠️  git push 遇並發更新被拒（第 {attempt}/{max_retries} 次）：{err_msg}；"
                f"{retry_delay_seconds:.0f} 秒後重新拉取合併再推...",
            )
            time.sleep(retry_delay_seconds)
            continue

        raise SafeSyncError(f"git push {remote} {branch} 重試 {max_retries} 次仍失敗：{err_msg}")

    return 1


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="安全、無衝突自動同步並推送 daily-price-calc 商品資料")
    parser.add_argument("--repo", type=Path, default=PROJECT_ROOT, help="Git 倉庫路徑（預設專案根目錄）")
    parser.add_argument("--branch", default="main", help="目標分支名稱（預設 main）")
    parser.add_argument("--remote", default="origin", help="遠端名稱（預設 origin）")
    parser.add_argument(
        "--files",
        nargs="+",
        default=list(DEFAULT_MANAGED_FILES),
        help="允許自動合併提交的資料檔路徑清單",
    )
    parser.add_argument("--commit-msg", default=None, help="自訂 commit 訊息")
    parser.add_argument(
        "--prefer-local-prices",
        action="store_true",
        help="同日雙邊同時改價時優先保留本地最新價格（適用 GitHub Actions update_prices.py）",
    )
    parser.add_argument(
        "--build-on-merge",
        action="store_true",
        help="僅在與遠端合併後 products.json 有變動時執行 npm run build 驗證",
    )
    parser.add_argument(
        "--auto-push",
        action="store_true",
        help="排程背景自動同步模式（若 products.json 有變動會先驗 Astro build，遇鎖定則直接略過）",
    )
    parser.add_argument("--wait-lock", type=float, default=0.0, help="等待同步鎖秒數（預設 0 表示遇忙直接略過）")
    parser.add_argument("--retries", type=int, default=3, help="git push 並發衝突最大重試次數（預設 3）")
    parser.add_argument("--log-file", type=Path, default=None, help="附加寫入日誌檔案路徑")
    parser.add_argument("--owner", default="git_safe_sync", help="鎖檔標記的執行者名稱")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    _configure_stdio_utf8()
    args = build_arg_parser().parse_args(argv)
    log_path = args.log_file
    if log_path is not None and not log_path.is_absolute():
        log_path = (args.repo.resolve() / log_path).resolve()

    return safe_sync_and_push(
        args.repo,
        files=tuple(args.files),
        branch=args.branch,
        remote=args.remote,
        commit_message=args.commit_msg,
        prefer_local_prices=args.prefer_local_prices,
        build_on_merge=args.build_on_merge or args.auto_push,
        build_always_on_products_change=args.auto_push,
        auto_fast_forward=True,
        max_retries=args.retries,
        wait_lock_seconds=args.wait_lock,
        owner="auto_push" if args.auto_push else args.owner,
        log_file=log_path,
    )


if __name__ == "__main__":
    raise SystemExit(main())
