# File Editor and Annotator

[简体中文](README.md) · [npm](https://www.npmjs.com/package/dsh-file-edit-annotate) · [GitHub Releases](https://github.com/findsomeeggs/dsh-file-edit-annotate/releases/latest)

A document review and editing plugin for DeepSeek Harness (DSH Web).

When an AI generates an HTML page, Markdown draft, or plain-text file, reviewing and revising it usually means jumping between a preview, a file editor, and the chat box while copying file paths and quotes by hand. Editing styled HTML in raw source also makes it easy to break markup or layout by accident.

With this plugin, clicking a workspace file reference in the conversation opens it in a single right-sidebar tab where you can finish the whole review loop in one place:

- **Preview and edit text in place:** HTML files render as pages. Click any passage to rewrite it in the side card and apply the change without touching surrounding tags, styles, or layout. Switch to **Edit source** whenever you need to change markup structure or edit Markdown and plain-text files directly.
- **Select text to annotate:** highlight any passage to add a comment to the annotation list. On wide screens, the document and annotations sit side by side with independent scrolling, and clicking a quote jumps back to its matching spot in the document. Narrow screens stack vertically to keep reading width comfortable.
- **Save safely and send back to chat:** save your edits directly to the original workspace file (with conflict protection so external changes are never silently overwritten), then send the file path and all collected quotes and comments back to the current conversation in one message so the AI can continue revising from the latest file.

## Install or upgrade

### Option 1: Install from npm (recommended)

You do not need to run `npm install` manually. DSH fetches the package by name and supports in-place version upgrades in the plugin manager:

1. In DSH, go to **Plugins → Add plugin**, enter `dsh-file-edit-annotate`, and install it.
2. Refresh DSH Web. If the plugin manager requests a restart, follow that prompt. Switching conversations does not automatically open files.
3. **Upgrade:** when a newer version is released, select the new version directly in the DSH plugin manager. Save and send pending edits and annotations before upgrading.

> **Migrating from a local directory install:** DSH does not automatically convert a local-directory install to an npm source. Remove the old same-named bundle or disable any older local copy once, then install `dsh-file-edit-annotate` by package name. Future upgrades can be done directly in the plugin manager.

### Option 2: Offline / GitHub Release install (fallback)

If the machine running DSH cannot reach the npm registry:

1. Download the `dsh-file-edit-annotate-<version>.tgz` asset from [GitHub Releases](https://github.com/findsomeeggs/dsh-file-edit-annotate/releases/latest) (not GitHub’s automatically generated source archive).
2. Extract the archive on the machine running DSH, for example with `tar -xzf dsh-file-edit-annotate-1.7.0.tgz`. If you access DSH remotely, place the archive on the host running DSH.
3. In DSH, go to **Plugins → Add plugin** and select the extracted directory containing `package.json` (usually `package`), then refresh or restart as prompted.

## Use it

- **Open:** click a workspace file reference in the conversation, or open the plugin from the sidebar’s Start tab and enter a path manually.
- **Edit:** click text in the rendered HTML preview, edit it in the rewrite card, and choose **Apply**. The plugin only replaces text it can safely locate; surrounding markup and styles are preserved. A change in text length can still affect wrapping. Use **Edit source** for structural changes or to edit Markdown and plain text.
- **Annotate and locate:** select text and add a note. Click a quote in the annotation list to jump to a unique match in the preview. Changed or duplicate passages are not guessed. Wide panes scroll independently side by side; narrow panes stack vertically.
- **Save and send:** applying a rewrite updates the draft, not the file on disk. Save to the original file explicitly, then send the file location and annotations back to the current conversation. Notes are not written into the file. Save and send before closing the tab or refreshing.

## Supported files and troubleshooting

- Supports UTF-8 `.html`, `.htm`, `.md`, `.markdown`, `.txt`, `.text`, and `.log`. HTML scripts are not executed. Markdown and plain text are shown as source text.
- Saving is limited to existing files in the current session’s workspace and respects its filesystem permissions. If the file changed on disk, the plugin refuses to overwrite it. Copy your draft before reloading.
- If the rewrite card does not appear, make sure the HTML preview is editable and click the text itself. Use **Edit source** when text cannot be safely mapped to the source.

## Note

This package is a DSH bundle loaded by DSH itself. You do not need to run `npm install` manually, and it cannot run standalone via `npm install -g`.

[MIT license](LICENSE)
