# Input troubleshooting

While the remote desktop has focus, press **Ctrl+Alt+Shift+K** to open the local Keyboard menu. Mirror releases held remote keys when the menu opens. Use Tab to reach **Release All Stuck Keys** or a Mac shortcut. Press Escape to close the menu and return input to the remote desktop.

## Choose a keyboard profile

Open **Keyboard** on the status bar to switch profiles. Changes apply immediately. **Bypass mappings** temporarily sends native keys while keeping the Keyboard menu shortcut available. Switch profiles, clear the checkbox or end the session to resume mappings.

| Profile | Behavior |
| --- | --- |
| Everyday | Default on Windows and Linux. Left Ctrl sends Command, Right Ctrl and Win/Super send Control, and Alt sends Option. |
| Terminal | Ctrl sends Control. Left Ctrl+Shift+C and Left Ctrl+Shift+V send Command+C and Command+V for copy and paste. |
| Mac Native | Default on Mac. Keys pass through to their Mac equivalents. |
| Custom | A separate layout starting with the physical keys. Set each left and right modifier independently. |

Everyday translates Left Ctrl+Left/Right for word movement, Left Ctrl+Backspace/Delete for word deletion, Home/End for line navigation and Left Ctrl+Home/End for document navigation. Add Shift to extend a selection. Left Ctrl+Y sends Command+Shift+Z for Redo.

Keep Windows set to English and switch input sources on the remote Mac. In Everyday and Terminal, Left Ctrl+Space sends **⌃ Space** to switch input sources and Left Ctrl+Shift+Space sends **⌘ Space** for Spotlight. Mirror also forwards Caps Lock. The Mac’s input source stays unchanged on connect and disconnect.

## Test or change a shortcut

1. Open **Keyboard → Test & customize** or **Settings → Keyboard settings**. Pick the profile you want to edit.
2. Select **Record shortcut**, then press a combination. Escape cancels recording. Use **Choose keys** for Tab, Escape or combinations the browser or operating system might handle first. The preview uses physical key positions and distinguishes left and right modifiers. Testing sends no keystrokes to the Mac.
3. Select **Change**. Choose a named Mac action, build a custom Mac shortcut, trigger a Mirror control or leave the main key on this computer. **Save mapping** applies to the selected profile. For example, map F2 to Return for Finder rename only if you want F2 to send Return in every app.
4. Review **Custom mappings** to edit, disable or delete a rule. **Use default** removes the selected override. **Reset profile** clears that profile’s rules and modifier changes.

Mirror reserves **Ctrl+Alt+Shift+K** for recovery. Other keys use the first matching behavior in this order — an enabled exact override, a profile shortcut, then the profile’s base modifiers. A modifier held before the shortcut can reach the Mac before the main key. Named actions describe common defaults. The foreground app and Mac system settings determine the result.

Chrome or the local OS can intercept shortcuts, particularly Ctrl+W and Alt+Tab. Try **Fullscreen + Lock** or search **Keyboard → All actions** to send a Mac shortcut directly. Star an action to keep it in Favorites. Hold Escape to leave fullscreen.

The browser saves profiles and favorites locally. **Export** and **Import** transfer them as JSON. Import replaces all profiles and favorites after confirmation. Older explicit Ctrl/Command and Alt/Command swaps load as Custom layouts. The split Ctrl preset loads as Everyday and passthrough loads as Mac Native.

## Diagnose host input

Mirror's authenticated HUD and `GET /api/input-status` report the host input injector's aggregate counters and whether CoreGraphics permits event posting. A successful injector return is not proof that macOS delivered the event to its foreground application. Screen capture is independent: the fresh-frame count excludes deliberate still-frame refreshes, and the age of the last fresh frame can legitimately grow on a still desktop. The endpoint does not expose keystrokes, pointer coordinates, or clipboard contents.

If input permission is denied, verify that the installed `/Applications/Mirror.app` is signed with the intended stable application identity and grant that app the required accessibility/event-posting permission in System Settings > Privacy & Security. On macOS 27.3, Apple calls the relevant permission for non-assistive apps System & App Protection Override ([Apple guidance](https://support.apple.com/en-us/149699)). The system may require an interactive administrator confirmation. Do not grant unrelated permissions or disable the OS screen lock or security protections to work around missing consent. Reconnect after granting the permission; Mirror rechecks permission as it processes input.

The built-in synthetic browser test verifies the input path without posting real macOS events. It does not establish that the host process has event-post permission. Actual use requires the permission to be approved on that Mac, and system-protected screens can restrict capture and input independently.
