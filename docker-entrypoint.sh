#!/bin/sh
# Starts as root only to make the data folders writable, then runs the app as PUID:PGID.
set -e
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR" "$BACKUP_DIR"
  chown -R "$PUID:$PGID" "$DATA_DIR"
  chown "$PUID:$PGID" "$BACKUP_DIR" || echo "Could not change the owner of $BACKUP_DIR. Backups may fail."
  exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups "$@"
fi
exec "$@"
