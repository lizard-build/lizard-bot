"""Run with python3 -B Web/test/test_files.py. All tests use disposable fixtures."""
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "pwa"))
import files


class WorkspaceFiles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "workspace"
        self.root.mkdir()
        files.ROOT = self.root
        files.PRIVATE = self.root / ".lizard-bot"
        files.PRIVATE.mkdir()

    def delete(self, path):
        return files.main("delete", str(path), files.identity(path.lstat()))

    def test_delete_from_listing_without_creating_trash(self):
        name = "a 'quoted' $file\nwith emoji 🦎.md"
        path = self.root / name
        path.write_bytes(b"contents")
        listing = files.main("list", str(self.root))
        self.assertEqual(listing["total"], 1)
        item = listing["items"][0]
        self.assertEqual(item["name"], name)
        self.assertEqual(item["size"], 8)
        files.main("delete", str(path), item["id"])
        self.assertFalse(path.exists())
        self.assertEqual(list(files.PRIVATE.iterdir()), [])

    def test_delete_from_preview(self):
        folder = self.root / "a" / "b"
        folder.mkdir(parents=True)
        path = folder / "plan.md"
        path.write_text("plan")
        view = (Path(files.__file__).parent / "search.js").read_text().split("const VIEW = `", 1)[1].split("`;", 1)[0]
        output = subprocess.check_output(["bash", "-c", view, "search", str(path)], text=True)
        identity = output.splitlines()[0].split("\t")[3]
        files.main("delete", str(path), identity)
        self.assertEqual(list(folder.iterdir()), [])

    def test_folder_zip_and_delete_preserve_link_targets_and_old_trash(self):
        previous = files.PRIVATE / "trash" / "old" / "item"
        previous.parent.mkdir(parents=True)
        previous.write_text("keep")
        folder = self.root / "New folder"
        folder.mkdir()
        (folder / "Empty").mkdir()
        (folder / "demo.pdf").write_bytes(b"test")
        (folder / "link").symlink_to(files.PRIVATE)
        key = files.main("archive", str(folder), files.identity(folder.stat()))["key"]
        try:
            with zipfile.ZipFile("/tmp/lizard-files-" + key + ".zip") as z:
                self.assertEqual(z.read("New folder/demo.pdf"), b"test")
                self.assertIn("New folder/Empty/", z.namelist())
                self.assertFalse(any("link" in name for name in z.namelist()))
        finally:
            files.main("release", key)
        self.delete(folder)
        self.assertFalse(folder.exists())
        self.assertEqual(previous.read_text(), "keep")
        self.assertEqual(list(previous.parent.parent.iterdir()), [previous.parent])

    def test_protected_paths_and_replaced_files(self):
        outside = self.root.parent / "other"
        outside.write_text("outside")
        alias = self.root / "link"
        alias.symlink_to(outside)
        private = files.PRIVATE / "state"
        private.write_text("private")
        link = self.root / "alias"
        link.symlink_to(files.PRIVATE)
        for item in (outside, self.root, alias, files.PRIVATE, private, link / "state", self.root / ".." / "other"):
            with self.assertRaises(ValueError):
                self.delete(item)
        self.assertEqual(outside.read_text(), "outside")
        self.assertEqual(private.read_text(), "private")
        old = self.root / "old"
        old.write_text("old")
        identity = files.identity(old.stat())
        old.rename(self.root / "renamed")
        old.write_text("new")
        with self.assertRaisesRegex(ValueError, "changed"):
            files.main("delete", str(old), identity)
        self.assertEqual(old.read_text(), "new")

    def test_changes_within_one_second(self):
        folder = self.root / "project"
        folder.mkdir()
        added = folder / "new"
        added.write_text("keep")
        # A filesystem may give back the same timestamp for consecutive writes.
        # Simulate a distinct earlier tick without depending on its clock.
        info = folder.stat()
        previous = SimpleNamespace(st_dev=info.st_dev, st_ino=info.st_ino, st_size=info.st_size,
                                   st_ctime_ns=info.st_ctime_ns - 1)
        with self.assertRaisesRegex(ValueError, "changed"):
            files.main("delete", str(folder), files.identity(previous))
        self.assertEqual(added.read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
