"""Build a self-contained Android runtime from pinned Android/Bionic packages."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from subprocess import run, check_output
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile

base = Path(__file__).resolve().parents[1]
abi = sys.argv[1]
arch = {'arm64-v8a': 'aarch64', 'x86_64': 'x86_64'}[abi]
cache = Path(os.environ.get('NATIVE_CACHE', base / 'cache')).resolve()
cache.mkdir(parents=True, exist_ok=True)
out = Path(sys.argv[2]).resolve()
lock = json.loads((base / 'native.lock.json').read_text())


def fetch(path):
    file = cache / Path(path).name
    if not file.exists() or hashlib.sha256(file.read_bytes()).hexdigest() != lock[path]:
        with tempfile.NamedTemporaryFile(dir=cache, delete=False) as tmp:
            run(['curl', '--retry', '3', '-fsSL', '--max-time', '180',
                 'https://packages.termux.dev/apt/termux-main/' + path, '-o', tmp.name], check=True)
            if hashlib.sha256(Path(tmp.name).read_bytes()).hexdigest() != lock[path]:
                raise ValueError(f'Checksum mismatch: {path}')
            os.replace(tmp.name, file)
    return file


# PackageManager only extracts lib*.so. Preserve ELF offsets and symbol versions
# by moving the suffix before .so in the SONAME and every corresponding NEEDED.
def apk_name(name):
    return re.sub(r'\.so\.(\d+)$', r'_\1.so', name)


def dynamic(path):
    return check_output(['readelf', '-dW', path], text=True)


def install(src, name):
    dest = out / 'lib' / abi / name
    entries = dynamic(src)
    data = src.read_bytes()
    for dependency in re.findall(r'\((?:NEEDED|SONAME)\).*?\[(.*?)\]', entries):
        data = data.replace(dependency.encode() + b'\0', apk_name(dependency).encode() + b'\0')
    for path in re.findall(r'\((?:RUNPATH|RPATH)\).*?\[(.*?)\]', entries):
        data = data.replace(path.encode() + b'\0', b'$ORIGIN'.ljust(len(path)+1, b'\0'))
    dest.write_bytes(data)
    if abi == 'arm64-v8a':
        headers = check_output(['readelf', '-lW', dest], text=True)
        if any(int(line.split()[-1], 16) < 16384 for line in headers.splitlines()
               if line.strip().startswith('LOAD ')):
            raise ValueError('Incompatible with 16K pages: ' + name)


with tempfile.TemporaryDirectory() as temp:
    with ThreadPoolExecutor(4) as pool:
        for deb in pool.map(fetch, [p for p in lock if p.endswith('_'+arch+'.deb')]):
            run(['dpkg-deb', '-x', deb, temp], check=True)
    prefix = Path(temp) / 'data/data/com.termux/files/usr'
    libs = out / 'lib' / abi
    libs.mkdir(parents=True, exist_ok=True)
    install(prefix / 'bin/node', 'libnode_exec.so')
    install(prefix / 'bin/cloudflared', 'libtunnel_exec.so')
    system = {'libc.so', 'libdl.so', 'liblog.so', 'libm.so'}
    pending = list(libs.iterdir())
    while pending:
        binary = pending.pop()
        for name in re.findall(r'\(NEEDED\).*?\[(.*?)\]', dynamic(binary)):
            if name not in system and not (libs / name).exists():
                original = re.sub(r'_(\d+)\.so$', r'.so.\1', name)
                install(prefix / 'lib' / original, name)
                pending.append(libs / name)
    notices = out / 'assets/notices'
    shutil.copytree(base / 'notices', notices, dirs_exist_ok=True)
    for pkg in ('c-ares', 'nodejs-lts', 'zlib'):
        shutil.copyfile(prefix / 'share/doc' / pkg / 'copyright', notices / (pkg+'.txt'))
    shutil.copyfile('/usr/share/common-licenses/Apache-2.0', notices / 'Apache-2.0.txt')
    shutil.copyfile(base / 'native.lock.json', notices / 'native.lock.json')
