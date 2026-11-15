#!/usr/bin/env bash
pkill -f "infra/clickhouse/clickhouse server" 2>/dev/null; pkill -x clickhouse 2>/dev/null; true
