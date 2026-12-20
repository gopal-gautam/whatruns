#!/usr/bin/env bash
# Entry point of the whatruns GitHub Action. All inputs arrive as environment
# variables (never interpolated into the script) to avoid template injection.
set -o pipefail

mode="${INPUT_MODE:-auto}"
if [ "$mode" = "auto" ]; then
  if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ]; then mode="diff"; else mode="scan"; fi
fi

target="${INPUT_PATH:-.}"
cmd=(node "$WHATRUNS_BIN")

case "$mode" in
  diff)
    base="${INPUT_BASE:-}"
    if [ -z "$base" ]; then
      if [ -z "${GITHUB_BASE_REF:-}" ]; then
        echo "::error title=whatruns::diff mode needs a base ref (set the 'base' input)"
        echo "exit-code=2" >> "$GITHUB_OUTPUT"
        exit 2
      fi
      git -C "$target" fetch --quiet --no-tags --depth=1 origin \
        "+refs/heads/${GITHUB_BASE_REF}:refs/remotes/origin/${GITHUB_BASE_REF}"
      base="origin/${GITHUB_BASE_REF}"
    fi
    cmd+=(diff "$base" "$target")
    ;;
  scan)
    cmd+=("$target")
    ;;
  *)
    echo "::error title=whatruns::unknown mode '$mode' (expected auto, scan or diff)"
    echo "exit-code=2" >> "$GITHUB_OUTPUT"
    exit 2
    ;;
esac

extra=()
if [ -n "${INPUT_ARGS:-}" ]; then
  read -r -a extra <<< "$INPUT_ARGS"
fi

echo "::group::whatruns ($mode)"
"${cmd[@]}" "${extra[@]}" --fail-on "${INPUT_FAIL_ON:-high}" --no-color
code=$?
echo "::endgroup::"

if [ "$code" = "2" ]; then
  echo "::error title=whatruns::whatruns failed to run (see log above)"
  echo "exit-code=2" >> "$GITHUB_OUTPUT"
  exit 2
fi

if [ -n "${INPUT_SARIF:-}" ]; then
  "${cmd[@]}" "${extra[@]}" --format sarif --output "$INPUT_SARIF" --fail-on none
  echo "sarif-file=$INPUT_SARIF" >> "$GITHUB_OUTPUT"
fi

if [ "${INPUT_SUMMARY:-true}" = "true" ] && [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  "${cmd[@]}" "${extra[@]}" --format markdown --fail-on none >> "$GITHUB_STEP_SUMMARY"
fi

echo "exit-code=$code" >> "$GITHUB_OUTPUT"
if [ "$code" = "1" ]; then
  echo "::error title=whatruns::findings at or above '${INPUT_FAIL_ON:-high}' (see the job summary)"
fi
exit "$code"
