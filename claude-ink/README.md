# Claude Ink — write on claude.ai with Apple Pencil

Adds an ink layer to **claude.ai in Safari on iPad**. Pencil writes; finger still scrolls.
(The native Claude iPad app can't be extended — use claude.ai in Safari.)

## Install on iPad (recommended: Userscripts app)
1. App Store → install **Userscripts** (free, by Justin Wasack)
2. Settings → Apps → Safari → Extensions → **Userscripts** → On → **All Websites: Allow**
   - Needed so Claude Ink can run inside file previews, which load from other Claude sites
   - On any non-Claude site the script stops immediately and does nothing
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
| ⓘ | Info panel: frames Claude Ink can see and where the last Pencil touch landed (for troubleshooting) |

- When you lift the Pencil, the stroke is placed inside the paragraph you wrote on, so it scrolls with the text exactly
- Saved per chat in the browser (localStorage); comes back when you reopen the chat
- Pencil in the message box still uses iPadOS **Scribble** (handwriting → text)
- Works inside file previews (.docx, artifacts) shown in claude.ai: ink scrolls with the document; one toolbar controls everything
- Works on diagrams and images in replies (inline drawings, images, widget frames)
- Works on interactive pages Claude builds (quizzes, apps), even frames inside frames; writing over a button never presses it
- Works on desktop too, with a mouse
