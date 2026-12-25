"""Bundle just the production app and dependencies installed by npm ci."""
from pathlib import Path
from subprocess import check_output
import sys
import zipfile

paths = check_output(['git','ls-files','-z','--','public','server.js',':(glob)src/**/*.js',':(glob)src/**/*.mjs',
                      'package.json',':(glob)self-hosted/*.mjs']).decode().split('\0')
files = {Path(p) for p in paths if p}
files.add(Path('self-hosted/apk.mjs'))
files.update(p for p in Path('node_modules').rglob('*') if p.is_file() and '.bin' not in p.parts)
if not Path('node_modules/express/package.json').exists():
    sys.exit('Run npm ci --omit=dev --ignore-scripts first')
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=5) as bundle:
    for file in sorted(files):
        if file.is_symlink() or file.name.startswith('.env') or file.suffix in {'.key','.pem','.jks','.p12'}:
            raise ValueError('Unexpected file: ' + str(file))
        bundle.write(file)
