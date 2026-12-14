"""One Files request in the sandbox. Paths arrive as argv, never as shell source."""
import json
import os
from pathlib import Path
import re
import stat
import sys
import uuid

ROOT = Path("/workspace")
PRIVATE = ROOT / ".lizard-bot"
PAGE = 400


def public(path):
    return (ROOT in path.parents and path != PRIVATE and PRIVATE not in path.parents
            and ".." not in path.parts and path.resolve() == path)


def identity(info):
    # Match the preview's stat output, including changes within the same second.
    seconds, nanos = divmod(info.st_ctime_ns, 1_000_000_000)
    return f"{info.st_dev}:{info.st_ino}:{seconds}.{nanos:09d}:{info.st_size}"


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


def delete(path, expected):
    import shutil
    if not public(path):
        raise ValueError("You can only delete files and folders in this workspace.")
    # Keep the parent open for both the identity check and deletion. Never
    # follow a link if a directory changes while the dialog is open.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(ROOT, flags)
    try:
        for part in path.parent.relative_to(ROOT).parts:
            child = os.open(part, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
        if identity(info) != expected:
            raise ValueError("This item changed. Reopen the folder and try again.")
        if stat.S_ISREG(info.st_mode):
            os.unlink(path.name, dir_fd=parent)
        elif stat.S_ISDIR(info.st_mode):
            shutil.rmtree(path.name, dir_fd=parent)
        else:
            raise ValueError("You can only delete files and folders.")
    finally:
        os.close(parent)
    return {}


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
    if action == "delete":
        return delete(path, extra)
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
