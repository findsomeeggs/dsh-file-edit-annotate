# File Editor and Annotator

[简体中文](README.md) · [Download the latest release](https://github.com/findsomeeggs/dsh-page-annotator/releases/latest)

Open a workspace file directly from a DeepSeek Harness (DSH Web) conversation. Preview it, edit it, and collect annotations in the same tab. Save your edits to the original file and send your notes back to the current conversation so the AI can continue revising it.

## Install or upgrade

1. Download the `dsh-page-annotator-<version>.tgz` asset from [GitHub Releases](https://github.com/findsomeeggs/dsh-page-annotator/releases/latest), rather than GitHub’s automatically generated source archive.
2. Extract the archive on the machine running DSH, for example with `tar -xzf dsh-page-annotator-1.7.0.tgz`. If you access DSH remotely, place the archive on the host, not just on the device running your browser.
3. In DSH, go to **Plugins → Add plugin** and select the extracted directory containing `package.json` (usually `package`). If DSH will not add a second version of the same bundle, remove the old one first. Disable any older local copy registered separately. Save and send pending work before upgrading.
4. Refresh DSH Web. If the plugin manager requests a restart, follow that prompt. Switching conversations does not automatically open files.

## Use it

- **Open:** click a workspace file reference in the conversation, or open the plugin from the sidebar’s Start tab and enter a path manually.
- **Edit:** click text in the rendered HTML preview, edit it in the rewrite card, and choose **Apply**. The plugin only replaces text it can safely locate; surrounding markup and styles are preserved. A change in text length can still affect wrapping. Use **Edit source** for structural changes or to edit Markdown and plain text.
- **Annotate and locate:** select text and add a note. Click a quote in the annotation list to jump to a unique match in the preview. Changed or duplicate passages are not guessed. Wide panes scroll independently side by side; narrow panes stack vertically.
- **Save and send:** applying a rewrite updates the draft, not the file on disk. Save to the original file explicitly, then send the file location and annotations back to the current conversation. Notes are not written into the file. Save and send before closing the tab or refreshing.

## Supported files and troubleshooting

- Supports UTF-8 `.html`, `.htm`, `.md`, `.markdown`, `.txt`, `.text`, and `.log`. HTML scripts are not executed. Markdown and plain text are shown as source text.
- Saving is limited to existing files in the current session’s workspace and respects its filesystem permissions. If the file changed on disk, the plugin refuses to overwrite it. Copy your draft before reloading.
- If the rewrite card does not appear, make sure the HTML preview is editable and click the text itself. Use **Edit source** when text cannot be safely mapped to the source.

## Is npm required?

**No.** The release asset is produced with `npm pack`, but you do not need npm to download, extract, or add it in DSH. It is a DSH bundle, not a standalone global CLI. It is not currently published to the npm registry. Registry publishing would make package-name and version-based distribution and automated upgrades easier, without changing the plugin’s features.

[MIT license](LICENSE)
