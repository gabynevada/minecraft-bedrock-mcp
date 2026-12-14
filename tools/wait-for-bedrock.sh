#!/bin/bash
# BDS-23133. On some ARM hosts QEMU crashes when the upstream guard runs
# grep. Check both Linux socket tables with Bash before the normal entrypoint.
set -euo pipefail
printf -v port '%04X' "$((10#${SERVER_PORT:?}))"
deadline=$((SECONDS + 120))
while :; do
  busy=false
  for table in /proc/net/tcp /proc/net/tcp6; do
    if [[ "$table" == /proc/net/tcp6 && ! -e "$table" ]]; then continue; fi
    # Match the local endpoint only, in every state including TIME_WAIT.
    while read -r _ endpoint _; do
      if [[ "$endpoint" == *:"$port" ]]; then
        busy=true
        break 2
      fi
    done < "$table"
  done
  if [[ "$busy" == false ]]; then exec /opt/demoter-entry.sh; fi
  if (( SECONDS >= deadline )); then
    echo "Bedrock TCP port $SERVER_PORT is still busy after 120 seconds" >&2
    exit 1
  fi
  echo "Waiting for Bedrock TCP port $SERVER_PORT to clear"
  sleep 2
done
