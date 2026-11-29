#!/usr/bin/env bash
# Kept for old habits: use scripts/operator.sh add <email> (it also creates the sign-in user).
exec "$(dirname "$0")/operator.sh" add "$@"
