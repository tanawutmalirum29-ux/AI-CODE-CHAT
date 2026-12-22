"""Run untrusted code in a disposable copy, with no inherited credentials.

Prefer bubblewrap. CUDA containers often disable user namespaces, so the
installer can instead prepare a minimal chroot with a distinct uid + seccomp.
Neither path mounts the original checkout, .git, GPU, or Worker state.
"""
import ctypes
import ctypes.util
import json
import os
import re
import resource
import selectors
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

NODE = Path(shutil.which("node") or "/usr/bin/node").resolve()
NPM = Path(shutil.which("npm") or "/usr/bin/npm").resolve()
RUNTIME = Path(os.environ.get("AICC_LOCAL_ROOT", "/opt/aicc")) / "coder" / "jail"
# Only network brokers use the host's TLS trust and proxy configuration.
NETWORK = {k:v for k,v in os.environ.items() if k.lower() in
           ("http_proxy","https_proxy","no_proxy","node_extra_ca_certs","ssl_cert_file")}
COMMAND = re.compile(
    r"(?:npm (?:ci|install|test|run (?:test|build|lint|check))|"
    r"node --test|(?:node(?: --check| --test)?|python3) [\w./-]+|"
    r"python3 -m (?:unittest(?: discover)?|compileall -q \.))"
)
CHECK = re.compile(r"(?:npm (?:test|run (?:test|build|lint|check))|node --(?:test|check).*|python3 -m .*)")


def available():
    if shutil.which("bwrap"):
        probe = subprocess.run(["bwrap", "--unshare-all", "--ro-bind", "/", "/", "/bin/true"],
                               stderr=subprocess.DEVNULL, timeout=5)
        if probe.returncode == 0:
            return "bwrap"
    if os.geteuid() == 0 and (RUNTIME / "bin/node").is_file() and ctypes.util.find_library("seccomp"):
        return "chroot"
    raise RuntimeError("Sandbox unavailable. Need bubblewrap namespaces or installer chroot with seccomp")


def prepare_jail():
    """Copy only trusted system runtime dependencies, never the Pod's /etc or home."""
    if os.geteuid() != 0 or not ctypes.util.find_library("seccomp"):
        raise RuntimeError("Need root and libseccomp2 for isolated chroot")
    RUNTIME.mkdir(mode=0o755, parents=True, exist_ok=True)
    libs = set()
    def binary(src, dest):
        target = RUNTIME / dest.lstrip("/")
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, target)
        target.chmod(0o755)
        info = subprocess.check_output(["ldd", str(src)], text=True)
        libs.update(re.findall(r"(/[^\s]+) \(", info))
    binary(NODE, "bin/node")
    binary("/bin/sh", "bin/sh")
    binary("/usr/bin/env", "usr/bin/env")
    binary("/usr/bin/python3", "usr/bin/python3")
    python = subprocess.check_output(["/usr/bin/python3", "-c", "import sysconfig;print(sysconfig.get_path('stdlib'))"], text=True).strip()
    stdlib = RUNTIME / python.lstrip("/")
    shutil.copytree(python, stdlib, dirs_exist_ok=True, ignore=shutil.ignore_patterns("site-packages","dist-packages","__pycache__","test"))
    for module in stdlib.rglob("*.so"):
        info = subprocess.run(["ldd",str(module)], capture_output=True, text=True)
        libs.update(re.findall(r"(/[^\s]+) \(", info.stdout))
    for lib in libs:
        dest = RUNTIME / lib.lstrip("/")
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(lib, dest)
    shutil.copytree(NPM.parents[1], RUNTIME / "npm", dirs_exist_ok=True)
    (RUNTIME / "bin/npm").write_text("#!/bin/sh\nexec /bin/node /npm/bin/npm-cli.js \"$@\"\n")
    (RUNTIME / "bin/npm").chmod(0o755)
    for item in RUNTIME.rglob("*"):
        if not item.is_symlink():
            item.chmod(0o755 if item.is_dir() or item.stat().st_mode & 0o111 else 0o644)


def enter_jail(root):
    # This helper is executed as a separate single-threaded process, before exec.
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = ctypes.c_void_p
    ctx = ctypes.c_void_p(lib.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
    if not ctx.value:
        raise RuntimeError("seccomp_init")
    # Node uses socketpair for local parent/child pipes in node --test.
    # Creating a network endpoint still requires socket(), which is denied.
    for name in ("socket ptrace process_vm_readv process_vm_writev pidfd_getfd pidfd_send_signal "
                 "setsid setpgid mount umount2 unshare setns pivot_root chroot bpf perf_event_open userfaultfd "
                 "io_uring_setup keyctl add_key request_key open_by_handle_at kexec_load").split():
        nr = lib.seccomp_syscall_resolve_name(name.encode())
        if nr >= 0 and lib.seccomp_rule_add(ctx, 0x50001, nr, 0) != 0:
            raise RuntimeError("seccomp_rule_add")
    os.chroot(root)
    os.chdir("/work")
    os.setgroups([])
    os.setgid(65534)
    os.setuid(65534)
    if lib.seccomp_load(ctx) != 0:
        raise RuntimeError("seccomp_load")
    os.execvpe(sys.argv[3], sys.argv[3:], dict(os.environ))


def restricted():
    # RLIMIT_NPROC counts the host uid, including unrelated existing tasks.
    # Preserve headroom for the test runner without granting an unlimited fork budget.
    uid=os.getuid()
    baseline=0
    if uid:
        for proc in Path("/proc").glob("[0-9]*"):
            try:
                if proc.stat().st_uid==uid:
                    baseline+=len(list((proc/"task").iterdir()))
            except OSError:
                pass
    for kind, cap in ((resource.RLIMIT_CORE,0),(resource.RLIMIT_CPU,90),
                      (resource.RLIMIT_FSIZE,64<<20),(resource.RLIMIT_NOFILE,512),
                      (resource.RLIMIT_NPROC,baseline+128),(resource.RLIMIT_AS,8<<30)):
        hard=resource.getrlimit(kind)[1]
        if hard!=resource.RLIM_INFINITY:
            cap=min(cap,hard)
        resource.setrlimit(kind,(cap,cap))
    os.umask(0o077)


def execute(argv, cwd, env, cancel, emit, timeout=120, limited=True):
    # No shell interpolation. Kill the entire process group even when the
    # main process exits first and a child keeps stdout open.
    # Avoid preexec_fn in a Worker with an active heartbeat thread.
    if limited:
        argv=[sys.executable,"-I",str(Path(__file__).resolve()),"limit",*argv]
    with subprocess.Popen(argv, cwd=cwd, env=env, start_new_session=True, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
        end = time.monotonic()+timeout
        output = ""
        size = 0
        try:
            with selectors.DefaultSelector() as poll:
                poll.register(proc.stdout,selectors.EVENT_READ)
                while True:
                    cancel()
                    if time.monotonic() >= end:
                        return 124, output+"\nTimeout"
                    if not poll.select(0.2):
                        if proc.poll() is not None:
                            break
                        continue
                    raw = os.read(proc.stdout.fileno(),4096)
                    if not raw:
                        if proc.poll() is not None:
                            break
                        time.sleep(.05)
                        continue
                    size += len(raw)
                    if size > 2<<20:
                        return 125, output+"\nOutput limit"
                    text = raw.decode("utf8", "replace")
                    emit(text)
                    output = (output+text)[-8000:]
            return proc.wait(), output
        finally:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def install(work, cache, command, cancel, emit):
    """Networked broker receives only registry package names and versions.
    No project files, npm config, install hooks, git, arbitrary URLs or tokens.
    """
    source = json.loads((work / "package.json").read_text())
    manifest = {"name":"isolated-build", "version":"0.0.0"}
    for group in ("dependencies","devDependencies","optionalDependencies"):
        deps = source.get(group,{})
        if not isinstance(deps,dict) or len(deps)>400:
            raise ValueError("Invalid dependency list")
        for name, version in deps.items():
            if not re.fullmatch(r"(?:@[a-z0-9_-]+/)?[a-z0-9][a-z0-9._-]{0,180}",name) or not re.fullmatch(
                    r"[v~^<>=* 0-9.x|+-]{1,64}|latest",str(version)):
                raise ValueError("Only npm registry semver dependencies are allowed")
        manifest[group]=deps
    with tempfile.TemporaryDirectory(dir=cache.parent) as folder:
        target=Path(folder)
        (target/"package.json").write_text(json.dumps(manifest))
        if command=="npm ci":
            lock=json.loads((work/"package-lock.json").read_text())
            if lock.get("lockfileVersion")!=3 or not isinstance(lock.get("packages"),dict):
                raise ValueError("npm ci requires package-lock v3")
            for name, item in lock["packages"].items():
                if not name:
                    continue
                if not re.fullmatch(r"(?:node_modules/(?:@[\w.-]+/)?[\w.-]+/?)+",name) or ".." in name or item.get("link") or not re.fullmatch(
                        r"https://registry\.npmjs\.org/[\w./@%+-]+\.tgz",item.get("resolved","")) or not item.get("integrity","").startswith("sha512-"):
                    raise ValueError("Untrusted lock entry")
            (target/"package-lock.json").write_text(json.dumps({"name":"isolated-build","lockfileVersion":3,"packages":lock["packages"]}))
        args=[str(NODE),str(NPM),command.split()[1],"--ignore-scripts","--no-audit","--no-fund",
              "--registry=https://registry.npmjs.org","--allow-git=none","--allow-remote=none","--allow-file=none","--allow-directory=none"]
        env={**NETWORK,"HOME":folder,"PATH":str(NODE.parent),"npm_config_userconfig":"/dev/null",
             "npm_config_globalconfig":str(target/"globalrc"),"npm_config_fetch_retries":"1","npm_config_update_notifier":"false"}
        code, out=execute(args,folder,env,cancel,emit)
        if code==0:
            if cache.exists():
                shutil.rmtree(cache)
            if (target/"node_modules").exists():
                (target/"node_modules").rename(cache)
            else:
                cache.mkdir()
        return code,out


def run(work,command,cancel,emit,backend=None):
    if not COMMAND.fullmatch(command) or ".." in command or " /" in command:
        raise ValueError("Command denied. Use npm ci/install/test/run build|lint|check, node --test/--check, python3 -m unittest or a relative script.")
    args=command.split()
    if args[-1].startswith("-") and command!="node --test":
        raise ValueError("Invalid script")
    backend=backend or available()
    cache=work.parent/"deps"
    if command in ("npm ci","npm install"):
        return install(work,cache,command,cancel,emit)
    with tempfile.TemporaryDirectory(dir=work.parent) as folder:
        root=Path(folder)
        copy=root/"work"
        shutil.copytree(work,copy,ignore=shutil.ignore_patterns(".git","node_modules"))
        env={"HOME":"/tmp","PATH":"/opt/node/bin:/usr/bin:/bin","LANG":"C.UTF-8","CI":"1",
             "npm_config_offline":"true","npm_config_audit":"false","npm_config_fund":"false",
             "NODE_OPTIONS":"--max-old-space-size=1024 --disable-wasm-trap-handler"}
        if backend=="bwrap":
            argv=["bwrap","--unshare-all","--die-with-parent","--new-session","--cap-drop","ALL",
                  "--ro-bind","/usr/bin","/usr/bin","--ro-bind","/usr/lib","/usr/lib",
                  "--symlink","usr/bin","/bin","--symlink","usr/lib","/lib",
                  "--ro-bind-try","/lib64","/lib64","--ro-bind-try","/usr/share/nodejs","/usr/share/nodejs",
                  "--proc","/proc","--dev","/dev","--tmpfs","/tmp","--bind",str(copy),"/work",
                  "--ro-bind",str(NODE),"/opt/node/bin/node","--ro-bind",str(NPM.parents[1]),"/opt/node/npm",
                  "--symlink","../npm/bin/npm-cli.js","/opt/node/bin/npm"]
            if cache.exists():
                argv+=["--ro-bind",str(cache),"/work/node_modules"]
            argv+=["--chdir","/work","--",*args]
        elif backend=="chroot":
            for directory in RUNTIME.iterdir():
                shutil.copytree(directory,root/directory.name,copy_function=os.link)
            if cache.exists():
                shutil.copytree(cache,copy/"node_modules",symlinks=True)
            (root/"tmp").mkdir()
            (root/"dev").mkdir()
            (root/"dev").chmod(0o755)
            (root/"dev/null").touch()
            root.chmod(0o755)
            for item in [copy,root/"tmp",root/"dev/null",*copy.rglob("*")]:
                os.chown(item,65534,65534,follow_symlinks=False)
            argv=[sys.executable,"-I",str(Path(__file__).resolve()),"jail",str(root),*args]
        else:
            raise RuntimeError("Sandbox unavailable")
        return execute(argv,root,env,cancel,emit)


if __name__=="__main__":
    if sys.argv[1]=="limit":
        restricted()
        os.execvpe(sys.argv[2],sys.argv[2:],dict(os.environ))
    elif sys.argv[1]=="self-test":
        with tempfile.TemporaryDirectory(dir=RUNTIME.parent) as tmp:
            work=Path(tmp)/"work"
            work.mkdir()
            (work/"package.json").write_text('{"scripts":{"test":"node check.js"}}')
            (work/"check.js").write_text("if(require('fs').existsSync('/workspace') || process.env.HF_TOKEN) process.exit(1)")
            (work/"check.py").write_text("import sqlite3; sqlite3.connect(':memory:')")
            for command in ("npm test","node --test check.js","python3 check.py"):
                code,_=run(work,command,lambda:None,lambda _:None)
                if code:
                    raise SystemExit("Sandbox self-test failed: "+command)
    elif sys.argv[1]=="jail":
        enter_jail(sys.argv[2])
    elif sys.argv[1]=="setup":
        try:
            print(available())
        except RuntimeError:
            prepare_jail()
            print(available())
