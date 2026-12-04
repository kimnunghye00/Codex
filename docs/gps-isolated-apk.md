# NANER GPS QA — USB loopback only

This APK is a separate package (com.e2.danduli.gpsqa). It is built from a disposable
checkout, not a production APK. Do not install it over an existing app, use real
accounts, or deploy Firebase rules/functions. External maps and FCM are disabled
or blocked intentionally. No claim of device-level validation until actual device tests.

Use a NEW local directory/checkout and a new emulator project demo-danduli-gps-qa,
never the user's existing saved emulator data. Stop other local emulator instances
using these same ports first, using their normal export/stop process (do not delete).
Run npm ci and npm install --prefix functions-location in that checkout.
Start (no deployment):
npx firebase emulators:start --config firebase.gps-qa.json --project demo-danduli-gps-qa --only auth,firestore,storage,functions --import .gps-qa-data --export-on-exit .gps-qa-data
For the first run omit --import if .gps-qa-data does not exist.
On each USB-connected Android device with USB debugging authorized:
adb -s SERIAL reverse tcp:9099 tcp:9099
adb -s SERIAL reverse tcp:8080 tcp:8080
adb -s SERIAL reverse tcp:9199 tcp:9199
adb -s SERIAL reverse tcp:5001 tcp:5001
adb -s SERIAL install -r NANER-GPS-QA.apk
Before launch turn off mobile data and Wi-Fi (USB debugging remains connected);
this adds a device-level external-network isolation barrier. Do not open production
app during test. Use fictional phone numbers and emulator console SMS codes.
Check precise location permission, pair two test accounts, share independently,
check records on both phones, screen-off foreground service, reconnect and revoke.
After revocation check partner access blocked and owner history preserved.
Do not reuse production credentials, copy production data or deploy.
