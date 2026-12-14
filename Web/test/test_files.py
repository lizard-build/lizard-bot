"""Run with python3 -B Web/test/test_files.py. All moves use disposable fixtures."""
from pathlib import Path
import sys
import tempfile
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
        files.TRASH = files.PRIVATE / "trash"
        files.PRIVATE.mkdir()

    def move(self, path):
        return files.main("move", str(path), files.identity(path.lstat()))["slot"]

    def test_move_restore_and_conflict(self):
        name = "a 'quoted' $file\nwith emoji 🦎.md"
        path = self.root / name
        path.write_bytes(b"contents")
        listing = files.main("list", str(self.root))
        self.assertEqual(listing["total"], 1)
        item = listing["items"][0]
        self.assertEqual(item["name"], name)
        self.assertEqual(item["size"], 8)
        slot = files.main("move", str(path), item["id"])["slot"]
        self.assertFalse(path.exists())
        self.assertEqual(files.main("trash", "")["items"][0]["slot"], slot)
        path.write_bytes(b"new")
        with self.assertRaisesRegex(ValueError, "already exists"):
            files.main("restore", slot)
        self.assertEqual(path.read_bytes(), b"new")
        path.rename(self.root / "new")
        files.main("restore", slot)
        self.assertEqual(path.read_bytes(), b"contents")
        self.assertEqual(files.main("trash", "")["total"], 0)

    def test_folder_round_trip_and_zip(self):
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
        files.main("restore", self.move(folder))
        self.assertEqual((folder / "demo.pdf").read_bytes(), b"test")

    def test_protected_paths_and_replaced_files(self):
        outside = self.root.parent / "other"
        outside.write_text("outside")
        alias = self.root / "link"
        alias.symlink_to(outside)
        private = files.PRIVATE / "state"
        private.write_text("private")
        for item in (outside, self.root, alias, files.PRIVATE, private, self.root / ".." / "other"):
            with self.assertRaises(ValueError):
                self.move(item)
        with self.assertRaises(ValueError):
            files.main("restore", "../state")
        old = self.root / "old"
        old.write_text("old")
        identity = files.identity(old.stat())
        old.rename(self.root / "renamed")
        old.write_text("new")
        with self.assertRaisesRegex(ValueError, "changed"):
            files.main("move", str(old), identity)
        self.assertEqual(old.read_text(), "new")


if __name__ == "__main__":
    unittest.main()
