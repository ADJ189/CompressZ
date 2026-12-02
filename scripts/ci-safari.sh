#!/usr/bin/env bash
set -euo pipefail

cmd="${1:-}"

case "$cmd" in
  scope)
    SUITE="full"
    MEDIA="0"
    RUN_DESKTOP="false"
    RUN_SIMULATOR="false"
    SIM_TARGETS=""

    if [[ "${EVENT_NAME:-}" = "workflow_dispatch" ]]; then
      [[ "${INPUT_SUITE:-}" = "quick" ]] && SUITE="quick"
      [[ "${INPUT_MEDIA:-}" = "true" ]] && MEDIA="1"
      case "${INPUT_TARGETS:-all}" in
        desktop)
          RUN_DESKTOP="true"
          ;;
        mobile)
          RUN_SIMULATOR="true"
          SIM_TARGETS="mobile"
          ;;
        tablet)
          RUN_SIMULATOR="true"
          SIM_TARGETS="tablet"
          ;;
        *)
          RUN_DESKTOP="true"
          RUN_SIMULATOR="true"
          SIM_TARGETS="mobile tablet"
          ;;
      esac
    elif [[ "${EVENT_NAME:-}" = "push" || "${EVENT_NAME:-}" = "pull_request" ]]; then
      ALL_MSGS=$(printf '%s\n%s\n%s\n%s' "${HEAD_MSG:-}" "${COMMITS_JSON:-}" "${PR_TITLE:-}" "${PR_LABELS:-}" | tr '[:upper:]' '[:lower:]')
      [[ "$ALL_MSGS" == *"[safari-quick]"* ]] && SUITE="quick"
      [[ "$ALL_MSGS" == *"[safari-media]"* ]] && MEDIA="1"

      HAS_EXPLICIT_TARGET="false"
      if [[ "$ALL_MSGS" =~ \[safari-(desktop|mobile|tablet)\] ]]; then
        HAS_EXPLICIT_TARGET="true"
      fi

      if [[ "$ALL_MSGS" =~ \[safari\]|\[run-safari\] ]] || [[ "$HAS_EXPLICIT_TARGET" = "false" ]]; then
        RUN_DESKTOP="true"
        RUN_SIMULATOR="true"
        SIM_TARGETS="mobile tablet"
      else
        [[ "$ALL_MSGS" == *"[safari-desktop]"* ]] && RUN_DESKTOP="true"
        if [[ "$ALL_MSGS" == *"[safari-mobile]"* ]]; then
          RUN_SIMULATOR="true"
          SIM_TARGETS="mobile"
        fi
        if [[ "$ALL_MSGS" == *"[safari-tablet]"* ]]; then
          RUN_SIMULATOR="true"
          SIM_TARGETS="${SIM_TARGETS:+$SIM_TARGETS }tablet"
        fi
      fi
    fi

    {
      echo "suite=$SUITE"
      echo "media=$MEDIA"
      echo "run_desktop=$RUN_DESKTOP"
      echo "run_simulator=$RUN_SIMULATOR"
      echo "sim_targets=$SIM_TARGETS"
    } >> "$GITHUB_OUTPUT"
    mkdir -p test-results/safari
    echo "Host: $(uname -m) · macOS $(sw_vers -productVersion 2>/dev/null || echo unknown)"
    echo "Scope: suite=$SUITE media=$MEDIA desktop=$RUN_DESKTOP sim=$RUN_SIMULATOR ($SIM_TARGETS)"
    ;;

  xcode)
    DEV_DIR=$(xcode-select -p 2>/dev/null || true)
    if [[ ! -d "$DEV_DIR" ]] || echo "$DEV_DIR" | grep -q "CommandLineTools"; then
      if [[ -d "/Applications/Xcode.app/Contents/Developer" ]]; then
        sudo xcode-select -s "/Applications/Xcode.app/Contents/Developer"
      fi
    fi
    xcode-select -p
    VER=$(xcodebuild -version | tr '\n' '-' | sed 's/[^A-Za-z0-9._-]/-/g')
    echo "version=$VER" >> "$GITHUB_OUTPUT"
    ;;

  simulators)
    find_sim() {
      local prefix="$1"
      python3 -c "
import json, re, subprocess, sys

def parse_ver(v):
    return tuple(int(x) for x in re.findall(r'\d+', v))

sdk_ver = None
try:
    sdks = json.loads(subprocess.check_output(['xcodebuild', '-showsdks', '-json'], text=True))
    sim_vers = [parse_ver(s['platformVersion']) for s in sdks if s.get('platform') == 'iphonesimulator' and s.get('platformVersion')]
    if sim_vers:
        sdk_ver = max(sim_vers)
except Exception:
    sdk_ver = None

runtimes = json.loads(subprocess.check_output(['xcrun', 'simctl', 'list', 'runtimes', 'available', '-j'], text=True)).get('runtimes', [])
avail_runtimes = set()
for r in runtimes:
    if not r.get('isAvailable'):
        continue
    ident = r.get('identifier', '')
    if r.get('platform') != 'iOS' and 'SimRuntime.iOS-' not in ident:
        continue
    rver = parse_ver(r.get('version', ''))
    if sdk_ver and rver and rver[:2] > sdk_ver[:2]:
        continue
    avail_runtimes.add(ident)

data = json.loads(subprocess.check_output(['xcrun', 'simctl', 'list', 'devices', 'available', '-j'], text=True)).get('devices', {})
matches = []
for runtime, devs in data.items():
    if avail_runtimes and runtime not in avail_runtimes:
        continue
    m = re.search(r'iOS-(\d+(?:-\d+)*)', runtime)
    if not m:
        continue
    ios_ver = m.group(1).replace('-', '.')
    ver_tuple = parse_ver(ios_ver)
    if sdk_ver and ver_tuple[:2] > sdk_ver[:2]:
        continue
    exact_sdk = 1 if (sdk_ver and ver_tuple[:2] == sdk_ver[:2]) else 0
    for d in devs:
        if d.get('isAvailable') and d.get('name', '').startswith(sys.argv[1]):
            matches.append((exact_sdk, ver_tuple, d['name'], d['udid'], ios_ver))
if not matches:
    sys.stderr.write(f'No available {sys.argv[1]} simulator compatible with active Xcode iOS SDK ({sdk_ver})\n')
    sys.exit(1)
matches.sort(reverse=True)
_, _, name, udid, ios_ver = matches[0]
print(f'{udid}|{name}|{ios_ver}')
" "$prefix"
    }

    boot_sim_with_timeout() {
      local udid="$1"
      xcrun simctl boot "$udid" || true
      python3 -c "
import subprocess, sys
try:
    subprocess.run(['xcrun', 'simctl', 'bootstatus', sys.argv[1], '-b'], check=True, timeout=180)
except subprocess.TimeoutExpired:
    sys.stderr.write(f'Simulator {sys.argv[1]} timed out during bootstatus after 180s\n')
    sys.exit(1)
" "$udid"
    }

    FAILED=0
    FAILED_TARGETS=""
    for TARGET in ${TARGETS:-}; do
      if [[ "$TARGET" = "mobile" ]]; then
        PREFIX="iPhone"
      else
        PREFIX="iPad"
      fi
      if ! SIM_INFO=$(find_sim "$PREFIX"); then
        FAILED=1
        FAILED_TARGETS="$FAILED_TARGETS $TARGET"
        continue
      fi
      IFS='|' read -r UDID SIM_NAME SIM_VER <<< "$SIM_INFO"
      echo "Simulator $TARGET: $SIM_NAME (iOS $SIM_VER) -> $UDID"

      STATUS=0
      if boot_sim_with_timeout "$UDID"; then
        node scripts/safari-e2e.mjs \
          --target="$TARGET" \
          --suite="$SUITE" \
          --media="$MEDIA" \
          --dist=dist \
          --webdriver=http://127.0.0.1:4723 \
          --udid="$UDID" \
          --device-name="$SIM_NAME" \
          --platform-version="$SIM_VER" \
          --screenshot-dir=test-results/safari || STATUS=$?
      else
        STATUS=1
      fi

      if [[ "$STATUS" -ne 0 ]]; then
        FAILED="$STATUS"
        FAILED_TARGETS="$FAILED_TARGETS $TARGET"
        xcrun simctl io "$UDID" screenshot "test-results/safari/os-fallback-${TARGET}.png" || true
      fi
      xcrun simctl shutdown "$UDID" || true
    done

    if [[ "$FAILED" -ne 0 ]]; then
      echo "Failed simulator target(s):$FAILED_TARGETS"
      echo "=== appium.log (tail 120) ==="
      tail -n 120 appium.log || true
      exit "$FAILED"
    fi
    ;;

  *)
    echo "Usage: $0 {scope|xcode|simulators}" >&2
    exit 2
    ;;
esac
