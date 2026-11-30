#!/usr/bin/env bash
# Stops everything started by dev-up.sh (matches by exact process name, never by command line, so it cannot kill itself)
[ -f /tmp/gw-dev/pids ] && xargs -r kill 2>/dev/null </tmp/gw-dev/pids; rm -f /tmp/gw-dev/pids
pkill -x gateway 2>/dev/null; pkill -x mockllm 2>/dev/null; pkill -x logworker 2>/dev/null; pkill -x collectorworker 2>/dev/null; pkill -x securityworker 2>/dev/null; pkill -x builderworker 2>/dev/null; pkill -x shadowworker 2>/dev/null; pkill -x alertworker 2>/dev/null; pkill -x jaeger 2>/dev/null; pkill -x statusworker 2>/dev/null; pkill -x billingworker 2>/dev/null; pkill -x evalworker 2>/dev/null; pkill -x monitorworker 2>/dev/null; pkill -x scoreworker 2>/dev/null; pkill -x next-server 2>/dev/null; pkill -f "next dev" 2>/dev/null
true
