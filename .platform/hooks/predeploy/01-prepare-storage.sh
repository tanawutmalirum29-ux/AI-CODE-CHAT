#!/bin/bash
set -euo pipefail

DATA_ROOT="/var/app/support/ai-code-chat"
mkdir -p "$DATA_ROOT/workspaces"
id webapp >/dev/null 2>&1 || { echo "Elastic Beanstalk Node.js webapp user is missing" >&2; exit 1; }
chown -R webapp:webapp "$DATA_ROOT"
chmod 700 "$DATA_ROOT" "$DATA_ROOT/workspaces"
