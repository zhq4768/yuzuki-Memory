"""Exercise the real Git merge against synthetic releases. No GitHub writes."""
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("sync", Path(__file__).with_name("yuzuki-sync.py"))
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
git = sync.git
BASE = "b56a0f2e6e186332706d3bd38f14c35c3ff2eea3"
FORK = "f70c84e3ef56675b21065f103a53cd70e44f4fe1"


def commit(tree, *parents):
    args = [part for sha in parents for part in ("-p", sha)]
    return git("commit-tree", tree, *args, "-m", "simulated update")


def release(base, new, announcement):
    delta = sync.versions(base, sync.version(base), new)
    for path in (sync.TEST, sync.UI):
        text = delta.get(path, sync.blob(base, path))
        delta[path] = sync.once(text, sync.BASE_NOTICE, announcement)
    return commit(sync.edit(base, delta), base)


class Checks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.folder = Path(cls.temp.name)
        setting = patch.dict(os.environ, GIT_INDEX_FILE=str(cls.folder / "index"),
                             GIT_AUTHOR_NAME="Test", GIT_AUTHOR_EMAIL="test@example.invalid",
                             GIT_COMMITTER_NAME="Test", GIT_COMMITTER_EMAIL="test@example.invalid")
        setting.start()
        cls.addClassCleanup(setting.stop)
        cls.head = commit(sync.edit(FORK, {sync.LOCK: BASE + "\n"}), FORK)
        cls.incoming = release(BASE, "1.3.1", "Simulated release notes")

    def test_merge_twice_and_keep_identity(self):
        tree, ver = sync.candidate(self.head, self.incoming)
        self.assertEqual(ver, "1.3.1-tt.2")
        self.assertEqual(tree, sync.candidate(self.head, self.incoming)[0])
        self.assertEqual(sync.version(tree), ver)
        self.assertIn(sync.FORK, sync.blob(tree, "manifest.json"))
        self.assertEqual(sync.blob(tree, "config/floor-hider.js"), sync.blob(FORK, "config/floor-hider.js"))
        for path in (sync.UI, sync.TEST):
            self.assertIn("Simulated release notes", sync.blob(tree, path))
        merged = commit(tree, self.head, self.incoming)
        self.assertEqual(sync.candidate(merged, self.incoming), (tree, ver))
        update = commit(sync.edit(self.incoming, sync.versions(self.incoming, "1.3.1", "1.4.0")),
                        self.incoming)
        next_tree, next_version = sync.candidate(merged, update)
        self.assertEqual(sync.version(next_tree), "1.4.0-tt.1")
        self.assertEqual(next_version, "1.4.0-tt.1")
        self.assertEqual(sync.blob(next_tree, sync.LOCK).strip(), update)
        if os.environ.get("YUZUKI_SIMULATION_DIR"):
            output = Path(os.environ["YUZUKI_SIMULATION_DIR"])
            output.mkdir()
            git("read-tree", next_tree)
            git("checkout-index", "-a", "--prefix=" + output.as_posix() + "/")

    def test_real_conflict_and_policy_changes_stop(self):
        for path in ("config/floor-hider.js", ".github/workflows/unexpected.yml", ".gitmodules"):
            update = commit(sync.edit(BASE, {path: "incompatible\n"}), BASE)
            with self.assertRaises(ValueError):
                sync.candidate(self.head, update)
        with self.assertRaises(ValueError):
            sync.candidate(self.head, git("rev-parse", BASE + "^"))

    def test_changed_base_cannot_enter_publication(self):
        def fake_git(*args):
            if args[0] == "ls-remote":
                return self.incoming
            self.assertEqual(args, ("rev-parse", "HEAD"))
            return self.head

        with patch.dict(os.environ, GITHUB_SHA=self.head, GITHUB_REF="refs/heads/main",
                        GITHUB_REPOSITORY=sync.FORK), patch.object(sync, "git", fake_git), \
                patch.object(sync, "publish") as publish:
            with self.assertRaises(ValueError):
                sync.main("publish")
            publish.assert_not_called()

    def test_incomplete_tap_is_rejected(self):
        src = self.folder / "bad.tap"
        for passed, skipped in [(581, 0), (582, 1), (0, 0)]:
            src.write_text(f"# tests {passed}\n# pass {passed}\n# fail 0\n"
                           f"# skipped {skipped}\n# cancelled 0\n# todo 0\n")
            with self.assertRaises(ValueError):
                sync.check_tap(src)

    def test_publish_atomically_and_reject_parallel_change(self):
        # Send the production push command exclusively to a throwaway local bare repo.
        repo = str(self.folder / "sim.git")
        git("init", "-q", "--bare", repo)
        main, tag = "refs/heads/main", "refs/tags/v1.3.1-tt.2"
        tree, ver = sync.candidate(self.head, self.incoming)
        parallel = commit(git("rev-parse", self.head + "^{tree}"), self.head)
        git("push", "-q", repo, f"{parallel}:{main}")

        def local_only(*args, **kwargs):
            return git(*(repo if a == "origin" else a for a in args), **kwargs)

        with patch.object(sync, "git", local_only), patch.object(sync, "ensure_release") as page:
            with self.assertRaises(subprocess.CalledProcessError):
                sync.publish(self.head, self.incoming, tree, ver)
            self.assertFalse(git("ls-remote", repo, tag))
            self.assertEqual(git("ls-remote", repo, main).split()[0], parallel)
            page.assert_not_called()
            sync.publish(parallel, self.incoming, tree, ver)
            sha = git("ls-remote", repo, main).split()[0]
            self.assertEqual(git("ls-remote", repo, tag).split()[0], sha)
            self.assertEqual(git("rev-parse", sha + "^{tree}"), tree)
            page.assert_called_once_with(sha, "v" + ver, self.incoming)


if __name__ == "__main__":
    unittest.main()
