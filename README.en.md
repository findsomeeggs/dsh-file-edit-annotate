# File Editor and Annotator

[简体中文](README.md) · [npm](https://www.npmjs.com/package/dsh-file-edit-annotate) · [GitHub Releases](https://github.com/findsomeeggs/dsh-file-edit-annotate/releases/latest)

A document review and editing plugin for DeepSeek Harness (DSH Web).

When an AI generates an HTML page, Markdown draft, or plain-text file, reviewing and revising it usually means jumping between a preview, a file editor, and the chat box while copying file paths and quotes by hand. Editing styled HTML in raw source also makes it easy to break markup or layout by accident.

With this plugin, clicking a workspace file reference in the conversation opens it in a single right-sidebar tab where you can finish the whole review loop in one place:

- **Preview and edit text in place:** Click supported text in HTML or Markdown previews to open a rewrite card. Markdown supports mappable table cells and inline formatting, including nested emphasis in links. Source editing offers a live Markdown preview.
- **Select text to annotate:** highlight any passage to add a comment to the annotation list. On wide screens, the document and annotations sit side by side with independent scrolling, and clicking a quote jumps back to its matching spot in the document. Narrow screens stack vertically to keep reading width comfortable.
- **Save safely and send back to chat:** save your edits directly to the original workspace file (with conflict protection so external changes are never silently overwritten), then send the file path and all collected quotes and comments back to the current conversation in one message so the AI can continue revising from the latest file.

## Install or upgrade

### Install from npm (recommended)

- **Ask the AI in DSH:** If the current conversation has a plugin-management tool, ask: “Use the DSH plugin manager to install and enable `dsh-file-edit-annotate` from the official npm registry, then verify the installed version.” No browser interaction is required. If the tool or permission is unavailable, install manually.
- **Install manually:** In DSH, open **Plugins → Add plugin**, enter `dsh-file-edit-annotate`, and install. Refresh or restart if prompted.
- **Upgrade:** A package-name install lets you check and select newer versions in the plugin manager. Save your edits and send pending annotations before upgrading. If migrating from a local directory, remove an old installation under the same name or disable an older copy under a different name before installing by package name.

### Download a package (fallback)

With terminal access only, download the package first:

```bash
npm pack dsh-file-edit-annotate@latest --registry=https://registry.npmjs.org/
```

If npm is unreachable, download the `dsh-file-edit-annotate-<version>.tgz` asset from [GitHub Releases](https://github.com/findsomeeggs/dsh-file-edit-annotate/releases/latest), rather than GitHub’s generated source archive.

Downloading does not install or enable the plugin. Extract the archive on the DSH host, then select the directory containing `package.json` (usually `package`) under **Plugins → Add plugin**. This is a local-directory install and does not support registry-based update checks.

## Use it

- **Open:** click a workspace file reference in the conversation, or open the plugin from the sidebar’s Start tab and enter a path manually.
- **Edit:** Click mappable text in HTML or Markdown previews to rewrite it in the side card, including Markdown table cells and supported inline formatting. Markdown source editing shows a live preview and saves the original format.
- **Annotate and locate:** select text and add a note. Click a quote in the annotation list to jump to a unique match in the preview. Changed or duplicate passages are not guessed. Wide panes scroll independently side by side; narrow panes stack vertically.
- **Save and send:** applying a rewrite updates the draft, not the file on disk. Save to the original file explicitly, then send the file location and annotations back to the current conversation. Notes are not written into the file. Save and send before closing the tab or refreshing.
- **Refresh the file:** Use the file refresh button to reread it from disk. When the content has changed, sent annotations are cleared from the panel and unsent annotations are kept. Refresh does not overwrite unsaved edits.

## Supported files and troubleshooting

- Supports UTF-8 `.html`, `.htm`, `.md`, `.markdown`, `.txt`, `.text`, and `.log`. Plain text is shown verbatim.
- Saving is limited to existing files in the current session’s workspace and respects its filesystem permissions. If the file changed on disk, the plugin refuses to overwrite it. Copy your draft before reloading.
- No rewrite card? In HTML, turn on **Annotate and edit** first. In Markdown, click mappable text directly. If a passage cannot be mapped safely, use **Edit source** if the file is writable.

## Note

This package is a DSH bundle loaded by DSH itself. You do not need to run `npm install` manually, and it cannot run standalone via `npm install -g`.

[MIT license](LICENSE)
