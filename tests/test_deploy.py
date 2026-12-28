"""Review the bootstrap plan without connecting to a machine or editing it."""
import importlib.util
import logging
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("installer", ROOT / "ops" / "deploy.py")
deploy = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {"paramiko": object()}), patch.object(logging, "disable"):
    spec.loader.exec_module(deploy)


class BootstrapTests(unittest.TestCase):
    def plan(self, number, local=False):
        host = object.__new__(deploy.Host)
        host.n = number
        host.local_worker = local
        commands = []
        host.run = commands.append
        with patch("builtins.print"):
            host.bootstrap()
        return commands

    def test_dual_prerequisites_before_database_changes(self):
        commands = self.plan(1, True)
        apt = next(i for i, c in enumerate(commands) if "install -y postgresql" in c)
        preflight = "\n".join(commands[:apt])
        self.assertIn("/dev/kvm", preflight)
        self.assertIn("virtax-worker", preflight)
        self.assertIn(".virtax-state/api-key", preflight)
        self.assertIn("gcc libc6-dev", commands[apt])

    def test_controller_only_and_remote_worker(self):
        main = self.plan(1)
        self.assertNotIn("/dev/kvm", "\n".join(main))
        self.assertNotIn("libc6-dev", next(c for c in main if "install -y postgresql" in c))
        worker = self.plan(2)
        self.assertIn("gcc libc6-dev", "\n".join(worker))


if __name__ == "__main__":
    unittest.main()
