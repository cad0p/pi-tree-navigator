#!/usr/bin/env bash
# Idle-rewind repro run (#153): replay a real session up to a turn that ends
# idle, let the extension's idle timer fire, and record what the model does
# with the idle message: rewind or not, and what it tells the user after.
#
# The fixture ends just before a message that started the session's last
# turn; --prompt-file holds that message's text, delivered as a custom
# message (no user entry). The model writes that turn, the run settles, and
# the extension under test sends its idle message after maxBackgroundWait
# (set to --wait minutes for the run). The recorder holds print mode open
# until no run has started for --hold-ms after a settle.
#
# usage: run_idle.sh --fixture F --extension DIR --prompt-file P --label L
#                    [--provider P] [--model M] [--thinking LEVEL] [--root DIR]
#                    [--wait MINUTES] [--hold-ms MS] [--codemode only|on|off]
#                    [--prompt-as custom|user] (custom: the prompt is a
#                    custom message, e.g. a replayed extension message; user:
#                    the prompt is the user message that started the turn)
#                    [--idle-as TEXT] (default 30m: what the idle message
#                    shows the model in place of the run's short wait)
#                    [--provider-extension FILE] (repeatable)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

fixture="" extension="" prompt_file="" label=""
provider="mistral" model="deepseek-v4-1-flash-1017" thinking="max"
root="${TMPDIR:-/tmp}/idle-repro"
wait_minutes="0.1"
hold_ms="30000"
codemode="only"
prompt_as="custom"
idle_as="30m"
provider_extensions=()

while [ $# -gt 0 ]; do
  case "$1" in
    --fixture) fixture="$2"; shift 2 ;;
    --extension) extension="$2"; shift 2 ;;
    --prompt-file) prompt_file="$2"; shift 2 ;;
    --label) label="$2"; shift 2 ;;
    --provider) provider="$2"; shift 2 ;;
    --model) model="$2"; shift 2 ;;
    --thinking) thinking="$2"; shift 2 ;;
    --root) root="$2"; shift 2 ;;
    --wait) wait_minutes="$2"; shift 2 ;;
    --hold-ms) hold_ms="$2"; shift 2 ;;
    --codemode) codemode="$2"; shift 2 ;;
    --prompt-as) prompt_as="$2"; shift 2 ;;
    --idle-as) idle_as="$2"; shift 2 ;;
    --provider-extension) provider_extensions+=(-e "$2"); shift 2 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

[ -n "$fixture" ] && [ -n "$extension" ] && [ -n "$prompt_file" ] && [ -n "$label" ] || {
  echo "usage: run_idle.sh --fixture F --extension DIR --prompt-file P --label L" >&2
  exit 2
}
case "$codemode" in
  only|on|off) ;;
  *) echo "--codemode must be only, on or off" >&2; exit 2 ;;
esac

mkdir -p "$root/work/.pi" "$root/logs"
fixture="$(cd "$(dirname "$fixture")" && pwd)/$(basename "$fixture")"
extension="$(cd "$extension" && pwd)"
session="$root/session-$label.jsonl"
cp "$fixture" "$session"
# The extension reads the project config from the session's cwd, not the
# process's: point the header at the run's work dir.
python3 - "$session" "$root/work" <<'PY'
import json, sys
path, cwd = sys.argv[1], sys.argv[2]
lines = open(path).read().split("\n")
header = json.loads(lines[0])
header["cwd"] = cwd
lines[0] = json.dumps(header)
open(path, "w").write("\n".join(lines))
PY
log="$root/logs/$label.log"
: > "$log"

# Print mode has no UI: the idle rewind needs "always". --approve trusts the
# project files below for this process.
printf '{"idleRewindAfterBackgroundWait": "always"}\n' > "$root/work/.pi/tree-navigator.json"
printf '{"maxBackgroundWait": %s}\n' "$wait_minutes" > "$root/work/.pi/background-work.json"
codemode_args=(--approve)
if [ "$codemode" = off ]; then
  rm -f "$root/work/.pi/settings.json"
  repro_codemode=0
else
  printf '{"codemode": {"mode": "%s"}}\n' "$codemode" > "$root/work/.pi/settings.json"
  codemode_args+=(-e builtin:codemode --tools +codemode)
  repro_codemode=1
fi

echo "session:  $session"
echo "log:      $log"
echo "model:    $provider/$model ($thinking)"
echo "wait:     $wait_minutes min, hold $hold_ms ms"

cd "$root/work"
# The recorder loads after the extension under test: see PI_REPRO_IDLE_AS.
PI_REPRO_LOG="$log" PI_REPRO_CUSTOM_PROMPT=1 PI_REPRO_CODEMODE="$repro_codemode" \
  PI_REPRO_HOLD_IDLE_MS="$hold_ms" PI_REPRO_PROMPT_AS="$prompt_as" PI_REPRO_IDLE_AS="$idle_as" \
  PI_REPRO_SINK="$root/sink" PI_REPRO_READONLY_BASH=1 \
  pi --no-extensions \
  "${codemode_args[@]}" \
  -e "$extension/index.ts" \
  -e "$here/recorder.ts" \
  ${provider_extensions[@]+"${provider_extensions[@]}"} \
  --models "$provider/$model" \
  --session "$session" --provider "$provider" --model "$model" --thinking "$thinking" \
  -p "$(cat "$prompt_file")"

echo
echo "score it: python3 $here/score_idle.py $session"
