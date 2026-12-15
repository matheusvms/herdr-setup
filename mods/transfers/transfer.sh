#!/bin/sh
# Downloads one file or folder from another machine with rsync over ssh, detached from Herdr,
# so closing the dialog (or Herdr) doesn't stop it.
#
#   transfer.sh <state folder> <id> <ssh target> <remote path> <local folder>
#
# Writes <id>.pid now, rsync's output to <id>.log, and "<exit code> <end time>" to <id>.exit
# when it ends (code 143 when stopped). A file still arriving waits in <local folder>/.rsync-partial
# and gets its final name only once complete, so running the same command again resumes it.
# The remote path is escaped for the remote shell by the caller.

dir=$1 id=$2 target=$3 remote=$4 dest=$5
PATH=/usr/bin:/bin:/usr/sbin:/sbin:$PATH
echo $$ > "$dir/$id.pid"
rm -f "$dir/$id.exit"
child=
finish() { echo "$1 $(date +%s)" > "$dir/$id.exit"; exit "$1"; }
trap '[ -n "$child" ] && kill "$child" 2>/dev/null; wait; finish 143' TERM INT HUP
if ! mkdir -p "$dest"; then
  echo "error: can't create $dest" > "$dir/$id.log"
  finish 11
fi
rsync -a --partial-dir=.rsync-partial --progress \
  -e "ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4" \
  "$target:$remote" "$dest/" > "$dir/$id.log" 2>&1 &
child=$!
wait "$child"
finish $?
