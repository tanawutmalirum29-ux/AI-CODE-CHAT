# Windows 11: Python 3.11 and Git must be installed.
$ErrorActionPreference = 'Stop'
$workerScript = Join-Path $PSScriptRoot 'worker.py'
if ($env:PYTHON_BIN) {
    & $env:PYTHON_BIN $workerScript doctor @args
} else {
    & py -3.11 $workerScript doctor @args
}
exit $LASTEXITCODE
