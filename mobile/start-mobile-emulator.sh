#!/usr/bin/env bash
set -euo pipefail

MOBILE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_SDK="${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}"
ADB="$ANDROID_SDK/platform-tools/adb"
EMULATOR="$ANDROID_SDK/emulator/emulator"
AVD_NAME="${ANDROID_AVD_NAME:-Pixel_6}"
DNS_SERVERS="${ANDROID_EMULATOR_DNS:-8.8.8.8,1.1.1.1}"
METRO_PORT="${EXPO_METRO_PORT:-8081}"
SSO_HOST="app2.dfccil.com"
LOG_DIR="$MOBILE_DIR/.expo"
EMULATOR_LOG="$LOG_DIR/start-mobile-emulator.log"
METRO_LOG="$LOG_DIR/start-mobile-emulator-metro.log"
METRO_PID=""
TAIL_PID=""

say() { printf '\n[start-mobile-emulator] %s\n' "$*"; }
fail() { printf '\n[start-mobile-emulator] ERROR: %s\n' "$*" >&2; exit 1; }

cleanup() {
  if [[ -n "$TAIL_PID" ]]; then kill "$TAIL_PID" 2>/dev/null || true; fi
  if [[ -n "$METRO_PID" ]]; then kill "$METRO_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT INT TERM

[[ -x "$ADB" ]] || fail "ADB not found at $ADB. Set ANDROID_SDK_ROOT to your Android SDK path."
[[ -x "$EMULATOR" ]] || fail "Android emulator not found at $EMULATOR. Set ANDROID_SDK_ROOT to your Android SDK path."
[[ -x "$MOBILE_DIR/node_modules/.bin/expo" ]] || fail "Expo dependencies are missing. Run npm install from $MOBILE_DIR first."
command -v curl >/dev/null 2>&1 || fail "curl is required to check Metro."
mkdir -p "$LOG_DIR"

find_avd_device() {
  local serial name
  while IFS= read -r serial; do
    [[ -n "$serial" ]] || continue
    name="$("$ADB" -s "$serial" emu avd name 2>/dev/null | tr -d '\r' | sed -n '1p' || true)"
    if [[ "$name" == "$AVD_NAME" ]]; then
      printf '%s\n' "$serial"
      return 0
    fi
  done < <("$ADB" devices | awk '$1 ~ /^emulator-[0-9]+$/ && $2 == "device" { print $1 }')
  return 1
}

wait_for_avd_device() {
  local attempt
  for ((attempt = 0; attempt < 90; attempt++)); do
    DEVICE="$(find_avd_device || true)"
    [[ -n "$DEVICE" ]] && return 0
    sleep 2
  done
  return 1
}

wait_for_android_boot() {
  local attempt booted
  for ((attempt = 0; attempt < 90; attempt++)); do
    booted="$("$ADB" -s "$DEVICE" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)"
    [[ "$booted" == "1" ]] && return 0
    sleep 2
  done
  return 1
}

check_sso_dns() {
  local result
  result="$("$ADB" -s "$DEVICE" shell "ping -c 1 -W 3 $SSO_HOST" 2>&1 || true)"
  printf '%s\n' "$result"
  printf '%s\n' "$result" | grep -Eq '^PING app2[.]dfccil[.]com [(][0-9a-fA-F:.]+[)]'
}

launch_avd() {
  say "Launching $AVD_NAME with DNS servers $DNS_SERVERS"
  nohup "$EMULATOR" -avd "$AVD_NAME" -read-only -dns-server "$DNS_SERVERS" \
    >>"$EMULATOR_LOG" 2>&1 </dev/null &
  if ! wait_for_avd_device; then
    fail "Could not find $AVD_NAME on ADB. See $EMULATOR_LOG"
  fi
}

say "Checking the $AVD_NAME emulator"
DEVICE="$(find_avd_device || true)"
if [[ -z "$DEVICE" ]]; then
  launch_avd
else
  say "Found $AVD_NAME at $DEVICE"
fi

if ! wait_for_android_boot; then
  fail "$AVD_NAME did not finish booting. Check the emulator window and $EMULATOR_LOG"
fi

# A previously pinned Private DNS provider can override the emulator's DNS forwarding.
"$ADB" -s "$DEVICE" shell settings put global private_dns_mode off

if ! check_sso_dns; then
  say "DNS is not resolving on the existing AVD; restarting it with explicit DNS"
  "$ADB" -s "$DEVICE" emu kill >/dev/null 2>&1 || true
  DEVICE=""
  sleep 3
  launch_avd
  if ! wait_for_android_boot; then
    fail "$AVD_NAME did not finish booting after the DNS restart. Check $EMULATOR_LOG"
  fi
  "$ADB" -s "$DEVICE" shell settings put global private_dns_mode off
  check_sso_dns || fail "Android still cannot resolve $SSO_HOST. Check the network or try a different DNS server."
fi

say "DNS is ready; connecting Metro on port $METRO_PORT"
"$ADB" -s "$DEVICE" reverse "tcp:$METRO_PORT" "tcp:$METRO_PORT"

# Expo's --localhost listener binds to IPv6 loopback on macOS, so probe it via ::1.
METRO_STATUS_URL="http://[::1]:$METRO_PORT/status"
METRO_ROOT=""
if curl -fsSI --max-time 2 "$METRO_STATUS_URL" >/dev/null 2>&1; then
  METRO_ROOT="$(curl -g -fsSI --max-time 2 "$METRO_STATUS_URL" 2>/dev/null | tr -d '\r' | sed -n 's/^[Xx]-[Rr]eact-[Nn]ative-[Pp]roject-[Rr]oot: //p' | head -n 1)"
  if [[ "$METRO_ROOT" != "$MOBILE_DIR" ]]; then
    fail "Port $METRO_PORT is already serving a different project ($METRO_ROOT). Stop that Metro server and rerun."
  fi
  say "Reusing Metro for $MOBILE_DIR"
else
  say "Starting Expo Metro (log: $METRO_LOG)"
  cd "$MOBILE_DIR"
  ./node_modules/.bin/expo start --dev-client --localhost --port "$METRO_PORT" --clear >"$METRO_LOG" 2>&1 &
  METRO_PID=$!

  ready=0
  for ((attempt = 0; attempt < 60; attempt++)); do
    if curl -g -fsSI --max-time 2 "$METRO_STATUS_URL" >/dev/null 2>&1; then
      ready=1
      break
    fi
    if ! kill -0 "$METRO_PID" 2>/dev/null; then
      cat "$METRO_LOG"
      fail "Expo Metro exited before becoming ready."
    fi
    sleep 1
  done
  [[ "$ready" == "1" ]] || fail "Metro did not become ready on port $METRO_PORT. See $METRO_LOG"
fi

if ! "$ADB" -s "$DEVICE" shell pm path in.dfccil.evcms >/dev/null 2>&1; then
  fail "The EV-CMS development build is not installed on $AVD_NAME. Install it once with npm run android from $MOBILE_DIR."
fi

say "Opening EV-CMS on $DEVICE"
"$ADB" -s "$DEVICE" shell monkey -p in.dfccil.evcms 1
say "Emulator and Metro are ready. If the dev build shows its server picker, connect to http://127.0.0.1:$METRO_PORT"

if [[ -n "$METRO_PID" ]]; then
  say "Metro logs follow below. Press Ctrl+C to stop Metro; the emulator will stay open."
  tail -n +1 -f "$METRO_LOG" &
  TAIL_PID=$!
  wait "$METRO_PID"
else
  say "Using an existing Metro server; this script has finished."
fi
