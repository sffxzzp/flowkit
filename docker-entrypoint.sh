#!/bin/sh
set -eu

# A bind mount such as ./data is created by Docker as root:root when the host
# directory does not exist yet, which leaves the unprivileged `node` user
# unable to open the SQLite file. Fix ownership while we still have root.
: "${FLOWKIT_DATA_DIR:=/data}"
mkdir -p "$FLOWKIT_DATA_DIR"

if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$FLOWKIT_DATA_DIR"
  exec gosu node "$@"
fi

exec "$@"
