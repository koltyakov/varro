# macOS notification helper

This first-party Objective-C app uses Apple's UserNotifications framework. It supplies the Varro name, `assets/icon.png`, and bundle identifier `com.koltyakov.varro.notifications`. It sends notifications and checks editor visibility. Banners are silent; the extension plays its configured sound separately.

## Build and packaging

On macOS with Apple Command Line Tools installed:

```sh
npm run build:notifications:macos
npm run test:notifications:macos
npm run build:extension
npm run package:vsix
```

The first command compiles a universal arm64/x86_64 app for macOS 11+, generates its icon, ad-hoc signs it, verifies the signature and identity, and writes `assets/notifications/varro-notifier.zip` and its JSON manifest. Commit both with changes to the helper, build script, or logo. Extension builds on every platform verify the source hash and archive checksum before copying the asset. End users need no compiler or downloaded helper.

This build uses an ad-hoc signature, not an Apple Developer ID or notarization. Distribution through Gatekeeper and permission persistence across rebuilt binaries still need verification before release. Do not strip quarantine or reset notification permissions to work around a denial.

## Runtime

The extension verifies the archive checksum and installs the app under its global storage directory, `notifications/<archive-sha256>/Varro.app`. Extraction uses a temporary directory and atomic rename so editor windows can share the installation. It verifies the code signature and registers the app with Launch Services before launching it directly. Registration has a 30-second timeout and does not force an update because checksum-versioned apps never change in place. Installation is lazy; sound-only users do not need the helper.

Notifications use the originating VS Code window's focus, not process-wide editor visibility. An unfocused window can notify while another VS Code window is active, even in side-by-side use. The extension rechecks focus, event validity, and notification settings before each alert burst. Banners and sounds remain independently opt-in and off by default. The helper's `--windows PID` command remains available for geometry diagnostics but does not gate notification delivery.

Returning to the originating window dismisses its existing desktop notifications. Each extension instance tracks only its own notification IDs; other windows and projects are untouched. A focus return cancels delivery still preparing and waits for in-flight delivery acceptance before removing its ID. Dismissal does not mark chats read or resolve pending permissions or questions. Notifications from a previous extension-host instance are not tracked.

The first `--notify` requests alert authorization. A denial produces an actionable error; Varro never changes OS permission settings. The helper exits after the OS accepts the request. Acceptance alone does not prove a banner appeared. Focus modes and banner settings still apply.

The title is the project name, the subtitle is the chat title, and the body describes the event. The `userInfo` URL normally carries Varro's `/notification` callback resolved by `vscode.env.asExternalUri` for the originating window. Its fragment contains a 64-character hex key for a callback held in memory by the sender.

Clicking a notification relaunches the helper. It creates an empty directory named for the key under `notification-clicks` in the extension's global storage. Only the sender knows the matching callback. It removes the directory to claim the click, focuses its own window and reveals the chat. This bypasses VS Code's window ID matching. If the marker is still present after one second, the helper retracts it and opens the URI through Launch Services for the [closed-window fallback](../../docs/usage.md#desktop-notification-clicks). The delegate acknowledges the response after handoff because acknowledging first can end the activation.

If callback resolution failed at delivery, project-only links retain `windowId=_blank` so reopening a project does not replace an unrelated workspace. The helper adds this parameter to older project links too. Scratch directories are never sent as project links. Dismissal opens nothing.

The native response tests exercise the production delegate while replacing only the OS URL opener. They check handoff-before-acknowledgement ordering, encoded URLs, dismissal, missing URLs, and opener failures without opening any windows. The helper records launch, response-validation, and handoff status in macOS unified logs; chat titles and callback URLs are not logged.

For diagnostics, run the installed app's `Contents/MacOS/varro-notifier` executable:

```sh
varro-notifier --diagnose
varro-notifier --windows EDITOR_MAIN_PID
varro-notifier --notify 'Project: My project' 'Chat title' 'Response ready' varro-test
varro-notifier --delivered varro-test
varro-notifier --dismiss varro-test
```

An optional URI follows the ID in `--notify PROJECT CHAT DETAILS [ID [URL]]`, for example `vscode://file/Users/name/project?windowId=_blank`. Use the editor's URI scheme and an encoded absolute folder or workspace-file path. Project URLs accept only the optional `windowId=_blank` query. `--diagnose` reads authorization and presentation settings without requesting permission. `--delivered` reports only the matching notification, including its three text fields, project URI, and whether it carried a sound. Sending is bounded to 45 seconds for the initial authorization prompt; the extension's process timeout is 50 seconds. Disposing the extension cancels its running commands.

`--dismiss ID...` removes only the listed pending and delivered requests without requesting notification permission. Windows uses unique toast tags with tag-specific history removal. Linux keeps each `notify-send --wait --print-id` process alive until its notification closes, then uses its SIGINT handler for dismissal. This keeps closure on the original D-Bus connection, as required by GNOME, rather than attempting it from a separate `gdbus` process. Linux requires a `notify-send` version with SIGINT closure support, verified with libnotify 0.8.8.
