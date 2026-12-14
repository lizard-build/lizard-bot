"""One Files request in the sandbox. Paths arrive as argv, never as shell source."""
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
import uuid

ROOT = Path("/workspace")
PRIVATE = ROOT / ".lizard-bot"
TRASH = PRIVATE / "trash"
PAGE = 400


def public(path):
    return (ROOT in path.parents and path != PRIVATE and PRIVATE not in path.parents
            and ".." not in path.parts and path.resolve() == path)


def identity(info):
    return f"{info.st_dev}:{info.st_ino}:{info.st_ctime_ns // 1_000_000_000}:{info.st_size}"


def entry(path, name):
    info = path.lstat()
    return dict(name=name, dir=stat.S_ISDIR(info.st_mode), link=stat.S_ISLNK(info.st_mode),
                size=info.st_size, modified=int(info.st_mtime * 1000), id=identity(info))


def listing(path, start):
    names = sorted((p.name for p in path.iterdir() if p != PRIVATE), key=str.casefold)
    items = []
    for name in names[start:start + PAGE]:
        try:
            items.append(entry(path / name, name))
        except FileNotFoundError:
            continue
    return dict(items=items, total=len(names), writable=path == ROOT or public(path))


def trash_dir():
    if PRIVATE.is_symlink() or TRASH.is_symlink():
        raise ValueError("Trash is unavailable.")


def trashed(start):
    trash_dir()
    slots = sorted((p for p in TRASH.iterdir() if p.is_dir() and not p.is_symlink()
                    and (p / "item").exists()), reverse=True) if TRASH.exists() else []
    items = []
    for slot in slots[start:start + PAGE]:
        path = Path(json.loads((slot / "origin").read_text()))
        item = entry(slot / "item", path.name)
        item.update(slot=slot.name, parent=str(path.parent), modified=int(slot.stat().st_mtime * 1000))
        items.append(item)
    return dict(items=items, total=len(slots))


def move_to_trash(path, expected):
    trash_dir()
    if not public(path) or not (path.is_file() or path.is_dir()):
        raise ValueError("Only files and folders in this workspace can move to Trash.")
    if identity(path.lstat()) != expected:
        raise ValueError("This item changed. Reopen the folder and try again.")
    slot = TRASH / f"{time.time_ns()}-{uuid.uuid4().hex}"
    slot.mkdir(mode=0o700, parents=True)
    (slot / "origin").write_text(json.dumps(str(path)))
    path.rename(slot / "item")
    return dict(slot=slot.name)


def restore(key):
    import subprocess
    trash_dir()
    if not re.fullmatch(r"[0-9]+-[a-f0-9]{32}", key):
        raise ValueError("Invalid Trash item.")
    slot = TRASH / key
    source = slot / "item"
    if slot.is_symlink() or source.is_symlink() or (slot / "origin").is_symlink():
        raise ValueError("Cannot restore a link.")
    path = Path(json.loads((slot / "origin").read_text()))
    if not public(path) or not path.parent.is_dir():
        raise ValueError("The original folder is unavailable.")
    # Never overwrite a newer file, even if it appeared during this request.
    subprocess.run(["mv", "-nT", "--", source, path], check=True)
    if source.exists():
        raise ValueError("An item with this name already exists in the original folder.")
    (slot / "origin").unlink()
    slot.rmdir()
    return dict(parent=str(path.parent))


def archive(path, expected):
    import zipfile
    if not public(path) or not path.is_dir() or identity(path.lstat()) != expected:
        raise ValueError("Reopen the folder and try again.")
    key = uuid.uuid4().hex
    output = Path(f"/tmp/lizard-files-{key}.zip")
    size = 0
    with output.open("xb") as stream:
        try:
            with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED, strict_timestamps=False) as z:
                for root, dirs, files in os.walk(path, onerror=raise_error):
                    dirs[:] = [d for d in dirs if not (Path(root) / d).is_symlink()]
                    z.write(root, Path(root).relative_to(path.parent))
                    for name in files:
                        file = Path(root) / name
                        info = file.lstat()
                        if not stat.S_ISREG(info.st_mode):
                            continue
                        size += info.st_size
                        if size > 250 * 1024 * 1024:
                            raise ValueError("Folder downloads support up to 250 MB.")
                        z.write(file, file.relative_to(path.parent))
        except Exception:
            output.unlink()
            raise
    return dict(key=key)


def raise_error(error):
    raise error


def main(action, value, extra=""):
    path = Path(os.path.expanduser(value))
    if action == "list":
        return listing(path, int(extra or 0))
    if action == "trash":
        return trashed(int(extra or 0))
    if action == "move":
        return move_to_trash(path, extra)
    if action == "restore":
        return restore(value)
    if action == "archive":
        return archive(path, extra)
    if action == "release" and re.fullmatch(r"[a-f0-9]{32}", value):
        Path(f"/tmp/lizard-files-{value}.zip").unlink(missing_ok=True)
        return {}
    raise ValueError("Unknown Files request.")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(json.dumps(main(*sys.argv[1:]), ensure_ascii=False))
    except ValueError as error:
        print(json.dumps(dict(error=str(error))))
    except OSError as error:
        print(json.dumps(dict(error=error.strerror or "This item is unavailable.")))
