#!/usr/bin/env bash
# Operator accounts for the admin app (admin/, port 3100). An operator is an ordinary sign-in user listed in public.platform_admins;
# keep it separate from your customer accounts (an operator needs no organization).
#   scripts/operator.sh add <email>      creates the sign-in user if missing (password is asked, never put in the command line;
#                                        or set OPERATOR_PASSWORD for scripts) and makes it an operator
#   scripts/operator.sh list             shows the operators
#   scripts/operator.sh remove <email>   takes the operator role away (the sign-in user stays)
#   scripts/operator.sh mfa-reset <email> removes the person's two-factor login (lost phone), after you have checked it is
#                                        them; they set it up again at the next sign-in. Written to the audit log of each of
#                                        their organizations.
set -euo pipefail
. "$(dirname "$0")/paths.sh"
: "${SUPABASE_DB_URL:?}"
cmd="${1:-}"
email="${2:-}"
db() { psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 "$@"; }
case "$cmd" in
  add)
    [ -n "$email" ] || { echo "usage: operator.sh add <email>"; exit 2; }
    : "${SUPABASE_URL:?}" "${SECRET:=${SUPABASE_SECRET_KEY:?}}"
    exists=$(db -v email="$email" -At <<<"select count(*) from auth.users where lower(email) = lower(:'email');")
    if [ "$exists" = "0" ]; then
      pw="${OPERATOR_PASSWORD:-}"
      if [ -z "$pw" ]; then read -rsp "Password for the new operator (at least 12 characters): " pw; echo; fi
      [ "${#pw}" -ge 12 ] || { echo "The password must have at least 12 characters."; exit 2; }
      # the password goes in the request body through stdin, not in the process list
      code=$(jq -n --arg e "$email" --arg p "$pw" '{email:$e,password:$p,email_confirm:true}' | curl -s -o /dev/null -w '%{http_code}' -X POST "${SUPABASE_URL%/}/auth/v1/admin/users" -H "apikey: $SECRET" -H "Authorization: Bearer $SECRET" -H 'Content-Type: application/json' --data-binary @-)
      [ "$code" -lt 300 ] || { echo "Could not create the user (HTTP $code)."; exit 1; }
      echo "Created the sign-in user $email."
    fi
    db -v email="$email" -At <<<"insert into public.platform_admins (user_id) select id from auth.users where lower(email) = lower(:'email') on conflict do nothing;" >/dev/null
    echo "$email is an operator. Sign in at the admin app (http://localhost:3100)."
    ;;
  list)
    db -At <<<"select u.email from public.platform_admins p join auth.users u on u.id = p.user_id order by u.email;"
    ;;
  remove)
    [ -n "$email" ] || { echo "usage: operator.sh remove <email>"; exit 2; }
    n=$(db -v email="$email" -At <<<"with d as (delete from public.platform_admins where user_id in (select id from auth.users where lower(email) = lower(:'email')) returning 1) select count(*) from d;")
    echo "removed: $n"
    ;;
  mfa-reset)
    [ -n "$email" ] || { echo "usage: operator.sh mfa-reset <email>"; exit 2; }
    : "${SUPABASE_URL:?}" "${SECRET:=${SUPABASE_SECRET_KEY:?}}"
    uid=$(db -v email="$email" -At <<<"select id from auth.users where lower(email) = lower(:'email');")
    [ -n "$uid" ] || { echo "No user with that email."; exit 1; }
    api="${SUPABASE_URL%/}/auth/v1/admin/users/$uid/factors"
    ids=$(curl -s "$api" -H "apikey: $SECRET" -H "Authorization: Bearer $SECRET" | jq -r '.[]?.id // empty')
    n=0
    for f in $ids; do
      code=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$api/$f" -H "apikey: $SECRET" -H "Authorization: Bearer $SECRET")
      [ "$code" -lt 300 ] || { echo "Could not remove a factor (HTTP $code)."; exit 1; }
      n=$((n + 1))
    done
    db -v uid="$uid" -v email="$email" -At <<<"insert into public.audit_log (org_id, actor, action, target_type, target_id, metadata)
      select m.org_id, null, 'member.mfa_reset', 'org_members', :'uid', jsonb_build_object('email', :'email') from public.org_members m where m.user_id = :'uid'::uuid;" >/dev/null
    echo "Removed $n two-factor factor(s) for $email. They set it up again at the next sign-in."
    ;;
  *) echo "usage: operator.sh add|list|remove|mfa-reset [email]"; exit 2 ;;
esac
