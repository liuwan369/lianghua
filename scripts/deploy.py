"""Deploy the committed HEAD: the console to Ireland (pm-ire, AWS 54.74.238.125), the lead relay to Tokyo (pm-tokyo).

  python scripts/deploy.py [ireland|tokyo|all] [--dry-run] [--wait-status]
  python scripts/deploy.py setup-ireland | setup-tokyo    # print the one-time operator commands

Runtime data is never written or deleted: results/, node_modules/ (npm ci only
when package-lock.json changed), .env files, data/. Every file a release
replaces or deletes is first copied to <release dir>/before/; a failed health
check restores it. The remote half is this same file, piped to the server's
python3 (3.11, stdlib only) as `python3 - apply <target> <release dir>`.
"""
import argparse, hashlib, io, json, os, shlex, shutil, subprocess, sys, tarfile, time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent   # remote: __file__ is "<stdin>", ROOT unused
E = "backend/engine/"
# Both changed on 2026-12-11 (AWS restarted both boxes): Ireland 3.254.138.119 -> 54.74.238.125,
# Tokyo 54.250.246.15 -> 54.199.128.112.
SITE, IRELAND_IP, TOKYO_IP, NODE = "54-74-238-125.sslip.io", "54.74.238.125", "54.199.128.112", "v24.13.0"
# The Ireland box sees only its private address (AWS Lightsail NAT). The Baxet
# Dublin box (2026-11-20/21, went dark) must never get a release again.
IRELAND_PRIVATE = "172.26.1.100"
RETIRED_IRELAND_PRIVATE = "194.87.245.135"
DEPLOYED_PATHS = ("backend/engine", "frontend/console", "scripts", "config")
TARGETS = {
    # The console box: one console instance per account (pm-console@<id>,
    # config/accounts.json) and the tunnels to the engine boxes. Since
    # 2026-11-22 every engine runs on its own box (pm-a, pm-b, pm-c), so this box runs
    # no agent and a console deploy never waits for an engine to stop.
    "ireland": {"host": "pm-ire", "root": "/root/pm-system", "releases": "/root/pm-releases",
                "unit": "pm-console@1.service", "units": ("pm-console@1.service", "pm-console@2.service", "pm-console@3.service"),
                "retired_units": ("pm-console.service", "pm-agent.service"),
                "env": "/root/.config/pm-system/console-1.env",
                "envs": ("/root/.config/pm-system/console-1.env", "/root/.config/pm-system/console-2.env",
                         "/root/.config/pm-system/console-3.env"),
                "lock": "/root/pm-system/data/dashboard/deployment.lock",   # the agent's start lock too
                "sweep": (E + "dist/", E + "scripts/", "frontend/console/", "scripts/", "config/"),
                "system": {"/etc/systemd/system/pm-console@.service": "config/pm-console@.service",
                           "/etc/systemd/system/pm-tunnel@.service": "config/pm-tunnel@.service",
                           "/etc/nginx/sites-available/pm-console": "config/pm-console-nginx.conf"}},
    # One engine box per account: the engine agent and the engine, no console.
    # The box says who it is in BOX_ID_FILE; a release for another box is refused.
    "engine-a": {"host": "pm-a", "box": "pm-a", "root": "/root/pm-system", "releases": "/root/pm-releases",
                 "unit": "pm-agent.service", "units": ("pm-agent.service",),
                 "env": "/root/.config/pm-system/agent.env", "envs": ("/root/.config/pm-system/agent.env",),
                 "lock": "/root/pm-system/data/dashboard/deployment.lock",
                 "sweep": (E + "dist/", "scripts/", "config/"),
                 "system": {"/etc/systemd/system/pm-agent.service": "config/pm-agent.service"}},
    "engine-b": {"host": "pm-b", "box": "pm-b", "root": "/root/pm-system", "releases": "/root/pm-releases",
                 "unit": "pm-agent.service", "units": ("pm-agent.service",),
                 "env": "/root/.config/pm-system/agent.env", "envs": ("/root/.config/pm-system/agent.env",),
                 "lock": "/root/pm-system/data/dashboard/deployment.lock",
                 "sweep": (E + "dist/", "scripts/", "config/"),
                 "system": {"/etc/systemd/system/pm-agent.service": "config/pm-agent.service"}},
    "engine-c": {"host": "pm-c", "box": "pm-c", "root": "/root/pm-system", "releases": "/root/pm-releases",
                 "unit": "pm-agent.service", "units": ("pm-agent.service",),
                 "env": "/root/.config/pm-system/agent.env", "envs": ("/root/.config/pm-system/agent.env",),
                 "lock": "/root/pm-system/data/dashboard/deployment.lock",
                 "sweep": (E + "dist/", "scripts/", "config/"),
                 "system": {"/etc/systemd/system/pm-agent.service": "config/pm-agent.service"}},
    "tokyo": {"host": "pm-tokyo", "root": "/root/pm-relay", "releases": "/root/pm-relay-releases",
              "unit": "pm-relay.service", "units": ("pm-relay.service",), "env": "/root/.config/pm-system/relay.env",
              "envs": ("/root/.config/pm-system/relay.env",),
              "lock": "/root/pm-relay-releases/deploy.lock", "sweep": (E + "dist/",),
              "system": {"/etc/systemd/system/pm-relay.service": "config/pm-relay.service"}},
}
PROTECTED_DIRS = {"results", "node_modules", "data", "__pycache__"}
# `all` is the console box and the relay; an engine box is always named on purpose.
ALL_TARGETS = ("ireland", "tokyo")
ENGINE_TARGETS = ("engine-a", "engine-b", "engine-c")
BOX_ID_FILE = "/root/.config/pm-system/box-id"
AGENT_PORT = 18767
# The console box reaches each engine box's agent on this local port (pm-tunnel@<box>).
TUNNEL_PORTS = {"pm-a": 18777, "pm-b": 18787, "pm-c": 18797}
# What an engine box runs: the agent and its modules, the engine, the unit.
ENGINE_BOX_SCRIPTS = ("scripts/engine_agent.py", "scripts/dashboard_account.py", "scripts/dashboard/__init__.py",
                      "scripts/dashboard/account_data.py", "scripts/dashboard/config.py", "scripts/dashboard/replica.py",
                      "scripts/dashboard/strategy_config.py", "scripts/dashboard/system_metrics.py",
                      "scripts/dashboard/timestamps.py", "scripts/deploy.py", "config/pm-agent.service")
NGINX_SITE, NGINX_AUTH = "/etc/nginx/sites-available/pm-console", "/etc/nginx/pm-console.htpasswd"
NGINX_LINKS = ("/etc/nginx/sites-enabled/pm-console", "/etc/nginx/sites-enabled/default")
CERT = "/etc/letsencrypt/live/%s/fullchain.pem" % SITE
CONSOLE = "http://127.0.0.1:18766"
AGENT = "http://127.0.0.1:18767"
NODE_BIN = "/usr/local/bin/node"   # Node 24; Debian's /usr/bin/node is 18
HEALTH_PATHS = ("/api/runtime/status", "/api/diagnostics/health", "/console/auto-trade.html")


def ships(name, target):
    """Whether a file of the built tree goes to the target's program directory. Tests stay home."""
    parts = name.split("/")
    if "regress" in parts or "__pycache__" in parts:
        return False
    if name in (E + "package.json", E + "package-lock.json", E + ".release") or name.startswith(E + "dist/"):
        return True
    if target in ENGINE_TARGETS:
        return name in ENGINE_BOX_SCRIPTS or name == E + ".env.example"
    return target == "ireland" and (name == E + ".env.example" or name.startswith(
        (E + "scripts/", "frontend/console/", "scripts/", "config/")))


def protected(name):
    """Runtime data a sync never deletes or overwrites: results/, node_modules/, data/, .env files."""
    parts = name.split("/")
    base = parts[-1]
    return (bool(PROTECTED_DIRS & set(parts[:-1])) or base == ".env" or base.endswith(".env")
            or (base.startswith(".env.") and base != ".env.example"))


def plan(files, existing, sweep):
    """files, existing: name -> sha256. Returns (names to write, names to delete)."""
    bad = [name for name in files if protected(name)]
    if bad:
        raise ValueError("release would overwrite runtime data: " + ", ".join(bad))
    write = sorted(name for name, digest in files.items() if existing.get(name) != digest)
    delete = sorted(name for name in existing
                    if name not in files and name.startswith(tuple(sweep)) and not protected(name))
    return write, delete


def dirty(root):
    """Uncommitted or untracked changes under the deployed paths (git status lines)."""
    out = subprocess.run(["git", "status", "--porcelain", "--", *DEPLOYED_PATHS], cwd=root,
                         capture_output=True, text=True, check=True).stdout
    return [line for line in out.splitlines() if line.strip()]


def engine_running(units, pids, status):
    """Why an engine counts as running, or None. status: the console's runtime status, None if unreadable."""
    if units.strip():
        return "active unit " + units.split()[0]
    if pids.strip():
        return "dist/cli/platform.js pid " + " ".join(pids.split())
    if status is not None and status.get("processRunning") is not False:
        return "console says processRunning=%s" % status.get("processRunning")
    return None


def parse_args(argv):
    parser = argparse.ArgumentParser(prog="deploy.py", description="Deploy the committed HEAD: console to Ireland, relay to Tokyo.")
    parser.add_argument("target", nargs="?", default="all",
                        choices=["ireland", "tokyo", *ENGINE_TARGETS, "all", "setup-ireland", "setup-tokyo", "setup-engine"],
                        help="where to deploy (default all); setup-* only prints the one-time operator commands")
    parser.add_argument("--dry-run", action="store_true", help="build locally and print the remote steps; contact no server")
    parser.add_argument("--wait-status", action="store_true", help="tokyo: wait up to 70 s for a relay_status line with trades sent")
    return parser.parse_args(argv)


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


# ---- local: build HEAD, bundle, ship -------------------------------------------------------------

def remove_build(path):
    link = path / E / "node_modules"   # the checkout's real node_modules: drop the link, never walk into it
    if link.is_symlink() or os.path.isjunction(link):
        os.rmdir(link) if link.is_dir() else os.unlink(link)
    if path.exists():
        shutil.rmtree(path)


def build_tree(rev):
    deploy_dir = ROOT / ".deploy"
    deploy_dir.mkdir(exist_ok=True)
    build = deploy_dir / (rev[:7] + "-build")
    for path in sorted(deploy_dir.glob("*-build"), key=lambda p: p.stat().st_mtime)[:-2] + [build]:
        remove_build(path)
    build.mkdir()
    archive = subprocess.run(["git", "archive", rev, *DEPLOYED_PATHS], cwd=ROOT, capture_output=True, check=True).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as source:
        source.extractall(build, filter="data")
    os.symlink(ROOT / E / "node_modules", build / E / "node_modules", target_is_directory=True)
    subprocess.run([shutil.which("npm.cmd") or "npm", "run", "build"], cwd=build / E, check=True)
    (build / E / ".release").write_text(rev[:7] + "\n")
    return build


def tree(build):
    for directory, dirs, names in os.walk(build):
        dirs[:] = [d for d in dirs if d != "node_modules"]
        for name in names:
            yield Path(directory, name).relative_to(build).as_posix()


def bundle(build, rev, target, path):
    """Write the release tarball (shipped files, unit/nginx sources, manifest.json); return name -> sha256."""
    files = {name: sha(build / name) for name in sorted(tree(build)) if ships(name, target)}
    extra = sorted(set(TARGETS[target]["system"].values()) - set(files))
    missing = [name for name in extra if not (build / name).is_file()]
    if missing:
        raise SystemExit("HEAD has no " + ", ".join(missing) + ": commit it first")
    with tarfile.open(path, "w:gz") as tar:
        for name, data in [*((n, (build / n).read_bytes()) for n in [*files, *extra]),
                           ("manifest.json", json.dumps({"rev": rev, "target": target, "files": files}).encode())]:
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime, info.uname, info.gname = len(data), 0o644, int(time.time()), "root", "root"
            tar.addfile(info, io.BytesIO(data))
    return files



def main(argv):
    args = parse_args(argv)
    if args.target.startswith("setup-"):
        print(SETUP[args.target].strip())
        return 0
    changes = dirty(ROOT)
    if changes and not args.dry_run:
        raise SystemExit("refusing: uncommitted changes in deployed paths (only HEAD ships), commit first:\n  "
                         + "\n  ".join(changes[:20]))
    if changes:
        print("dry run: %d uncommitted change(s) in deployed paths are not shipped; a real deploy would refuse" % len(changes))
    rev = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    build = build_tree(rev)
    for target in (list(ALL_TARGETS) if args.target == "all" else [args.target]):
        t = TARGETS[target]
        release, tarball = "%s/%s-%s" % (t["releases"], rev[:7], stamp), ROOT / ".deploy" / ("%s-%s.tar.gz" % (rev[:7], target))
        files = bundle(build, rev, target, tarball)
        upload = ["ssh", "-o", "BatchMode=yes", t["host"], "mkdir -p -m 700 %s && tar xzf - -C %s" % ((shlex.quote(release),) * 2)]
        remote = ["ssh", "-o", "BatchMode=yes", t["host"], "python3 - apply %s %s%s" % (target, shlex.quote(release), " --wait-status" * args.wait_status)]
        print("%s (%s): HEAD %s, %d program files, .deploy/%s %d KB" % (target, t["host"], rev[:7], len(files), tarball.name, tarball.stat().st_size // 1024))
        if args.dry_run:
            print("  would run: %s < .deploy/%s" % (shlex.join(upload), tarball.name))
            print("  would run: %s < scripts/deploy.py" % shlex.join(remote))
            for step in STEPS[target]:
                print("    - " + step.format(**{**t, "release": release, "sweep": ", ".join(t["sweep"])}))
            continue
        with tarball.open("rb") as stream:
            subprocess.run(upload, stdin=stream, check=True)
        if subprocess.run(remote, input=Path(__file__).read_bytes()).returncode:
            raise SystemExit("%s: deploy failed (output above); release dir %s on %s" % (target, release, t["host"]))
    return 0


STEPS = {**{name: [
    "need /usr/local/bin/node and {env}; this box's id in " + BOX_ID_FILE + " must be {box}; take flock {lock}",
    "refuse if a pm-engine-* scope/service is active, a dist/cli/platform.js process exists, or the agent says running",
    "diff {release} against {root}; copy replaced and deleted files to {release}/before/",
    "stop pm-agent; write the agent, its modules and dist; delete unshipped files under {sweep}; npm ci --omit=dev if the lock changed or node_modules is missing",
    "install pm-agent.service; daemon-reload, enable + restart; expect /state with box {box} and running false within 30 s, else restore before/ and exit 1"]
    for name in ENGINE_TARGETS}, "ireland": [
    "need /usr/local/bin/node and {env}; take flock {lock}",
    "refuse if a pm-engine-* scope/service or a dist/cli/platform.js process is on this box (engines on pm-a/pm-b/pm-c keep trading)",
    "diff {release} against {root}; copy replaced and deleted files to {release}/before/",
    "stop pm-console@1/@2 (the retired pm-console and local pm-agent units: disabled, unit files removed); write changed files; delete unshipped files under {sweep} (never results/, node_modules/, data/, .env)",
    "npm ci --omit=dev only if package-lock.json changed; install pm-console@.service + pm-tunnel@.service; nginx site + link, drop default link, nginx -t, reload (only when nginx, certificate and htpasswd exist)",
    "move the console data once (scripts/migrate_console_data.py: copies, never deletes)",
    "daemon-reload, enable + restart pm-console@1 and @2; expect 200 from " + ", ".join(HEALTH_PATHS) + " on both within 30 s, else restore before/ and exit 1"],
  "tokyo": [
    "need /usr/local/bin/node (Node 24) and {env}; take flock {lock}",
    "diff {release} against {root}; copy replaced and deleted files to {release}/before/",
    "stop pm-relay; write dist + package files; delete unshipped files under {sweep}; npm ci --omit=dev if the lock changed or node_modules is missing",
    "install pm-relay.service; daemon-reload, enable + restart; expect active and no relay_error (8 s; --wait-status: a relay_status with sent > 0 within 70 s), else restore before/ and exit 1"]}


# ---- remote half: runs on the server under python3 3.11 ----------------------------------------

def sh(*cmd, check=True, cwd=None):
    env = {**os.environ, "PATH": "/usr/local/bin:" + os.environ.get("PATH", "/usr/bin:/bin")}   # Node 24 before Debian's
    done = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd, env=env)
    if check and done.returncode:
        raise RuntimeError("%s failed (%d): %s" % (" ".join(cmd), done.returncode, (done.stderr or done.stdout)[-800:].strip()))
    return done.stdout


def fetch(path):
    import urllib.request
    with urllib.request.urlopen(CONSOLE + path, timeout=5) as response:
        return response.status, response.read()


def agent_status():
    """The engine box's agent, shaped like the console's status for engine_running()."""
    try:
        import urllib.request
        with urllib.request.urlopen(AGENT + "/state", timeout=5) as response:
            return {"processRunning": json.loads(response.read())["status"]["running"]}
    except Exception as error:
        if isinstance(getattr(error, "reason", error), ConnectionRefusedError):
            return None   # agent down (first deploy): the unit and process checks still apply
        return {"processRunning": "unreadable (%s)" % type(error).__name__}


def console_status():
    try:
        return json.loads(fetch("/api/runtime/status")[1])
    except Exception as error:
        if isinstance(getattr(error, "reason", error), ConnectionRefusedError):
            return None   # console down (first deploy): the unit and process checks still apply
        return {"processRunning": "unreadable (%s)" % type(error).__name__}


def check_box(box, marker=BOX_ID_FILE):
    """Refuse a release whose target box is not this box (the marker it was set up with)."""
    try:
        here = Path(marker).read_text(encoding="utf-8").strip()
    except OSError:
        raise SystemExit("refusing: no box id at %s; run the one-time `python scripts/deploy.py setup-engine` steps" % marker)
    if here != box:
        raise SystemExit("refusing: this is %s, the release is for %s" % (here, box))


def tunnel_authorized_key(public_key):
    """The console box's tunnel key on an engine box: it can only forward the agent's port."""
    return 'restrict,port-forwarding,permitopen="127.0.0.1:%d",command="/bin/false" %s' % (AGENT_PORT, public_key.strip())


def tunnel_config(boxes):
    """~/.ssh/tunnels.config on the console box. boxes: name -> (local port, public IP).
    HostKeyAlias keeps the host key valid when an IP changes (edit HostName only)."""
    blocks = []
    for name, (port, ip) in sorted(boxes.items()):
        blocks.append("\n".join((
            "Host %s" % name, "  HostName %s" % ip, "  User root", "  HostKeyAlias %s" % name,
            "  IdentityFile /root/.ssh/tunnel_ed25519", "  IdentitiesOnly yes",
            "  LocalForward 127.0.0.1:%d 127.0.0.1:%d" % (port, AGENT_PORT),
            "  ServerAliveInterval 10", "  ServerAliveCountMax 3", "  ExitOnForwardFailure yes",
            "  StrictHostKeyChecking yes", "  BatchMode yes")))
    return "\n\n".join(blocks) + "\n"


def put(source, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    temporary = dest.with_name(dest.name + ".deploy-tmp")
    shutil.copyfile(source, temporary)
    os.chmod(temporary, 0o644)
    os.replace(temporary, dest)


def installed(root, names, sweep):
    found = {name for name in names if (root / name).is_file()}
    for prefix in sweep:
        for directory, dirs, files in os.walk(root / prefix):
            dirs[:] = [d for d in dirs if d not in PROTECTED_DIRS]
            found.update(Path(directory, f).relative_to(root).as_posix() for f in files)
    return {name: sha(root / name) for name in found if (root / name).is_file() and not (root / name).is_symlink()}


def nginx_ready():
    missing = [what for what, ok in (("nginx", shutil.which("nginx")), (CERT, Path(CERT).is_file()),
                                     (NGINX_AUTH, Path(NGINX_AUTH).is_file())) if not ok]
    if missing:
        print("nginx: not touched, missing " + ", ".join(missing) + " (see python scripts/deploy.py setup-ireland)", flush=True)
    return not missing


def console_healthy(codes):
    return bool(codes) and all(code == 200 for code in codes)


def check_console():
    """Every account's console answers its pages. What its engine (on its own
    box) is doing is not this deploy's business."""
    deadline, last = time.time() + 30, None
    ports = [18766, 18776, 18786]
    while time.time() < deadline:
        time.sleep(1)
        try:
            import urllib.request
            codes = []
            for port in ports:
                for path in HEALTH_PATHS:
                    with urllib.request.urlopen("http://127.0.0.1:%d%s" % (port, path), timeout=5) as response:
                        codes.append(response.status)
        except Exception as error:
            last = error
            continue
        if console_healthy(codes):
            return "consoles %s answer 200 on %s" % (", ".join(map(str, ports)), ", ".join(HEALTH_PATHS))
        last = codes
    raise RuntimeError("consoles not healthy within 30 s: %s" % last)


def check_agent(box):
    deadline, last = time.time() + 30, None
    while time.time() < deadline:
        time.sleep(1)
        try:
            import urllib.request
            with urllib.request.urlopen(AGENT + "/state", timeout=5) as response:
                state = json.loads(response.read())
        except Exception as error:
            last = error
            continue
        if state.get("box") != box:
            raise RuntimeError("agent says box=%s, expected %s" % (state.get("box"), box))
        if state["status"]["running"] is not False:
            raise RuntimeError("agent says running=%s after restart" % state["status"]["running"])
        return "pm-agent answers on %s, box %s, not running" % (AGENT, box)
    raise RuntimeError("agent not answering within 30 s: %s" % last)


def check_relay(since, wait_status):
    limit = 70 if wait_status else 8
    while True:
        time.sleep(2)
        active = sh("systemctl", "is-active", "pm-relay.service", check=False).strip()
        lines = sh("journalctl", "-u", "pm-relay.service", "--since", "@%d" % since, "-o", "cat", "--no-pager", check=False).splitlines()
        errors = [line for line in lines if '"relay_error"' in line]
        if errors:
            raise RuntimeError("relay: " + errors[-1][:300])
        statuses = [json.loads(line) for line in lines if line.startswith('{"kind":"relay_status"')]
        sent = sum(statuses[-1]["sent"].values()) if statuses else 0
        over = time.time() - since >= limit
        if active == "active" and (sent > 0 if wait_status else over):
            return "pm-relay active, " + ("%d trades sent in the last status line" % sent if statuses else "no relay_error")
        if over:
            raise RuntimeError("relay %s, %s after %d s" % (active, "sent=%d" % sent if statuses else "no relay_status", limit))


def apply(target, release, wait_status):
    import fcntl
    t, release = TARGETS[target], Path(release)
    root, unit, before = Path(t["root"]), t["unit"], release / "before"
    manifest = json.loads((release / "manifest.json").read_text())
    for need in (NODE_BIN, *t["envs"]):
        if not Path(need).is_file():
            raise SystemExit("%s is missing: run the one-time steps of `python scripts/deploy.py setup-%s`" % (need, target))
    Path(t["lock"]).parent.mkdir(parents=True, exist_ok=True)
    lock = open(t["lock"], "a+")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit("refusing: another deploy or an engine start holds " + t["lock"])
    if target == "ireland":
        # Only the Ireland console box (its private address is fixed; the public one
        # changed 12-11). The retired Baxet box must never get a release again (user 2026-11-20).
        here = sh("hostname", "-I", check=False).split() + [sh("hostname", check=False).strip()]
        if RETIRED_IRELAND_PRIVATE in here or not any(ip in (IRELAND_IP, IRELAND_PRIVATE) for ip in here):
            raise SystemExit("refusing: this is not the Ireland box %s (got %s); the Baxet box is retired" % (IRELAND_IP, " ".join(here)))
        # Only an engine on THIS box blocks a console deploy (one left from
        # before the move); the engines on pm-a/pm-b trade on regardless.
        why = engine_running(sh("systemctl", "list-units", "--type=scope,service", "--state=active", "--no-legend", "pm-engine-*"),
                             sh("pgrep", "-f", "dist/cli/platform.js", check=False), None)
        if why:
            raise SystemExit("refusing: an engine is running on the console box (%s); stop it first" % why)
    if target in ENGINE_TARGETS:
        check_box(t["box"])
        why = engine_running(sh("systemctl", "list-units", "--type=scope,service", "--state=active", "--no-legend", "pm-engine-*"),
                             sh("pgrep", "-f", "dist/cli/platform.js", check=False), agent_status())
        if why:
            raise SystemExit("refusing: engine may be running on %s (%s); stop trading in the console first" % (t["box"], why))
    existing = installed(root, manifest["files"], t["sweep"])
    write, delete = plan(manifest["files"], existing, t["sweep"])
    lockfile = E + "package-lock.json"
    npm = existing.get(lockfile) != manifest["files"][lockfile] or not (root / E / "node_modules").is_dir()
    system = {dest: src for dest, src in t["system"].items() if dest != NGINX_SITE or nginx_ready()}
    links = list(NGINX_LINKS) if NGINX_SITE in system else []
    units = t["units"]
    state = {"created": [n for n in write if n not in existing], "npm": npm,
             "was_active": sh("systemctl", "is-active", unit, check=False).strip() == "active",
             # Each unit as it was, restored exactly on failure (Ireland's
             # pm-console@1..3 share one template file, review 2026-12-02).
             "units": unit_states(units),
             "system": {dest: Path(dest).is_file() for dest in system},
             "links": {link: os.readlink(link) if os.path.islink(link) else None for link in links}}
    for name in [n for n in write if n in existing] + delete:
        put(root / name, before / name)
    for dest, existed in state["system"].items():
        if existed:
            put(Path(dest), before / "_system" / Path(dest).name)
    (release / "before.json").write_text(json.dumps(state, indent=1))
    print("%s: %d to write, %d to delete, npm ci %s; previous files in %s" % (
        target, len(write), len(delete), "yes" if npm else "no", before), flush=True)
    try:
        for name in reversed(units):
            sh("systemctl", "stop", name, check=False)
        for name in t.get("retired_units", ()):
            # Replaced by the per-account template: stop, disable, remove the unit file.
            sh("systemctl", "disable", "--now", name, check=False)
            old = Path("/etc/systemd/system") / name
            if old.is_file():
                put(old, before / "_system" / name)
                old.unlink()
        for name in write:
            put(release / name, root / name)
        for name in delete:
            (root / name).unlink()
        if npm:
            sh("npm", "ci", "--omit=dev", "--no-audit", "--no-fund", cwd=root / E)
        for dest, src in system.items():
            put(release / src, Path(dest))
        for link in links:
            Path(link).unlink(missing_ok=True)
        if links:
            Path(links[0]).symlink_to(NGINX_SITE)
            sh("nginx", "-t")
            sh("systemctl", "reload-or-restart", "nginx")
        sh("systemctl", "daemon-reload")
        if target == "ireland":
            sh("python3", str(root / "scripts" / "migrate_console_data.py"), "--root", str(root))
        started = time.time()
        for name in units:
            sh("systemctl", "enable", name)
            sh("systemctl", "restart", name)
        result = (check_console() if target == "ireland" else check_agent(t["box"]) if target in ENGINE_TARGETS
                  else check_relay(started, wait_status))
    except Exception as error:
        print("FAILED: %s; rolling back" % error, flush=True)
        rollback(root, before, state, unit, units, t.get("retired_units", ()))
        raise SystemExit("%s: rolled back to the previous program files" % target)
    (release / "result.json").write_text(json.dumps({"rev": manifest["rev"], "written": write, "deleted": delete,
                                                      "npm": npm, "nginx": bool(links), "check": result}, indent=1))
    print("%s OK: HEAD %s live in %s; %d written, %d deleted, npm ci %s, nginx %s; %s" % (
        target, manifest["rev"][:7], root, len(write), len(delete), "ran" if npm else "skipped",
        "reloaded" if links else "untouched", result), flush=True)


def unit_states(units):
    """Each unit's enabled/active state before a deploy touches it."""
    return {name: {"enabled": sh("systemctl", "is-enabled", name, check=False).strip() == "enabled",
                   "active": sh("systemctl", "is-active", name, check=False).strip() == "active"} for name in units}


def rollback(root, before, state, unit, units=(), retired=()):
    names = units or (unit,)
    # A release from before per-unit states: a unit counts as it was if its file existed.
    was = state.get("units") or {name: {"enabled": bool(state["system"].get("/etc/systemd/system/" + name)),
                                        "active": state["was_active"]} for name in names}
    for name in reversed(names):
        sh("systemctl", "stop", name, check=False)
        if not was.get(name, {}).get("enabled"):
            sh("systemctl", "disable", name, check=False)   # first install: leave no enabled link behind
    for name in state["created"]:
        (root / name).unlink(missing_ok=True)
    for path in before.rglob("*"):
        if path.is_file() and path.relative_to(before).parts[0] != "_system":
            put(path, root / path.relative_to(before))
    if state["npm"]:
        sh("npm", "ci", "--omit=dev", "--no-audit", "--no-fund", cwd=root / E, check=False)
    for dest, existed in state["system"].items():
        put(before / "_system" / Path(dest).name, Path(dest)) if existed else Path(dest).unlink(missing_ok=True)
    for link, old in state["links"].items():
        Path(link).unlink(missing_ok=True)
        if old:
            Path(link).symlink_to(old)
    if state["links"] and not subprocess.run(["nginx", "-t"], capture_output=True).returncode:
        sh("systemctl", "reload-or-restart", "nginx", check=False)
    for name in retired:
        # A retired unit this deploy removed comes back, and runs again below.
        saved = before / "_system" / name
        if saved.is_file():
            put(saved, Path("/etc/systemd/system") / name)
    sh("systemctl", "daemon-reload", check=False)
    for name in retired:
        if (before / "_system" / name).is_file():
            sh("systemctl", "enable", "--now", name, check=False)
    for name in names:
        if was.get(name, {}).get("active"):
            sh("systemctl", "restart", name, check=False)



SETUP = {"setup-ireland": """
# One-time Ireland setup (pm-ire). Run these yourself; nothing below prints a secret.
# 1. Firewall on pm-ire2 (ufw; keep SSH 22 as it is):
#      HTTPS 443/tcp   any IP           console
#      HTTP   80/tcp   any IP           certificate issue/renewal, redirects to 443
#      Custom 47001/tcp + 47001/udp     restricted to %(tokyo)s/32 only (Tokyo relay)
# 2. Packages, nginx password, certificate (port 80 must already be open):
ssh pm-ire 'apt-get update && apt-get install -y nginx certbot python3-certbot-nginx apache2-utils'
ssh -t pm-ire 'htpasswd -B -c /etc/nginx/pm-console.htpasswd <user> && chown root:www-data /etc/nginx/pm-console.htpasswd && chmod 640 /etc/nginx/pm-console.htpasswd'
ssh -t pm-ire 'certbot certonly --nginx -d %(site)s'
# 3. Relay key (32 random bytes as hex, mode 600; it never leaves the two servers):
ssh pm-ire 'install -d -m 700 /root/.config/pm-system && (umask 077; openssl rand -hex 32 > /root/.config/pm-system/relay.key) && chmod 600 /root/.config/pm-system/relay.key'
# 4. Two environment files (mode 600), written with an editor:
ssh -t pm-ire 'f=/root/.config/pm-system/console-1.env; [ -e $f ] || install -m 600 /dev/null $f; ${EDITOR:-nano} $f'
#    console-<id>.env, one per account in config/accounts.json (no keys, no unlock):
#      PM_TRUST_ACCOUNT_PROXY=1
#      PM_CONSOLE_PORT=<the account's port in config/accounts.json>
#      PM_AGENT_URL=<the account's agentUrl in config/accounts.json>
#      PM_AGENT_BOX=<the engine box's PM_BOX_ID>
#      PM_ACCOUNT_WALLET=<the account's wallet address, lower case>
ssh -t pm-ire 'f=/root/.config/pm-system/agent.env; [ -e $f ] || install -m 600 /dev/null $f; ${EDITOR:-nano} $f'
#    agent.env (the engine box's agent; the engine inherits it):
#      PM_BOX_ID=pm-ire
#      PM_TRADING_LIVE_UNLOCK=<1 to allow live starts, else 0>
#      PM_ACCOUNT_RPC_URL=<polygon rpc url>
#      PM_ACCOUNT_RPC_FALLBACK_URL=<second polygon rpc url>
#      PM_RELAY_KEY_FILE=/root/.config/pm-system/relay.key
#      PM_RELAY_PORT=47001
#      PM_RELAY_ALLOW_IP=%(tokyo)s
#    The account profile stays /root/.config/pm-system/account.json (mode 600), read by the agent only.
# 5. Deploy: installs pm-agent, pm-console@.service (pm-console@1 runs) and the nginx site, removes the default site link.
python scripts/deploy.py ireland
""", "setup-tokyo": """
# One-time Tokyo setup (pm-tokyo). Needs setup-ireland step 3 (the relay key) first.
# 1. Node %(node)s into /usr/local (Debian's node 18 at /usr/bin/node stays unused):
ssh pm-tokyo 'set -e; cd /tmp; curl -fsSLO https://nodejs.org/dist/%(node)s/node-%(node)s-linux-x64.tar.xz; curl -fsSLO https://nodejs.org/dist/%(node)s/SHASUMS256.txt; grep " node-%(node)s-linux-x64.tar.xz$" SHASUMS256.txt | sha256sum -c -; tar -xJf node-%(node)s-linux-x64.tar.xz -C /usr/local --strip-components=1 --no-same-owner --exclude="*/CHANGELOG.md" --exclude="*/LICENSE" --exclude="*/README.md"; rm node-%(node)s-linux-x64.tar.xz SHASUMS256.txt; /usr/local/bin/node --version'
# 2. Relay key, copied Ireland -> Tokyo through this machine (never printed):
ssh pm-tokyo 'install -d -m 700 /root/.config/pm-system'
scp -3 pm-ire:/root/.config/pm-system/relay.key pm-tokyo:/root/.config/pm-system/relay.key
ssh pm-tokyo 'chmod 600 /root/.config/pm-system/relay.key'
# 3. Relay environment (no secret in it: the key stays in its file):
ssh pm-tokyo 'umask 077; printf "%%s\\n" PM_RELAY_TARGET_HOST=%(ireland)s PM_RELAY_PORT=47001 PM_RELAY_KEY_FILE=/root/.config/pm-system/relay.key > /root/.config/pm-system/relay.env'
# 4. Tokyo needs no inbound port beyond SSH (the relay only sends).
# 5. Deploy and wait for the first status line with trades sent:
python scripts/deploy.py tokyo --wait-status
"""}
SETUP["setup-engine"] = """
# One-time setup of an engine box (pm-a / pm-b / pm-c; Debian 12, Node %(node)s, chrony, BBR already done).
# <box> = pm-a, pm-b or pm-c. Nothing below prints a secret.
# 1. Who this box is (deploy.py refuses a release meant for another box):
ssh <box> 'install -d -m 700 /root/.config/pm-system && echo <box> > /root/.config/pm-system/box-id'
# 2. The relay key, copied from the console box through this machine (never printed):
scp -3 pm-ire:/root/.config/pm-system/relay.key <box>:/root/.config/pm-system/relay.key
ssh <box> 'chmod 600 /root/.config/pm-system/relay.key'
# 3. The agent's environment (mode 600; no key values in it):
ssh -t <box> 'f=/root/.config/pm-system/agent.env; [ -e $f ] || install -m 600 /dev/null $f; ${EDITOR:-nano} $f'
#      PM_BOX_ID=<box>
#      PM_TRADING_LIVE_UNLOCK=0          (1 only when this box may trade)
#      PM_ACCOUNT_RPC_URL=<polygon rpc url>
#      PM_ACCOUNT_RPC_FALLBACK_URL=<second polygon rpc url>
#      PM_RELAY_KEY_FILE=/root/.config/pm-system/relay.key
#      PM_RELAY_PORT=47001
#      PM_RELAY_ALLOW_IP=%(tokyo)s
# 4. Firewall (Lightsail panel, Networking): 47001 TCP + UDP from %(tokyo)s/32 only; SSH 22 stays as it is.
# 5. The console box's tunnel key (made once on pm-ire), allowed only to forward the agent port:
ssh pm-ire '[ -f /root/.ssh/tunnel_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -C pm-ire-tunnel -f /root/.ssh/tunnel_ed25519'
#    then append deploy.tunnel_authorized_key(<pm-ire:/root/.ssh/tunnel_ed25519.pub>) to <box>:/root/.ssh/authorized_keys
#    and write pm-ire:/root/.ssh/tunnels.config from deploy.tunnel_config({...}); start pm-tunnel@<box>.
# 6. Deploy the agent (no engine runs until an account and the unlock are set):
python scripts/deploy.py engine-a      # or engine-b, engine-c
"""
SETUP = {name: text % {"site": SITE, "tokyo": TOKYO_IP, "ireland": IRELAND_IP, "node": NODE} for name, text in SETUP.items()}


if __name__ == "__main__":
    if sys.argv[1:2] == ["apply"]:   # remote half: python3 - apply <target> <release> [--wait-status]
        apply(sys.argv[2], sys.argv[3], "--wait-status" in sys.argv[4:])
    else:
        sys.exit(main(sys.argv[1:]))
