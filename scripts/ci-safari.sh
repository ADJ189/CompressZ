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
      LABEL_TOKENS=""
      while IFS= read -r lbl; do
        case "$lbl" in
          safari|run-safari|safari-desktop|safari-mobile|safari-tablet|safari-quick|safari-media|safari-latest|safari-intel)
            LABEL_TOKENS="$LABEL_TOKENS [$lbl]"
            ;;
        esac
      done < <(python3 -c '
import json, os, sys
raw = (os.environ.get("PR_LABELS", "") or "").strip()
if not raw or raw == "null":
    items = []
else:
    try:
        items = json.loads(raw)
    except Exception as exc:
        sys.stderr.write(f"Invalid PR_LABELS JSON: {exc}\n")
        sys.exit(1)
    if items is None:
        items = []
    elif not isinstance(items, list):
        sys.stderr.write("PR_LABELS must be a JSON array\n")
        sys.exit(1)
for item in items:
    if not isinstance(item, str):
        continue
    norm = item.strip().lower()
    if "\n" in norm or "\r" in norm:
        continue
    if norm.startswith("[") and norm.endswith("]") and len(norm) > 2:
        norm = norm[1:-1].strip()
    if norm:
        print(norm)
')
      ALL_MSGS=$(printf '%s\n%s\n%s\n%s' "${HEAD_MSG:-}" "${COMMITS_JSON:-}" "${PR_TITLE:-}" "$LABEL_TOKENS" | tr '[:upper:]' '[:lower:]')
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

    resolve_appium_bin() {
      if [[ -n "${APPIUM_BIN:-}" ]] && [[ -x "${APPIUM_BIN}" ]]; then
        echo "$APPIUM_BIN"
        return 0
      fi
      if [[ -x "$HOME/.appium-ci/node_modules/.bin/appium" ]]; then
        echo "$HOME/.appium-ci/node_modules/.bin/appium"
        return 0
      fi
      command -v appium 2>/dev/null || true
    }

    TARGET_APPIUM_PID=""
    APPIUM_OWNED=0
    stop_target_appium() {
      local force_ports="${1:-0}"
      if [[ -n "${TARGET_APPIUM_PID:-}" ]]; then
        kill "$TARGET_APPIUM_PID" 2>/dev/null || true
        local waited=0
        while kill -0 "$TARGET_APPIUM_PID" 2>/dev/null && [[ "$waited" -lt 10 ]]; do
          sleep 0.5
          waited=$((waited + 1))
        done
        if kill -0 "$TARGET_APPIUM_PID" 2>/dev/null; then
          kill -9 "$TARGET_APPIUM_PID" 2>/dev/null || true
        fi
        wait "$TARGET_APPIUM_PID" 2>/dev/null || true
        TARGET_APPIUM_PID=""
      fi
      if [[ "$force_ports" = "1" ]] || [[ "${APPIUM_MANAGED:-0}" = "1" ]] || [[ "${APPIUM_OWNED:-0}" = "1" ]]; then
        local appium_pids
        appium_pids=$(lsof -ti :4723 2>/dev/null || true)
        if [[ -n "$appium_pids" ]]; then
          kill -9 $appium_pids 2>/dev/null || true
        fi
        local wda_pids
        wda_pids=$({ lsof -ti :8100 2>/dev/null || true; lsof -ti :8101 2>/dev/null || true; } | sort -u || true)
        if [[ -n "$wda_pids" ]]; then
          kill -9 $wda_pids 2>/dev/null || true
        fi
        APPIUM_OWNED=0
      fi
    }
    cleanup_on_exit() {
      stop_target_appium 0
    }
    trap cleanup_on_exit EXIT

    print_filtered_appium_log() {
      local log_file="$1"
      local label="${2:-appium.log}"
      local max_lines="${3:-120}"
      if [[ ! -f "$log_file" ]]; then
        return 0
      fi
      echo "=== $label (last $max_lines lines, /appium/sessions polling omitted) ==="
      grep -vE '\[HTTP\] (-->|<--) GET /appium/sessions\b' "$log_file" | tail -n "$max_lines" || true
    }

    is_retryable_session_failure() {
      local err_file="$1"
      [[ -f "$err_file" ]] || return 1
      grep -qE 'refusing to retry POST /session|WebDriver POST /session timed out|WebDriver POST /session failed \[session not created\]|WebDriver endpoint .* not ready within' "$err_file"
    }

    start_target_appium() {
      local target="$1"
      local sim_name="$2"
      local udid="$3"
      local target_log="${4:-}"
      local bin
      bin=$(resolve_appium_bin)
      if [[ -z "$bin" ]]; then
        echo "Error: APPIUM_BIN not found and no external Appium running on 127.0.0.1:4723" >&2
        return 1
      fi
      APPIUM_OWNED=1
      stop_target_appium 1
      APPIUM_OWNED=1
      local dest_log="appium.log"
      if [[ -n "$target_log" ]]; then
        mkdir -p "$(dirname "$target_log")"
        dest_log="$target_log"
      fi
      {
        echo ""
        echo "=== Appium session start: $target ($sim_name / $udid) ==="
      } >> "$dest_log"
      if [[ -n "${APPIUM_HOME:-}" ]]; then
        nohup env APPIUM_HOME="$APPIUM_HOME" "$bin" --port 4723 --log-level info --allow-insecure=*:session_discovery >> "$dest_log" 2>&1 < /dev/null &
      else
        nohup "$bin" --port 4723 --log-level info --allow-insecure=*:session_discovery >> "$dest_log" 2>&1 < /dev/null &
      fi
      TARGET_APPIUM_PID="$!"
      python3 -c "
import time, urllib.request, sys
deadline = time.time() + 30
while time.time() < deadline:
    try:
        with urllib.request.urlopen('http://127.0.0.1:4723/status', timeout=2) as r:
            if r.status == 200:
                sys.exit(0)
    except Exception:
        time.sleep(0.4)
sys.stderr.write('Appium did not become ready on 127.0.0.1:4723 within 30s\n')
sys.exit(1)
"
    }

    external_appium_ready() {
      curl -fsS --max-time 2 http://127.0.0.1:4723/status >/dev/null 2>&1
    }

    FAILED=0
    FAILED_TARGETS=""
    mkdir -p test-results/safari
    : > appium.log || true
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

      TARGET_LOG="test-results/safari/appium-${TARGET}.log"
      TARGET_ERR="test-results/safari/error-${TARGET}.txt"
      : > "$TARGET_LOG" || true
      rm -f "$TARGET_ERR"

      MANAGED_THIS_TARGET=0
      if [[ "${APPIUM_MANAGED:-0}" = "1" ]] || ! external_appium_ready; then
        if start_target_appium "$TARGET" "$SIM_NAME" "$UDID" "$TARGET_LOG"; then
          MANAGED_THIS_TARGET=1
        else
          FAILED=1
          FAILED_TARGETS="$FAILED_TARGETS $TARGET"
          stop_target_appium 1
          cat "$TARGET_LOG" >> appium.log || true
          print_filtered_appium_log "$TARGET_LOG" "$TARGET_LOG" 80
          continue
        fi
      fi

      xcrun simctl shutdown "$UDID" 2>/dev/null || true

      E2E_ARGS=(
        "--target=$TARGET"
        "--suite=${SUITE:-full}"
        "--media=${MEDIA:-0}"
        "--dist=dist"
        "--webdriver=http://127.0.0.1:4723"
        "--udid=$UDID"
        "--device-name=$SIM_NAME"
        "--platform-version=$SIM_VER"
        "--screenshot-dir=test-results/safari"
      )
      if [[ -n "${PREBUILT_WDA_PATH:-}" ]]; then
        E2E_ARGS+=("--prebuilt-wda=$PREBUILT_WDA_PATH")
      fi
      if [[ "${SAFARI_SIM_HEADLESS:-}" = "1" ]] || [[ "${CI:-}" = "true" && "${SAFARI_SIM_HEADLESS:-}" != "0" ]]; then
        E2E_ARGS+=("--headless")
      fi
      if [[ "$MANAGED_THIS_TARGET" = "1" ]]; then
        E2E_ARGS+=("--exclusive-webdriver")
      fi

      STATUS=0
      if boot_sim_with_timeout "$UDID"; then
        node scripts/safari-e2e.mjs "${E2E_ARGS[@]}" || STATUS=$?
      else
        STATUS=1
      fi

      if [[ "$STATUS" -ne 0 ]] && [[ "$MANAGED_THIS_TARGET" = "1" ]] && is_retryable_session_failure "$TARGET_ERR"; then
        echo "::warning::Simulator $TARGET hit a session-creation failure; restarting Appium and simulator for 1 clean retry."
        if [[ -f "$TARGET_ERR" ]]; then
          echo "=== $TARGET_ERR (attempt 1) ==="
          cat "$TARGET_ERR" || true
        fi
        stop_target_appium 1
        print_filtered_appium_log "$TARGET_LOG" "$TARGET_LOG (attempt 1)" 80
        {
          echo ""
          echo "=== Appium retry attempt 2: $TARGET ($SIM_NAME / $UDID) ==="
        } >> "$TARGET_LOG"
        xcrun simctl shutdown "$UDID" 2>/dev/null || true
        rm -f "$TARGET_ERR"
        sleep 2
        STATUS=0
        if start_target_appium "$TARGET" "$SIM_NAME" "$UDID" "$TARGET_LOG" && boot_sim_with_timeout "$UDID"; then
          node scripts/safari-e2e.mjs "${E2E_ARGS[@]}" || STATUS=$?
        else
          STATUS=1
        fi
      fi

      if [[ "$STATUS" -ne 0 ]]; then
        FAILED="$STATUS"
        FAILED_TARGETS="$FAILED_TARGETS $TARGET"
        if [[ -f "$TARGET_ERR" ]]; then
          echo "=== $TARGET_ERR ==="
          cat "$TARGET_ERR" || true
        fi
        xcrun simctl io "$UDID" screenshot "test-results/safari/os-fallback-${TARGET}.png" || true
      fi
      if [[ "$MANAGED_THIS_TARGET" = "1" ]]; then
        stop_target_appium 1
      fi
      cat "$TARGET_LOG" >> appium.log || true
      if [[ "$STATUS" -ne 0 ]]; then
        print_filtered_appium_log "$TARGET_LOG" "$TARGET_LOG" 120
      fi
      xcrun simctl shutdown "$UDID" || true
    done

    if [[ "$FAILED" -ne 0 ]]; then
      echo "Failed simulator target(s):$FAILED_TARGETS"
      print_filtered_appium_log "appium.log" "appium.log" 120
      exit "$FAILED"
    fi
    ;;

  *)
    echo "Usage: $0 {scope|xcode|simulators}" >&2
    exit 2
    ;;
esac
