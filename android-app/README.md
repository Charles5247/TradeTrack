# TracKasuwa Android App

A minimal native Android **WebView shell** around the TracKasuwa web app —
the mobile counterpart to the Electron desktop shell in `../desktop-app`.

Product photo capture and gallery selection are handled by this APK's
`WebChromeClient`. Changes to the web form alone do not update the installed
file chooser. Release 1.0.2 removes the unnecessary app camera permission and
opens the system camera or image picker directly. Build and sign an in-place
APK update with the same signing key; do not uninstall an older app that may
still hold unsynced sales or photos in its local storage.

The app navigation checks `/api/version` for a newer signed Android APK.
Push the 1.0.3 source to `main`. GitHub Actions **Build installers** then
builds and signs the Android APK, and **Publish verified installers** runs
after a successful build. The publisher creates `v1.0.3` with
`TracKasuwa-1.0.3.apk`. The API checks that
exact asset before showing an update notice; it does not require a Vercel
environment variable for this release. Future release URLs and versions
can use `TracKasuwa_ANDROID_LATEST_VERSION` and
`TracKasuwa_ANDROID_DOWNLOAD_URL` (or `NEXT_PUBLIC_ANDROID_APK_URL`).
The **App update** page provides an **Update app** button. Version 1.0.3
downloads the release in the app and opens Android's installer; Android may
ask once to allow Trackasuwa to install an update. The user must confirm the
system installation. Version 1.0.2 opens APK links in the browser, so existing
users need one browser-assisted installation to gain in-app updates. Version
1.0.1 may need the copy-link fallback if its WebView cannot open APK links.
Version 1.0.4 also posts a quiet unread-summary notification so Android
launchers that display numeric badges can show the unread count. Android 13+
asks for notification permission. Some launchers display a dot rather than a
number. The count refreshes while the app can sync; background delivery after
the app is closed requires a future push-notification service.

## Why a WebView wrapper (not React Native)?

TracKasuwa is already an offline-first PWA: it ships a service worker
(`public/sw.js`), an IndexedDB-backed local store, and a `SyncEngine` that
reconciles local writes with Supabase once connectivity returns. A WebView
shell gets all of that for free — the same way Chrome for Android does —
without needing to port any business logic to native code or maintain a
second UI layer. This keeps the Android app small (the release APK is a
few hundred KB before ProGuard/R8 shrinking) and trivial to keep in sync
with the web app: there is no native code to update when app features
change, only `MainActivity.APP_URL` if the production domain ever changes.

If a fuller native experience (push notifications, biometric unlock,
background sync outside the browser) is needed later, this shell is the
natural place to add `WebViewCompat`/`androidx.webkit` feature checks or to
graduate to a React Native/Capacitor wrapper — but for the offline-POS use
case, sticking close to the existing PWA architecture (matching the
Electron shell's philosophy) was judged the lower-risk, faster path.

## Project layout

```
android-app/
├── app/
│   ├── build.gradle                 # App module config (SDK 34, minSdk 24)
│   ├── proguard-rules.pro
│   └── src/main/
│       ├── AndroidManifest.xml      # INTERNET permission, single launcher Activity
│       ├── java/ng/TracKasuwa/app/
│       │   └── MainActivity.java    # WebView shell (JS/DOM storage/DB enabled)
│       └── res/
│           ├── mipmap-*/            # App icon at all densities
│           └── values/              # strings.xml, styles.xml
├── build.gradle                     # Root build file (AGP version)
├── settings.gradle
└── gradle.properties                # Constrained JVM heap for low-RAM build hosts
```

## Building

Requires: JDK 17+, Android SDK (`platform-tools`, `platforms;android-34`,
`build-tools;34.0.0`), and Gradle 8.7 (or the wrapper, once
`gradle wrapper` has been run once with network access to
`services.gradle.org`).

The launcher icons in `app/src/main/res/mipmap-*` use the same TracKasuwa
Retail mark as the web app. Rebuild and reinstall the APK after an icon
change; Android may continue showing the previously installed launcher
icon until the updated package is installed (or the launcher refreshes).

```bash
export ANDROID_HOME=/path/to/android-sdk
cd android-app
echo "sdk.dir=$ANDROID_HOME" > local.properties
gradle assembleRelease --no-daemon
```

Output: `app/build/outputs/apk/release/app-release-unsigned.apk`.

### Signing

Android requires every installable APK to be signed. This build does
**not** commit a keystore (private signing keys should never live in
source control). To produce an installable APK:

```bash
# 1. Generate a keystore (do this once, store it securely, back it up —
#    losing it means you can never publish an update under the same
#    signature again):
keytool -genkeypair -v \
  -keystore TracKasuwa-release.keystore -alias TracKasuwa \
  -keyalg RSA -keysize 2048 -validity 10000

# 2. Align + sign (from Android SDK build-tools):
zipalign -v -p 4 \
  app/build/outputs/apk/release/app-release-unsigned.apk \
  app-release-aligned.apk

apksigner sign \
  --ks TracKasuwa-release.keystore --ks-key-alias TracKasuwa \
  --out TracKasuwa-1.0.0.apk \
  app-release-aligned.apk

apksigner verify --verbose TracKasuwa-1.0.0.apk
```

The APK distributed alongside this project was signed with a
throwaway, sandbox-generated keystore for demonstration/testing
purposes only — **replace it with a securely-stored production
keystore before publishing to the Play Store or distributing broadly**,
since whoever holds that key can publish updates that Android will
accept as coming from the same app.

## Rebuilding with a different domain

`APP_URL` is generated at build time as a Gradle `BuildConfig` field
(`android-app/app/build.gradle` → `defaultConfig.buildConfigField`),
**not** a hardcoded literal in `MainActivity.java`. This means the
production domain can be changed without touching any Java source file:

```bash
# Default build — uses the configured TracKasuwa deployment baked into
# build.gradle:
gradle assembleRelease --no-daemon

# Point a specific build at a different deployment without editing any
# source file:
gradle assembleRelease --no-daemon -PappUrl=https://www.trackasuwa.com
```

Both commands produce `app/build/outputs/apk/release/app-release-unsigned.apk`
— sign it as described below before installing.

The resulting `BuildConfig.APP_URL` value is always `{domain}/login`
(the `/login` suffix is appended automatically inside `build.gradle`,
not passed in `-PappUrl`) since `/` on the web app now serves the
public marketing site — sending the shell straight to `/login` means
an already-authenticated trader is forwarded on to `/dashboard`
automatically by the web app's own auth middleware, with no extra step.

The default deployment baked into `build.gradle` is
`https://www.trackasuwa.com`. The new origin has separate WebView storage;
confirm pending offline uploads on the old origin have synced before updating.
Do not uninstall an app holding unsynced data.

To make a permanent change to the _default_ (i.e. change what happens
when nobody passes `-PappUrl` at all), edit the fallback string inside
the `buildConfigField` line in `android-app/app/build.gradle`'s
`defaultConfig` block and rebuild.

## Known limitations

- Unsigned by any recognized CA / not published through Play Store, so
  users must enable "Install from unknown sources" to sideload it.
- No push notifications, no background sync outside of what the
  WebView + service worker already provide while the app is foregrounded.
- `APP_URL` is resolved once at build time via the `BuildConfig`
  mechanism described above (see "Rebuilding with a different domain")
  rather than being changeable at runtime inside an already-installed
  APK; changing domains always requires a new build.
