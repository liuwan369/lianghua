"""scripts/deploy.py: what ships, what a sync may never touch, the dirty-worktree
refusal, arguments and the pm-relay unit. No server, no build.

Run:  python scripts/regress/deploy.py
"""
import contextlib
import importlib.util
import io
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("deploy", REPO / "scripts" / "deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)
E = "backend/engine/"


class Ships(unittest.TestCase):
    def test_ireland_gets_program_files(self):
        for name in (E + "dist/cli/platform.js", E + "dist/cli/relay.js", E + "package.json", E + "package-lock.json",
                     E + ".env.example", E + ".release", E + "scripts/check-order-path.mjs", "frontend/console/live.js",
                     "frontend/console/shared/stream.js", "scripts/system-dashboard-server.py",
                     "scripts/dashboard/ledger.py", "scripts/deploy.py", "config/pm-console.service"):
            self.assertTrue(deploy.ships(name, "ireland"), name)

    def test_tests_sources_and_runtime_stay_home(self):
        for name in (E + "src/cli/platform.ts", E + "tsconfig.json", E + "scripts/regress/P0-1.mjs",
                     "scripts/regress/deploy.py", "scripts/regress/fixtures/official-20261001.json",
                     "frontend/console/regress/pages.mjs", "scripts/__pycache__/backtest.cpython-314.pyc",
                     E + "node_modules/ws/index.js", E + "results/dashboard/ledger.sqlite3", E + ".env", "data/x"):
            self.assertFalse(deploy.ships(name, "ireland"), name)

    def test_tokyo_gets_only_engine_runtime(self):
        self.assertTrue(deploy.ships(E + "dist/cli/relay.js", "tokyo"))
        self.assertTrue(deploy.ships(E + "package-lock.json", "tokyo"))
        for name in ("frontend/console/live.js", "scripts/system-dashboard-server.py", "config/pm-relay.service",
                     E + ".env.example", E + "scripts/check-order-path.mjs"):
            self.assertFalse(deploy.ships(name, "tokyo"), name)


class Protected(unittest.TestCase):
    RUNTIME = (E + "results/dashboard/ledger.sqlite3", E + "results/live/x.jsonl", E + "node_modules/ws/index.js",
               E + ".env", "config/dashboard-secret.env", E + ".env.local", "data/dashboard/deployment.lock",
               "scripts/dashboard/__pycache__/push.cpython-311.pyc", E + "dist/node_modules/x.js")

    def test_runtime_paths_are_protected(self):
        for name in self.RUNTIME:
            self.assertTrue(deploy.protected(name), name)
        for name in (E + ".env.example", E + "dist/results.js", "scripts/dashboard/push.py"):
            self.assertFalse(deploy.protected(name), name)

    def test_sync_never_deletes_runtime_data(self):
        sweep = deploy.TARGETS["ireland"]["sweep"] + (E, "data/", "")
        existing = {name: "old" for name in self.RUNTIME + ("scripts/old-helper.py", E + "dist/old.js")}
        write, delete = deploy.plan({E + "dist/new.js": "n"}, existing, sweep)
        self.assertEqual(write, [E + "dist/new.js"])
        self.assertEqual(delete, [E + "dist/old.js", "scripts/old-helper.py"])

    def test_only_swept_prefixes_are_deleted(self):
        existing = {"frontend/console/old.js": "x", E + "dist/old.js": "x", E + "package.json": "same"}
        write, delete = deploy.plan({E + "package.json": "same"}, existing, deploy.TARGETS["tokyo"]["sweep"])
        self.assertEqual((write, delete), ([], [E + "dist/old.js"]))

    def test_release_may_not_carry_runtime_data(self):
        with self.assertRaises(ValueError):
            deploy.plan({E + "results/dashboard/ledger.sqlite3": "x"}, {}, ())

    def test_installed_walk_skips_protected_dirs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("scripts/a.py", "scripts/dashboard/__pycache__/a.pyc", E + "dist/node_modules/x.js",
                         E + "dist/cli/relay.js", E + "results/r.json", "config/dashboard-secret.env"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text("x")
            found = deploy.installed(root, {E + "package.json": "x"}, deploy.TARGETS["ireland"]["sweep"])
            self.assertEqual(sorted(found), ["backend/engine/dist/cli/relay.js", "config/dashboard-secret.env", "scripts/a.py"])
            self.assertEqual(deploy.plan({}, found, deploy.TARGETS["ireland"]["sweep"])[1],
                             ["backend/engine/dist/cli/relay.js", "scripts/a.py"])


class Refusals(unittest.TestCase):
    def git(self, root, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=root, check=True, capture_output=True)

    def test_dirty_worktree_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.git(root, "init", "-q")
            (root / "config").mkdir()
            (root / "config/pm-console.service").write_text("a")
            (root / "notes.txt").write_text("a")
            self.git(root, "add", ".")
            self.git(root, "commit", "-qm", "x")
            self.assertEqual(deploy.dirty(root), [])
            (root / "notes.txt").write_text("outside deployed paths")
            self.assertEqual(deploy.dirty(root), [])
            (root / "config/pm-console.service").write_text("b")
            (root / "scripts").mkdir()
            (root / "scripts/new.py").write_text("untracked")
            self.assertEqual(len(deploy.dirty(root)), 2)
            saved, deploy.ROOT = deploy.ROOT, root
            try:
                with self.assertRaises(SystemExit) as refused:
                    deploy.main(["ireland"])
                self.assertIn("uncommitted changes", str(refused.exception))
            finally:
                deploy.ROOT = saved

    def test_engine_running(self):
        self.assertIsNone(deploy.engine_running("", "", {"processRunning": False}))
        self.assertIsNone(deploy.engine_running("\n", "", None))   # console down, no unit, no process
        self.assertIn("pm-engine-abc.scope", deploy.engine_running("pm-engine-abc.scope loaded active running x\n", "", None))
        self.assertIn("4242", deploy.engine_running("", "4242\n", {"processRunning": False}))
        self.assertIsNotNone(deploy.engine_running("", "", {"processRunning": True}))
        self.assertIsNotNone(deploy.engine_running("", "", {"processRunning": None}))


class Arguments(unittest.TestCase):
    def test_parse(self):
        args = deploy.parse_args([])
        self.assertEqual((args.target, args.dry_run, args.wait_status), ("all", False, False))
        args = deploy.parse_args(["--dry-run", "tokyo", "--wait-status"])
        self.assertEqual((args.target, args.dry_run, args.wait_status), ("tokyo", True, True))
        for target in ("ireland", "setup-ireland", "setup-tokyo"):
            self.assertEqual(deploy.parse_args([target]).target, target)
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            deploy.parse_args(["pm-new"])

    def test_setup_prints_no_secret_values(self):
        text = deploy.SETUP["setup-ireland"] + deploy.SETUP["setup-tokyo"] + deploy.SETUP["setup-engine"]
        self.assertIn("openssl rand -hex 32 > /root/.config/pm-system/relay.key", text)
        self.assertIn("scp -3 pm-ire:/root/.config/pm-system/relay.key pm-tokyo:/root/.config/pm-system/relay.key", text)
        self.assertIn("SHASUMS256.txt | sha256sum -c -", text)
        self.assertNotIn("cat /root/.config/pm-system/relay.key", text)


class EngineBoxes(unittest.TestCase):
    """One engine box per account (pm-a, pm-b, pm-c): the agent and the engine only."""

    def test_targets(self):
        for name, host in (("engine-a", "pm-a"), ("engine-b", "pm-b"), ("engine-c", "pm-c")):
            t = deploy.TARGETS[name]
            self.assertEqual((t["host"], t["root"], t["box"]), (host, "/root/pm-system", host))
            self.assertEqual(t["units"], ("pm-agent.service",), "an engine box runs no console")
            self.assertEqual(set(t["system"]), {"/etc/systemd/system/pm-agent.service"})
            self.assertEqual(deploy.parse_args([name]).target, name)
        self.assertNotIn("engine-a", deploy.ALL_TARGETS, "an engine box is never part of `all` by accident")

    def test_ships_the_agent_and_engine_but_no_console(self):
        for name in (E + "dist/cli/platform.js", E + "dist/cli/account-data.js", "scripts/engine_agent.py",
                     "scripts/dashboard/account_data.py", "scripts/dashboard/strategy_config.py",
                     "scripts/dashboard_account.py", "config/pm-agent.service"):
            self.assertTrue(deploy.ships(name, "engine-a"), name)
        for name in ("frontend/console/live.js", "scripts/system-dashboard-server.py", "config/pm-console-nginx.conf",
                     "config/pm-console@.service", "config/accounts.json", "scripts/dashboard/ledger.py"):
            self.assertFalse(deploy.ships(name, "engine-a"), name)

    def test_box_guard(self):
        """A release names its box; the box says who it is in /root/.config/pm-system/box-id."""
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "box-id"
            with self.assertRaisesRegex(SystemExit, "no box id"):
                deploy.check_box("pm-a", marker)
            marker.write_text("pm-b\n")
            with self.assertRaisesRegex(SystemExit, "pm-b"):
                deploy.check_box("pm-a", marker)
            marker.write_text("pm-a\n")
            deploy.check_box("pm-a", marker)

    def test_tunnel(self):
        """pm-ire reaches each engine box's agent through ssh -L; the key can only forward that port."""
        unit = (REPO / "config" / "pm-tunnel@.service").read_text(encoding="utf-8")
        self.assertIn("ExecStart=/usr/bin/ssh -N -F /root/.ssh/tunnels.config %i", unit)
        self.assertIn("Restart=always", unit)
        for account, (host, port) in {"a": ("pm-a", 18777), "b": ("pm-b", 18787), "c": ("pm-c", 18797)}.items():
            line = deploy.tunnel_authorized_key("ssh-ed25519 AAAAkey pm-ire-tunnel")
            self.assertTrue(line.startswith('restrict,port-forwarding,permitopen="127.0.0.1:18767",command="/bin/false" '), line)
            config = deploy.tunnel_config({host: (port, "1.2.3.4")})
            self.assertIn(f"LocalForward 127.0.0.1:{port} 127.0.0.1:18767", config)
            self.assertIn("ExitOnForwardFailure yes", config)
            self.assertIn(f"HostKeyAlias {host}", config, "an IP change does not break the host key")


class ConsoleBox(unittest.TestCase):
    """Once the engines run on their own boxes, pm-ire is the console only: its
    deploy ships the consoles and tunnels, never restarts an agent there, and
    does not wait for an engine on another box to stop."""

    def test_ireland_runs_consoles_and_tunnels_only(self):
        t = deploy.TARGETS["ireland"]
        self.assertNotIn("pm-agent.service", t["units"], "no agent on the console box")
        self.assertIn("pm-agent.service", t["retired_units"], "the old local agent stays off")
        self.assertEqual(set(t["units"]), {"pm-console@1.service", "pm-console@2.service", "pm-console@3.service"})
        self.assertNotIn("/etc/systemd/system/pm-agent.service", t["system"])
        self.assertIn("/etc/systemd/system/pm-tunnel@.service", t["system"])
        self.assertFalse(t.get("engine_local", False), "a console deploy does not refuse for a remote engine")
        for name in ("scripts/engine_agent.py", E + "dist/cli/platform.js"):
            self.assertTrue(deploy.ships(name, "ireland"), name)

    def test_console_health_ignores_remote_engines(self):
        """The check is that each console answers, whatever its engine is doing."""
        self.assertTrue(deploy.console_healthy([200, 200, 200]))
        self.assertFalse(deploy.console_healthy([200, 502, 200]))


class Rollback(unittest.TestCase):
    """A failed deploy puts every unit back as it was (review 2026-12-02: the
    Ireland consoles are pm-console@1..3 from one template file, and rollback
    left all three stopped and disabled)."""

    def run_rollback(self, units, before_units):
        calls = []
        saved = deploy.sh
        deploy.sh = lambda *args, **kw: calls.append(args) or ""
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root, before = Path(tmp) / "root", Path(tmp) / "before"
                root.mkdir(); before.mkdir()
                state = {"created": [], "npm": False, "was_active": True,
                         # The template's file is restored by the system-file loop, not tested here.
                         "system": {}, "links": {}, "units": before_units}
                deploy.rollback(root, before, state, units[0], units)
        finally:
            deploy.sh = saved
        return [args for args in calls if args[0] == "systemctl"]

    def test_running_consoles_come_back(self):
        units = ("pm-console@1.service", "pm-console@2.service", "pm-console@3.service")
        calls = self.run_rollback(units, {u: {"enabled": True, "active": True} for u in units})
        for unit in units:
            self.assertNotIn(("systemctl", "disable", unit), calls, f"{unit} stays enabled")
            self.assertIn(("systemctl", "restart", unit), calls, f"{unit} runs again")

    def test_first_install_leaves_nothing_enabled(self):
        units = ("pm-console@1.service",)
        calls = self.run_rollback(units, {"pm-console@1.service": {"enabled": False, "active": False}})
        self.assertIn(("systemctl", "disable", "pm-console@1.service"), calls)
        self.assertNotIn(("systemctl", "restart", "pm-console@1.service"), calls)

    def test_a_stopped_unit_stays_stopped(self):
        units = ("pm-console@1.service", "pm-console@2.service")
        calls = self.run_rollback(units, {"pm-console@1.service": {"enabled": True, "active": True},
                                          "pm-console@2.service": {"enabled": True, "active": False}})
        self.assertIn(("systemctl", "restart", "pm-console@1.service"), calls)
        self.assertNotIn(("systemctl", "restart", "pm-console@2.service"), calls)
        self.assertNotIn(("systemctl", "disable", "pm-console@2.service"), calls)

    def test_state_records_each_unit(self):
        saved = deploy.sh
        answers = {("is-enabled", "a.service"): "enabled", ("is-active", "a.service"): "active",
                   ("is-enabled", "b.service"): "disabled", ("is-active", "b.service"): "inactive"}
        deploy.sh = lambda *args, **kw: answers.get((args[1], args[2]), "")
        try:
            self.assertEqual(deploy.unit_states(("a.service", "b.service")),
                             {"a.service": {"enabled": True, "active": True}, "b.service": {"enabled": False, "active": False}})
        finally:
            deploy.sh = saved


class RelayUnit(unittest.TestCase):
    def test_unit_text(self):
        text = (REPO / "config/pm-relay.service").read_text(encoding="utf-8")
        lines = {line.split("=", 1)[0]: line.split("=", 1)[1] for line in text.splitlines() if "=" in line and not line.startswith("#")}
        self.assertEqual(lines["ExecStart"], "/usr/local/bin/node /root/pm-relay/backend/engine/dist/cli/relay.js")
        self.assertEqual(lines["EnvironmentFile"], "/root/.config/pm-system/relay.env")
        self.assertEqual((lines["Restart"], lines["RestartSec"], lines["Nice"]), ("always", "2", "-5"))
        self.assertEqual((lines["NoNewPrivileges"], lines["ProtectSystem"]), ("true", "full"))
        self.assertEqual(deploy.TARGETS["tokyo"]["system"], {"/etc/systemd/system/pm-relay.service": "config/pm-relay.service"})


if __name__ == "__main__":
    unittest.main()
