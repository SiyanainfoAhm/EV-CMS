# Start the Android emulator and mobile app

This runbook starts the Pixel 6 Android virtual device with explicit DNS, starts Expo Metro, connects the app to Metro, and checks that the DFCCIL SSO host resolves before you try to sign in.

The commands below were verified on macOS with the Android SDK at `~/Library/Android/sdk`, the `Pixel_6` AVD, and Metro on port `8081`.

## One-command start

From the repository root, run:

```bash
./mobile/start-mobile-emulator.sh
```

The script starts Pixel 6 with explicit Google/Cloudflare DNS, turns off a pinned Android Private DNS setting, waits for boot, checks that `app2.dfccil.com` resolves, connects ADB reverse, starts Metro, and opens EV-CMS. If an already-running Pixel 6 fails the DNS check, the script restarts that AVD with explicit DNS. It keeps Metro in the foreground; press **Ctrl+C** to stop Metro while leaving the emulator running. If the app shows the development server picker, connect to `http://127.0.0.1:8081`.

Set `ANDROID_SDK_ROOT`, `ANDROID_AVD_NAME`, `ANDROID_EMULATOR_DNS`, or `EXPO_METRO_PORT` before running the script to override the defaults.

## 1. Start Pixel 6 with working DNS

In Terminal 1, start the emulator:

```bash
"$HOME/Library/Android/sdk/emulator/emulator" \
  -avd Pixel_6 \
  -read-only \
  -dns-server 8.8.8.8,1.1.1.1
```

`-read-only` avoids a stale or already-running AVD data lock. Keep this terminal open while using the emulator. If the emulator reports that the AVD is already running, close the old instance first from its Android Emulator window, or run:

```bash
"$HOME/Library/Android/sdk/platform-tools/adb" emu kill
```

Then retry the launch command. If ADB uses a serial other than `emulator-5554`, find it with `adb devices -l` and substitute that serial in the commands below.

## 2. Start Metro

In Terminal 2, from the repository:

```bash
cd mobile
npm start -- --localhost --port 8081 --clear
```

Leave Metro running. Wait until it says it is waiting on port `8081`.

## 3. Wait for Android, disable pinned Private DNS, and verify DNS

In Terminal 3:

```bash
ADB="$HOME/Library/Android/sdk/platform-tools/adb"
DEVICE=emulator-5554

"$ADB" -s "$DEVICE" wait-for-device
"$ADB" -s "$DEVICE" shell getprop sys.boot_completed
```

The second command should print `1`. Then disable any previously pinned Private DNS provider and check the DFCCIL hostname:

```bash
"$ADB" -s "$DEVICE" shell settings put global private_dns_mode off
"$ADB" -s "$DEVICE" shell ping -c 1 -W 3 app2.dfccil.com
```

DNS is working if the output includes a resolved address, for example:

```text
PING app2.dfccil.com (135.235.170.128) ...
```

The ping itself may show packet loss because the host need not respond to ICMP. The important part is that Android printed an IP address instead of `unknown host`.

If it still says `unknown host`, do not continue to SSO yet. Check that the Mac can resolve the same name with `dig app2.dfccil.com`, confirm the emulator was launched with `-dns-server 8.8.8.8,1.1.1.1`, and restart the AVD.

## 4. Connect the app to Metro

Map the emulator's local port to Metro and open EV-CMS:

```bash
"$ADB" -s "$DEVICE" reverse tcp:8081 tcp:8081
"$ADB" -s "$DEVICE" shell monkey -p in.dfccil.evcms 1
```

If the development build shows its server picker, enter `http://127.0.0.1:8081` and tap **Connect**. ADB reverse makes that local address point to Metro on the Mac.

## What the errors mean

- `UnknownHostException` or `unknown host`: emulator DNS is still failing. Repeat the DNS steps above.
- The app reaches DFCCIL but says the account is inactive or restricted: DNS and network are working. An EV-CMS SuperAdmin must review the existing user's status/role; successful new identities are provisioned as regular users by the backend.
- Metro or bundle errors: confirm Metro is running on port `8081`, then repeat the ADB reverse and app launch commands.

This setup fixes the emulator DNS failure observed during UAT. It cannot prevent unrelated DFCCIL identity-provider, account-mapping, Metro, or backend errors.
