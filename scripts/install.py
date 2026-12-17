"""Install the Apple silicon desktop without importing another machine's state."""
import argparse
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
HOME = Path.home()
APP = Path(os.environ.get("HERDR_APP_HOME", HOME / ".config/herdr-app")).resolve()
STORE = HOME / ".local/share/herdr-setup"
BIN = HOME / ".local/bin"
LOCK = json.loads((ROOT / "versions.json").read_text())


def run(*args, **kwargs):
    return subprocess.run(list(map(str, args)), check=True, **kwargs)


def output(*args):
    return run(*args, capture_output=True, text=True).stdout.strip()


def package(name):
    info = LOCK["packages"][name]
    dest = STORE / "packages" / (name + "-" + info["version"])
    if dest.is_dir():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        archive = Path(temp) / "archive"
        run("curl", "-A", "curl/8.10", "-fLsS", "--retry", "3", "-o", archive, info["url"])
        h = hashlib.sha512() if "sha512" in info else hashlib.sha256()
        with archive.open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                h.update(block)
        if h.hexdigest() != info[h.name]:
            raise ValueError("Download checksum mismatch for " + name)
        tree = Path(temp) / "contents"
        tree.mkdir()
        if "executable" in info:
            binary = tree / info["executable"]
            archive.rename(binary)
            binary.chmod(0o755)
        elif info["url"].endswith(".zip"):
            run("ditto", "-x", "-k", archive, tree)
        else:
            run("tar", "-xzf", archive, "-C", tree)
        tree.rename(dest)
    return dest


def link(name, target):
    path = BIN / name
    if not target.exists():
        raise ValueError(f"Missing executable {target}")
    if not os.path.lexists(path):
        path.symlink_to(target)
    elif not path.exists():
        raise ValueError(f"Existing broken link at {path}")


def checkout(name):
    spec = LOCK["sources"][name]
    dest = STORE / "src" / (name + "-" + spec["commit"][:12])
    if not dest.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
            src = Path(temp) / "src"
            run("git", "init", "-q", src)
            run("git", "-C", src, "fetch", "-q", "--depth=1", spec["url"], spec["commit"])
            run("git", "-C", src, "checkout", "-q", "--detach", "FETCH_HEAD")
            src.rename(dest)
    if output("git", "-C", dest, "rev-parse", "HEAD") != spec["commit"] or output("git", "-C", dest, "status", "--porcelain"):
        raise ValueError(f"Checkout changed. Preserve your edits and move {dest} aside before retrying.")
    return dest


def desktop():
    app = shutil.which("herdr-app")
    if not app:
        candidates = [Path("/Applications/Herdr.app"), HOME / "Applications/Herdr.app"]
        bundle = next((p for p in candidates if p.is_dir()), None)
        if bundle is None:
            bundle = candidates[1]
            bundle.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=bundle.parent) as tmp:
                stage = Path(tmp) / "Herdr.app"
                run("ditto", package("desktop") / "Herdr.app", stage)
                stage.rename(bundle)
        link("herdr-app", bundle / "Contents/MacOS/Herdr")
    if not shutil.which("hc"):
        core = package("core") / "herdr-core"
        link("hc", core)
        if not shutil.which("herdr-core"):
            link("herdr-core", core)
    print(output("herdr-app", "--version"), output("hc", "-V"), flush=True)
    def ready():
        return subprocess.run(["herdr-app", "status"], capture_output=True, timeout=8).returncode == 0
    if not ready():
        with (STORE / "desktop-start.log").open("ab") as log:
            subprocess.Popen(["herdr-app"], stdout=log, stderr=log, start_new_session=True)
        for _ in range(60):
            if ready():
                break
            time.sleep(1)
        else:
            raise RuntimeError(f"Open Herdr and complete first launch, then rerun. See {STORE}/desktop-start.log")


def tools():
    node_ok = shutil.which("node") and int(output("node", "-p", "process.versions.node.split('.')[0]")) >= 22
    if not (node_ok and shutil.which("npm")):
        node_bin = package("node") / ("node-v" + LOCK["packages"]["node"]["version"] + "-darwin-arm64/bin")
        for name in ("node", "npm", "npx"):
            link(name, node_bin / name)
        os.environ["PATH"] = str(node_bin) + os.pathsep + os.environ["PATH"]
    if not shutil.which("gh"):
        src = package("gh")
        link("gh", next(src.rglob("bin/gh")))
    if not shutil.which("agy"):
        src = package("agy")
        link("agy", src / "antigravity")
    if not shutil.which("grok"):
        link("grok", package("grok") / "grok")
    missing = [name for name in ("claude", "codex") if not shutil.which(name)]
    if missing:
        lockfile = ROOT / "cli/package-lock.json"
        prefix = STORE / "cli" / hashlib.sha256(lockfile.read_bytes()).hexdigest()[:16]
        if not prefix.exists():
            prefix.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=prefix.parent) as temp:
                deps = Path(temp) / "deps"
                deps.mkdir()
                for name in ("package.json", "package-lock.json"):
                    shutil.copy2(ROOT / "cli" / name, deps / name)
                run("npm", "ci", "--prefix", deps, "--no-audit", "--no-fund")
                deps.rename(prefix)
        for name in missing:
            link(name, prefix / "node_modules/.bin" / name)


def json_file(path):
    return json.loads(path.read_text()) if path.exists() else {}


def write_json(path, value):
    if path.exists() and json_file(path) == value:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        backup = APP / "backups/herdr-setup" / (path.name + "." + str(time.time_ns()))
        backup.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, backup)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        json.dump(value, f, indent=2)
        f.write("\n")
    os.replace(f.name, path)


PREVIEW_MODS = ("file-preview", "preview-pane")
# Viewr, Dictate, Code, Jobs, Transfers and Sections ship in this repository (mods/<name>) rather than in a pinned source.
LOCAL_MODS = ("viewr", "dictate", "code", "jobs", "transfers", "sections")
OWNED = ("reader", "md-files", "powr", "spacr", "switchr-agents", "switchr-new-menu",
         "switchr-sheet-tabs", "remote-control") + PREVIEW_MODS + LOCAL_MODS


def matching_preview(source, target):
    # The first manually installed preview has no ownership marker. Only adopt
    # identical sources. Generated declarations and the Swift build can vary.
    if target.name not in PREVIEW_MODS + LOCAL_MODS or target.is_symlink() or not target.is_dir():
        return False
    def files(folder):
        return {p.name: p.read_bytes() for p in folder.iterdir()
                if p.name not in {"render-mac", "jsconfig.json", "gpui-kit.d.ts", ".DS_Store"}
                and p.is_file()}
    if any(item.is_symlink() or not item.is_file() for item in target.iterdir()):
        return False
    expected, actual = files(source), files(target)
    for name in ("LICENSE", "NOTICE"):
        if name not in actual:
            expected.pop(name, None)
    return actual == expected


def publish(source, target):
    # Managed directories get an atomic first install. A repeated install reuses
    # them, which also keeps local edits and Reader's npm install intact.
    marker = ".herdr-setup-revision"
    revision = output("git", "-C", ROOT, "rev-parse", "HEAD")
    if target.exists():
        if (target / marker).is_file() and (target / marker).read_text().strip() == revision:
            return
        if not (target / marker).exists() and not matching_preview(source, target):
            raise ValueError(f"{target} is already installed outside this recipe. Back it up and move it aside to adopt this profile.")
        backup = APP / "backups/herdr-setup" / (target.name + "." + str(time.time_ns()))
        backup.parent.mkdir(parents=True, exist_ok=True)
        target.rename(backup)
    else:
        backup = None
    try:
        (source / marker).write_text(revision + "\n")
        source.rename(target)
    except BaseException:
        if backup:
            backup.rename(target)
        raise


def assemble(stage, reader, powr, browser):
    import importlib
    sys.path.insert(0, str(powr))
    agents = importlib.import_module("agents_patch")
    menu = importlib.import_module("menu_install")
    mods = stage / "mods"
    mods.mkdir()
    system = APP / "mods"
    def copy(src, dst):
        shutil.copytree(src, dst, ignore=shutil.ignore_patterns("*.d.ts", "jsconfig.json"))
    for name in ("powr", "spacr"):
        copy(powr / "mods" / name, mods / name)
    script = mods / "powr/main.js"
    body = script.read_text()
    for variable, filename in (("BRIDGE", "bridge.py"), ("SWITCHR", "switchr.py")):
        body, hits = re.subn(r"(?m)^const " + variable + r" = .*?;$",
                              lambda _: "const " + variable + " = " + json.dumps(str(powr / filename)) + ";", body, count=1)
        assert hits == 1, variable
    anchor = "if (this.isButton()) {"
    if anchor not in body:
        raise ValueError("Powr button API changed")
    body = body.replace(anchor, anchor + '\n      if (shared(MODULES) == null) setShared(MODULES, { browsr: true, spacr: true, switchr: true });', 1)
    script.write_text(body)
    copy(system / "agents", mods / "switchr-agents")
    entry = mods / "switchr-agents/main.js"
    entry.write_text(agents.patch(entry.read_text()))
    shutil.copyfile(agents.ADDON, entry.parent / "switchr.js")
    for name in ("new-menu", "sheet-tabs"):
        copy(system / name, mods / name)
    (stage / "layouts").mkdir()
    layout = json_file(ROOT / "profile/main-powr.json")
    write_json(stage / "layouts/main-powr.json", layout)
    menu.connect(stage, "main-powr", lambda *args: subprocess.run(["herdr-app", *args], capture_output=True, text=True), powr / "switchr.py")
    copy(reader / "mods/reader", mods / "reader")
    copy(reader / "renderer", mods / "reader/renderer")
    # Use the same verified browser for Mermaid preview rather than downloading a second copy.
    renderer = mods / "reader/renderer/render.mjs"
    renderer.write_text("process.env.PUPPETEER_EXECUTABLE_PATH ??= " + json.dumps(str(browser)) + ";\n" + renderer.read_text())
    run("npm", "ci", "--prefix", mods / "reader/renderer", "--no-audit", "--no-fund",
        env=dict(os.environ, PUPPETEER_SKIP_DOWNLOAD="true"))
    copy(system / "files", mods / "md-files")
    for item in (reader / "mods/md-files").iterdir():
        if item.is_file():
            shutil.copy2(item, mods / "md-files" / item.name)
    shutil.copy2(reader / "mods/reader/main.js", mods / "md-files/reader.js")
    copy(package("controller") / "remote-control", mods / "remote-control")
    run(reader / "scripts/stage-preview-macos", mods)
    for name in LOCAL_MODS:
        copy(ROOT / "mods" / name, mods / name)
    for name in OWNED:
        run("herdr-app", "check", mods / name)
        publish(mods / name, system / name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-preview", action="store_true",
                        help="Build Herdr Preview beside Herdr.app with Rust and Zig")
    args = parser.parse_args()
    if sys.platform != "darwin" or os.uname().machine != "arm64":
        raise SystemExit("Requires an Apple silicon Mac.")
    BIN.mkdir(parents=True, exist_ok=True)
    STORE.mkdir(parents=True, exist_ok=True)
    os.environ["PATH"] = str(BIN) + os.pathsep + os.environ["PATH"]
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    sys.dont_write_bytecode = True
    with (STORE / "install.lock").open("w") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        desktop()
        tools()
        reader = checkout("herdr-reader")
        from mac_powr import prepare
        browser = package("browser") / "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
        if not browser.is_file():
            raise ValueError(f"Browser binary missing from {browser.parent}")
        powr = prepare(checkout("herdr-powrpack"), STORE, browser)
        revision = output("git", "-C", ROOT, "rev-parse", "HEAD")
        def current(name):
            marker = APP / "mods" / name / ".herdr-setup-revision"
            return marker.is_file() and marker.read_text().strip() == revision
        if not all(map(current, OWNED)):
            with tempfile.TemporaryDirectory(dir=APP) as temp:
                assemble(Path(temp), reader, powr, browser)
        run(sys.executable, powr / "bridge.py", "setup")
        receipt = APP / "data/herdr-setup/profile.json"
        previous = json_file(receipt)
        if not previous:
            run(sys.executable, "-c", "import switchr; reg = switchr.load_registry(); "
                "switchr.add('codex', 'secondary') if not switchr._taken(reg, 'codex', 'secondary') else None", cwd=powr)
        run(sys.executable, "-c", "import switchr; switchr.sync_programs()", cwd=powr)
        defaults = json_file(ROOT / "profile/settings.json")
        settings = json_file(APP / "settings.json")
        for key, value in defaults.items():
            if key not in settings or not previous or settings[key] == previous.get("settings", {}).get(key):
                settings[key] = value
        write_json(APP / "settings.json", settings)
        keys = json_file(APP / "keys.json")
        keys.setdefault("layout:main-powr", {}).setdefault("ctrl-shift-a", "mod.open:switchr-new-menu")
        keys.setdefault("layout:main-powr", {}).setdefault("alt-b", "mod.open:powr")
        # Dictate: Cmd-Shift-M opens it, and the same key inside its dialog finishes it.
        # Leave the key alone if the person already uses it for something else.
        bound = {key for name, section in keys.items() if name != "mod:dictate" and isinstance(section, dict) for key in section}
        if "global" in keys and "cmd-shift-m" not in bound:
            keys["global"]["cmd-shift-m"] = "mod.open:dictate"
        keys.setdefault("mod:dictate", {}).setdefault("cmd-shift-m", "dictate.finish")
        # Jobs: Cmd-Shift-J shows or hides the cluster jobs list in the sidebar, if that key is free.
        if "global" in keys and "cmd-shift-j" not in bound:
            keys["global"]["cmd-shift-j"] = "layout.toggle:jobs"
        write_json(APP / "keys.json", keys)
        layout_path = APP / "layouts/main-powr.json"
        layout = json_file(ROOT / "profile/main-powr.json")
        if not layout_path.exists() or not previous or json_file(layout_path) == previous.get("layout"):
            write_json(layout_path, layout)
        for _ in range(15):
            if json.loads(output("herdr-app", "status")).get("layout") == "main-powr":
                break
            subprocess.run(["herdr-app", "do", "layout.switch", "--name", "main-powr"], capture_output=True)
            time.sleep(1)
        else:
            raise RuntimeError("Herdr did not activate main-powr.")
        sender = package("terminal-notifier") / "terminal-notifier.app"
        registrar = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
        run(registrar, "-f", sender)
        run(sys.executable, powr / "scripts/macos_agent_notifications.py", "--notifier",
            sender / "Contents/MacOS/terminal-notifier", "install")
        write_json(receipt, {"settings": defaults, "layout": layout})
        if args.build_preview:
            run(checkout("herdr-app") / "scripts/install-preview-macos")
        print("Installed main-powr. Open Powr Pack for accounts or Open Remote Workspace to pair.")

if __name__ == "__main__":
    main()
