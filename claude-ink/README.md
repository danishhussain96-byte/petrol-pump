# Claude Ink — write on claude.ai with Apple Pencil

Adds an ink layer to **claude.ai in Safari on iPad**. Pencil writes; finger still scrolls.
(The native Claude iPad app can't be extended — use claude.ai in Safari.)

## Install on iPad (recommended: Userscripts app)
1. App Store → install **Userscripts** (free, by Justin Wasack)
2. Settings → Apps → Safari → Extensions → **Userscripts** → On → allow **claude.ai**
3. Open the Userscripts app → pick a folder for scripts (e.g. iCloud Drive/Userscripts)
4. Save `claude-ink.user.js` into that folder (Files app)
5. Open claude.ai in Safari → ✏️ button appears on the right edge

## Alternative: bookmarklet
1. Bookmark any page in Safari
2. Edit the bookmark → replace its address with the contents of `claude-ink.bookmarklet.txt`
3. On claude.ai, tap the bookmark each time you load the page
   - If claude.ai's security settings block it, use the Userscripts method

## Using it
| Button | Action |
|---|---|
| ✏️ | Ink mode on/off (Alt+D on a keyboard) |
| 🖊️ / 🖍️ / 🧽 | Pen (pressure-sensitive) / highlighter / stroke eraser |
| ● (size) | Tip size: presets, − / + fine-tune, **P** = pressure on/off (off = fixed width) |
| Colours | Red, blue, green, orange, black, white |
| ↶ ↷ | Undo / redo (Ctrl/⌘+Z, Shift for redo) |
| 👁️ | Hide/show ink |
| 🗑️ | Clear this chat's ink |

- Ink is pinned to the paragraph you wrote on, so it moves with that text (scrolling, replies streaming in, panels opening)
- Saved per chat in the browser (localStorage); comes back when you reopen the chat
- Pencil in the message box still uses iPadOS **Scribble** (handwriting → text)
- Works over file previews (.docx, artifacts) shown inside claude.ai; while ink is on, those previews can't be scrolled or tapped — turn ✏️ off to use them
- Works on desktop too, with a mouse
