/**
 * Browser half of the page annotator.
 *
 * One `sidebar.right.pane.tab` page type, reachable from the sidebar's "Start"
 * guide. It reads a single workspace HTML file through the existing
 * `workspaceFiles` Remote, draws it in a script-free same-origin iframe, lets the
 * reader select a passage and attach a remark, and sends the accumulated remarks
 * as one message into the current conversation through that session's
 * `conversation` service. Remarks stay in this page's session store and are never
 * written back to the file.
 *
 * The tab is never opened on its own: switching Sessions opens nothing, and no
 * page is read until the reader presses "Read".
 */
window.__ModuleLoader__.load({
  id: "dsh-file-edit-annotate",
  factory(require) {
    const React = require('react')
    const { defineStore } = require('@deepseek-ai/dsh-client-store')

    const h = React.createElement

    /** This package's reserved name. */
    const PKG = "dsh-file-edit-annotate"
    /** This plugin's copy namespace. */
    const NS = 'pageAnnotator'
    /** The tab type's kind; this plugin owns it. */
    const TAB_KIND = 'page-annotator'
    /** The tab type's registration identity, also the key of its body and title slots. */
    const TAB_ID = PKG + '/annotator'
    /** Browser-storage key for the last opened page path. */
    const PATH_KEY = 'dsh.page-annotator.path.v1'
    /**
     * Browser-storage marker for the one-time migration away from the old build
     * that opened this tab beside every Session.
     */
    const MIGRATED_KEY = 'dsh.page-annotator.manual-open.v2'
    /** The DSH file-resource prefix; clicking a file in the chat opens these. */
    const FILE_PREFIX = 'dsh-resource://file/'
    /** The address every tab of this kind gets when it is opened from the guide. */
    const PAGE_ADDRESS = 'sidebar://' + TAB_KIND

    /** The last opened page path kept in this browser, if any. */
    function storedPath() {
      try { return globalThis.localStorage?.getItem(PATH_KEY) ?? '' } catch { return '' }
    }

    /** Remember the last opened page path in this browser. */
    function rememberPath(path) {
      try { globalThis.localStorage?.setItem(PATH_KEY, path) } catch {}
    }

    /** The file name of one workspace path. */
    function fileName(path) {
      const trimmed = path.replace(/[\\/]+$/, '')
      const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
      return index < 0 ? trimmed : trimmed.slice(index + 1)
    }

    /** The last path segment of a file-resource address, decoded. */
    function addressFileName(address) {
      const clean = address.split(/[?#]/)[0].replace(/[\\/]+$/, '')
      const segment = clean.slice(clean.lastIndexOf('/') + 1)
      try { return decodeURIComponent(segment) } catch { return segment }
    }

    const MARKDOWN_PATH = /\.(md|markdown)$/i
    let markdownParser
    function markdownParts(text) {
      markdownParser ??= createMarkdownParser()({ html: false, linkify: false })
      const env = {}
      const tokens = markdownParser.parse(text, env)
      const offsets = [0, ...Array.from(text.matchAll(/\r\n|\r|\n/g), m => m.index + m[0].length)]
      const runs = []
      const tableSources = new Map(), wrappers = new WeakMap()
      const probe = 'paProbe987654321'
      const renderer = new markdownParser.renderer.constructor()
      const renderInline = (children, env) => markdownParser.renderer.renderInline(children, markdownParser.options, env)
      for (const type of ['text', 'code_inline']) {
        const original = renderer.rules[type]
        renderer.rules[type] = (items, i, options, env, self) => {
          const html = original(items, i, options, env, self)
          const index = wrappers.get(items[i])
          if (index === undefined) return html
          const open = `<span data-pa-md-run="${index}">`
          return type === 'text' ? open + html + '</span>' : html.replace('>', '>' + open).replace('</code>', '</span></code>')
        }
      }
      let cells = [], column = 0
      for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i], open = tokens[i - 1]
        if (token.type === 'tr_open') {
          column = 0
          cells = []
          const base = offsets[token.map?.[0]]
          if (base === undefined) continue
          const line = text.slice(base, offsets[token.map[0] + 1] ?? text.length).trimEnd()
          // Nested table prefixes and escaped delimiters require a different source map.
          if (/^\s*(?:>|[-+*]\s|\d+[.)]\s)|\\\|/.test(line)) continue
          let start = 0
          cells = line.split('|').map(raw => {
            const cell = { start: base + start + raw.length - raw.trimStart().length, text: raw.trim() }
            start += raw.length + 1
            return cell
          })
          if (line.trimStart().startsWith('|')) cells.shift()
        }
        if (token.type !== 'inline') continue
        const tableCell = open.type === 'td_open' || open.type === 'th_open'
        const cell = tableCell ? cells[column++] : undefined
        if (cell?.text === token.content) tableSources.set(token, cell)
        if ((!tableCell && !['paragraph_open', 'heading_open'].includes(open.type))
          || open.hidden || token.children?.length !== 1 || token.children[0].type !== 'text'
          || token.children[0].content !== token.content || !token.content.trim() || /[\r\n]/.test(token.content)) continue
        if (tableCell) {
          if (cell?.text !== token.content) continue
          open.attrSet('data-pa-md-run', String(runs.length))
          runs.push({ start: cell.start, end: cell.start + cell.text.length, text: cell.text })
          continue
        }
        if (!token.map) continue
        const base = offsets[token.map[0]], end = offsets[token.map[1]] ?? text.length
        const region = text.slice(base, end), at = region.indexOf(token.content)
        if (at < 0 || region.indexOf(token.content, at + 1) >= 0) continue
        open.attrSet('data-pa-md-run', String(runs.length))
        runs.push({ start: base + at, end: base + at + token.content.length, text: token.content })
      }
      // Resolve formatted leaves by probing the parser, not by guessing which
      // occurrence is visible text (link destinations can contain it too).
      for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i], open = tokens[i - 1]
        if (token.type !== 'inline' || !token.children || open.attrGet('data-pa-md-run') !== null) continue
        const cell = tableSources.get(token)
        const base = cell?.start ?? offsets[token.map?.[0]]
        const end = cell ? base + cell.text.length : offsets[token.map?.[1]] ?? text.length
        if (base === undefined || end - base > 4096) continue
        const region = text.slice(base, end)
        if (region.includes(probe)) continue
        const position = region.indexOf(token.content)
        if (position < 0 || region.indexOf(token.content, position + 1) >= 0) continue
        for (let j = 0; j < token.children.length; j++) {
          const leaf = token.children[j]
          if (!['text', 'code_inline'].includes(leaf.type) || !leaf.content.trim() || /[\r\n]/.test(leaf.content)) continue
          const expected = renderInline(token.children.map((item, k) => k === j ? { ...item, content: probe } : item), env)
          const matches = []
          let attempts = 0
          for (let at = region.indexOf(leaf.content); at >= 0; at = region.indexOf(leaf.content, at + 1)) {
            if (++attempts > 8) { matches.length = 0; break }
            if (at < position || at + leaf.content.length > position + token.content.length) continue
            const k = at - position
            const candidate = token.content.slice(0, k) + probe + token.content.slice(k + leaf.content.length)
            // parseInline runs the parser's full inline pipeline, including delimiter resolution.
            if (renderInline(markdownParser.parseInline(candidate, env)[0].children, env) === expected) matches.push(base + at)
          }
          if (matches.length !== 1) continue
          const start = matches[0]
          const index = runs.length
          runs.push({ start, end: start + leaf.content.length, text: leaf.content })
          wrappers.set(leaf, index)
        }
      }
      const renderOptions = { ...markdownParser.options }
      return { runs, html: renderer.render(tokens, renderOptions, env) }
    }

    function replaceMarkdownRun(source, runs, index, text) {
      const run = runs[index]
      if (!run || !text.trim() || /[\r\n\0]/.test(text) || source.slice(run.start, run.end) !== run.text) return { ok: false }
      const candidate = source.slice(0, run.start) + text + source.slice(run.end)
      const before = markdownParts(source).html
      const marker = `data-pa-md-run="${index}">`
      const escape = markdownParser.utils.escapeHtml
      const original = marker + escape(run.text) + '</'
      if (!before.includes(original) || markdownParts(candidate).html !== before.replace(original, () => marker + escape(text) + '</')) return { ok: false }
      return { ok: true, source: candidate }
    }

    function restorePreviewScroll(doc, snapshot, loaded) {
      if (!loaded || !snapshot || snapshot.doc === doc || doc.URL !== 'about:srcdoc') return false
      const scroller = doc.scrollingElement ?? doc.documentElement
      if (!scroller) return false
      scroller.scrollTo({ top: snapshot.top, left: snapshot.left, behavior: 'instant' })
      return true
    }

    function markdownDocument(text) {
      return '<!doctype html><meta charset="utf-8">'
        + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`
        + '<style>html{color-scheme:light dark}body{margin:0;padding:16px;font:14px/1.65 system-ui;overflow-wrap:anywhere}pre{overflow:auto}table{border-collapse:collapse}td,th{border:1px solid GrayText;padding:4px 8px}</style>'
        + '<body>' + markdownParts(text).html + '</body>'
    }

    /** Supported non-HTML paths. */
    const TEXT_PATH = /\.(md|markdown|txt|text|log)$/i

    /** Whether this path is rendered as an HTML page rather than shown as text. */
    function isHtmlPath(path) {
      return /\.html?$/i.test(path)
    }

    /** Whether this path is a file this page can preview. */
    function isSupportedPath(path) {
      return /\.html?$/i.test(path) || TEXT_PATH.test(path)
    }

    /** Escape text so it can be shown verbatim inside a generated document. */
    function escapeHtml(text) {
      return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    }

    /**
     * Wrap a Markdown or plain-text file into a minimal document: the original
     * text stays selectable verbatim, which is what an annotation quotes.
     * @param text - the file's UTF-8 contents.
     */
    function textDocument(text) {
      return '<!doctype html><meta charset="utf-8"><style>'
        + 'html,body{margin:0;background:#ffffff;}'
        + 'body{padding:14px 16px;color:#1f2328;font:13px/1.75 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;'
        + 'white-space:pre-wrap;overflow-wrap:anywhere;}'
        + '</style><body>' + escapeHtml(text) + '</body>'
    }

    /**
     * Split a `dsh-resource://file/session/<id>/<path>` address into its Session
     * and workspace path. Absolute-scope addresses are accepted too.
     * @param address - the tab's contentId.
     */
    function parseFileAddress(address) {
      try {
        if (typeof address !== 'string' || !address.startsWith(FILE_PREFIX)) return undefined
        const end = address.search(/[?#]/)
        const [scope, ...rest] = address.slice(FILE_PREFIX.length, end === -1 ? undefined : end).split('/')
        if (scope === 'session') {
          const [id, ...segments] = rest
          if (id === undefined || id === '' || segments.length === 0) return undefined
          return { scope, sessionId: decodeURIComponent(id), path: segments.map(decodeURIComponent).join('/') }
        }
        if (scope === 'absolute') {
          const unc = rest[0] === '' && rest.length > 1
          const segments = (unc ? rest.slice(1) : rest).map(decodeURIComponent)
          if (segments.length === 0 || segments[0] === '') return undefined
          if (unc) return { scope, path: '//' + segments.join('/') }
          return { scope, path: segments.join('/') }
        }
        return undefined
      } catch (_malformed) {
        return undefined
      }
    }

    /** A pencil: this card rewrites one passage of the page. */
    function PencilGlyph() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M10.8 2.9 13.1 5.2 5.4 12.9 2.6 13.4 3.1 10.6Z', stroke: 'currentColor', strokeLinecap: 'round' }),
        h('path', { d: 'M9.4 4.3 11.7 6.6', stroke: 'currentColor', strokeLinecap: 'round' }),
      )
    }

    /** A cross: close the rewriting card without touching the file. */
    function CloseGlyph() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5', stroke: 'currentColor', strokeLinecap: 'round' }),
      )
    }

    /** Keep a numeric value inside both ends of a range. */
    function clamp(value, min, max) {
      return Math.min(Math.max(value, min), max)
    }

    const zh = {
      'edit.open': "编辑源码",
      'edit.delivered': '已发送到当前对话。',
      'edit.saveBeforeSend': '先保存修改，再把批注发给 AI。',
      'edit.preview': "预览",
      'edit.annotate': "批注选中文字",
      'edit.selectFirst': "请先选中要批注的文字。",
      'edit.save': "保存原文件",
      'edit.saving': "正在保存…",
      'edit.saved': "已保存",
      'edit.dirty': "未保存",
      'edit.discard': "放弃未保存的修改并返回预览？",
      'edit.conflict': "文件已被其他操作修改。你的草稿仍在；请先复制草稿，再重新读取文件。",
      'edit.failed': "保存失败：{reason}",
      'edit.sentFile': "我已直接修改并保存文件：{path}。请以磁盘上的最新内容为准。",
      'edit.visualHint': "点页面里的文字，右栏出现改写卡片；页面只做浅底标记，不遮字。",
      'edit.annotationMode': '批注编辑',
      'project.star': '星标项目',
      'project.starHint': '好像还挺好用？来GitHub加个星吧~',
      'edit.annotationDiscard': '放弃尚未添加的批注或尚未应用的改写？',
      'edit.cardTitle': "改这段文字",
      'edit.cardPending': "这张卡片还没应用，先应用或取消，再改别的段落。",
      'edit.textLabel': "修改这一段文字",
      'edit.textApply': "应用",
      'edit.visualFailed': "这段文字没法安全写回，请用「编辑源码」改。",
      'edit.visualNoRun': "没定位到可改的文字，请点文字中间再试。",
      'edit.visualUnsupported': "这个页面的文字和源码对不上（缺 body 或文案由脚本生成），可视化改字不安全，请用「编辑源码」。",

      'tab.title': '文件编辑批注器',
      'tab.guide': '在右栏预览、编辑和批注 HTML、Markdown 或文本，再把批注发回对话。',
      'frame.title': '页面正文',
      'kind.text': '纯文本按原文显示，方便引用原句。',
      'edit.unavailable': '当前文件只能预览。请在文件所属会话中打开，或检查文件是否可写。',
      'path.label': '页面路径',
      'path.placeholder': '工作区里的文件路径，例如 report.md',
      'path.load': '读取',
      'path.none': '未选择页面',
      'status.empty': '还没有读取页面。',
      'status.emptyDetail': '在对话里点 HTML、Markdown 或文本文件，或在上面输入路径后点「读取」。',
      'head.reload': '重新读取',
      'status.loading': '正在读取页面……',
      'status.failed': '无法读取页面文件。',
      'status.detail': '路径必须在当前会话的工作区内，并且文件仍然存在。',
      'status.retry': '重新读取',
      'status.timeout': '读取超时：文件服务没有响应。',
      'status.workspaceHint': '当前会话的工作区：{path}',
      'status.notUtf8': '这个文件不是 UTF-8 文本，无法按 HTML 预览。',
      'notes.title': '批注',
      'notes.jump': '定位原文',
      'notes.notFound': '这段原文已改动、重复或暂时无法定位。',
      'notes.empty': '在页面里选中一段文字，即可添加批注。',
      'notes.sendIdle': '发送到当前对话',
      'notes.send': '发送到当前对话（{count} 条）',
      'notes.sending': '正在发送……',
      'notes.sendFailed': '发送失败，批注已保留，请重试。',
      'popover.placeholder': '写下这条批注的要求',
      'popover.aria': '批注内容',
      'popover.cancel': '取消',
      'popover.add': '添加',
      'frame.linkBlocked': '预览里不跟随链接跳转；要在浏览器里打开，请用地址栏直接打开这个 HTML。',
      'message.header': '页面批注（共 {count} 条），针对文件：{path}',
      'message.item': '{index}. 原文片段：{quote}',
      'message.comment': '批注：{comment}',
    }

    const en = {
      'edit.open': "Edit source",
      'edit.delivered': 'Sent to this conversation.',
      'edit.saveBeforeSend': 'Save your edits before sending the annotations.',
      'edit.preview': "Preview",
      'edit.annotate': "Annotate selection",
      'edit.selectFirst': "Select a passage first.",
      'edit.save': "Save to file",
      'edit.saving': "Saving…",
      'edit.saved': "Saved",
      'edit.dirty': "Unsaved edits",
      'edit.discard': "Discard these edits and return to preview?",
      'edit.conflict': "The file changed on disk. Copy this draft before reloading the file.",
      'edit.failed': "Save failed: {reason}",
      'edit.sentFile': "I saved edits directly to {path}. Use the current file contents.",
      'edit.visualHint': "Tap text to open a rewriting card in this pane; the page itself only gets a light mark.",
      'edit.annotationMode': 'Annotate and edit',
      'project.star': 'Star the project',
      'project.starHint': 'Finding it useful? Give it a star on GitHub!',
      'edit.annotationDiscard': 'Discard the unapplied rewrite or unfinished annotation?',
      'edit.cardTitle': "Rewrite this passage",
      'edit.cardPending': "Apply or cancel this card before picking another passage.",
      'edit.textLabel': "Edit this passage",
      'edit.textApply': "Apply",
      'edit.visualFailed': "This passage cannot be rewritten safely; use Edit source instead.",
      'edit.visualNoRun': "No editable text landed under that tap; try the middle of a line.",
      'edit.visualUnsupported': "This page's text does not line up with its source, so in-place editing would be unsafe; use Edit source.",

      'tab.title': 'Page annotator',
      'tab.guide': 'Preview, edit and annotate HTML, Markdown or text beside the conversation.',
      'frame.title': 'Page content',
      'kind.text': 'Plain text is shown verbatim so quoted passages stay exact.',
      'edit.unavailable': 'Preview only. Open this file in its own session or check whether it is writable.',
      'path.label': 'Page path',
      'path.placeholder': 'A workspace file path, e.g. report.md',
      'path.load': 'Read',
      'path.none': 'No page selected',
      'status.empty': 'No page is open yet.',
      'status.emptyDetail': 'Click an HTML, Markdown or text file in the conversation, or enter its workspace path above.',
      'head.reload': 'Read again',
      'status.loading': 'Reading the page…',
      'status.failed': 'The page file could not be read.',
      'status.detail': 'The path must be inside this Session\'s workspace and the file must still exist.',
      'status.retry': 'Read again',
      'status.timeout': 'Read timed out: the file service did not answer.',
      'status.workspaceHint': 'This Session\'s workspace: {path}',
      'status.notUtf8': 'This file is not UTF-8 text, so it cannot be previewed as HTML.',
      'notes.title': 'Annotations',
      'notes.jump': 'Find passage',
      'notes.notFound': 'The passage changed, occurs more than once, or could not be located.',
      'notes.empty': 'Select a passage in the page to add an annotation.',
      'notes.sendIdle': 'Send to the conversation',
      'notes.send': 'Send to the conversation ({count})',
      'notes.sending': 'Sending…',
      'notes.sendFailed': 'The message was not sent. Your annotations are kept.',
      'popover.placeholder': 'What should change here?',
      'popover.aria': 'Annotation',
      'popover.cancel': 'Cancel',
      'popover.add': 'Add',
      'frame.linkBlocked': 'Links are not followed inside the preview; open the HTML address directly in a browser instead.',
      'message.header': 'Page annotations ({count}) for the file: {path}',
      'message.item': '{index}. Original passage: {quote}',
      'message.comment': 'Annotation: {comment}',
    }

    const CSS = `
.pa-root { display: flex; flex-direction: column; height: 100%; max-height: 100%; min-height: 0; overflow: hidden; container-type: inline-size; color: var(--dsw-alias-label-primary); }
.pa-head { display: flex; flex: none; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.pa-head-text { display: flex; flex: 1 1 auto; flex-direction: column; gap: 2px; min-width: 0; }
.pa-bar { display: flex; flex: none; gap: 6px; padding: 8px 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
.pa-input { flex: 1 1 auto; min-width: 0; height: 26px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-family: var(--ds-font-family-code); font-size: 11px; outline: none; }
.pa-input:focus { border-color: var(--dsw-alias-brand-primary); }
.pa-load { flex: none; }
.pa-file { overflow: hidden; font-size: 12px; line-height: 18px; white-space: nowrap; text-overflow: ellipsis; }
.pa-path { overflow: hidden; font-family: var(--ds-font-family-code); font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; text-overflow: ellipsis; }
.pa-icon { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.pa-icon:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.pa-notice { flex: none; margin: 0; padding: 6px 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.pa-split { flex: 1 1 0; min-height: 0; display: grid; grid-template-columns: minmax(0, 7fr) minmax(0, 3fr); grid-template-rows: minmax(0, 1fr);  }
.pa-split .pa-dock { min-width: 0; max-height: none; border-inline-start: 1px solid var(--dsw-alias-border-l2); }
.pa-split .pa-preview { min-width: 0; min-height: 0; }
.pa-split .pa-notes { min-height: 0; }
.pa-split .pa-editcard { max-height: 55%; }
.pa-jump { text-align: start; width: 100%; overflow-wrap: anywhere; }
@container (max-width: 620px) {
  .pa-split { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 3fr) minmax(0, 2fr); }
}
.pa-preview { position: relative; flex: 1 1 0; min-height: 180px; overflow: hidden; background: var(--dsw-alias-bg-layer-1); }
.pa-editbar { align-items: center; flex-wrap: wrap; font-size: 12px; }
.pa-star-link { display: inline-flex; align-items: center; gap: 4px; height: 26px; box-sizing: border-box; padding: 0 7px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-brand-primary); white-space: nowrap; text-decoration: none; }
.pa-star-link:hover, .pa-star-link:focus-visible { border-color: currentColor; }
.pa-preview.pa-md-edit { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); }
@media (max-width: 720px) { .pa-preview.pa-md-edit { grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(0,1fr) minmax(0,1fr); } }
.pa-md-edit .pa-frame { background:Canvas; }
.pa-editor { box-sizing: border-box; display: block; width: 100%; height: 100%; resize: none; border: 0; padding: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font: 13px/1.65 var(--ds-font-family-code, monospace); }
.pa-frame { display: block; width: 100%; height: 100%; border: 0; background: #ffffff; }
.pa-status { position: absolute; inset: 0; display: flex; flex-direction: column; gap: 10px; align-items: center; justify-content: center; padding: 16px; text-align: center; background: var(--dsw-alias-bg-base); }
.pa-status-text { font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.pa-status-detail { font-size: 11px; line-height: 17px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.pa-dock { display: flex; flex: 0 0 auto; flex-direction: column; max-height: min(46%, 420px); min-height: 0; overflow: hidden; }
.pa-notes { display: flex; flex: 1 1 auto; flex-direction: column; min-height: 96px; max-height: none; overflow: hidden; border-top: 1px solid var(--dsw-alias-border-l2); }
.pa-notes-head { display: flex; flex: none; align-items: center; justify-content: space-between; padding: 8px 10px 4px; font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.pa-list { display: flex; flex: 1 1 auto; flex-direction: column; gap: 8px; min-height: 0; overflow: auto; padding: 0 10px 8px; }
.pa-empty { margin: 0; font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
.pa-item { padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.pa-quote { display: -webkit-box; overflow: hidden; margin: 0 0 4px; padding-left: 6px; border-left: 2px solid var(--dsw-alias-brand-primary); -webkit-box-orient: vertical; -webkit-line-clamp: 2; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.pa-comment { margin: 0; font-size: 12px; line-height: 19px; overflow-wrap: anywhere; white-space: pre-wrap; }
.pa-error { margin: 0; padding: 0 10px 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.pa-foot { flex: none; padding: 8px 10px 10px; }
.pa-send { width: 100%; height: 30px; border: 0; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); font: inherit; font-size: 12px; cursor: pointer; }
.pa-send:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.pa-send:disabled { opacity: 0.5; cursor: default; }
.pa-pop { position: absolute; z-index: 9; display: flex; flex-direction: column; gap: 6px; box-sizing: border-box; padding: 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18); }
.pa-pop-quote { display: -webkit-box; overflow: hidden; margin: 0; -webkit-box-orient: vertical; -webkit-line-clamp: 2; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.pa-editcard { display: flex; flex: 0 1 auto; flex-direction: column; gap: 6px; min-height: 0; max-height: 100%; overflow: auto; margin: 8px 10px 0; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.pa-editcard-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.pa-editcard-title { display: inline-flex; align-items: center; gap: 6px; }
.pa-editcard-src { margin: 0; overflow: hidden; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.pa-editcard textarea { box-sizing: border-box; width: 100%; min-height: 96px; max-height: 20vh; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; resize: vertical; outline: none; }
.pa-editcard textarea:focus { border-color: var(--dsw-alias-brand-primary); }
.pa-editcard-actions { display: flex; gap: 6px; justify-content: flex-end; }
.pa-pop-input { box-sizing: border-box; width: 100%; min-height: 64px; max-height: 140px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; resize: vertical; outline: none; }
.pa-pop-input:focus { border-color: var(--dsw-alias-brand-primary); }
.pa-pop-actions { display: flex; gap: 6px; justify-content: flex-end; }
.pa-btn { height: 26px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.pa-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.pa-btn-primary { border-color: transparent; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.pa-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.pa-btn:disabled { opacity: 0.5; cursor: default; }
.pa-title-icon { display: inline-flex; align-items: center; margin-right: 6px; color: var(--dsw-alias-label-secondary); }
`

    /**
     * Styles injected inside the preview's own document: exported pages often ship
     * `user-select: none`, which would make every passage impossible to select.
     */
    const PAGE_CSS = `
html, body, body * { -webkit-user-select: text !important; user-select: text !important; }
a[href] { cursor: default; }
::highlight(pa-quote-jump) { background: #dce4ff; color: #172554; }
::highlight(pa-added) { color: #526f5a; text-decoration: underline solid #526f5a; }
::highlight(pa-comment) { text-decoration: underline dotted #835322 3px; background-color: rgba(190, 143, 79, .12); }
body [data-pa-deleted] { color: #9e5d63; text-decoration: line-through; -webkit-user-select: none !important; user-select: none !important; }
@media (prefers-color-scheme: dark) {
  ::highlight(pa-added) { color: #a8c3a8; text-decoration-color: #a8c3a8; }
  ::highlight(pa-comment) { text-decoration-color: #e8bd80; background-color: rgba(232, 189, 128, .14); }
  body [data-pa-deleted] { color: #dca1a6; }
}
span[data-pa-mark] { background: rgba(15, 23, 42, 0.06); box-shadow: inset 0 -1px 0 rgba(15, 23, 42, 0.28); border-radius: 2px; }
`

    /** The file document with a remark line: the tab's chip glyph. */
    function NoteGlyph({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 3.5, y: 2.5, width: 9, height: 11, rx: 2, stroke: 'currentColor' }),
        h('path', { d: 'M5.75 6h4.5M5.75 8.5h4.5M5.75 11h2.5', stroke: 'currentColor', strokeLinecap: 'round' }),
      )
    }

    /** Two arcs with arrowheads: read the page again. */
    function RefreshGlyph() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M12.46 6.1A5 5 0 0 0 3.54 6.1', stroke: 'currentColor', strokeLinecap: 'round' }),
        h('path', { d: 'M12.46 2.7v3.4h-3.4', stroke: 'currentColor', strokeLinecap: 'round' }),
        h('path', { d: 'M3.54 9.9A5 5 0 0 0 12.46 9.9', stroke: 'currentColor', strokeLinecap: 'round' }),
        h('path', { d: 'M3.54 13.3v-3.4h3.4', stroke: 'currentColor', strokeLinecap: 'round' }),
      )
    }

    /**
     * One tab's bucket, created on first write.
     * @param state - the store draft or snapshot.
     * @param tabId - the tab being drawn.
     */
    function bucket(state, tabId) {
      let entry = state.byTab[tabId]
      if (entry === undefined) {
        entry = { status: 'idle', path: storedPath(), html: undefined, failure: undefined, annotations: [], seq: 0, sendState: 'idle' }
        state.byTab[tabId] = entry
      }
      return entry
    }

    /** What a tab looks like before it has read anything. */
    const EMPTY = { status: 'idle', path: storedPath(), html: undefined, failure: undefined, annotations: [], seq: 0, sendState: 'idle' }

    /**
     * Declare this page's per-session state: the read content, its annotations,
     * and the last send attempt. Instances are the Slot registry's, one per
     * session; nothing is persisted, because remarks belong to this page only.
     */
    function createBodyStore() {
      return defineStore({
        init: () => ({ byTab: {} }),
        actions: {
          reading: (draft, tabId, path) => {
            const entry = bucket(draft, tabId)
            if (entry.requestPath !== path && entry.path !== path) { entry.annotations = []; entry.sentAnnotations = []; entry.changedFile = false }
            entry.requestPath = path
            entry.status = 'loading'
            if (typeof path === 'string') entry.path = path
            entry.failure = undefined
            entry.sendState = 'idle'
          },
          read: (draft, tabId, file) => {
            const entry = bucket(draft, tabId)
            entry.status = 'ready'
            if (entry.text !== file.text || entry.revisionPath !== entry.requestPath) {
              entry.revisions = []
              entry.sentAnnotations = []
            }
            entry.revisionPath = entry.requestPath
            Object.assign(entry, file, { editText: file.text, editing: false, saveStatus: undefined })
            entry.failure = undefined
          },
          editMode: (draft, tabId, editing) => { bucket(draft, tabId).editing = editing },
          edited: (draft, tabId, text) => {
            const entry = bucket(draft, tabId)
            if (entry.status === 'ready' && entry.editable && entry.saveStatus !== 'saving') entry.editText = text
          },
          patched: (draft, tabId, text, revision) => {
            const entry = bucket(draft, tabId)
            if (entry.status !== 'ready' || !entry.editable || entry.saveStatus === 'saving') return
            entry.editText = text
            const previous = entry.revisions ?? []
            const original = previous.find(item => item.index === revision.index)?.before ?? revision.before
            entry.revisions = previous.filter(item => item.index !== revision.index)
            if (original !== revision.after) entry.revisions = entry.revisions.concat([{ ...revision, before: original }])
            entry.html = htmlForSource(entry.path, text)
            entry.saveStatus = undefined
          },
          saveStatus: (draft, tabId, value) => { bucket(draft, tabId).saveStatus = value },
          saved: (draft, tabId, text, version) => {
            const entry = bucket(draft, tabId)
            if (entry.editing) entry.revisions = []
            Object.assign(entry, { text, editText: text, version, html: htmlForSource(entry.path, text), saveStatus: 'saved', changedFile: true })
          },
          readFailed: (draft, tabId, failure) => {
            const entry = bucket(draft, tabId)
            entry.status = 'failed'
            entry.html = undefined
            entry.failure = failure
          },
          added: (draft, tabId, quote, comment) => {
            const entry = bucket(draft, tabId)
            entry.seq += 1
            entry.annotations = entry.annotations.concat([{ id: entry.seq, quote, comment }])
            entry.sendState = 'idle'
          },
          sending: (draft, tabId) => { bucket(draft, tabId).sendState = 'sending' },
          sent: (draft, tabId) => {
            const entry = bucket(draft, tabId)
            entry.sendState = 'sent'
            entry.sentAnnotations = (entry.sentAnnotations ?? []).concat(entry.annotations)
            entry.annotations = []
            entry.changedFile = false
          },
          sendFailed: (draft, tabId) => { bucket(draft, tabId).sendState = 'failed' },
          forget: (draft, tabId) => {
            draft.byTab = Object.fromEntries(Object.entries(draft.byTab).filter(([id]) => id !== tabId))
          },
        },
      })
    }

    /**
     * The selection's text and the on-screen box a composer should sit in, in
     * the preview container's coordinates.
     * @param doc - the preview's document.
     * @param frame - the preview's iframe.
     * @param wrap - the positioned preview container.
     */
    function measureSelection(doc, frame, wrap) {
      const selection = doc.getSelection()
      if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return undefined
      const quote = selection.toString().replace(/\s+/g, ' ').trim()
      if (quote === '') return undefined
      if (wrap === null || wrap === undefined) return undefined
      const range = selection.getRangeAt(0)
      const rect = range.getBoundingClientRect()
      // A selection that only covers a click can measure as an empty box.
      const first = typeof range.getClientRects === 'function' ? range.getClientRects()[0] : undefined
      const box = rect.width > 0 || rect.height > 0 ? rect : first
      if (box === undefined || (box.width === 0 && box.height === 0)) return undefined
      const frameRect = frame.getBoundingClientRect()
      const wrapRect = wrap.getBoundingClientRect()
      const width = Math.min(320, Math.max(180, Math.round(wrapRect.width - 16)))
      const left = clamp(frameRect.left - wrapRect.left + box.left, 8, Math.max(8, wrapRect.width - width - 8))
      // The composer's height is estimated: place it under the passage, or above it when it would overflow.
      const ESTIMATED = 150
      const below = frameRect.top - wrapRect.top + box.bottom + 6
      const above = frameRect.top - wrapRect.top + box.top - ESTIMATED - 6
      const top = below + ESTIMATED <= wrapRect.height ? below : Math.max(8, above)
      return { quote, left, top, width }
    }

    /** Named entities a source text run may hold; numeric forms decode too. */
    const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

    /** Decode one source text run for display in an input box. */
    function decodeEntities(raw) {
      return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
        if (body.charCodeAt(0) === 35) {
          const hex = body[1] === 'x' || body[1] === 'X'
          const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
          if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) return String.fromCodePoint(code)
          return match
        }
        return Object.hasOwn(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : match
      })
    }

    /** Encode new text so it stays plain text inside the document. */
    function escapeText(text) {
      return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    }

    /**
     * Enumerate the editable text runs of one HTML source in document order.
     * A run covers exactly the characters between two tags inside `<body>`; all
     * markup around it stays byte-identical, which is what preserves formatting.
     * Raw-text elements (script, style, textarea), comments, and head content are
     * skipped because they are not rendered text.
     * @param source - the file's HTML source.
     */
    function scanTextRuns(source) {
      if (typeof source !== 'string' || source === '') return []
      const lower = source.toLowerCase()
      let start = 0
      const bodyOpen = lower.search(/<body\b/)
      if (bodyOpen >= 0) {
        const gt = source.indexOf('>', bodyOpen)
        start = gt < 0 ? source.length : gt + 1
      }
      const bodyClose = lower.lastIndexOf('</body')
      const end = bodyClose >= start ? bodyClose : source.length
      const runs = []
      let textStart = -1
      const flush = (stop) => {
        if (textStart < 0) return
        if (stop > textStart) {
          const raw = source.slice(textStart, stop)
          runs.push({ start: textStart, end: stop, raw, text: decodeEntities(raw) })
        }
        textStart = -1
      }
      let index = start
      while (index < end) {
        if (source[index] !== '<') {
          if (textStart < 0) textStart = index
          index += 1
          continue
        }
        flush(index)
        if (lower.startsWith('<!--', index)) {
          const close = lower.indexOf('-->', index + 4)
          index = close < 0 ? end : close + 3
          continue
        }
        if (lower.startsWith('<!', index) || lower.startsWith('<?', index)) {
          const close = source.indexOf('>', index)
          index = close < 0 ? end : close + 1
          continue
        }
        const openMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(source.slice(index, index + 40))
        const name = openMatch === null ? '' : openMatch[1].toLowerCase()
        let close = -1
        let cursor = index + 1
        let quote = ''
        while (cursor < end) {
          const char = source[cursor]
          if (quote === '') {
            if (char === '"' || char === "'") quote = char
            else if (char === '>') { close = cursor; break }
          } else if (char === quote) quote = ''
          cursor += 1
        }
        if (close < 0) break
        if ((name === 'script' || name === 'style' || name === 'textarea') && source[index + 1] !== '/') {
          const closeTag = lower.indexOf('</' + name, close + 1)
          index = closeTag < 0 ? end : closeTag
          continue
        }
        index = close + 1
      }
      flush(end)
      return runs
    }

    /**
     * Replace one text run and leave every other byte of the source alone.
     * @param source - the current source.
     * @param runs - the scanner result for that source.
     * @param index - the run to replace.
     * @param text - the new decoded text.
     */
    function replaceRun(source, runs, index, text) {
      if (!Array.isArray(runs) || !Number.isInteger(index) || index < 0 || index >= runs.length) {
        return { ok: false, reason: 'no-run' }
      }
      const run = runs[index]
      if (typeof run.start !== 'number' || run.start < 0 || run.end > source.length) {
        return { ok: false, reason: 'no-run' }
      }
      return { ok: true, source: source.slice(0, run.start) + escapeText(String(text)) + source.slice(run.end) }
    }

    /** Elements whose text is not rendered as selectable body copy. */
    const RAW_TEXT_PARENTS = new Set(['script', 'style', 'textarea', 'template', 'noscript', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext'])

    /** Whether a text node is rendered body copy the scanner also counts. */
    function isRenderedText(node) {
      const parent = node.parentNode
      if (parent === null || parent === undefined) return false
      if (RAW_TEXT_PARENTS.has(String(parent.nodeName).toLowerCase())) return false
      if (parent.hasAttribute?.('data-pa-deleted')) return false
      return node.nodeValue !== null && node.nodeValue !== ''
    }

    const traceMarkers = new WeakMap()
    function traceChange(before, after) {
      const a = Array.from(before), b = Array.from(after)
      let start = 0, suffix = 0
      while (start < a.length && start < b.length && a[start] === b[start]) start++
      while (suffix < a.length - start && suffix < b.length - start && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
      return {
        offset: b.slice(0, start).join('').length,
        removed: a.slice(start, a.length - suffix).join(''),
        inserted: b.slice(start, b.length - suffix).join(''),
      }
    }

    function restoreTraceNodes(doc, target) {
      for (const { wrapper, original } of traceMarkers.get(doc) ?? []) {
        if (target && wrapper.contains(target)) target = original
        wrapper.replaceWith(original)
      }
      traceMarkers.delete(doc)
      return target
    }

    function showTraces(doc, runs, revisions, notes) {
      restoreTraceNodes(doc)
      const markers = []
      traceMarkers.set(doc, markers)
      const registry = doc.defaultView?.CSS?.highlights
      const Highlight = doc.defaultView?.Highlight
      const added = [], comments = []
      if (!doc.body) return
      const nodes = []
      const walker = doc.createTreeWalker(doc.body, 4)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) if (isRenderedText(node)) nodes.push(node)
      if (nodes.length === runs.length && nodes.every((node, i) => node.data === runs[i].text.replace(/\r\n?/g, '\n'))) {
        for (const { index, before, after } of revisions) {
          const node = nodes[index]
          if (!node || node.data !== after.replace(/\r\n?/g, '\n')) continue
          const { offset, removed, inserted } = traceChange(before.replace(/\r\n?/g, '\n'), node.data)
          if (!removed && !inserted) continue
          const wrapper = doc.createElement('span')
          const prefix = doc.createTextNode(node.data.slice(0, offset))
          const addition = doc.createTextNode(inserted)
          const suffix = doc.createTextNode(node.data.slice(offset + inserted.length))
          wrapper.append(prefix)
          if (removed) {
            const old = doc.createElement('del')
            old.setAttribute('data-pa-deleted', '')
            old.setAttribute('contenteditable', 'false')
            old.textContent = removed
            wrapper.append(old)
          }
          wrapper.append(addition, suffix)
          node.replaceWith(wrapper)
          markers.push({ wrapper, original: node })
          if (inserted) {
            const range = doc.createRange()
            range.selectNodeContents(addition)
            added.push(range)
          }
        }
      }
      if (!registry || !Highlight) return
      let text = ''
      const offsets = []
      const quoteWalker = doc.createTreeWalker(doc.body, 4)
      for (let node = quoteWalker.nextNode(); node; node = quoteWalker.nextNode()) {
        if (!isRenderedText(node)) continue
        if (node.parentElement?.closest('[hidden]')) continue
        for (let i = 0; i < node.length; i++) {
          const space = /\s/.test(node.data[i])
          if (space && (!text || text.endsWith(' '))) continue
          text += space ? ' ' : node.data[i]
          offsets.push([node, i])
        }
      }
      for (const note of notes) {
        const quote = note.quote.trim().replace(/\s+/g, ' ')
        const start = text.indexOf(quote)
        if (!quote || start < 0 || text.indexOf(quote, start + 1) >= 0) continue
        const [a, ai] = offsets[start], [b, bi] = offsets[start + quote.length - 1]
        const range = doc.createRange()
        range.setStart(a, ai)
        range.setEnd(b, bi + 1)
        comments.push({ range, id: note.id })
      }
      registry.set('pa-added', new Highlight(...added))
      registry.set('pa-comment', new Highlight(...comments.map(item => item.range)))
      return comments
    }

    /** Match the whole text stream and refuse duplicate target text, even when order agrees. */
    function verifiedRunIndex(doc, node, runs) {
      if (!doc.body || typeof doc.createTreeWalker !== 'function') return -1
      const walker = doc.createTreeWalker(doc.body, 4)
      const normalize = text => text.replace(/\r\n?/g, '\n')
      const traces = traceMarkers.get(doc) ?? []
      if (!isRenderedText(node)) return -1
      const targetTrace = traces.find(({ wrapper }) => wrapper.contains(node))
      const target = normalize(targetTrace?.original.data ?? node.nodeValue ?? '')
      if (!target.trim()) return -1
      let index = 0
      let found = -1
      let matches = 0
      const wrappers = new Map(traces.map(({ wrapper, original }) => [wrapper, original]))
      const seen = new Set()
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (!isRenderedText(current)) continue
        const wrapper = wrappers.has(current.parentNode) ? current.parentNode : undefined
        if (wrapper && seen.has(wrapper)) continue
        if (wrapper) seen.add(wrapper)
        const value = wrapper ? wrappers.get(wrapper).data : current.nodeValue
        const selected = wrapper ? wrapper.contains(node) : current === node
        const run = runs[index]
        if (!run || normalize(run.text) !== value) return -1
        if (value === target) matches += 1
        if (selected) found = index
        index += 1
      }
      return index === runs.length && matches === 1 ? found : -1
    }

    /** Drop any marked run and put its plain text back. */
    function clearMark(doc) {
      if (doc === null || doc === undefined) return
      const marks = doc.querySelectorAll('span[data-pa-mark]')
      for (const mark of marks) {
        const text = doc.createTextNode(mark.textContent ?? '')
        mark.parentNode.replaceChild(text, mark)
      }
    }

    /** Mark one run with a light wash: a page-side hint without covering text. */
    function markRun(doc, node) {
      clearMark(doc)
      const span = doc.createElement('span')
      span.setAttribute('data-pa-mark', '')
      span.textContent = node.nodeValue ?? ''
      node.parentNode.replaceChild(span, node)
    }

    /** The caret a tap landed on inside the preview document. */
    function caretAt(doc, event) {
      try {
        if (typeof doc.caretRangeFromPoint === 'function') {
          const range = doc.caretRangeFromPoint(event.clientX, event.clientY)
          if (range !== null && range.startContainer.nodeType === 3) {
            return { node: range.startContainer }
          }
        }
        if (typeof doc.caretPositionFromPoint === 'function') {
          const position = doc.caretPositionFromPoint(event.clientX, event.clientY)
          if (position !== null && position.offsetNode.nodeType === 3) {
            return { node: position.offsetNode }
          }
        }
      } catch (_noCaret) {}
      const target = event.target
      if (target === null || target === undefined) return undefined
      if (target.nodeType === 3) return { node: target }
      if (target.nodeType === 1 && typeof doc.createTreeWalker === 'function') {
        const walker = doc.createTreeWalker(target, 4)
        const first = walker.nextNode()
        if (first !== null) return { node: first }
      }
      return undefined
    }

    /** The preview document for one source: text files are escaped, HTML shown as-is. */
    function htmlForSource(path, text) {
      return MARKDOWN_PATH.test(path) ? markdownDocument(text) : TEXT_PATH.test(path) ? textDocument(text) : text
    }

    /**
     * Compose the one message the group is sent as: the file it names, then each
     * annotation's original passage followed by the remark.
     * @param annotations - the accumulated annotations.
     * @param t - this plugin's translate.
     */
    function composeMessage(annotations, t, path) {
      const lines = [t('message.header', { count: annotations.length, path })]
      for (let index = 0; index < annotations.length; index += 1) {
        const item = annotations[index]
        lines.push('')
        lines.push(t('message.item', { index: index + 1, quote: item.quote }))
        lines.push(t('message.comment', { comment: item.comment }))
      }
      return lines.join('\n')
    }

    /** Add this plugin's stylesheet for the plugin's lifetime. */
    function injectStyles() {
      if (typeof document === 'undefined') return undefined
      const style = document.createElement('style')
      style.setAttribute('data-dsh-page-annotator', '')
      style.textContent = CSS
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    /** The tab body: the page, its annotations, and the composer the reader fills in. */
    function AnnotatorBody(props) {
      const { t, useTabInfo, useStore, actions, readSource, saveSource, sendToConversation } = props
      const { tab } = useTabInfo()
      const state = useStore(snapshot => snapshot.byTab[tab.id])
      const view = state ?? EMPTY
      const wrapRef = React.useRef(null)
      const frameRef = React.useRef(null)
      const detachRef = React.useRef(undefined)
      const attachedDocRef = React.useRef(undefined)
      const noticeTimerRef = React.useRef(0)
      /** The file this tab was opened for, when it came from a chat file click. */
      const source = React.useMemo(() => parseFileAddress(tab.contentId), [tab.contentId])
      const sourceKeyRef = React.useRef(undefined)
      const [composer, setComposer] = React.useState(undefined)
      const [draft, setDraft] = React.useState('')
      const editorRef = React.useRef(null)
      const saveLock = React.useRef(false)
      const readTicket = React.useRef(0)
      const editing = view.editing === true
      const [annotationMode, setAnnotationMode] = React.useState(false)
      const interactivePreview = isHtmlPath(view.path ?? '') && !annotationMode
      const dirty = view.editText !== undefined && view.editText !== view.text
      const saving = view.saveStatus === 'saving'
      const markdown = MARKDOWN_PATH.test(view.path ?? '')
      const visual = view.editable === true && (isHtmlPath(view.path ?? '') || markdown) && !interactivePreview && view.status === 'ready'
      const draftSource = view.editText !== undefined ? view.editText : (view.text ?? '')
      const markdownEditing = editing && MARKDOWN_PATH.test(view.path ?? '')
      const markdownPreview = React.useMemo(() => markdownEditing ? markdownDocument(draftSource) : undefined, [markdownEditing, draftSource])
      const runs = React.useMemo(() => markdown ? markdownParts(draftSource).runs : scanTextRuns(draftSource), [draftSource, markdown])
      const runsRef = React.useRef(runs)
      runsRef.current = runs
      const editingRef = React.useRef(editing)
      editingRef.current = editing
      const visualRef = React.useRef(visual)
      visualRef.current = visual
      const tracesRef = React.useRef(null)
      tracesRef.current = { runs, revisions: view.revisions ?? [], notes: [...(view.sentAnnotations ?? []), ...view.annotations] }
      const scrollRef = React.useRef(0)
      const [card, setTextEdit] = React.useState(undefined)
      const contentId = tab.contentId
      const textEdit = visual && card?.ticket === readTicket.current && card.path === view.path
        && card.source === draftSource && card.version === view.version && card.contentId === contentId ? card : undefined
      const visualContext = React.useRef(undefined)
      visualContext.current = { textEdit, path: view.path, source: draftSource, version: view.version, contentId, markdown }
      const [notice, setNotice] = React.useState(undefined)
      const [pathDraft, setPathDraft] = React.useState(source === undefined ? (view.path ?? '') : source.path)

      const request = React.useCallback((nextPath, explicitSessionId) => {
        const path = (typeof nextPath === 'string' ? nextPath : (view.path || pathDraft)).trim()
        if (saveLock.current || tab.signal.aborted) return
        const ticket = ++readTicket.current
        setTextEdit(undefined)
        scrollRef.current = 0
        if (detachRef.current !== undefined) detachRef.current()
        if (path === '') {
          actions.readFailed(tab.id, 'empty-path')
          return
        }
        rememberPath(path)
        setPathDraft(path)
        setComposer(undefined)
        setDraft('')
        let live = true
        actions.reading(tab.id, path)
        // A silent read would leave the page "loading" forever; report it instead.
        const timer = window.setTimeout(() => {
          if (!live || ticket !== readTicket.current || tab.signal.aborted) return
          live = false
          actions.readFailed(tab.id, 'timeout')
        }, 12000)
        const settle = (failure) => {
          window.clearTimeout(timer)
          if (!live || ticket !== readTicket.current || tab.signal.aborted) return
          live = false
          if (failure === undefined) return
          actions.readFailed(tab.id, failure)
        }
        void readSource(tab.signal, path, explicitSessionId).then((result) => {
          if (result.ok) {
            window.clearTimeout(timer)
            if (!live || ticket !== readTicket.current || tab.signal.aborted) return
            live = false
            actions.read(tab.id, result)
            return
          }
          settle(result.failure ?? 'unknown')
        }, (error) => {
          // A read cancelled by the tab's own end has no page left to report to.
          if (error && error.name === 'AbortError') { window.clearTimeout(timer); return }
          settle(String((error && error.message) || error))
        })
        return () => { live = false; window.clearTimeout(timer) }
      }, [actions, readSource, tab.id, tab.signal, view.path, pathDraft])

      const refreshBlocked = dirty || saving || view.sendState === 'sending' || view.status === 'loading' || !view.path
      const refreshFile = React.useCallback(() => {
        if (refreshBlocked || saveLock.current) return
        if (((composer && draft.trim()) || (textEdit && textEdit.text !== textEdit.original))
          && !window.confirm(t('edit.annotationDiscard'))) return
        request(view.path, source?.sessionId)
      }, [refreshBlocked, composer, draft, textEdit, t, request, view.path, source?.sessionId])
      React.useEffect(() => tab.actions?.bindCommands?.({ refresh: refreshFile }), [tab.actions, refreshFile])

      const flashNotice = React.useCallback((text) => {
        setNotice(text)
        if (noticeTimerRef.current !== 0) window.clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = window.setTimeout(() => {
          noticeTimerRef.current = 0
          setNotice(undefined)
        }, 4000)
      }, [])

      // When the tab exists for one file (a chat file click opened it), read that
      // file once. A guide-opened tab has no source and reads nothing until asked.
      React.useEffect(() => {
        if (source === undefined || saveLock.current) return undefined
        const key = source.sessionId + ':' + source.path
        if (sourceKeyRef.current === key) return undefined
        sourceKeyRef.current = key
        if (state !== undefined && state.html !== undefined && state.path === source.path) return undefined
        // Fire and forget: a store update from this read must not cancel it, and
        // the source key stops the effect from asking twice.
        request(source.path, source.sessionId)
        return undefined
      }, [source, state, request, saving])

      React.useEffect(() => () => {
        if (noticeTimerRef.current !== 0) window.clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = 0
      }, [])

      // End this tab's bucket when its record disappears.
      React.useEffect(() => {
        const forget = () => { actions.forget(tab.id) }
        if (tab.signal.aborted) {
          forget()
          return undefined
        }
        tab.signal.addEventListener('abort', forget)
        return () => { tab.signal.removeEventListener('abort', forget) }
      }, [actions, tab.id, tab.signal])

      // Watch the preview document for selections; the page inside is script-free,
      // so this frame's document is the only listener source. Selection changes are
      // debounced, and a pointer release always re-evaluates so a click on empty
      // space closes the composer instead of leaving it behind.
      const attach = React.useCallback((frame, force) => {
        if (frame === null || frame === undefined) return
        let doc
        try { doc = frame.contentDocument } catch (_refused) { doc = null }
        if (doc === null) return
        if (detachRef.current !== undefined) {
          if (!force && attachedDocRef.current === doc) return
          detachRef.current()
        }
        if (doc.querySelector('style[data-page-annotator]') === null) {
          try {
            const style = doc.createElement('style')
            style.setAttribute('data-page-annotator', '')
            style.textContent = PAGE_CSS
            ;(doc.head ?? doc.documentElement).appendChild(style)
          } catch (_noHead) { /* the document may still be parsing */ }
        }
        const pop = () => {
          const measured = measureSelection(doc, frame, wrapRef.current)
          if (measured === undefined) return false
          setComposer(measured)
          return true
        }
        const close = () => {
          setComposer(undefined)
          setDraft('')
        }
        const evaluate = () => {
          if (!pop()) close()
        }
        let settle = 0
        const onPointerUp = () => {
          if (settle !== 0) { window.clearTimeout(settle); settle = 0 }
          evaluate()
        }
        const onKeyUp = () => { evaluate() }
        const onSelectionChange = () => {
          if (settle !== 0) window.clearTimeout(settle)
          settle = window.setTimeout(() => {
            settle = 0
            const selection = doc.getSelection()
            if (selection !== null && selection.rangeCount > 0 && !selection.isCollapsed) pop()
          }, 160)
        }
        // A script-free page can still navigate its own frame when a link is
        // clicked; keeping the document in place keeps selectability alive.
         let commentRanges = []
         const onClick = (event) => {
           if (doc.getSelection()?.isCollapsed) {
             const item = commentRanges.find(({ range }) => Array.from(range.getClientRects()).some(r =>
               r.left <= event.clientX && r.right >= event.clientX && r.top <= event.clientY && r.bottom + 5 >= event.clientY))
             if (item) {
               const card = wrapRef.current?.closest('.pa-root')?.querySelector(`[data-pa-note="${item.id}"]`)
               if (card) {
                 event.preventDefault()
                 event.stopImmediatePropagation()
                 card.focus({ preventScroll: true })
                 card.scrollIntoView({ block: 'nearest' })
                 return
               }
             }
           }
          const target = event.target
          const anchor = target !== null && target !== undefined && typeof target.closest === 'function'
            ? target.closest('a[href]') : null
          if (anchor === null || anchor === undefined) return
          event.preventDefault()
          event.stopPropagation()
          flashNotice(t('frame.linkBlocked'))
        }
        // In preview mode a tap on rendered text opens a small editor for exactly
        // that text run: the markup around it is never rewritten.
        const attachedTicket = readTicket.current
        const onEditClick = (event) => {
          if (editingRef.current || !visualRef.current || saveLock.current || attachedTicket !== readTicket.current) return
          const selection = doc.getSelection()
          if (selection !== null && selection.rangeCount > 0 && !selection.isCollapsed) return
          const current = visualContext.current
          if (current.textEdit !== undefined && current.textEdit.text !== current.textEdit.original) {
            flashNotice(t('edit.cardPending'))
            return
          }
          const caret = caretAt(doc, event)
          if (caret === undefined) return
          // An already marked passage has the same identity while its card is open.
          if (caret.node.parentElement?.matches('span[data-pa-mark]')) return
          const block = current.markdown ? caret.node.parentElement?.closest('[data-pa-md-run]') : undefined
          const index = current.markdown ? (block ? Number(block.getAttribute('data-pa-md-run')) : -1) : verifiedRunIndex(doc, caret.node, runsRef.current)
           if (index < 0 || (current.markdown && block?.textContent !== runsRef.current[index]?.text) || !runsRef.current[index]) {
            flashNotice(t('edit.visualUnsupported'))
            return
          }
          const run = runsRef.current[index]
          setComposer(undefined)
          setDraft('')
           if (!(traceMarkers.get(doc) ?? []).some(({ wrapper }) => wrapper.contains(caret.node))) markRun(doc, caret.node)
          const { textEdit: _previous, ...file } = current
          setTextEdit({ ...file, ticket: readTicket.current, index, text: run.text, original: run.text })
        }
        doc.addEventListener('pointerup', onPointerUp)
        doc.addEventListener('mouseup', onPointerUp)
        doc.addEventListener('keyup', onKeyUp)
        doc.addEventListener('selectionchange', onSelectionChange)
        doc.addEventListener('click', onClick, true)
        doc.addEventListener('click', onEditClick, true)
         attachedDocRef.current = doc
         if (frame === frameRef.current) {
           const { runs, revisions, notes } = tracesRef.current
           commentRanges = showTraces(doc, runs, revisions, notes) ?? []
         }
         // Polling can attach to the outgoing document before srcDoc navigates.
         const restore = scrollRef.current
         if (restorePreviewScroll(doc, restore, force)) scrollRef.current = 0
         detachRef.current = () => {
          if (settle !== 0) window.clearTimeout(settle)
          settle = 0
          doc.removeEventListener('pointerup', onPointerUp)
          doc.removeEventListener('mouseup', onPointerUp)
          doc.removeEventListener('keyup', onKeyUp)
          doc.removeEventListener('selectionchange', onSelectionChange)
          doc.removeEventListener('click', onClick, true)
          doc.removeEventListener('click', onEditClick, true)
          clearMark(doc)
          attachedDocRef.current = undefined
          detachRef.current = undefined
        }
      }, [flashNotice, t])

      // Re-attach whenever a new document has been drawn, and poll briefly in case
      // the frame's load callback lands on a document created later.
      React.useEffect(() => {
        if (view.status !== 'ready' || interactivePreview || editing) return undefined
        let timer = 0
        let tries = 0
        const tick = () => {
          const frame = frameRef.current
          if (frame !== null && frame !== undefined) attach(frame, false)
          tries += 1
          if (tries < 20) timer = window.setTimeout(tick, 250)
        }
        tick()
        return () => {
          if (timer !== 0) window.clearTimeout(timer)
          if (detachRef.current !== undefined) detachRef.current()
        }
      }, [view.status, view.html, view.annotations, view.sentAnnotations, view.revisions, editing, interactivePreview, attach])

      const closeComposer = () => {
        setDraft('')
        setComposer(undefined)
      }

      const addAnnotation = () => {
        if (composer === undefined || view.sendState === 'sending') return
        const comment = draft.trim()
        if (comment === '') return
        actions.added(tab.id, composer.quote, comment)
        setDraft('')
        setComposer(undefined)
        const frame = frameRef.current
        const doc = frame === null ? null : frame.contentDocument
        if (doc !== null) {
          const selection = doc.getSelection()
          if (selection !== null) selection.removeAllRanges()
        }
      }

      const save = async () => {
        if (!dirty || !view.editable || view.sendState === 'sending' || saveLock.current || tab.signal.aborted) return
        saveLock.current = true
        actions.saveStatus(tab.id, 'saving')
        try {
          const result = await saveSource(view.path, view.version, view.editText, tab.signal)
          if (tab.signal.aborted) return
          if (result.ok) actions.saved(tab.id, view.editText, result.value.version)
          else actions.saveStatus(tab.id, result.error.code === 'FS_STALE_VERSION' ? 'conflict' : result.error.message)
        } catch (error) {
          if (!tab.signal.aborted) actions.saveStatus(tab.id, String(error.message ?? error))
        } finally { saveLock.current = false }
      }

      const discardTextEdit = () => {
        const frame = frameRef.current
        const doc = frame === null || frame === undefined ? null : frame.contentDocument
        clearMark(doc)
        setTextEdit(undefined)
      }

      const applyTextEdit = () => {
        if (textEdit === undefined || !visualRef.current || saveLock.current
          || textEdit.ticket !== readTicket.current || visualContext.current.textEdit !== textEdit) return
         const result = markdown ? replaceMarkdownRun(draftSource, runs, textEdit.index, textEdit.text) : replaceRun(draftSource, runs, textEdit.index, textEdit.text)
        if (!result.ok) {
          setTextEdit(undefined)
          flashNotice(t('edit.visualFailed'))
          return
        }
        const frame = frameRef.current
        const doc = frame === null || frame === undefined ? null : frame.contentDocument
         const scroller = doc?.scrollingElement ?? doc?.documentElement
         scrollRef.current = scroller && result.source !== draftSource
           ? { doc, top: scroller.scrollTop, left: scroller.scrollLeft } : 0
        actions.patched(tab.id, result.source, { index: textEdit.index, before: textEdit.original, after: textEdit.text })
        setTextEdit(undefined)
      }

      const toggleEdit = () => {
        if (saving || sending || saveLock.current) return
        if (!editing && dirty) return
        if (editing && dirty && !window.confirm(t('edit.discard'))) return
        closeComposer()
        discardTextEdit()
        if (editing) {
          actions.edited(tab.id, view.text)
          actions.saveStatus(tab.id, undefined)
        }
        actions.editMode(tab.id, !editing)
      }

      const toggleAnnotationMode = () => {
        if (editing || saving || sending || saveLock.current) return
        if (annotationMode && ((composer && draft.trim()) || (textEdit && textEdit.text !== textEdit.original))
          && !window.confirm(t('edit.annotationDiscard'))) return
        closeComposer()
        discardTextEdit()
        scrollRef.current = 0
        if (detachRef.current !== undefined) detachRef.current()
        setAnnotationMode(!annotationMode)
      }

      const selectEditorQuote = () => {
        const editor = editorRef.current
        if (!editor) return
        const quote = editor.value.slice(editor.selectionStart, editor.selectionEnd).trim()
        if (quote) setComposer({ quote, left: 8, top: 8, width: 'min(320px, calc(100% - 16px))' })
        else flashNotice(t('edit.selectFirst'))
      }

      const send = () => {
        if (dirty || saving || (view.annotations.length === 0 && !view.changedFile) || view.sendState === 'sending') return
        actions.sending(tab.id)
        const text = [view.changedFile ? t('edit.sentFile', { path: view.path }) : '', view.annotations.length ? composeMessage(view.annotations, t, view.path) : ''].filter(Boolean).join('\n\n')
        void Promise.resolve().then(() => sendToConversation(text)).then(() => {
          actions.sent(tab.id)
        }, (error) => {
          console.warn('page-annotator: could not send the annotations', error)
          actions.sendFailed(tab.id)
        })
      }

      const count = view.annotations.length
      const sending = view.sendState === 'sending'
      const sendLabel = sending
        ? t('notes.sending')
        : count === 0 ? t('notes.sendIdle') : t('notes.send', { count })

      const jumpToQuote = quote => {
        const doc = frameRef.current?.contentDocument
        const body = doc?.body
        if (!body || !quote) return flashNotice(t('notes.notFound'))
        const walker = doc.createTreeWalker(body, 4)
        let text = ''
        const offsets = []
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.parentElement?.closest('script,style,textarea,template,noscript,[hidden]')) continue
          for (let i = 0; i < node.length; i++) {
            const ch = node.data[i]
            if (/\s/.test(ch) && (!text || text.endsWith(' '))) continue
            text += /\s/.test(ch) ? ' ' : ch
            offsets.push({node, i})
          }
        }
        const start = text.indexOf(quote)
        if (start < 0 || text.indexOf(quote, start + 1) >= 0) return flashNotice(t('notes.notFound'))
        const a = offsets[start], b = offsets[start + quote.length - 1]
        const range = doc.createRange()
        range.setStart(a.node, a.i)
        range.setEnd(b.node, b.i + 1)
        a.node.parentElement?.scrollIntoView({block: 'center'})
        const highlights = doc.defaultView?.CSS?.highlights
        const Highlight = doc.defaultView?.Highlight
        if (highlights && Highlight) highlights.set('pa-quote-jump', new Highlight(range))
      }

      return h('div', { className: 'pa-root' },
        h('div', { className: 'pa-head' },
          h('div', { className: 'pa-head-text' },
            h('span', { className: 'pa-file', title: view.path }, view.path === '' ? t('path.none') : fileName(view.path)),
            h('span', { className: 'pa-path', title: view.path }, view.path === '' ? t('path.none') : view.path),
          ),
          h('button', {
            type: 'button', className: 'pa-icon', title: t('head.reload'),
            'aria-label': t('head.reload'), disabled: refreshBlocked, onClick: refreshFile,
          }, h(RefreshGlyph, null)),
        ),
        TEXT_PATH.test(view.path ?? '') && !MARKDOWN_PATH.test(view.path ?? '') && h('p', { className: 'pa-notice' }, t('kind.text')),
        notice !== undefined && h('p', { className: 'pa-notice', role: 'status' }, notice),
        (source === undefined || view.status !== 'ready') && h('div', { className: 'pa-bar' },
          h('input', {
            className: 'pa-input',
            value: pathDraft,
            placeholder: t('path.placeholder'),
            'aria-label': t('path.label'),
            spellCheck: false,
            onChange: event => { setPathDraft(event.target.value) },
            onKeyDown: event => { if (event.key === 'Enter' && !dirty && !saving && !sending && view.status !== 'loading') { event.preventDefault(); request(pathDraft) } },
          }),
          h('button', {
            type: 'button', className: 'pa-btn pa-load', disabled: view.status === 'loading' || dirty || saving || sending,
            onClick: () => { request(pathDraft) },
          }, t('path.load')),
        ),
        view.status === 'ready' && !view.editable && h('p', { className: 'pa-notice' }, t('edit.unavailable')),
        view.status === 'ready' && (view.editable || isHtmlPath(view.path ?? '')) && h('div', { className: 'pa-bar pa-editbar' },
          isHtmlPath(view.path ?? '') && h('label', null,
            h('input', { type: 'checkbox', role: 'switch', checked: annotationMode, disabled: editing || saving || sending, onChange: toggleAnnotationMode }),
             ' ', t('edit.annotationMode')),
           h('a', {
             className: 'pa-star-link', href: 'https://github.com/findsomeeggs/dsh-file-edit-annotate',
             target: '_blank', rel: 'noopener noreferrer', title: t('project.starHint'),
           }, h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round', 'aria-hidden': 'true' },
             h('path', { d: 'm12 3 2.75 5.57 6.15.89-4.45 4.34 1.05 6.13L12 17.04l-5.5 2.89 1.05-6.13L3.1 9.46l6.15-.89L12 3z' })), t('project.star')),
           view.editable && h('button', { type: 'button', className: 'pa-btn', disabled: saving || sending || (!editing && dirty), onClick: toggleEdit },
            t(editing ? 'edit.preview' : 'edit.open')),
          editing && h('button', { type: 'button', className: 'pa-btn', disabled: saving || sending, onClick: selectEditorQuote }, t('edit.annotate')),
          dirty && h('button', { type: 'button', className: 'pa-btn pa-btn-primary', disabled: saving || sending, onClick: save },
            t(saving ? 'edit.saving' : 'edit.save')),
          h('span', { role: 'status' },
            saving ? t('edit.saving') : dirty ? t('edit.dirty') : view.saveStatus === 'saved' ? t('edit.saved') : ''),
        ),
        !editing && visual && h('p', { className: 'pa-notice' }, t('edit.visualHint')),
        view.saveStatus && !['saving', 'saved'].includes(view.saveStatus) && h('p', { className: 'pa-error', role: 'alert' },
          view.saveStatus === 'conflict' ? t('edit.conflict') : t('edit.failed', { reason: view.saveStatus })),
        h('div', { className: 'pa-split' },
        h('div', { className: markdownEditing ? 'pa-preview pa-md-edit' : 'pa-preview', ref: wrapRef },
          editing && h('textarea', {
            ref: editorRef, className: 'pa-editor', value: view.editText, readOnly: saving, spellCheck: false,
            'aria-label': t('edit.open'), onChange: event => {
              if (saveLock.current) return
              const value = event.target.value
              actions.edited(tab.id, view.text.includes('\r\n') && !view.text.replaceAll('\r\n', '').includes('\n') ? value.replaceAll('\n', '\r\n') : value)
            },
            onKeyDown: event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save() } },
          }),
           markdownEditing && h('iframe', { className: 'pa-frame', title: t('frame.title'), srcDoc: markdownPreview, sandbox: '', referrerPolicy: 'no-referrer' }),
           !editing && view.status === 'ready' && view.html !== undefined && h('iframe', {
            key: interactivePreview ? 'interactive' : 'annotation',
            ref: interactivePreview ? undefined : frameRef,
            className: 'pa-frame',
            title: t('frame.title'),
            srcDoc: view.html,
            sandbox: interactivePreview ? 'allow-scripts' : 'allow-same-origin',
            referrerPolicy: 'no-referrer',
            onLoad: interactivePreview ? undefined : event => { attach(event.currentTarget, true) },
          }),
          view.status !== 'ready' && h('div', { className: 'pa-status' },
            h('span', { className: 'pa-status-text', role: view.status === 'failed' && view.failure !== 'empty-path' ? 'alert' : 'status' },
              view.status === 'loading' ? t('status.loading')
                : (view.status === 'idle' || view.failure === 'empty-path') ? t('status.empty')
                : t('status.failed')),
            (view.status === 'idle' || view.failure === 'empty-path') && h('span', { className: 'pa-status-detail' }, t('status.emptyDetail')),
            view.status === 'failed' && view.failure !== 'empty-path' && h('span', { className: 'pa-status-detail' }, t('status.detail')),
            view.status === 'failed' && view.failure === 'not-utf8' && h('span', { className: 'pa-status-detail' }, t('status.notUtf8')),
            view.status === 'failed' && view.failure === 'timeout' && h('span', { className: 'pa-status-detail' }, t('status.timeout')),
            view.status === 'failed' && view.failure !== 'empty-path' && view.failure !== 'not-utf8' && h('span', {
              className: 'pa-status-detail', 'aria-label': 'failure',
            }, String(view.failure)),
            view.status === 'failed' && view.failure !== 'empty-path' && h('button', {
              type: 'button', className: 'pa-btn', onClick: () => { request(view.path, source?.sessionId) },
            }, t('status.retry')),
          ),
          composer !== undefined && h('div', {
            className: 'pa-pop',
            style: { left: composer.left, top: composer.top, width: composer.width },
          },
            h('p', { className: 'pa-pop-quote' }, composer.quote),
            h('textarea', {
              className: 'pa-pop-input',
              value: draft,
              rows: 3,
              autoFocus: true,
              placeholder: t('popover.placeholder'),
              'aria-label': t('popover.aria'),
              onChange: event => { setDraft(event.target.value) },
              onKeyDown: (event) => {
                if (event.key === 'Escape') closeComposer()
              },
            }),
            h('div', { className: 'pa-pop-actions' },
              h('button', { type: 'button', className: 'pa-btn', onClick: closeComposer }, t('popover.cancel')),
              h('button', {
                type: 'button', className: 'pa-btn pa-btn-primary',
                disabled: draft.trim() === '' || sending, onClick: addAnnotation,
              }, t('popover.add')),
            ),
          ),
        ),
        h('div', { className: 'pa-dock', 'data-pa-dock': true },
          textEdit !== undefined && h('section', { className: 'pa-editcard', 'data-pa-editcard': true },
          h('div', { className: 'pa-editcard-head' },
            h('span', { className: 'pa-editcard-title' }, h(PencilGlyph, null), t('edit.cardTitle')),
            h('button', {
              type: 'button', className: 'pa-icon', title: t('popover.cancel'), 'aria-label': t('popover.cancel'),
              onClick: discardTextEdit,
            }, h(CloseGlyph, null)),
          ),
          h('p', { className: 'pa-editcard-src', title: textEdit.original }, textEdit.original),
          h('textarea', {
            value: textEdit.text,
            readOnly: saving,
            rows: 3,
            autoFocus: true,
            spellCheck: false,
            'aria-label': t('edit.textLabel'),
            onChange: event => {
              if (saveLock.current || textEdit.ticket !== readTicket.current || visualContext.current.textEdit !== textEdit) return
              const value = event.target.value
              setTextEdit(current => current === undefined ? current : { ...current, text: value })
            },
            onKeyDown: (event) => {
              if (event.key === 'Escape') discardTextEdit()
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); applyTextEdit() }
            },
          }),
          h('div', { className: 'pa-editcard-actions' },
            h('button', { type: 'button', className: 'pa-btn', onClick: discardTextEdit }, t('popover.cancel')),
            h('button', {
              type: 'button', className: 'pa-btn pa-btn-primary',
              disabled: saving || textEdit.text.trim() === '' || textEdit.text === textEdit.original,
              onClick: applyTextEdit,
            }, t('edit.textApply')),
          ),
          ),
          h('section', { className: 'pa-notes' },
            view.sendState === 'sent' && h('p', { className: 'pa-notice', role: 'status' }, t('edit.delivered')),
          dirty && count > 0 && h('p', { className: 'pa-notice' }, t('edit.saveBeforeSend')),
          h('div', { className: 'pa-notes-head' },
            h('span', null, t('notes.title')),
             h('span', null, String(count + (view.sentAnnotations?.length ?? 0))),
          ),
          h('div', { className: 'pa-list' },
             count === 0 && !(view.sentAnnotations?.length)
              ? h('p', { className: 'pa-empty' }, t('notes.empty'))
                 : [...(view.sentAnnotations ?? []), ...view.annotations].map(item => h('article', { key: item.id, className: 'pa-item', 'data-pa-note': item.id, tabIndex: -1 },
                h('p', { className: 'pa-quote' }, item.quote),
                h('p', { className: 'pa-comment' }, item.comment),
              )),
          ),
          view.sendState === 'failed' && h('p', { className: 'pa-error', role: 'alert' }, t('notes.sendFailed')),
          h('div', { className: 'pa-foot' },
            h('button', {
              type: 'button', className: 'pa-send',
              disabled: (count === 0 && !view.changedFile) || sending || dirty || saving, onClick: send,
            }, sendLabel),
          ),
        ),
        ),
        ),
      )
    }

    /** The tab's chip: the note glyph before the tab's own title. */
    function AnnotatorTitle(props) {
      const { tab } = props.useTabInfo()
      return h(React.Fragment, null,
        h('span', { className: 'pa-title-icon' }, h(NoteGlyph, { size: 15 })),
        tab.title,
      )
    }

    /**
     * Bind this tab's page to one session: the read of its source file and the
     * send into its conversation.
     * @param ctx - this plugin's client context.
     * @param sessionId - the Session the tab lives in.
     */
    function createFace(ctx, sessionId) {
      return {
        readSource: async (signal, path, explicitSessionId) => {
          const scope = typeof explicitSessionId === 'string' ? explicitSessionId : sessionId
          const files = ctx.remote.workspaceFiles
          let result = await files.readBytes(scope, { path }, {}, signal)
          // DSH 0.3 takes a path string; 0.4 takes a location object.
          if (!result.ok && !signal?.aborted && ['gateway/arguments-invalid', 'gateway/input-invalid'].includes(result.error.code)) {
            result = await files.readBytes(scope, path, {}, signal)
          }
          if (!result.ok) return { ok: false, failure: result.error.message }
          try {
            const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.value.data)
            return { ok: true, text, version: result.value.version, path: result.value.absolutePath ?? path,
              editable: isSupportedPath(path) && typeof result.value.version === 'string' && !!ctx.connection?.rpc &&
                (explicitSessionId === undefined || explicitSessionId === sessionId),
              html: htmlForSource(path, text) }
          } catch (_decodeFailure) {
            return { ok: false, failure: 'not-utf8' }
          }
        },
        saveSource: (path, version, text, signal) => ctx.connection.rpc.call(
          '/api', 'dsh-page-annotator-edit/save', { sessionId, path, version, text }, signal,
        ),
        sendToConversation: (text) => {
          const scope = ctx.sessions.scope(sessionId)
          const conversation = scope === undefined ? undefined : scope.get('conversation')
          if (conversation === undefined) {
            return Promise.reject(new Error('page-annotator: this Session has no conversation to send to'))
          }
          return conversation.send(text)
        },
      }
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'remote', 'remote.workspaceFiles', 'sessions', 'connection'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        const store = createBodyStore()
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'page-annotator: dictionaries')
        ctx.effect(() => injectStyles(), 'page-annotator: styles')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          title: address => address === PAGE_ADDRESS ? t('tab.title') : addressFileName(address),
          // Clicking an HTML file anywhere in the chat (or the file browser) opens
          // this page for it, so the reader can annotate it without typing a path.
          patterns: [FILE_PREFIX + '[\\s\\S]+'],
          canOpen: address => {
            const parsed = parseFileAddress(address)
            return address === PAGE_ADDRESS || (parsed !== undefined && isSupportedPath(parsed.path))
          },
          // A tab opened from the Start guide still works: it starts empty and
          // accepts any workspace HTML path the reader types.
          guide: [{ id: 'page-annotator', title: () => t('tab.title'), description: () => t('tab.guide') }],
        }), 'page-annotator: tab type')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
          store,
          inject: sessionId => createFace(ctx, sessionId),
        }, AnnotatorBody)), 'page-annotator: tab body')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TAB_ID,
          locale: NS,
        }, AnnotatorTitle)), 'page-annotator: tab title')
        // One-time cleanup: builds before this version opened their tab beside
        // every Session, so those tabs are still stored in each Session's layout.
        // Drop them once in this browser; from now on the tab is opened by hand.
        ctx.effect(() => {
          let migrated = true
          try {
            migrated = globalThis.localStorage?.getItem(MIGRATED_KEY) === '1'
          } catch (_noStorage) { migrated = true }
          if (migrated) return undefined
          const drop = () => {
            for (const tab of ctx.sidebarRight.openTabs.getSnapshot()) {
              if (tab.kind !== TAB_KIND) continue
              try {
                ctx.sidebarRight.closeIn(tab.sessionId, tab.tabId)
              } catch (error) {
                console.warn('page-annotator: could not close a legacy tab', error)
              }
            }
            try { globalThis.localStorage?.setItem(MIGRATED_KEY, '1') } catch (_noStorage) {}
          }
          const timer = window.setTimeout(drop, 800)
          return () => { window.clearTimeout(timer) }
        }, 'page-annotator: drop legacy tabs')
        // Nothing follows the on-screen Session: the tab appears only when the
        // reader opens it from the Start guide, and it never reads a page by itself.
        // Registered last so it disposes first: close only this plugin's own tabs,
        // while their body and title registrations are still live.
        ctx.effect(() => () => {
          for (const tab of ctx.sidebarRight.openTabs.getSnapshot()) {
            if (tab.kind !== TAB_KIND) continue
            try {
              ctx.sidebarRight.closeIn(tab.sessionId, tab.tabId)
            } catch (error) {
              console.warn('page-annotator: could not close its own tab', error)
            }
          }
        }, 'page-annotator: close own tabs')
      },
       internals: { scanTextRuns, replaceRun, verifiedRunIndex, decodeEntities, escapeText, htmlForSource, markdownParts, replaceMarkdownRun, restorePreviewScroll },
    }
  },
})

// Bundled markdown-it 15.2.0 browser distribution; see LICENSE.markdown-it.
function createMarkdownParser() {
  const module = { exports: {} }, exports = module.exports;
  (function(e,t){typeof exports==`object`&&typeof module<`u`?module.exports=t():typeof define==`function`&&define.amd?define([],t):(e=typeof globalThis<`u`?globalThis:e||self,e.markdownit=t())})(this,function(){var e=Object.defineProperty,t=(t,n)=>{let r=Object.setPrototypeOf({},null);for(var i in t)e(r,i,{get:t[i],enumerable:!0});return n&1||e(r,Symbol.toStringTag,{value:`Module`}),n&2?r:Object.preventExtensions(r)},n={};function r(e){let t=n[e];if(t)return t;t=n[e]=[];for(let e=0;e<128;e++){let n=String.fromCharCode(e);t.push(n)}for(let n=0;n<e.length;n++){let r=e.charCodeAt(n);t[r]=`%`+(`0`+r.toString(16).toUpperCase()).slice(-2)}return t}function i(e,t){typeof t!=`string`&&(t=i.defaultChars);let n=r(t);return e.replace(/(%[a-f0-9]{2})+/gi,function(e){let t=``;for(let r=0,i=e.length;r<i;r+=3){let a=parseInt(e.slice(r+1,r+3),16);if(a<128)t+=n[a];else{if((a&224)==192&&r+3<i){let n=parseInt(e.slice(r+4,r+6),16);if((n&192)==128){let e=a<<6&1984|n&63;t+=e<128?`��`:String.fromCharCode(e),r+=3;continue}}if((a&240)==224&&r+6<i){let n=parseInt(e.slice(r+4,r+6),16),i=parseInt(e.slice(r+7,r+9),16);if((n&192)==128&&(i&192)==128){let e=a<<12&61440|n<<6&4032|i&63;t+=e<2048||e>=55296&&e<=57343?`���`:String.fromCharCode(e),r+=6;continue}}if((a&248)==240&&r+9<i){let n=parseInt(e.slice(r+4,r+6),16),i=parseInt(e.slice(r+7,r+9),16),o=parseInt(e.slice(r+10,r+12),16);if((n&192)==128&&(i&192)==128&&(o&192)==128){let e=a<<18&1835008|n<<12&258048|i<<6&4032|o&63;e<65536||e>1114111?t+=`����`:(e-=65536,t+=String.fromCharCode(55296+(e>>10),56320+(e&1023))),r+=9;continue}}t+=`�`}}return t})}i.defaultChars=`;/?:@&=+$,#`,i.componentChars=``;var a={};function o(e){let t=a[e];if(t)return t;t=a[e]=[];for(let e=0;e<128;e++){let n=String.fromCharCode(e);/^[0-9a-z]$/i.test(n)?t.push(n):t.push(`%`+(`0`+e.toString(16).toUpperCase()).slice(-2))}for(let n=0;n<e.length;n++)t[e.charCodeAt(n)]=e[n];return t}function s(e,t,n){typeof t!=`string`&&(n=t,t=s.defaultChars),n===void 0&&(n=!0);let r=o(t),i=``;for(let t=0,a=e.length;t<a;t++){let o=e.charCodeAt(t);if(n&&o===37&&t+2<a&&/^[0-9a-f]{2}$/i.test(e.slice(t+1,t+3)))i+=e.slice(t,t+3),t+=2;else if(o<128)i+=r[o];else if(o>=55296&&o<=57343){if(o>=55296&&o<=56319&&t+1<a){let n=e.charCodeAt(t+1);if(n>=56320&&n<=57343){i+=encodeURIComponent(e[t]+e[t+1]),t++;continue}}i+=`%EF%BF%BD`}else i+=encodeURIComponent(e[t])}return i}s.defaultChars=`;/?:@&=+$,-_.!~*'()#`,s.componentChars=`-_.!~*'()`;function c(e){let t=``;return t+=e.protocol||``,t+=e.slashes?`//`:``,t+=e.auth?e.auth+`@`:``,e.hostname&&e.hostname.indexOf(`:`)!==-1?t+=`[`+e.hostname+`]`:t+=e.hostname||``,t+=e.port?`:`+e.port:``,t+=e.pathname||``,t+=e.search||``,t+=e.hash||``}function l(){this.protocol=null,this.slashes=null,this.auth=null,this.port=null,this.hostname=null,this.hash=null,this.search=null,this.pathname=null}var u=/^([a-z0-9.+-]+:)/i,d=/:[0-9]*$/,f=/^(\/\/?(?!\/)[^\?\s]*)(\?[^\s]*)?$/,p=[`%`,`/`,`?`,`;`,`#`,`'`,`{`,`}`,`|`,`\\`,`^`,"`",`<`,`>`,`"`,"`",` `,`\r`,`
`,`	`],m=[`/`,`?`,`#`],h=255,g=/^[+a-z0-9A-Z_-]{0,63}$/,_=/^([+a-z0-9A-Z_-]{0,63})(.*)$/,v={javascript:!0,"javascript:":!0},y={http:!0,https:!0,ftp:!0,gopher:!0,file:!0,"http:":!0,"https:":!0,"ftp:":!0,"gopher:":!0,"file:":!0};function b(e,t){if(e&&e instanceof l)return e;let n=new l;return n.parse(e,t),n}l.prototype.parse=function(e,t){let n,r,i,a=e;if(a=a.trim(),!t&&e.split(`#`).length===1){let e=f.exec(a);if(e)return this.pathname=e[1],e[2]&&(this.search=e[2]),this}let o=u.exec(a);if(o&&(o=o[0],n=o.toLowerCase(),this.protocol=o,a=a.substr(o.length)),(t||o||a.match(/^\/\/[^@\/]+@[^@\/]+/))&&(i=a.substr(0,2)===`//`,i&&!(o&&v[o])&&(a=a.substr(2),this.slashes=!0)),!v[o]&&(i||o&&!y[o])){let e=-1;for(let t=0;t<m.length;t++)r=a.indexOf(m[t]),r!==-1&&(e===-1||r<e)&&(e=r);let t,n;n=e===-1?a.lastIndexOf(`@`):a.lastIndexOf(`@`,e),n!==-1&&(t=a.slice(0,n),a=a.slice(n+1),this.auth=t),e=-1;for(let t=0;t<p.length;t++)r=a.indexOf(p[t]),r!==-1&&(e===-1||r<e)&&(e=r);e===-1&&(e=a.length),a[e-1]===`:`&&e--;let i=a.slice(0,e);a=a.slice(e),this.parseHost(i),this.hostname=this.hostname||``;let o=this.hostname[0]===`[`&&this.hostname[this.hostname.length-1]===`]`;if(!o){let e=this.hostname.split(/\./);for(let t=0,n=e.length;t<n;t++){let n=e[t];if(n&&!n.match(g)){let r=``;for(let e=0,t=n.length;e<t;e++)n.charCodeAt(e)>127?r+=`x`:r+=n[e];if(!r.match(g)){let r=e.slice(0,t),i=e.slice(t+1),o=n.match(_);o&&(r.push(o[1]),i.unshift(o[2])),i.length&&(a=i.join(`.`)+a),this.hostname=r.join(`.`);break}}}}this.hostname.length>h&&(this.hostname=``),o&&(this.hostname=this.hostname.substr(1,this.hostname.length-2))}let s=a.indexOf(`#`);s!==-1&&(this.hash=a.substr(s),a=a.slice(0,s));let c=a.indexOf(`?`);return c!==-1&&(this.search=a.substr(c),a=a.slice(0,c)),a&&(this.pathname=a),y[n]&&this.hostname&&!this.pathname&&(this.pathname=``),this},l.prototype.parseHost=function(e){let t=d.exec(e);t&&(t=t[0],t!==`:`&&(this.port=t.substr(1)),e=e.substr(0,e.length-t.length)),e&&(this.hostname=e)};var x=t({decode:()=>i,encode:()=>s,format:()=>c,parse:()=>b}),S=t({Any:()=>C,Cc:()=>ee,Cf:()=>te,P:()=>ne,S:()=>re,Z:()=>ie}),C=/[\0-\uD7FF\uE000-\uFFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/,ee=/[\0-\x1F\x7F-\x9F]/,te=/[\xAD\u0600-\u0605\u061C\u06DD\u070F\u0890\u0891\u08E2\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]|\uD804[\uDCBD\uDCCD]|\uD80D[\uDC30-\uDC3F]|\uD82F[\uDCA0-\uDCA3]|\uD834[\uDD73-\uDD7A]|\uDB40[\uDC01\uDC20-\uDC7F]/,ne=/[!-#%-\*,-\/:;\?@\[-\]_\{\}\xA1\xA7\xAB\xB6\xB7\xBB\xBF\u037E\u0387\u055A-\u055F\u0589\u058A\u05BE\u05C0\u05C3\u05C6\u05F3\u05F4\u0609\u060A\u060C\u060D\u061B\u061D-\u061F\u066A-\u066D\u06D4\u0700-\u070D\u07F7-\u07F9\u0830-\u083E\u085E\u0964\u0965\u0970\u09FD\u0A76\u0AF0\u0C77\u0C84\u0DF4\u0E4F\u0E5A\u0E5B\u0F04-\u0F12\u0F14\u0F3A-\u0F3D\u0F85\u0FD0-\u0FD4\u0FD9\u0FDA\u104A-\u104F\u10FB\u1360-\u1368\u1400\u166E\u169B\u169C\u16EB-\u16ED\u1735\u1736\u17D4-\u17D6\u17D8-\u17DA\u1800-\u180A\u1944\u1945\u1A1E\u1A1F\u1AA0-\u1AA6\u1AA8-\u1AAD\u1B4E\u1B4F\u1B5A-\u1B60\u1B7D-\u1B7F\u1BFC-\u1BFF\u1C3B-\u1C3F\u1C7E\u1C7F\u1CC0-\u1CC7\u1CD3\u2010-\u2027\u2030-\u2043\u2045-\u2051\u2053-\u205E\u207D\u207E\u208D\u208E\u2308-\u230B\u2329\u232A\u2768-\u2775\u27C5\u27C6\u27E6-\u27EF\u2983-\u2998\u29D8-\u29DB\u29FC\u29FD\u2CF9-\u2CFC\u2CFE\u2CFF\u2D70\u2E00-\u2E2E\u2E30-\u2E4F\u2E52-\u2E5D\u3001-\u3003\u3008-\u3011\u3014-\u301F\u3030\u303D\u30A0\u30FB\uA4FE\uA4FF\uA60D-\uA60F\uA673\uA67E\uA6F2-\uA6F7\uA874-\uA877\uA8CE\uA8CF\uA8F8-\uA8FA\uA8FC\uA92E\uA92F\uA95F\uA9C1-\uA9CD\uA9DE\uA9DF\uAA5C-\uAA5F\uAADE\uAADF\uAAF0\uAAF1\uABEB\uFD3E\uFD3F\uFE10-\uFE19\uFE30-\uFE52\uFE54-\uFE61\uFE63\uFE68\uFE6A\uFE6B\uFF01-\uFF03\uFF05-\uFF0A\uFF0C-\uFF0F\uFF1A\uFF1B\uFF1F\uFF20\uFF3B-\uFF3D\uFF3F\uFF5B\uFF5D\uFF5F-\uFF65]|\uD800[\uDD00-\uDD02\uDF9F\uDFD0]|\uD801\uDD6F|\uD802[\uDC57\uDD1F\uDD3F\uDE50-\uDE58\uDE7F\uDEF0-\uDEF6\uDF39-\uDF3F\uDF99-\uDF9C]|\uD803[\uDD6E\uDEAD\uDED0\uDF55-\uDF59\uDF86-\uDF89]|\uD804[\uDC47-\uDC4D\uDCBB\uDCBC\uDCBE-\uDCC1\uDD40-\uDD43\uDD74\uDD75\uDDC5-\uDDC8\uDDCD\uDDDB\uDDDD-\uDDDF\uDE38-\uDE3D\uDEA9\uDFD4\uDFD5\uDFD7\uDFD8]|\uD805[\uDC4B-\uDC4F\uDC5A\uDC5B\uDC5D\uDCC6\uDDC1-\uDDD7\uDE41-\uDE43\uDE60-\uDE6C\uDEB9\uDF3C-\uDF3E]|\uD806[\uDC3B\uDD44-\uDD46\uDDE2\uDE3F-\uDE46\uDE9A-\uDE9C\uDE9E-\uDEA2\uDF00-\uDF09\uDFE1]|\uD807[\uDC41-\uDC45\uDC70\uDC71\uDEF7\uDEF8\uDF43-\uDF4F\uDFFF]|\uD809[\uDC70-\uDC74]|\uD80B[\uDFF1\uDFF2]|\uD81A[\uDE6E\uDE6F\uDEF5\uDF37-\uDF3B\uDF44]|\uD81B[\uDD6D-\uDD6F\uDE97-\uDE9A\uDFE2]|\uD82F\uDC9F|\uD836[\uDE87-\uDE8B]|\uD839\uDDFF|\uD83A[\uDD5E\uDD5F]/,re=/[\$\+<->\^`\|~\xA2-\xA6\xA8\xA9\xAC\xAE-\xB1\xB4\xB8\xD7\xF7\u02C2-\u02C5\u02D2-\u02DF\u02E5-\u02EB\u02ED\u02EF-\u02FF\u0375\u0384\u0385\u03F6\u0482\u058D-\u058F\u0606-\u0608\u060B\u060E\u060F\u06DE\u06E9\u06FD\u06FE\u07F6\u07FE\u07FF\u0888\u09F2\u09F3\u09FA\u09FB\u0AF1\u0B70\u0BF3-\u0BFA\u0C7F\u0D4F\u0D79\u0E3F\u0F01-\u0F03\u0F13\u0F15-\u0F17\u0F1A-\u0F1F\u0F34\u0F36\u0F38\u0FBE-\u0FC5\u0FC7-\u0FCC\u0FCE\u0FCF\u0FD5-\u0FD8\u109E\u109F\u1390-\u1399\u166D\u17DB\u1940\u19DE-\u19FF\u1B61-\u1B6A\u1B74-\u1B7C\u1FBD\u1FBF-\u1FC1\u1FCD-\u1FCF\u1FDD-\u1FDF\u1FED-\u1FEF\u1FFD\u1FFE\u2044\u2052\u207A-\u207C\u208A-\u208C\u20A0-\u20C1\u2100\u2101\u2103-\u2106\u2108\u2109\u2114\u2116-\u2118\u211E-\u2123\u2125\u2127\u2129\u212E\u213A\u213B\u2140-\u2144\u214A-\u214D\u214F\u218A\u218B\u2190-\u2307\u230C-\u2328\u232B-\u2429\u2440-\u244A\u249C-\u24E9\u2500-\u2767\u2794-\u27C4\u27C7-\u27E5\u27F0-\u2982\u2999-\u29D7\u29DC-\u29FB\u29FE-\u2B73\u2B76-\u2BFF\u2CE5-\u2CEA\u2E50\u2E51\u2E80-\u2E99\u2E9B-\u2EF3\u2F00-\u2FD5\u2FF0-\u2FFF\u3004\u3012\u3013\u3020\u3036\u3037\u303E\u303F\u309B\u309C\u3190\u3191\u3196-\u319F\u31C0-\u31E5\u31EF\u3200-\u321E\u322A-\u3247\u3250\u3260-\u327F\u328A-\u32B0\u32C0-\u33FF\u4DC0-\u4DFF\uA490-\uA4C6\uA700-\uA716\uA720\uA721\uA789\uA78A\uA828-\uA82B\uA836-\uA839\uAA77-\uAA79\uAB5B\uAB6A\uAB6B\uFB29\uFBB2-\uFBD2\uFD40-\uFD4F\uFD90\uFD91\uFDC8-\uFDCF\uFDFC-\uFDFF\uFE62\uFE64-\uFE66\uFE69\uFF04\uFF0B\uFF1C-\uFF1E\uFF3E\uFF40\uFF5C\uFF5E\uFFE0-\uFFE6\uFFE8-\uFFEE\uFFFC\uFFFD]|\uD800[\uDD37-\uDD3F\uDD79-\uDD89\uDD8C-\uDD8E\uDD90-\uDD9C\uDDA0\uDDD0-\uDDFC]|\uD802[\uDC77\uDC78\uDEC8]|\uD803[\uDD8E\uDD8F\uDED1-\uDED8]|\uD805\uDF3F|\uD807[\uDFD5-\uDFF1]|\uD81A[\uDF3C-\uDF3F\uDF45]|\uD82F\uDC9C|\uD833[\uDC00-\uDCEF\uDCFA-\uDCFC\uDD00-\uDEB3\uDEBA-\uDED0\uDEE0-\uDEF0\uDF50-\uDFC3]|\uD834[\uDC00-\uDCF5\uDD00-\uDD26\uDD29-\uDD64\uDD6A-\uDD6C\uDD83\uDD84\uDD8C-\uDDA9\uDDAE-\uDDEA\uDE00-\uDE41\uDE45\uDF00-\uDF56]|\uD835[\uDEC1\uDEDB\uDEFB\uDF15\uDF35\uDF4F\uDF6F\uDF89\uDFA9\uDFC3]|\uD836[\uDC00-\uDDFF\uDE37-\uDE3A\uDE6D-\uDE74\uDE76-\uDE83\uDE85\uDE86]|\uD838[\uDD4F\uDEFF]|\uD83B[\uDCAC\uDCB0\uDD2E\uDEF0\uDEF1]|\uD83C[\uDC00-\uDC2B\uDC30-\uDC93\uDCA0-\uDCAE\uDCB1-\uDCBF\uDCC1-\uDCCF\uDCD1-\uDCF5\uDD0D-\uDDAD\uDDE6-\uDE02\uDE10-\uDE3B\uDE40-\uDE48\uDE50\uDE51\uDE60-\uDE65\uDF00-\uDFFF]|\uD83D[\uDC00-\uDED8\uDEDC-\uDEEC\uDEF0-\uDEFC\uDF00-\uDFD9\uDFE0-\uDFEB\uDFF0]|\uD83E[\uDC00-\uDC0B\uDC10-\uDC47\uDC50-\uDC59\uDC60-\uDC87\uDC90-\uDCAD\uDCB0-\uDCBB\uDCC0\uDCC1\uDCD0-\uDCD8\uDD00-\uDE57\uDE60-\uDE6D\uDE70-\uDE7C\uDE80-\uDE8A\uDE8E-\uDEC6\uDEC8\uDECD-\uDEDC\uDEDF-\uDEEA\uDEEF-\uDEF8\uDF00-\uDF92\uDF94-\uDFEF\uDFFA]/,ie=/[ \xA0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/,ae=[8364,0,8218,402,8222,8230,8224,8225,710,8240,352,8249,338,0,381,0,0,8216,8217,8220,8221,8226,8211,8212,732,8482,353,8250,339,0,382,376];function oe(e){return e===0||e>=55296&&e<=57343||e>1114111}function se(e){return oe(e)?65533:e>=128&&e<=159&&ae[e-128]||e}function ce(e){return e-1>>>0<127||e-160>>>0<55136?String.fromCharCode(e):String.fromCodePoint(se(e))}var w=(()=>{let e=new Uint8Array(127),t=0;for(let n=33;n<=126;n++)n!==34&&n!==36&&n!==92&&(e[n]=t++);return e})();function le(e,t,n,r,i,a){let o=e.length,s=a*90,c=0,l=()=>{let t=w[e.charCodeAt(c++)];return t<a?t:t*91-s+w[e.charCodeAt(c++)]},u=n-r,d=n+i,f=new Int32Array(d);f.fill(-1,r,a),f.fill(-1,a+u,d);let p=new Int32Array(d),m=new Int32Array(d);function h(t,n){let r=0,i=n,a=n+t;for(;i<a;){let t=w[e.charCodeAt(c++)];if(t<89)r+=t,f[i++]=r;else if(t===89){let t=w[e.charCodeAt(c++)]+2;for(;t--;)f[i++]=++r}else{let t=w[e.charCodeAt(c++)];r+=89+(t<90?t*91+w[e.charCodeAt(c++)]:w[e.charCodeAt(c++)]*8281+w[e.charCodeAt(c++)]*91+w[e.charCodeAt(c++)]),f[i++]=r}}}h(r,0),h(u,a);let g=new Int32Array(i*2),_=0,v=0;function y(e,t){for(let n=0;n<e;n++){let e=t+n,r=l(),i=l();g[v*2]=r,g[v*2+1]=i,v+=1,p[e]=_;let a=(f[r]<0?m[r]:1)+(f[i]<0?m[i]:1);m[e]=a,_+=a}}y(i-a+r,a+u),y(a-r,r);let b=new Uint16Array(_),x=0;for(let e=0;e<v;e++)for(let t=0;t<2;t++){let n=g[e*2+t],r=f[n];if(r<0){let e=p[n],t=e+m[n];for(;e<t;)b[x++]=b[e++]}else b[x++]=r}let S=new Uint16Array(t),C=0;for(;c<o;){let t=w[e.charCodeAt(c++)];t>=a&&(t=t*91-s+w[e.charCodeAt(c++)]);let n=f[t];if(n<0){let e=p[t],n=e+m[t];for(;e<n;)S[C++]=b[e++]}else S[C++]=n}return S}var ue=le("!}.&u%}'&}*'~!6*)%&,~!J~!J~%L~y<~!R,~~%Lu~~#GD~~#|)1#%}^%}2%+#.##%##%}&%##%'#%##&%#%#'%#&#%#&#'#%%#&#%##%#)%''%&%#%#'%#%%#%%}%%%#%#&(23#%%#&-%0%('1#(##%#'##+%'*.:1}#%#6-+(%'%%#%%%}#L'2351&('%}&/N'(0(/*-%(%%}#'+&T%7.2}#&%&#%#36/5##%&%%#&#%%#))2%%##%&&'0~!#*+&'%1~!%).'3q?&%'1~!.##%6(~!+%%%(Gw'rT~!E#<nA%#jZ~!H%(~!42##~!*31&~!G%U~#)5~#`3~!J~!Z~%]~%Y~%C~!q~!u~#kz~%#~!6'~!D~!U~!?~#T~!c%~!G#'~%7|~!G~!J~!G&~#pb~(Df}#%}*&}#%##%##%##&#-}&'#'&%#.++}%mI,#,@&(}*%}*'%&##&#%##%}&0}#.},U},%}+%}&%}#%##&}B%(}(%}+%)})%##%#&}&%##%&}<%}>%#%&}*%}(%}9%}/%})%}*%}*%}?&}&%}3%}&*#%})%#%#)}#&#-#+*%E%%'%'#%}#*V##&##I}#&&##%&%#&&Qf%%))w/0+&%#(#.%-''''++++7}>%4'',##1,#%#&%##&#'##&#*#9)%&%}#*}%,#+P(%A&%#'&##wSD',9E00#y#@}(+}&%&>~!#~!X}#*}(&&}(&}(,%}%&#+&}#&}I%#%}%)#(},'%#*}4%%#%}(''}#/##(##),%-##%%)#&}(.}&%#&}%%}*&#%},&&}&%}#%*'#%})%}D&}&%}-&}6&#&}-,%}#%})-(~+`~,=?~I9'9%~!,#%})%})%}@%}?%}(~!?~#<~#pP~#BG~#=1#%K+~#?#~%;)~#A~#mF1~#A'~'X%'~#lR~#N~'N~#r~#m#-~#i'?%#'%~#B%##%,%#~#_%#0%~#]732~,w~2+#:&#%&'0%&>%}#>##F+)#%&&#(+_}4&}-%}(&}@&}O7Fdf0@+/v4}&WU##&/0#&'('B#%}.%}'+#%}#%%&#&%#%##+#&#)#6#'#.},%}c%},%#%##%&#&%#&~#>'*-.%##%##%}#%%}%'~#)D1}#%*&~#_%%'(~#S2%'.}#~#=##*'*-%}&'%'##&&~'E%.#&~#M4}%%##&'%#~#O1##%&#'+~#<B%##%%'%+~#;#@%}#&%#&&%#(~#H1}'%'##&&~#?A}&'~#D#%32}'&&&&~#[}'(#%}'~#;C})&}%%#%~#=&%,3}%'(#%%~#^'#&&)#%'~#Y%-~#d-%'~#^%%&#&&&}#~#b~2t*&'~&(~&@~0%~e~3}%*''0})&}+~!9##-}#%-hD*)1fC#%/&/fB#40~!+#)*4~!+~!K'&:~!/*7~!.#~!H~!L':~%x&~!H#~!*~%1~!I#~!+A~#p'~!F~~#-#~,,(~.Z~!V~%;'B'mq-W~!N~%I%#&&#&}#%},%%}'%}+X#%}#&}(%}'%}<%}#%}%%'}'%}:~![)9@~%>~#UA%-%##&~!C%~!-.9:~!1~!-^2/:a~!y,D*J#-5)/4~%23,~#G~!L1~!0X3`~!2+~!!0-~&E~!W~!o,>Y&]~%cZx_&~#O*9#A#'#+I'%#)~!0B*-5A+-((F&*M#)(-7-5+'-3a5Vi~!Y~!?+[)%3),ERHm~!+:D,VG.+)?fB%%*(%)'(#&80%1'8`K8?`+'Z#&O&'H5#*9)A%%5&3))0%39+.*7#()&&*=4@**L)<'_&*+..;(#*+)./&0#3)%')-8(4ixD(&.}%,('aI:,)%,k2231T)I'#/-W7,/'Q#.'Y24+h')37</31&83##&0#),H(?'&?/1##%#&&#%''-%&&&#(&''&#.-'%#%%(,')*'&#&#'##%(%(#%('#&##%%%%('%#%#%%#%#&%##h>w+v<ayvyvcg.uuhKr}g/v|g>u9i[~>g5uI~=RvdwEg;v/g;uk!!TTSx]@RT!U!#!@VBRUU!'UTe-d0c`e&gSdicedFcrdTaqb.kYcAohdYd@a3e+d}dMdtd.aJ#bqcK`dle/e.e'dwdPdodddjbEb}ogd^ofdpduc6j?l%d{drdqc)d7bacOdQ%T#Y)X.sR[yH>6Vyv3[xwLu>vo'!*.[yBacahoj>6Rew3[xqdZa#!a&#^(X-[yG>6Vyu3[xvg3sEr|g.u/Ri9db0T#^(Xa)!-[y;>6Vylg4wKs{JwNZt3@3r=c4Z([xlg;wKt!cpq's@v7A'*a(a+!-a#[y<3Dt?3Dt'>6Vym3[xmg9rxsNJwLZt4~?r?db1T#`-!(Xa,!0[yS>6Vz%NuQs.g4wKtnJwNZtS@3r>c4Z([y%g;wKtrdga8!a(!#&T*Y-Xa#!a0<or[yc3Dtq>6Vz43[y3JwNZtf@3s!Ju}!%Dti:pm3c_%X#tjB5pkd6q!r]u?voC'*-a.a2!0a&a+[yI3DtI3Ds~3DtH>6Vyw3[xx;:s#~<5pKJwNZtE@3r~d`a)!a2T#a.(!+U.X1[yT3Dt`3Dtv>6Vz&3[y&g9rxwzcxstPu.<rAJwLZtT~?r@dZa%!a.&^*Za(/Reu[ya>6Vz23[y1g3sEr}wkg{NuQRg{ci(U#5@b`~,cg#U(2WnH5wugcRh7dX#T(Y,a'Ta!!a,[yZ<]mj>6Vz,3[y+Pv#5ReZKu+=,%!H}7ABwkaS?Rh:BcW(X#<]mrj:ubv/ARekdg%!(!a.*Ta(Y.X1!#sP>Rl*Dt6[y>>6Vyo3Wf*jOvuumvuRgRJuq*!:9<B@bX~3jVv&v@s@5Re[d/rQt{uAvo&a&a*)a2!,0Wf!3Dt0=Bs'>6Re}3[xy~<5s%JwJZt1~Gs)c;&!#2sJkNuXvzq7rxu,Re8dka4!a8(aEZ+a@Y.X1Xa)[yd=Bs(3DtP>6Vz53[y4cX#X&Re:avRe9~<5s&JwJZtQ~Gs*i^rzvdRg+Jv{%!2sbB@bX}kdga,!Za?&^*T1/!a'Dt+[y6>6Vyf3Wf%g/u;s4hGu6?Rh-JvZ,!c%#&RoX54Rivj7uyvf8RgTKvZB%*!2sGh<vu5Rgq<=C::9bb~#dZ#T&Ta6Y.X*Dt>[y93Wf)coZ(T,6VyifluvRgC@95@B@bX~/hFu34cC#T,k/unq8w8Q5RkUklwQuzunq8w8Q5Rk8d/rJu?v8w9)-&!a0a;a&aIWejg3sEr/h1s<DtDJvyZqY5aws3Jvy!&Wei~Hr1:au5@Bag>23E~5c:Z&bX};kKv?w&unuVu5Rjc;>bs)#~@:Rh.=ay<a]C;b`}Vd6s/t{uAvoaxa()!a,a7%-a#a2Dt,[yF2Wo[>6Vyt3[xuNuPRi&NuPwpi#RoWh?vf8Ri%Jv]!%Ri:KvxD!.'2WeAjZu`q9rxu,Re7woeAg-unLq(qA_/*2Wg_g3u5q^9:4E}/jTrxrzv=Wkkd~0UX#^^Xa-a1a5T&a=U1a'*aEa]!a*aPaA-adok[y54Rn>;:p3~Dp5g9rpsFNvZqjg3uJp4~<5p0Pw;5qlJwNZt*@3p1Pw:5p/Ou!5p2JvG'!6Vye=<qnJvh_[xhg3v,Rh3kOwOw-sDuev/Re^dha[a%!%!a+#Ta7)-5TaCaO!aka!a)sf[yb2>Rl!9ARiq5E}Qg=ucRkBE|oJrJ_@Wk~@Wk{JrJ_@Wk|@WkyJrJ_@Wk}@WkzJvO_[y2g-vMRmiKuYC!)&>Ri;>Ri<@3RkNc](X#@9Rk=g5vuRmhKvDB!+'=]meg3u4Rmgd)#Y'Vz3CARmfd`a+!%T'!+#Ta1Ta6TaM-sTDt9[yA9sYd'%Y#s[[xpj:ueunaXRgEjRq,v-vuqdd2'`#6Rev<32@5>:2<E}5xIo9a*X#Y(;5RePJvD_g>vyRgNj8w)v8<wggs:RgXiZt|vjx,hSq3ah!-(~@:Ro/Ou!5RhWj^v(pyw8unRhUdx-UY#^Ua.a3a70!)%UX1TaDa)'omRiRRhE[y:3Dsz=Br,>6Vyj3[xkg6ruwjcqsrPw;5r*Ku]D'Zt-@3r(~?r.i[vwv]dU1a--U#`a4(g/vsRhPOu!5RhLj:rmu9Wo!~@:wdh@g/vsRiTjXuvvNr}:RhBj^v(pyw8unRn]dz1UYa'a+^Y(!aETZalaRY.Ta?a4[yDJw1!#qLsW>6Vyrfzq-pLflpwRe|Js>%!Dt@3Dt&Jvy_[xs~HrnjMuwpsw'RecKu+D#'!t<~Grl~?rjg5u-x,gwp{ah!-(~@:Rg~Ou!5Rh'jXuvvNr}:Rh#cW#X/c;&!#2sLi[v7u7RgpJv)(!iLrxu,Re6j7v@s@5Se[e7d`aW!Za(a`T.a#!a3!&aDa-!9)Dt_=6s+3[x~~DR|h~DS6avhGun5RkZj3w)v-]mkKunB!&*]kb97R|i<ARk<c:Z(6Vy}Juh'!wziMRoS:F|vkLuauJv5vtvQRh1d='T+Y#VyO~DR|jcF#T'7R|g97R|kJv3'!ay<Rj,Jvh&!:ReXcsa6*a+#a#_aIRf9aLRf?c,Z&Rf5Rf7c.Z&Rf;Rf>cQ#%T'p-Rf8Rf=ct#%'(*!,p,Rf4p+Rf6Rf:Rf<d~'Ua%U*^UYa(!a,-!#a4YaTalaEX0a8a<Weo3Dt/3Dsx=Br93Wen~Dr;~<5p<JwNZt2@3p=Pw:5p;Ou!5r3c7&!#:p>3Ds}KvGB)_6Vyk2sM=<r7x'eovA(!hFu1ARf}cV#X&@r5j6rvwQa^Rf3c=Za'wkghJv__g;unRggA53B9=b^}%j6uduo5Jq;!(hIv%2Re`Ou4ARe_e%a#^^^Xa&!a*a2!&a6YaP!*ad!#a:aE/5Rn?[y@>6Vyp;:pE~DrY~<5pBJwNZt8@3pCh=rt3rWPw:5pAJup_[xoNuPpF9c!#'45pD5ARn)d8#X'X*3@rU72s]h>v<<sSjJpqvewOJq/(!hNw'5ReBk0s2u3w/w'5ReE5@Jq.!a+JQ!&WeU23d(#Y&RjG5]jBk!u7w&u0udARjEe#+^^^Ub#!a2/a`Z(agT1!a-a;|@TaG!aS[yV=Re~fow'RguNuPRe?bz#'>RoUWeL>:Cbb|?JwPZtVg6ruRmzJvD'!6Vz(g/vmRh~Jvy_[y(g9voRgyx*cy(#2>Ri2B9b]~9kIw9u7rluJu3Rg]dI#a%UY'@=p%CAx.gQZ&RhwwygtRm{x5g_Z'+ABqR9Woa=Bp&dV#^*Xa'!&@o{g4v]Rk;Jv{!%Rk[wkkiA5RkiwwfUB=x,fUuqC&*!>RfTg8v0RfV~ARfSd;rJsAuAv9wR'ae+/aO!a@aza/a#[yQ@Wg!2Wemg3sEr0JvB_g>uvReWg2v+Re=KupB_+[y!2AbY~-~Hr2AJwD!(h<~El>h<~El?Kun@+_:9b`}Kg-v/Ri3g;vtwyk_9]k_d=&T#*U.6qh@Ab`|K9:H|CJv[!&3Dtex'fDwC%!Rf[9WlMd[(^X,!a%Z06Vz!@WgBg=v~Rgvg,QRe@awd,#Y+jTv|Q~EfWj]uNr|~FRfXdy#Y&^Ua%!aO.!(a)Ua;=!a@aKap!a-,a!Ta]a[rSa]p?[y82sK=Bq~;:p:~<5p8Pw:5p7d'#Y'Wf(;RnRi[u4w&RgJJvG'!6Vyh=<r#ijuuv/sIKuYD'ZtG@3p9~Gr&d2#`(g<vtRgFj`u5w&rqpxRf2CJuY!+:wfnTOu!5Rg}jNs1ucv&RfwJvA!&3@q|BDcC#T,k/unq8w8Q5RkTklwQuzunq8w8Q5Rk9dga#!a'!a=#a0!:+Tb*b@aO.a4!aba8aFJv^}?!VyR~Dr<g;u%Rn.~<5p[x'e`wNZtR@3p]Pw:5pZhNvjBp.woe_g5u-r4JwF!%DtO3:ooc7&!#:p^3DtpLuGw(!+%)Dtk6Vz#2sd=<r8d'#Y([y#<x3gJt`w@!)%}MRiowzikRij=]ilxAf3,U(#B2Rf#g0v-Rm[ck{`U#]giKv3>)!&6Ri154s,KuGB_%@r68r:dJ|t`#X(9<E|u2@H|rx3gJu?w'!+'1Nu7Reg4=H~+9<wxgY95Rm]xLggZ-`(X}U2:Ri4h<uOawRmsJv__5@bb{jbV~3dka#a'a]!,#a+U=a>b6a3b%!/aKa/)!arwve^VyJ;:pR~DpTg3uJpS~<5pOPw;5qmPw:5pNOu!5pQJvG'!6Vyx=<qoJvA!{~Jup!%@qk7Rn/KvyD!}''[xz;>wkh'?Rh,x8gyt`w5D!&),(SgyccRgztJ@3pPB5p#d'(Y#<]mmifubw&RgoJvE&!82s^JvF&!8Rf,ADb]~;x=h'rNu]vK!,%'*0RnORh)4Rh*AqQg-vaRnNg;wHwkh'ba~4cE#Ta*x3gctyw@'!+%RnFRnD<4Rn@hFvK5RnCxWg[#`&a0Ua()`1Rm75Rg[c]%X#qi8Rg^NvdRj>BwzgZauwji7Rm6A4wgg]d1#&(*,.0a#Rm;Rm<Rm=Rm>Rm?Rm@RmARmBe%#^^^Xaea?aC/b+(,!a+a#!a/!>a&Ta<aKbD!2wphBRnk[yPw}hE|.=Br-3Dtm>6Vy~g6urRf.x,hPrNav!%'RnqRo%Ro#Nu;q[Pw;5r+JwNZtM@3r)d'#Y'Weh;xChL#`&RnmRnoKu}>%(!Rne~Bs-;2wjcussJv+'!aYSO}6@B<5?ba~8LrNvj!.%*ROwungw~ng~:9;Ri^>wtnig;wHRnixDh@|(UZ.x1h@|)!#:2<H|*xHn]#-UX'3Ro)z=iT}6ARns=Bwsn_wpnaRncw]aR(#UXa&Ua*a/=]iPd'#Y&Ro'WnXf{QRm2hNvj]nZd`'T~&1`{|`#9b]{}c:'!#Wl{>@=be}]?cl{{U#:5Abb}Jds#^YaF!a*b4a#a3aPa>&Tb!bH!*a_!Eau?/a&RjY<]gj>6Vz*;:pe~DrZg,QRj1JwNZtX@wihspcJvZ&!VyX9WmOJu|!|N2WmHJvh&!]ht~Bpbcn&T(!#RmQ<s7Nu;padH#X'`+WmJ@>RmKCARhnKup=!)&Wf+:RhqNuPpf9c!#'45pd5AwghpARn(Ls@w!%,)!RmP@Wfe<E|IJva!&WmNg8vsRmLd`*.`#Y'Xa!axRn*]hrA8Rhug5s@rXg8u!RmMd8#X'X*3@rV72smdI*#UY&RmICARho~GsgxVgd)Ta'U-Y&Xa!T#RnEWnA@Wffg1uDRi0hFvK5RnBxGnG&#`%owp)@wsf+bX}Ze-*1!a*^^^Ua|!#a.aq&Ya2!a>.a6!a:aO`aJDtL[y`@Wg#>6Vz12@wzoYRoZNuPRi!NuPRhzg=ucRi,@=b`{Yg=ucRi-ACJvB!&Sh[ebSh]ebi`wUuFRm4Jw2_[y0JvB!.<Ju(!&SoG}6Shd}6<Ju(!&SoH}6She}6Kur@._g5vHRieJvx!{L2G{Kx6gd'T#?Rh82Wi5cZ#X(g1w)Rm5dW-Y(Ta#!a)!#aYa=wnfE=su2>>bU{0j9udv:<svj8uQv-7RgHdE%#^'sq9sp=>Bb_{TJv`!&g/r|snj6v(us5d,#Y(56H}[978H}]Jw5!&g1rushJvB!+j;v{u5?zDhd}6}bj;v{u5?zDhe}6}ce*#`(^^^a[aea!=!a6a*aoXb1a.!aAbL!b>,b'aL!aV@Wf|2Wlg3[y/JwNZt^@3piPw:5pgJunZou3@rsJva&!Vy_g<v~Rm#JvG'!6Vz0=<r{Ju{%!:pj@WfsiXuJu3Rm:JvZ&!WfA~Bph@c4Z&Dtwax5rubx(#:awRk1@d,#Y&RfjRfid1#,Y(@Wfp2Wlrg5s@ryKu[@!,'=]ig9wlk?Rk>g5u-rqJvy'!@9RkQcH(T#=>Ri~@<wkj(Wj(KuZB*!&<7rw@9RkRcH(T#=>Ri}@<wkj)Wj)dg(Ta2Xa9X#`-!a*CARhg@@=I}d9x;c~#X%so=<sj>2@@=aybb}XjWv0Q~EfEj3vLv;<d,#Y(56H}`978H}_dgaPaFa'a/!#a3Y0a_a;a|!1(a7-[yE3[xt;:pJNvZrrg3uJrvJwNZt=@3pIh=rt3rxPw:5pGOu!5rpJvG'!6Vys=<rz@c4Z&Dt(ax5rtJvZ!&~BpH@wsfNg-vaRlNci*U#=<wei<F}a5@Jq.!a*JQ!%@qZ23d(#Y&RjH5]jCk!u7w&u0udARjFd/prq=tyvpaEa(a:.!a1aZ(@@=I}:9wpd%=<sX55w_h}@@=I{t=ay<aU@@=I}T=ay<2@@=I})?C9:9au@9Cb]}DP~=x-fAZ(2Wl1=ay<aU@@=I}>5@d##Y+jTv|vV~EfFj]uNpn~FRfGdgaK!Z2&!a8a-Tb({E!acTbM*!a(DtY[yYd'%Y#sl[y*hHvh>Re5x2c{Z}.j4uCvcawRiMd+#X+_x&d!},<5RkX;2Hzw@x,gavfB-!{CcF&T#Roe;RodwWbBg5urRgaKvHC*_6Vz+<4opieuew&Rmq@d]&Y)X,T#X0Rh}<BqP=4qS9:ReMg/ujReNJw0!/<Jui%!bd{kawwnemRelAxUa?a3#*.&UX(Ya+a/RhvRnQ<o}9Wmtd-#Y&RgSRmw9;Rmxay=Rmyg-vaRmuxEhSrNu,v-voC!%(aR.a(a7+1Ro1>Ro5CE{A9b]{@;5x#eO{:g;urRi+KrNA!%(Ro3>Ro79;Ri_Ku@>{;&!x%gX|{KunA_+g5QRj/g3u5Rj#g>uERj%wio/xRhS&!,!#^1U}wba{8>>@=be}qC@:D5ba{7Ku+A&!}x?ba}t>>@=be}se(aA^^^Uat!b0#{pa+awUazbGa#aLb9bgaWac'a5TbS=Br!d1#`%scp_Jvl!#rT>Re0JvX&!VyN=H{Fcm#U&:pY=ReaJv2&!]h0=]nUJvG'!6Vy|=<r%JrM_=]h2@Wlud'#)U'Wf'b]{i=]h/Jvh!&~BpWg=v]RnMx+ny#'Nu;pVwjnu=]nwxJnx,T#`&Reqwjnt=]nvieu9vrRjLLuYwP(#+!th@wih5pX~Gr'g5v/Rh4KunA'!-CARnP@wwiN:Rm_9x'cvw>!|l=<saKvAA!0&3@q}>w^e1bp#&Re2Re3BDx7gH#T|f5H|eKuZ>!%(:qNAH{]Jv6!+3B2B9=b^{X<5<B92:E{ZLvhwA(a;a%!igQuyRmad+#Y}m@3Rh5d8#X'X*:AqUAHzmaxwbh<aXRnVcF}RT#Nw&cj#U(BWnug/vsRntdka)(a3+.Zb7aYYan1!bVa@Xa}[y^@b[{G=H{+hFu73Rj&Pv#5ReQcK%T#sig1v{Rj'Ku+D#'!t]~Grm~?rkKuMB!01d5#`'Vy.ta3Dtu~Hroc8#'{^45s85AwZbP&!#Rn!wghxWn#KvEA!)&2RlA2RlBx:h|#(T,=]j09Wobz>x]z/@awRoTd+#Y(az]hFhCrm4d,#Y+jTv|Q~EfMj]uNr|~FRfOdCa!Xa9_X#@<plJvf!%b`{(9;Rgwc;.!#2x7cw#T|UDb]|T5Ju={(!=@E{&Jv)&!Ab`{'awJvf!~*>>@=be{#KuY>!+&4Ezyi[ugv&RjIdea+T)#UXa&T-T&a!Rh9auRmW=]kLg5vuRn+g3u4Rn-Ow6ARn,hHus5xNk?#UX(U~)/g8v0RkD~AwkkF?Ri.OuNBwkkA?Ri/d|a2`a*^UYa.!aBTZaTa'Xa;!(!2!-a#b2[yC>6Vyq3[xr2Wi?g1rusVh%s?DtF~<5rbJs;%!DtBfswKtCj[uvuSsEu3RgVx3o:u+wN'*Zt;@3rd~Grh~?rfg8w)Lq)qE&-a%!>bI|`jWv0vV~EfCjTv|vV~Ef@j]uNpn~FRfBcK#T']gWNu7x,k7q4ai(0!hHv8<RhmkMu9vrsBuev/RhlCJvB!,g<v{wchh~@:Rhji[vrv{wchi~@:RhkdS&a5UY#Ta!RgPwwiI5BwciI~@:Rh`x'iJvj'!5]iJPu8Bwch]~@:Rhach)U#h3rp]gLh@t|Ax,hTq3ah!-(~@:Ro0Ou!5RhXj^v(pyw8unRhVd|)`,^UYas!a?/a2Z'a^Ta{Tb7Ta(a#!a,Wf&9sZ3DtAadamov=Bqt3[xig8vsRm~>waiL2b`{QJv*_Ouv2qgj<v]v2BqfdR'X*X#Y-@3qr~Gqv~?p6hHv-]glPup5Lq+q?_%*b_{qF{n9b^{rOu4ARhpKvCD!+&~Bqp:5Dbb}nwoiKl&unuTuBv]v+ueunaXRf0=Jvh!0nKufu8v1w&w7q%w&uHrz:Rgnj5w,uxDJq/(!hNw'5ReCk0s2u3w/w'5ReFd>Za&!*UaA=<wkgsRnSJv^!%Refifw3vyRgOKu_B'!,<]gkiiu:w&Rh<=C@a^<B57@2F{[<B5@aW:=3away9A5aW=<B=C@a^<B57@2F{Ie-#`(^^^bCara.b8aza6!/bZ,!adTbnTbOb+aFaS!aAT9@Wf~2Wli3Dtl2@d,#Y&RfnRfmJwJZtN~GqyJva&!VyMg<v~Rm%iXuJu3Rm9Jv[_=]ih9wlkDRkCd1#`(@Wg>2Wls3cH#T(@<Rj*=>Ri|b~'#23s9h<~El.d'#Y&Dtxi^rzvdRl#d*#U%(o|B2s`hJwSaxRmDKv4B&!1:Rmdd5#`'Vx}to~Hq{x'f1v3(!BA5ba|bJv_&!Wfug1v]ReIdO+U/Y#&G}-8wze=Rh{g1v]ReHg/uQRf/by#)ibQwERl/cH#T(@<Rj+=>Ri{cNu+vlax-!(#a0qa9<Rii2;;bU{H;x<i=&X#Rk`<4wwi=C9H~8xAI(Y#<azRi@45wXI<B9;5bb~7dL(X#Xa(+!aL6Vy{g5QqOau:5au2@ay547EzbxOcU(UX-T#Ta#:Cbb|A?wjh/b_|SOw6ARgtihr}u7Rhy<d1#T)X1@@=I|~=ay<2@@=aybb}Sj3vLv;<d,#Y(56H}A978H}@dGpvs@uAu`vcw9*!aFa+ai%(b!aXa8.a?a[ozWey=sU2@G}Nch&U#Rf_WexKu+D#'!t:~Gr`~?r^j]uNr|~FRg*j^psurwJt|RmcKv)@&!)7Rkv~Br[@wxfO:Rl3co#U'6Rezj_q#vIuavjRltwzeyh@vr5JqD0!>aY?C9:9au@9Cb]}9cl#U*5;5<H||jbuus1ucv&Rfvg1v~d/pppzqFr^a--a~!aMat1(hFv;Wiz@@=Izoj5uuv-7Rix~Cw`fk2WlVcZ#X,k)u3vWs@u2]ktg;wEx'fBq(_2Wg/jTv|vV~EfoJv]!15x'hzqG!(P~EfU~CRl_j6v(us5x4i-#T(2WmZ?C2F|d>Kq<aj1!*jTqIsBv=Wl`~Cw`fi2WlWj`v0u*~>RlR=c>Z,k#u3vWs@u2]kr<c1Z+jTqIsBv=Wla~Cw`fm2WlXdmb3!a{(arZa`bkTa%TbQTa-a9+c'!aM!/[yL=Bqug.w'RifhFvyDRj.g>vgwyk^9]k^Jv3_@WfbAARkhJw2_[x|JvB_wkoIRoKwkoJRoLd'(Y#<]gm=<9<H|yd'%_X#skDtb3awwqkgNulRkgdB#^',9:p'hJwSaxRmEBwVb8@4=H|qLu+w50&!)@3qs~?pU>Awwn;;Rn=c:Z'ARn<=<qwKvC@!/&~BqqJv6!&]eVb^z^xRge'/a%+^`#Sge}6<4Rn3=]n0Pw2>Rn8Jw0!&>Rn:>Rn6cY#a7+!a&=<wkaNw~h3z_c5Z{=wjh#=]nLKv^D!&)Vyz=bW|swYb<WetcG#T(2wxa@qVx@gD#Y&b^|V5JwG&!5bb|pg/w&RgD@x=kHs=uAvn!a%%/'+RmSRh694Ro`g-vaRmRhHv-]mlxCcS#`&ba~.5cD#Ta)P~=d,#Y(56H{>978H{Dd_#{2^Y%_+qbbb{6g3sERhsbU{?dfa.,`a(Xa<!aiX#(55RiG54RiHcI#T'WiU3RiVNvdwtfcRlKNvdd,#Y&RlHRlExQgf.1*^T'X#Sgf}6Wn4=]hfPrk>Rn7Jw0!&>Rn5>Rn9Lunw?&a2!,5<oq@@wqfdRlJj5Q~=d,#Y(~ARfcOuN]fdDKw;ay(}i!547E}j?cI#T(@5bV}iCbV}hdv(^^Tb?a40,b##Tbo!a*bR!a<b|a/!aKai!aU[yK=]o^g:v>ReGJwPZtK<7Rh+h<~El,Pv#5ReR@awwxjCg,ulRjDJv6&!]j!z?aQeeg>w=Sh<eeJw;!&axEzOg,Qosc!#*:wkeJ]eJ>x'h-u(!%Ro.w~h.zPdNZ(X,Ya![x{;9ReY;wkgxRiF:x?ap#Y&RmUg<s2Rkod]+UY0TZ'!a&A9sw<=bczLNvuw{gqzNhJwSaxRmCKuLay!#&s_Rf-55b^{uJvZa!!c%#(55Ri654wmiu5RiuawLu,vp!+}^%b_}Y9;wkgxba}o>A9:=b^}zKuh=a''!3awRk3c*'!#aHRk6c+Z&Rk5Rk4Jv)&!awRjSawd9*`#0?C2@EzMj8u<uJ5RmbjQrquJu3x,k>uq@_+=ayb^|W~ARkEOuN]k@7dhzV^X/X&a-#zRzSb`zXcJzTT#2WkVKvDBzW!%FzY9;5bbzWjQrquJu3Jw3%!b`zU=ayb^zQd:#X(T-a!6Vyywxh}=b]{Jg=u1RiAdGp~qHtzv!w(wA+a+a;<!aJaYai'anasb(=azRmV:Cbb{MLq2vb!%')RjuRjrRjtRjqx3jnqCw3!%')Rk(Rk+Rk&Rk)Lq2vb!%')Rj{RjxRjzRjwLq2vb!%')RjsRjpRjfRjex3jcqCw3!%')Rk'Rk*RjkRjl9<CbbzfOu4ARhxLq2vb!%')RjyRjvRjhRjgx=joq*uKvb!%')+-Rk.Rk%Rj~Rk-Rk#Rj}x=jdq*uKvb!%')+-Rk,Rk!Rj|RjmRjjRjidAq&qKs@uAv8Aa.'*-a@a&0!aM@a5[y73Dsy3Ds|3Dt):wxgI2sHJwJZt.~Gqxwsf0ikrzt}Rl0Jvy_[xj~HqzKv_A|D!&WfP8axRoVcf,U#k(v]v+ueunaXRf1Ju}'!g8u#Ri=jQw!sCunLprq>!,')~<5qeGzq9F{W=c##%s5au:5aU3CBE|;d4#X(D!a&6Vygx(b;#(=]ed?C2F{N<capoq2r[a&!aPa9,'Pw;5s:@@=I|,55w_h|@@=IzcP~=x'fCqB_2Wl2>aU@@=I|1OuNBc1Z+jTqIsBv=Wlc~Cw`fl2WlZ~AcTa%!Z+jTqIsBv=Wlb~Cw`fh2WlYk+uNqJsBv=WlSg,u3dca3#UXaMYa)TaB-=cM|7T#<bI}l5@B932:aV2G{BOuNBJq:|M!5Ezt=<B=C@a^<B57@2F{v>cB{/T#=ay<bI{3Jv6!a.6BKq0ah&+!5E}HP~Ef{978BaU@@=Iza<7d#.Y#978BaU@@=IzH~AJq0!(@@=IzG978BaU@@=IzFe,aU*Y&^^^bvJb,b:bFad!a,c2Ta>aL.bo6!a#CbTa'T#Re{2Wlh2@G{yg6t~Ro_NvdRfticuRQRllJv3&!x&c|zs@Jw3!%RflwpfkRlpKuL;%(!Re<@G|C2GzdhIvuBwgjAg-u0RjAKQB%!(GzZ@G|5NuuRl7d='T+Y#Vy[g<v~Rm!==G|>JvA!)@wma=]m1ifuaw&RmnLs@vT'!|/+[y,g:v>ReTJw1!#qX=x!eC{bLu+wT&)ZtZauq_~Graci&U#F|89:r_Lupvq!.)&2RlG8RfaC=x!eF{_h?rpWlmd&'!#X|&]k::xJey#`'T|+<E|&2@H|%dE#(^,g;u.RiEg6vjRiC9xCkA{O|zY#g=ucRmXKs0@!&*@G|m@awRknJuh!,3d(}gY}eJvj!%Rm):Jw3!%Rm+Rm-Ls0w(&!a(a#@b[|6cZ#X'7RkxWgAOu4ARn'dH'U#Y*Vz-Wm'CARm}d]*#a%^a*T'aK!a<9bV{PC=p*Jw4!&SgxcbB5r]idw(wBRmF7xFkt#&`(Rm/Rm8E|!JuY_9:Rl5=wrgr2:bbxd@xXfB(a*#T+!.X0X1Ta/a'T&RlDRfL>RlyARl9b[z[>RfZ:RlL:RfRwlg/ARl;9;RlxKv,A/!%7s69<74=BA5ba{-8Bde#`a<XaKYa1,a'P~=wxfB2bZ}}?C972@@=I}r8@55B9;5bb}G978B2@@=aybb}3j3vLv;<Jw3&!>Rfk=ayb^}4~Ad1#`*@@=aybb{w2@>==<bbz]dx+UY#^UaF!a9!bB'Ya1.!ajXa#%olRhD[y=3Dt#Ov5BrHKuMB%!(Rf^Wep~HrJwkiQjKr|~FRg)Ku+D#'!t5~GrF~?rDdV)UY,Z/_7RkuG{<~BrBg,rlsO:235B@bX}|d?a1!#`(6Vyn5@d##Y+jTv|vV~EfIj]uNpn~FRfH7Lq2vb1!a9-978BaU@@=Iz9978BbU}#~AJq0!(@@=Iz8978BaU@@=Iz7~AJQ|}!978BbU}!JvkaK!AdUa21-U#`a+(g/vsRn~Ou!5RPj:rmu9WhOjXuvvNr}:RhAj^v(pyw8unRn[kPr}p|u7vwv]RiSBd;pppzq@qHQa?(b.!a.a`@.|xa(hFv;Wiyj5uuv-7Riw~Cw`fg2WlU978BbU|wOuNBJqG!(P~EfD~CRlQcZ#X,k)u3vWs@u2]ksg;wEx'f@q1_2Wg.j]uNpn~FRfqJv]!15x'h{qG!(@@=IzK~CRl^j6v(us5x4i,#T(2WmY?C2F{1>Kq<aj1!*jTqIsBv=Wld~Cw`fj2Wl[j`v0u*~>RlT=c>Z,k#u3vWs@u2]kq<c1Z+jTqIsBv=Wle~Cw`fn2Wl]dn1#c(a(b^a2!b/bAT(bj!aDa7bu,a_a{c0!2T0g:v>ReD2@G{42@G{5~DpM~<5rc=Bx6i>{RT#RnI@zCx]y]z:2Jv[!zr5Awyk]9]k]dD(Y+X#6Vz.g=wKtgwhaCwgmTWj2Lu,w%_+/[y-B;b^xeg3u3Rj-2@bX{*KrJ<!+'@Wg(g?QRlC@Jv`!%b[zIwsfII}8JQ_@w|kW|=Jv(%!AqcOuNBJvEzh!bYzjLs@wP#(0!oy@>RkdJwMZtc3Dtd@BcG#T'9bWxg2@2Fznd*#Y+;2x'c}w<zizixNgwa#Z'U+!/!a'!a+w~g~z6wcn{Rn}wcnzRn|5Rh%=]nJg5vuRmvNvdRlvcprJu}w*az*a#!%.a.'Bot9qT]kj@Wg'ay2Gzv@Jv`!%b[zEwsfHI}1;ck#Ux`<Cbbx_Lu+w!a&0*!wko*wwo,So,}6Juqxf!E}PigQuyRm`d3(`#8>Rn%:A5B;bZ~%KvhCa!a2!x>k7#Uxb@b{#xaRk7Jw0!)>wwhlShl}6>wwhmShm}6CJvB!.x'hhvj{!!5Bwkhhbaz}x'hivjz~!5Bwkhibaz|xEhTrNu,v-vpD!a%&/)a3a.,%Ro2t[CE{)@3re9b]{%wjo09:rgc:Z&Ro6=<riifuaw&RmoKrNA!%(Ro4>Ro89;Ri`dSaL'UYzxZb)7Rka3xRhT&!,!#^1U}vbaz{>>@=be}yC@:D5bazzKu+A&!}{?ba}y>>@=be}wxBh[t`u~vJvr!%a!a()a,a0a4RoC=]o;Ju(!%RoGRhdwjh`=]oAg>w#Ro?g5vuRo=NvdRl|Ku]C.!&;RoEJvB!%RoORoMBx'h[v+_?w~h`}~5?w~hd~!xKh]oiptu-utv.vp!#%&a30a@a'a+(a/aOp(o~p!RoDJu(!%RoHRhewjha=]oBNvdRl}g>w#Ro@g5vuRo>c[#X']o<CauRoRAd-#Y':RkpauRoQKu]C.!&;RoFJvB!%RoNRoPBx'h]v+_?w~ha}t5?w~he}ue!/UbhYacXaW^Tc&a;b:a-c/#b&aja1(!cL+!bKbt!bmcRc9aIc?8[yW3Dtt94Rg`Jv}!&SiRMzBhEebShEMNuPRe>x7gL#TzuwjirRipc<Z&>on;>z=h-MSh.Mwqczx'a7vj&!>Re4@=ResJt__NuPRi*NuPRi)j]uNr|~FRfzKrJ>_+@Wfy@Wf]2WocKrJ<!+'@Wg%g/QRl@@Jv`!&awRl<wsfFIzgLu(w*!.*&ShBMwvhIRhI9;RhNx1hK'!#Sn]Mx1hK~0!#:2<H~7cNu+w7D*'1ZtW>Rn1~?rOc:Z&Rn2=<rQ<7wjh&=BSnLMc]#X(6Vz)w[b=a!U#9wzgMc3#&(RgMRitRis<x,gKt`ax!&+SioM=BSilMc3#&(RgKRinRimKurB,!&SiQMzBhDebShDM6BJQ!(P~Efx978B2@@=I}WLrJw!!,a*&@G}O@9wkibRid@@x'fKwC!&SlDMSfLMjUv~Q~EfKKv3@a+!(hFv-]mpx/hYZ(C5RiWz<o/MwkhY?So/M@x,gbvfB*&!SgEM:SoeeehFu3:Rgbda(,^TZa)X/7Sg[eb:2RgI~BrMC@wgkc:wwkcRerx3h(uUvK!&*,SnOM4Sh*MArRg;wHRh(x=h;rJvPwI!a4',a'0@Wg&=BSh/Mg>w=Rh=g3w*wwgGRgGcW(X#;Sg}M2Gzk@Jv`!&awRl=wsfGIz`dKZ*T'Y-:RhR7RhQg5u-p`j6v(us5d,#Y+~Awkia?RicOuNBwkibba}Ld6p~tyu_vbAa'a+!a/'a3aEa8a!>Sh,ebJv{!&Sh@ebSaReb9;SgwebNuPRi(NvdRl)NuPRi'hHu^<Rm^Jvv_@Wl(g;u1Si/ebKu'B&!*Sh?eb@Wl'z@aPeb95Si.ebcpputyvjB)!,&a+0a%ShAMWeK@G}C@WfJ9;RhMwvhH9w{ia}ix,hJvRA1(!zAn[MRhHx1hJ~*!#hFv(BSn[MBJQ!(@@=I~'978B2@@=I}2db.Ua<'X}+T#a0XaG2G}E;wkg|wuh!Rh!x,hZu,@)!&So0MVy)C5RiXACJvB!&5RiY5RiZg8w)cG}*T#2@bU}=KsA>(!a.3wkhZba~(x,h^u(A!&(SoCMRhb5Bz=h[eb?w~hb~6x,h_u(A!&(SoDMRhc5Bz=h]eb?w~hc~6e)aA1T#T,^^^c-bMb&blcPaP(a/!0!bA=b5c@a(!bfbrc#2afwmhARnjwchORnp2Wlf3DtsNvdRl-2@wpa<]m0bx(#:awRk2@Jw3!%RfhwpfgRlnKQB%!(G{V@G|'NuuRl6d='T+Y#VyUg<v~Rl~==G|<Jv+'!aYShC}6@B<5?ba~8@Jw3'!g2QRljhLrpWlOd+#Y'g.w'rIg>w*wgj@g-u0Rj@Lu+wT&)ZtUauq]~GrGci&U#F|39:rELrNvj!.%*RhCwunfw~nf~:9;Ri]>wtnhg;wHRnhx3hDs@v~!/+'@Wfr@9RkSNu&Rlo=@<5GzoKs0@_+@Wl+@awRkmJuh!-3d(}pY#qWJvj!%Rm(:Jw3!%Rm,Rm*de&!1U-U#`)Re;@G|.@9Ri82@wjfvRlq=@<5GzpLvOvr!).&2RlF8Rf`C=x!eE{.Jw3_g2QRlkhLrpWlPde(!#U{s,UXa*Ta'[y'g:v>ReS;x0PZ&RnlRnn~HrKJw1}f!=x!eB|2w]aP(#Xa&a*Ta.Ua2a7=]iOd'#Y&Ro&WnWg;u.RiDg6vjRiBNvdRlzhNvj]nYJuW_2Wm3x)kFze{9d])!a.!,Y01!#&aC!a3RndC=ox~BrC@2b^{pg,rlse7x'ksuq!%Rm.E{xidw(wBRmGx9o+)X#wwo-So-}69:Rl4@xSf@a#XZ'X)X,Ta(/ARl8b[xc>RfY:RlI:RfQwlg.ARl:9;Rlwdn'#^XafaQa1X1TaHTa)@b[{zcZ#X'7RkwWg@Ou4ARn&x)kG#{,g7u/RkGdH'U#Y*Vz'Wm&CARm|bx#(A]gUbUzJj9Q~=d,#Y(56H}l978H{U7d,0#U*2>ABb_xZ978BbU{e~AJQ{g!978BbU{hxMh?ad{oUYZ.x1h?{l!#:2<H{mx3n[t{vl!,&a%3Ro(z=iS}6ARnr=Bwsn^wvn`Rnbd`*T}B0!#^X'BG{c9b]{a>>@=be}F?JvS!&BG{d7BG}(Bde#`a1X,Ya@!a'P~=wxf@2bZ}I56B2@@=aybb}08@55B9;5bb}<j3vLv;<Jw3&!>Rfg=ayb^}&OuNBKuLA!)a!P~=x#fD{f2@>==<bbzl?C972@@=Ix^d6rSu,v7w*C(0a)a6#B+a%!sQ[y?3Dt%3[xn~<5rLOu!5p@Ku+D#'!t7~GrP~?rNKvlaya7'!h+v-5qMg=t|cd,U#5AAaa5Abb{S@52B5@a[@52B5Gx[iXueu;d<#`a(!/549C;ag>23ExY5@Dah89b^~689Jv)!~2b[~1Lv'w(%*!a#bX|aPrmawRe]keu7uhv-q6rxu,q`xTo]/a5aU!bNaDXbi!b-!ao!b<bwA!#5@B932:aV2G|:d-)Y#hJrL>RhG<7@C5<H|_=Cau:5aj5@B932:bJ|ng>vIbs)#?C2F|9jPv0w.vISh-MKvUaz(.!9ABbb|[5;5<H|Eg>unwfh;9:4E|YjQsBt|vjx'hYq3!(?C2F|J:2<BaY?C2F|GOu!5x,g|p{ah!-(?C2F|c9:4E|OjXuvvNr}:Rh&i[w*t|cd+U#jJvsu)vsSn~Mkfrmu9p}u7vwv]So!McW#Xa!ax5@A5aY:5;5<H|>kJv~vYrquJu3x4ib#T)2@SmZM?C2F|Bj:rmu9@xPhI(a*a#U#`a3-5Abb|L~@:RhK9:4E|0@52B5G|#C::aY?C2F|-:2<BaY?C2F|.5Jvk!a)javYrquJu3x4ia#T)2@SmYM?C2F|HAxPhH(!a#U#`a*-5Abb|4~@:RhJ9:4E|R@52B5G|F:2<BaY?C2F|Sc^#Xa2j=Qq5CJvB!-g<v{z;hhM?C2F|Zi[vrv{z;hiM?C2F|XKsA>!a)-g<v{z;h[eb?C2F|]i[vrv{z;h]eb?C2F|^iZu.vix,hZq3ah!.(?C2F|QOu!5ShXM:2<BaY?C2F|P",13494,2713,49,25,61),T;(function(e){e[e.VALUE_LENGTH=49152]=`VALUE_LENGTH`,e[e.FLAG13=8192]=`FLAG13`,e[e.BRANCH_LENGTH=8064]=`BRANCH_LENGTH`,e[e.JUMP_TABLE=127]=`JUMP_TABLE`,e[e.VALUE_MASK=8191]=`VALUE_MASK`})(T||(T={}));function E(e){"@babel/helpers - typeof";return E=typeof Symbol==`function`&&typeof Symbol.iterator==`symbol`?function(e){return typeof e}:function(e){return e&&typeof Symbol==`function`&&e.constructor===Symbol&&e!==Symbol.prototype?`symbol`:typeof e},E(e)}function de(e,t){if(E(e)!=`object`||!e)return e;var n;if(typeof Symbol<`u`&&(n=e[Symbol.toPrimitive])!==void 0){var r=n.call(e,t||`default`);if(E(r)!=`object`)return r;throw TypeError(`@@toPrimitive must return a primitive value.`)}return(t===`string`?String:Number)(e)}function fe(e){var t=de(e,`string`);return E(t)==`symbol`?t:t+``}function D(e,t,n){return(t=fe(t))in e?Object.defineProperty(e,t,{value:n,enumerable:!0,configurable:!0,writable:!0}):e[t]=n,e}var O;(function(e){e[e.AMP=38]=`AMP`,e[e.NUM=35]=`NUM`,e[e.SEMI=59]=`SEMI`,e[e.EQUALS=61]=`EQUALS`,e[e.ZERO=48]=`ZERO`,e[e.NINE=57]=`NINE`,e[e.LOWER_A=97]=`LOWER_A`,e[e.LOWER_X=120]=`LOWER_X`})(O||(O={}));var pe=32,me=21,he=2097151,ge=2047,_e=0;function ve(e){let t=e>>>me;return t===ge?_e:t}function ye(e){return e-O.ZERO>>>0<=9}function be(e){return(e|pe)-O.LOWER_A>>>0<=5}function xe(e){return(e|pe)-O.LOWER_A>>>0<=25}function Se(e){return e===O.EQUALS||xe(e)||ye(e)}var Ce;(function(e){e[e.EntityStart=0]=`EntityStart`,e[e.NumericStart=1]=`NumericStart`,e[e.NumericDecimal=2]=`NumericDecimal`,e[e.NumericHex=3]=`NumericHex`,e[e.NamedEntity=4]=`NamedEntity`})(Ce||(Ce={}));var we;(function(e){e[e.Legacy=0]=`Legacy`,e[e.Strict=1]=`Strict`,e[e.Attribute=2]=`Attribute`})(we||(we={}));function Te(e,t,n,r){let i=(t&T.BRANCH_LENGTH)>>7,a=t&T.JUMP_TABLE;if(a){if(i===0)return r===a?n:-1;let t=r-a;if(t>>>0>=i)return-1;let o=e[n+t];return o===0?-1:n+i+o-1&65535}if(i===0)return-1;let o=i+1>>1,s=n+o+i;for(let t=0;t<i;t++){let i=e[n+(t>>1)]>>((t&1)<<3)&255;if(i===r)return s+e[n+o+t]&65535;if(i>r)return-1}return-1}function Ee(e,t,n){return n===1?String.fromCharCode(e[t]&T.VALUE_MASK):n===2?String.fromCharCode(e[t+1]):String.fromCharCode(e[t+1],e[t+2])}function De(e,t,n){let r=t+1,i=0,a=r;if(r<n&&(e.charCodeAt(r)|pe)===O.LOWER_X)for(r+=1,a=r;r<n;){let t=e.charCodeAt(r);if(ye(t))i=i*16+(t-O.ZERO);else if(be(t))i=i*16+((t|pe)-O.LOWER_A+10);else break;r+=1}else for(;r<n;){let t=e.charCodeAt(r)-O.ZERO;if(t>>>0>9)break;i=i*10+t,r+=1}if(r===a)return 0;r<n&&e.charCodeAt(r)===O.SEMI&&(r+=1),i>1114111&&(i=1114112);let o=r-t;return o>=ge&&(_e=o,o=ge),o<<me|i}function Oe(e,t,n){let r=ue,i=e.indexOf(`&`);if(i<0)return e;let a=e.length,o=0,s=``,c=r[0],l=c&T.JUMP_TABLE,u=(c&T.BRANCH_LENGTH)>>7;do{let c=i+1,d=e.charCodeAt(c),f,p;if(d===O.NUM){let n=De(e,c,a);f=ve(n),t&&f>0&&e.charCodeAt(c+f-1)!==O.SEMI&&(f=0),p=f===0?``:ce(n&he)}else if(xe(d)){f=0,p=``;let n=d-l,i;if(n>>>0<u){let e=r[1+n];i=e===0?-1:u+e&65535}else i=-1;let o=0,s=0,m=i<0?0:r[i],h=c+1;e:for(;h<a;){for(;(m&(T.VALUE_LENGTH|T.FLAG13))===0&&(m&T.JUMP_TABLE)!==0;){let t=m&T.JUMP_TABLE,n=(m&T.BRANCH_LENGTH)>>7;if(n===0){if(e.charCodeAt(h)!==t)break e;i+=1}else{let a=e.charCodeAt(h)-t;if(a>>>0>=n)break e;let o=r[i+1+a];if(o===0)break e;i=i+n+o&65535}if(m=r[i],h+=1,h>=a)break e}if((m&(T.VALUE_LENGTH|T.FLAG13))===T.FLAG13){let t=(m&T.BRANCH_LENGTH)>>7;if(e.charCodeAt(h)!==(m&T.JUMP_TABLE))break;h+=1;let n=t-1,a=i+1,o=0;for(;o+1<n;o+=2){let t=r[a];if(e.charCodeAt(h)!==(t&255)||(h+=1,e.charCodeAt(h)!==(t>>8&255)))break e;h+=1,a+=1}if(o<n){if(e.charCodeAt(h)!==(r[a]&255))break;h+=1}i+=1+(t>>1),m=r[i];continue}let n=m>>>14,l=e.charCodeAt(h);if(n!==0){if(l===O.SEMI){f=h-c+1,p=n===1?String.fromCharCode(m&T.VALUE_MASK):Ee(r,i,n);break}if(!t&&(m&T.FLAG13)===0&&(f=h-c,o=i,s=n),n===1)break}let u=Te(r,m,i+(n||1),l);if(u<0)break;i=u,m=r[i],h+=1}if(p===``){let e=m>>>14;e!==0&&!t&&(m&T.FLAG13)===0&&(f=h-c,o=i,s=e),f>0&&(p=Ee(r,o,s))}}else f=0,p=``;f===0||n&&d!==O.NUM&&e.charCodeAt(c+f-1)!==O.SEMI&&c+f<a&&Se(e.charCodeAt(c+f))?i=c:(o<i&&(s+=e.slice(o,i)),s+=p,i=o=c+f),e.charCodeAt(i)!==O.AMP&&(i=e.indexOf(`&`,i))}while(i>=0);return s+e.slice(o)}function ke(e){return Oe(e,!0,!1)}var Ae=t({arrayReplaceAt:()=>Me,asciiTrim:()=>L,callable:()=>je,escapeHtml:()=>j,escapeRE:()=>We,fromCodePoint:()=>k,isMdAsciiPunct:()=>F,isPunctChar:()=>Ge,isPunctCharCode:()=>P,isSpace:()=>M,isValidEntityCode:()=>Ne,isWhiteSpace:()=>N,lib:()=>qe,normalizeReference:()=>I,unescapeAll:()=>A,unescapeMd:()=>Re});function je(e){let t=function(...n){return Reflect.construct(e,n,new.target&&new.target!==t?new.target:e)};return Object.defineProperty(t,"name",{value:e.name}),Object.setPrototypeOf(t,e),t.prototype=e.prototype,t}function Me(e,t,n){return[].concat(e.slice(0,t),n,e.slice(t+1))}function Ne(e){return!(e>=55296&&e<=57343||e>=64976&&e<=65007||(e&65535)==65535||(e&65535)==65534||e>=0&&e<=8||e===11||e>=14&&e<=31||e>=127&&e<=159||e>1114111)}function k(e){if(e>65535){e-=65536;let t=55296+(e>>10),n=56320+(e&1023);return String.fromCharCode(t,n)}return String.fromCharCode(e)}var Pe=/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g,Fe=RegExp(`${Pe.source}|&([a-z#][a-z0-9]{1,31});`,`gi`),Ie=/^#((?:x[a-f0-9]{1,8}|[0-9]{1,8}))$/i;function Le(e,t){if(t.charCodeAt(0)===35&&Ie.test(t)){let n=t[1].toLowerCase()===`x`?parseInt(t.slice(2),16):parseInt(t.slice(1),10);return Ne(n)?k(n):e}let n=ke(e);return n===e?e:n}function Re(e){return e.indexOf(`\\`)<0?e:e.replace(Pe,`$1`)}function A(e){return e.indexOf(`\\`)<0&&e.indexOf(`&`)<0?e:e.replace(Fe,function(e,t,n){return t||Le(e,n)})}var ze=/[&<>"]/,Be=/[&<>"]/g,Ve={"&":`&amp;`,"<":`&lt;`,">":`&gt;`,'"':`&quot;`};function He(e){return Ve[e]}function j(e){return ze.test(e)?e.replace(Be,He):e}var Ue=/[.?*+^$[\]\\(){}|-]/g;function We(e){return e.replace(Ue,`\\$&`)}function M(e){switch(e){case 9:case 32:return!0}return!1}function N(e){if(e>=8192&&e<=8202)return!0;switch(e){case 9:case 10:case 11:case 12:case 13:case 32:case 160:case 5760:case 8239:case 8287:case 12288:return!0}return!1}function Ge(e){return ne.test(e)||re.test(e)}function P(e){return e<128?F(e):Ge(k(e))}function F(e){switch(e){case 33:case 34:case 35:case 36:case 37:case 38:case 39:case 40:case 41:case 42:case 43:case 44:case 45:case 46:case 47:case 58:case 59:case 60:case 61:case 62:case 63:case 64:case 91:case 92:case 93:case 94:case 95:case 96:case 123:case 124:case 125:case 126:return!0;default:return!1}}function I(e){return e=L(e).replace(/[ \t\n\r]+/g,` `),e.toLowerCase().toUpperCase()}function Ke(e){return e===32||e===9||e===10||e===13}function L(e){let t=0;for(;t<e.length&&Ke(e.charCodeAt(t));t++);let n=e.length-1;for(;n>=t&&Ke(e.charCodeAt(n));n--);return e.slice(t,n+1)}var qe={mdurl:x,ucmicro:S};function Je(e,t,n){let r,i,a,o,s=e.posMax,c=e.pos;for(e.pos=t+1,r=1;e.pos<s;){if(a=e.src.charCodeAt(e.pos),a===93&&(r--,r===0)){i=!0;break}if(o=e.pos,e.md.inline.skipToken(e),a===91){if(o===e.pos-1)r++;else if(n)return e.pos=c,-1}}let l=-1;return i&&(l=e.pos),e.pos=c,l}function Ye(e,t,n){let r,i=t,a={ok:!1,pos:0,str:``};if(e.charCodeAt(i)===60){for(i++;i<n;){if(r=e.charCodeAt(i),r===10||r===60)return a;if(r===62)return a.pos=i+1,a.str=A(e.slice(t+1,i)),a.ok=!0,a;r===92&&i+1<n&&F(e.charCodeAt(i+1))?i+=2:i++}return a}let o=0;for(;i<n&&(r=e.charCodeAt(i),!(r===32||r<32||r===127));)if(r===92&&i+1<n&&F(e.charCodeAt(i+1)))i+=2;else{if(r===40&&(o++,o>32))return a;if(r===41){if(o===0)break;o--}i++}return t===i||o!==0||(a.str=A(e.slice(t,i)),a.pos=i,a.ok=!0),a}function Xe(e,t,n,r){let i,a=t,o={ok:!1,can_continue:!1,pos:0,str:``,marker:0};if(r)o.str=r.str,o.marker=r.marker;else{if(a>=n)return o;let r=e.charCodeAt(a);if(r!==34&&r!==39&&r!==40)return o;t++,a++,r===40&&(r=41),o.marker=r}for(;a<n;){if(i=e.charCodeAt(a),i===o.marker)return o.pos=a+1,o.str+=A(e.slice(t,a)),o.ok=!0,o;if(i===40&&o.marker===41)return o;i===92&&a+1<n&&a++,a++}return o.can_continue=!0,o.str+=A(e.slice(t,a)),o}var Ze=t({parseLinkDestination:()=>Ye,parseLinkLabel:()=>Je,parseLinkTitle:()=>Xe}),R=class{constructor(e,t,n){this.map=null,this.level=0,this.children=null,this.content=``,this.markup=``,this.info=``,this.block=!1,this.hidden=!1,this.type=e,this.tag=t,this.attrs=null,this.nesting=n,this.meta=null}attrIndex(e){if(!this.attrs)return-1;let t=this.attrs;for(let n=0,r=t.length;n<r;n++)if(t[n][0]===e)return n;return-1}attrPush(e){this.attrs?this.attrs.push(e):this.attrs=[e]}attrSet(e,t){let n=this.attrIndex(e),r=[e,t];n<0?this.attrPush(r):this.attrs[n]=r}attrGet(e){let t=this.attrIndex(e),n=null;return t>=0&&(n=this.attrs[t][1]),n}attrJoin(e,t){let n=this.attrIndex(e);n<0?this.attrPush([e,t]):this.attrs[n][1]=`${this.attrs[n][1]} ${t}`}},z=class{constructor(){D(this,`__rules__`,[]),D(this,`__cache__`,null)}__find__(e){for(let t=0;t<this.__rules__.length;t++)if(this.__rules__[t].name===e)return t;return-1}__compile__(){let e=new Set;this.__rules__.forEach(t=>{t.enabled&&t.alt.forEach(t=>{t&&e.add(t)})}),this.__cache__=Object.create(null),this.__cache__[``]=[],this.__rules__.forEach(e=>{e.enabled&&this.__cache__[``].push(e.fn)}),e.forEach(e=>{this.__cache__[e]=[],this.__rules__.forEach(t=>{t.enabled&&t.alt.indexOf(e)>=0&&this.__cache__[e].push(t.fn)})})}at(e,t,n={}){let r=this.__find__(e);if(r===-1)throw Error(`Parser rule not found: ${e}`);this.__rules__[r].fn=t,this.__rules__[r].alt=n.alt||[],this.__cache__=null}before(e,t,n,r={}){let i=this.__find__(e);if(i===-1)throw Error(`Parser rule not found: ${e}`);this.__rules__.splice(i,0,{name:t,enabled:!0,fn:n,alt:r.alt||[]}),this.__cache__=null}after(e,t,n,r={}){let i=this.__find__(e);if(i===-1)throw Error(`Parser rule not found: ${e}`);this.__rules__.splice(i+1,0,{name:t,enabled:!0,fn:n,alt:r.alt||[]}),this.__cache__=null}push(e,t,n={}){this.__rules__.push({name:e,enabled:!0,fn:t,alt:n.alt||[]}),this.__cache__=null}enable(e,t=!1){Array.isArray(e)||(e=[e]);let n=[];return e.forEach(e=>{let r=this.__find__(e);if(r<0){if(t)return;throw Error(`Rules manager: invalid rule name ${e}`)}this.__rules__[r].enabled=!0,n.push(e)}),this.__cache__=null,n}enableOnly(e,t=!1){Array.isArray(e)||(e=[e]),this.__rules__.forEach(e=>{e.enabled=!1}),this.enable(e,t)}disable(e,t=!1){Array.isArray(e)||(e=[e]);let n=[];return e.forEach(e=>{let r=this.__find__(e);if(r<0){if(t)return;throw Error(`Rules manager: invalid rule name ${e}`)}this.__rules__[r].enabled=!1,n.push(e)}),this.__cache__=null,n}getRules(e){return this.__cache__||this.__compile__(),this.__cache__[e]||[]}},B={};B.code_inline=function(e,t,n,r,i){let a=e[t];return`<code${i.renderAttrs(a)}>${j(a.content)}</code>`},B.code_block=function(e,t,n,r,i){let a=e[t];return`<pre${i.renderAttrs(a)}><code>${j(e[t].content)}</code></pre>\n`},B.fence=function(e,t,n,r,i){let a=e[t],o=a.info?A(a.info).trim():``,s=``,c=``;if(o){let e=o.split(/(\s+)/g);s=e[0],c=e.slice(2).join(``)}let l;if(l=n.highlight&&n.highlight(a.content,s,c)||j(a.content),l.indexOf(`<pre`)===0)return l+`
`;if(o){let e=a.attrIndex(`class`),t=a.attrs?a.attrs.slice():[];e<0?t.push([`class`,`${n.langPrefix}${s}`]):(t[e]=[t[e][0],t[e][1]],t[e][1]+=` ${n.langPrefix}${s}`);let r={attrs:t};return`<pre><code${i.renderAttrs(r)}>${l}</code></pre>\n`}return`<pre><code${i.renderAttrs(a)}>${l}</code></pre>\n`},B.image=function(e,t,n,r,i){let a=e[t];return a.attrs[a.attrIndex(`alt`)][1]=i.renderInlineAsText(a.children,n,r),i.renderToken(e,t,n)},B.hardbreak=function(e,t,n){return n.xhtmlOut?`<br />
`:`<br>
`},B.softbreak=function(e,t,n){return n.breaks?n.xhtmlOut?`<br />
`:`<br>
`:`
`},B.text=function(e,t){return j(e[t].content)},B.html_block=function(e,t){return e[t].content},B.html_inline=function(e,t){return e[t].content};var Qe=class{constructor(){D(this,`rules`,Object.assign({},B))}renderAttrs(e){let t,n,r;if(!e.attrs)return``;for(r=``,t=0,n=e.attrs.length;t<n;t++)r+=` ${j(e.attrs[t][0])}="${j(String(e.attrs[t][1]))}"`;return r}renderToken(e,t,n){let r=e[t],i=``;if(r.hidden)return``;let a=t-1;for(;a>=0&&e[a].hidden&&e[a].nesting===0;)a--;r.block&&r.nesting!==-1&&a>=0&&e[a].hidden&&e[a].nesting===-1&&(i+=`
`),i+=(r.nesting===-1?`</`:`<`)+r.tag,i+=this.renderAttrs(r),r.nesting===0&&n.xhtmlOut&&(i+=` /`);let o=!1;if(r.block&&(o=!0,r.nesting===1)){let n=t+1;for(;n<e.length&&e[n].hidden&&e[n].nesting===0;)n++;if(n<e.length){let t=e[n];(t.type===`inline`||t.hidden||t.nesting===-1&&t.tag===r.tag)&&(o=!1)}}return i+=o?`>
`:`>`}renderInline(e,t,n){let r=``,i=this.rules;for(let a=0,o=e.length;a<o;a++){let o=e[a].type;i[o]===void 0?r+=this.renderToken(e,a,t):r+=i[o](e,a,t,n,this)}return r}renderInlineAsText(e,t,n){let r=``;for(let i=0,a=e.length;i<a;i++)switch(e[i].type){case`text`:case`code_inline`:r+=e[i].content;break;case`image`:r+=this.renderInlineAsText(e[i].children,t,n);break;case`html_inline`:case`html_block`:r+=e[i].content;break;case`softbreak`:case`hardbreak`:r+=`
`}return r}render(e,t,n){let r=``,i=this.rules;for(let a=0,o=e.length;a<o;a++){let o=e[a].type;o===`inline`?r+=this.renderInline(e[a].children,t,n):i[o]===void 0?r+=this.renderToken(e,a,t):r+=i[o](e,a,t,n,this)}return r}},$e=class{constructor(e,t,n){D(this,`tokens`,[]),D(this,`inlineMode`,!1),D(this,`Token`,R),this.src=e,this.env=n,this.md=t}},et=/\r\n?/g,tt=/\0/g;function nt(e){let t=e.src;t.indexOf(`\r`)>=0&&(t=t.replace(et,`
`)),t.indexOf(`\0`)>=0&&(t=t.replace(tt,`�`)),e.src=t}function rt(e){let t;e.inlineMode?(t=new e.Token(`inline`,``,0),t.content=e.src,t.map=[0,1],t.children=[],e.tokens.push(t)):e.md.block.parse(e.src,e.md,e.env,e.tokens)}function it(e){let t=e.tokens,n=0;for(let e=0;e<t.length;e++)t[e].type!==`reference_definition`&&(e!==n&&(t[n]=t[e]),n++);t.length!==n&&(t.length=n)}function at(e){var t;let n=e.tokens;(t=e.env)!=null&&t.references&&(e.env.referenceBudget=Math.max(1e5,e.src.length));for(let t=0,r=n.length;t<r;t++){let r=n[t];r.type===`inline`&&e.md.inline.parse(r.content,e.md,e.env,r.children)}}function ot(e){return/^<a[>\s]/i.test(e)}function st(e){return/^<\/a\s*>/i.test(e)}function ct(e){let t=e.tokens;if(e.md.options.linkify)for(let n=0,r=t.length;n<r;n++){if(t[n].type!==`inline`||!e.md.linkify.test(t[n].content))continue;let r=t[n].children,i=[],a=0;for(let t=r.length-1;t>=0;t--){let n=r[t];if(n.type===`link_close`)for(t--;r[t].level!==n.level&&r[t].type!==`link_open`;)t--;else if(n.type===`html_inline`&&(ot(n.content)&&a>0&&a--,st(n.content)&&a++),!(a>0)&&n.type===`text`&&e.md.linkify.test(n.content)){let a=n.content,o=e.md.linkify.match(a),s=[],c=n.level,l=0;o.length>0&&o[0].index===0&&t>0&&r[t-1].type===`text_special`&&(o=o.slice(1));for(let t=0;t<o.length;t++){let n=o[t].url,r=e.md.normalizeLink(n);if(!e.md.validateLink(r))continue;let i=o[t].text;i=o[t].schema?o[t].schema===`mailto:`&&!/^mailto:/i.test(i)?e.md.normalizeLinkText(`mailto:${i}`).replace(/^mailto:/,``):e.md.normalizeLinkText(i):e.md.normalizeLinkText(`http://${i}`).replace(/^http:\/\//,``);let u=o[t].index;if(u>l){let t=new e.Token(`text`,``,0);t.content=a.slice(l,u),t.level=c,s.push(t)}let d=new e.Token(`link_open`,`a`,1);d.attrs=[[`href`,r]],d.level=c++,d.markup=`linkify`,d.info=`auto`,s.push(d);let f=new e.Token(`text`,``,0);f.content=i,f.level=c,s.push(f);let p=new e.Token(`link_close`,`a`,-1);p.level=--c,p.markup=`linkify`,p.info=`auto`,s.push(p),l=o[t].lastIndex}if(l<a.length){let t=new e.Token(`text`,``,0);t.content=a.slice(l),t.level=c,s.push(t)}i.push({index:t,nodes:s})}}if(i.length>0){let e=r.length;for(let t of i)e+=t.nodes.length-1;let a=Array(e),o=0,s=0;i.reverse();for(let e=0;e<r.length;e++){let t=i[o];if((t==null?void 0:t.index)===e){for(let e of t.nodes)a[s++]=e;o++}else a[s++]=r[e]}t[n].children=a}}}var lt=/\+-|\.\.|\?\?\?\?|!!!!|,,|--/,ut=/\((c|tm|r)\)/i,dt=/\((c|tm|r)\)/gi,ft={c:`©`,r:`®`,tm:`™`};function pt(e,t){return ft[t.toLowerCase()]}function mt(e){let t=0;for(let n=e.length-1;n>=0;n--){let r=e[n];r.type===`text`&&!t&&(r.content=r.content.replace(dt,pt)),r.type===`link_open`&&r.info===`auto`&&t--,r.type===`link_close`&&r.info===`auto`&&t++}}function ht(e){let t=0;for(let n=e.length-1;n>=0;n--){let r=e[n];r.type===`text`&&!t&&lt.test(r.content)&&(r.content=r.content.replace(/\+-/g,`±`).replace(/\.{2,}/g,`…`).replace(/([?!])…/g,`$1..`).replace(/([?!]){4,}/g,`$1$1$1`).replace(/,{2,}/g,`,`).replace(/(^|[^-])---(?=[^-]|$)/gm,`$1—`).replace(/(^|\s)--(?=\s|$)/gm,`$1–`).replace(/(^|[^-\s])--(?=[^-\s]|$)/gm,`$1–`)),r.type===`link_open`&&r.info===`auto`&&t--,r.type===`link_close`&&r.info===`auto`&&t++}}function gt(e){let t;if(e.md.options.typographer)for(t=e.tokens.length-1;t>=0;t--)e.tokens[t].type===`inline`&&(ut.test(e.tokens[t].content)&&mt(e.tokens[t].children),lt.test(e.tokens[t].content)&&ht(e.tokens[t].children))}var _t=/['"]/,vt=/['"]/g,yt=`’`,bt=1e3;function xt(e,t,n){for(;e.length>n;){let n=e.pop();n.isSingleQuote?t.single=n.prevSameQuoteIdx:t.double=n.prevSameQuoteIdx}}function V(e,t,n,r){e[t]||(e[t]=[]),e[t].push({pos:n,ch:r})}function St(e,t){let n=``,r=0;t.sort((e,t)=>e.pos-t.pos);for(let i=0;i<t.length;i++){let a=t[i];n+=e.slice(r,a.pos)+a.ch,r=a.pos+1}return n+e.slice(r)}function Ct(e,t){let n,r=[],i={single:-1,double:-1},a={};for(let o=0;o<e.length;o++){let s=e[o],c=e[o].level;for(n=r.length-1;n>=0&&!(r[n].level<=c);n--);if(xt(r,i,n+1),s.type!==`text`)continue;let l=s.content,u=0,d=l.length;for(;u<d;){vt.lastIndex=u;let s=vt.exec(l);if(!s)break;let f=!0,p=!0;u=s.index+1;let m=s[0]===`'`,h=32;if(s.index-1>=0)h=l.charCodeAt(s.index-1);else for(n=o-1;n>=0&&e[n].type!==`softbreak`&&e[n].type!==`hardbreak`;n--)if(e[n].content){h=e[n].content.charCodeAt(e[n].content.length-1);break}let g=32;if(u<d)g=l.charCodeAt(u);else for(n=o+1;n<e.length&&e[n].type!==`softbreak`&&e[n].type!==`hardbreak`;n++)if(e[n].content){g=e[n].content.charCodeAt(0);break}let _=P(h),v=P(g),y=N(h),b=N(g);if(b?f=!1:v&&(y||_||(f=!1)),y?p=!1:_&&(b||v||(p=!1)),g===34&&s[0]===`"`&&h>=48&&h<=57&&(p=f=!1),f&&p&&(f=_,p=v),!f&&!p)m&&V(a,o,s.index,yt);else{if(p&&(n=m?i.single:i.double,n>=0&&r[n].level===c)){let e=r[n],c,l;m?(c=t.md.options.quotes[2],l=t.md.options.quotes[3]):(c=t.md.options.quotes[0],l=t.md.options.quotes[1]),V(a,o,s.index,l),V(a,e.tokenIdx,e.contentPos,c),xt(r,i,n);continue}if(f){if(r.length>=bt)return;r.push({tokenIdx:o,contentPos:s.index,isSingleQuote:m,level:c,prevSameQuoteIdx:m?i.single:i.double}),m?i.single=r.length-1:i.double=r.length-1}else p&&m&&V(a,o,s.index,yt)}}}Object.keys(a).forEach(function(t){let n=Number(t);e[n].content=St(e[n].content,a[t])})}function wt(e){if(e.md.options.typographer)for(let t=e.tokens.length-1;t>=0;t--)e.tokens[t].type===`inline`&&_t.test(e.tokens[t].content)&&Ct(e.tokens[t].children,e)}function Tt(e){let t,n,r=e.length;for(t=0;t<r;t++)e[t].type===`text_special`&&(e[t].type=`text`);for(t=n=0;t<r;t++)e[t].type===`text`&&t+1<r&&e[t+1].type===`text`?e[t+1].content=e[t].content+e[t+1].content:(t!==n&&(e[n]=e[t]),n++);t!==n&&(e.length=n)}function Et(e){let t,n,r=e.tokens,i=r.length;for(let e=0;e<i;e++){if(r[e].type!==`inline`)continue;let i=r[e].children,a=i.length;for(t=0;t<a;t++)i[t].type===`text_special`&&(i[t].type=`text`),i[t].children&&Tt(i[t].children);for(t=n=0;t<a;t++)i[t].type===`text`&&t+1<a&&i[t+1].type===`text`?i[t+1].content=i[t].content+i[t+1].content:(t!==n&&(i[n]=i[t]),n++);t!==n&&(i.length=n)}}var Dt=[[`normalize`,nt],[`block`,rt],[`strip_references`,it],[`inline`,at],[`linkify`,ct],[`replacements`,gt],[`smartquotes`,wt],[`text_join`,Et]],Ot=class{constructor(){D(this,`ruler`,new z),D(this,`State`,$e);for(let e=0;e<Dt.length;e++)this.ruler.push(Dt[e][0],Dt[e][1])}process(e){let t=this.ruler.getRules(``);for(let n=0,r=t.length;n<r;n++)t[n](e)}},kt=class{constructor(e,t,n,r){D(this,`bMarks`,[]),D(this,`eMarks`,[]),D(this,`tShift`,[]),D(this,`sCount`,[]),D(this,`bsCount`,[]),D(this,`blkIndent`,0),D(this,`line`,0),D(this,`lineMax`,0),D(this,`tight`,!1),D(this,`listIndent`,-1),D(this,`afterReference`,!1),D(this,`parentType`,`root`),D(this,`level`,0),D(this,`Token`,R),this.src=e,this.md=t,this.env=n,this.tokens=r;let i=this.src;for(let e=0,t=0,n=0,r=0,a=i.length,o=!1;t<a;t++){let s=i.charCodeAt(t);if(!o){if(M(s)){n++,s===9?r+=4-r%4:r++;continue}o=!0}(s===10||t===a-1)&&(s!==10&&t++,this.bMarks.push(e),this.eMarks.push(t),this.tShift.push(n),this.sCount.push(r),this.bsCount.push(0),o=!1,n=0,r=0,e=t+1)}this.bMarks.push(i.length),this.eMarks.push(i.length),this.tShift.push(0),this.sCount.push(0),this.bsCount.push(0),this.lineMax=this.bMarks.length-1}push(e,t,n){let r=new R(e,t,n);return r.block=!0,n<0&&this.level--,r.level=this.level,n>0&&this.level++,this.tokens.push(r),r}isEmpty(e){return this.bMarks[e]+this.tShift[e]>=this.eMarks[e]}skipEmptyLines(e){for(let t=this.lineMax;e<t&&!(this.bMarks[e]+this.tShift[e]<this.eMarks[e]);e++);return e}skipSpaces(e){for(let t=this.src.length;e<t&&M(this.src.charCodeAt(e));e++);return e}skipSpacesBack(e,t){if(e<=t)return e;for(;e>t;)if(!M(this.src.charCodeAt(--e)))return e+1;return e}skipChars(e,t){for(let n=this.src.length;e<n&&this.src.charCodeAt(e)===t;e++);return e}skipCharsBack(e,t,n){if(e<=n)return e;for(;e>n;)if(t!==this.src.charCodeAt(--e))return e+1;return e}getLines(e,t,n,r){if(e>=t)return``;let i=Array(t-e);for(let a=0,o=e;o<t;o++,a++){let e=0,s=this.bMarks[o],c=s,l;for(l=o+1<t||r?this.eMarks[o]+1:this.eMarks[o];c<l&&e<n;){let t=this.src.charCodeAt(c);if(M(t))t===9?e+=4-(e+this.bsCount[o])%4:e++;else if(c-s<this.tShift[o])e++;else break;c++}e>n?i[a]=Array(e-n+1).join(` `)+this.src.slice(c,l):i[a]=this.src.slice(c,l)}return i.join(``)}};function At(e,t){let n=e.bMarks[t]+e.tShift[t],r=e.eMarks[t];return e.src.slice(n,r)}function jt(e){let t=[],n=e.length,r=0,i=e.charCodeAt(r),a=!1,o=0,s=``;for(;r<n;)i===124&&(a?(s+=e.substring(o,r-1),o=r):(t.push(s+e.substring(o,r)),s=``,o=r+1)),a=i===92,r++,i=e.charCodeAt(r);return t.push(s+e.substring(o)),t}function Mt(e,t,n,r){var i;if(e.afterReference&&!r||t+2>n)return!1;let a=t+1;if(e.sCount[a]<e.blkIndent||e.sCount[a]-e.blkIndent>=4)return!1;let o=e.bMarks[a]+e.tShift[a];if(o>=e.eMarks[a])return!1;let s=e.src.charCodeAt(o++);if(s!==124&&s!==45&&s!==58||o>=e.eMarks[a])return!1;let c=e.src.charCodeAt(o++);if(c!==124&&c!==45&&c!==58&&!M(c)||s===45&&M(c))return!1;for(;o<e.eMarks[a];){let t=e.src.charCodeAt(o);if(t!==124&&t!==45&&t!==58&&!M(t))return!1;o++}let l=At(e,t+1),u=l.split(`|`),d=[];for(let e=0;e<u.length;e++){let t=u[e].trim();if(!t){if(e===0||e===u.length-1)continue;return!1}if(!/^:?-+:?$/.test(t))return!1;t.charCodeAt(t.length-1)===58?d.push(t.charCodeAt(0)===58?`center`:`right`):t.charCodeAt(0)===58?d.push(`left`):d.push(``)}if(l=At(e,t).trim(),l.indexOf(`|`)===-1||e.sCount[t]-e.blkIndent>=4)return!1;u=jt(l),u.length&&u[0]===``&&u.shift(),u.length&&u[u.length-1]===``&&u.pop();let f=u.length;if(f===0||f!==d.length)return!1;if(r)return!0;e.env!=null||(e.env={}),(i=e.env).tableCellBudget!=null||(i.tableCellBudget=1e5);let p=e.parentType;e.parentType=`table`;let m=e.md.block.ruler.getRules(`blockquote`),h=e.push(`table_open`,`table`,1),g=[t,0];h.map=g;let _=e.push(`thead_open`,`thead`,1);_.map=[t,t+1];let v=e.push(`tr_open`,`tr`,1);v.map=[t,t+1];for(let t=0;t<u.length;t++){let n=e.push(`th_open`,`th`,1);d[t]&&(n.attrs=[[`style`,`text-align:${d[t]}`]]);let r=e.push(`inline`,``,0);r.content=u[t].trim(),r.children=[],e.push(`th_close`,`th`,-1)}e.push(`tr_close`,`tr`,-1),e.push(`thead_close`,`thead`,-1);let y;for(a=t+2;a<n&&!(e.sCount[a]<e.blkIndent);a++){let r=!1;for(let t=0,i=m.length;t<i;t++)if(m[t](e,a,n,!0)){r=!0;break}if(r||(l=At(e,a).trim(),!l)||e.sCount[a]-e.blkIndent>=4)break;u=jt(l),u.length&&u[0]===``&&u.shift(),u.length&&u[u.length-1]===``&&u.pop();let i=Math.max(0,f-u.length);if(i>e.env.tableCellBudget)break;if(e.env.tableCellBudget-=i,a===t+2){let n=e.push(`tbody_open`,`tbody`,1);n.map=y=[t+2,0]}let o=e.push(`tr_open`,`tr`,1);o.map=[a,a+1];for(let t=0;t<f;t++){let n=e.push(`td_open`,`td`,1);d[t]&&(n.attrs=[[`style`,`text-align:${d[t]}`]]);let r=e.push(`inline`,``,0);r.content=u[t]?u[t].trim():``,r.children=[],e.push(`td_close`,`td`,-1)}e.push(`tr_close`,`tr`,-1)}return y&&(e.push(`tbody_close`,`tbody`,-1),y[1]=a),e.push(`table_close`,`table`,-1),g[1]=a,e.parentType=p,e.line=a,!0}function Nt(e,t,n,r){if(e.afterReference&&!r||e.sCount[t]-e.blkIndent<4)return!1;let i=t+1,a=i;for(;i<n;)if(e.isEmpty(i))i++;else if(e.sCount[i]-e.blkIndent>=4)i++,a=i;else break;e.line=a;let o=e.push(`code_block`,`code`,0);return o.content=e.getLines(t,a,4+e.blkIndent,!1)+`
`,o.map=[t,e.line],!0}function Pt(e,t,n,r){if(e.afterReference&&!r)return!1;let i=e.bMarks[t]+e.tShift[t],a=e.eMarks[t];if(e.sCount[t]-e.blkIndent>=4||i+3>a)return!1;let o=e.src.charCodeAt(i);if(o!==126&&o!==96)return!1;let s=i;i=e.skipChars(i,o);let c=i-s;if(c<3)return!1;let l=e.src.slice(s,i),u=e.src.slice(i,a);if(o===96&&u.indexOf(String.fromCharCode(o))>=0)return!1;if(r)return!0;let d=t,f=!1;for(;d++,!(d>=n||(i=s=e.bMarks[d]+e.tShift[d],a=e.eMarks[d],i<a&&e.sCount[d]<e.blkIndent));)if(e.src.charCodeAt(i)===o&&!(e.sCount[d]-e.blkIndent>=4)&&(i=e.skipChars(i,o),!(i-s<c)&&(i=e.skipSpaces(i),!(i<a)))){f=!0;break}c=e.sCount[t],e.line=d+ +!!f;let p=e.push(`fence`,`code`,0);return p.info=u,p.content=e.getLines(t+1,d,c,!0),p.markup=l,p.map=[t,e.line],!0}function Ft(e,t,n,r){let i=e.bMarks[t]+e.tShift[t],a=e.eMarks[t],o=e.lineMax;if(e.sCount[t]<0||e.sCount[t]-e.blkIndent>=4||e.src.charCodeAt(i)!==62)return!1;if(r)return!0;let s=[],c=[],l=[],u=[],d=e.md.block.ruler.getRules(`blockquote`),f=e.parentType;e.parentType=`blockquote`;let p=!1,m;for(m=t;m<n;m++){let t=e.sCount[m]-e.blkIndent;if(i=e.bMarks[m]+e.tShift[m],a=e.eMarks[m],i>=a)break;if(e.src.charCodeAt(i++)===62&&t>=0&&t<4){let t=e.sCount[m]+1,n,r;e.src.charCodeAt(i)===32?(i++,t++,r=!1,n=!0):e.src.charCodeAt(i)===9?(n=!0,(e.bsCount[m]+t)%4==3?(i++,t++,r=!1):r=!0):n=!1;let o=t;for(s.push(e.bMarks[m]),e.bMarks[m]=i;i<a;){let t=e.src.charCodeAt(i);if(M(t))t===9?o+=4-(o+e.bsCount[m]+ +!!r)%4:o++;else break;i++}p=i>=a,c.push(e.bsCount[m]),e.bsCount[m]=e.sCount[m]+1+ +!!n,l.push(e.sCount[m]),e.sCount[m]=o-t,u.push(e.tShift[m]),e.tShift[m]=i-e.bMarks[m];continue}if(p)break;let r=!1;for(let t=0,i=d.length;t<i;t++)if(d[t](e,m,n,!0)){r=!0;break}if(r){e.lineMax=m,e.blkIndent!==0&&(s.push(e.bMarks[m]),c.push(e.bsCount[m]),u.push(e.tShift[m]),l.push(e.sCount[m]),e.sCount[m]-=e.blkIndent);break}s.push(e.bMarks[m]),c.push(e.bsCount[m]),u.push(e.tShift[m]),l.push(e.sCount[m]),e.sCount[m]=-1}let h=e.blkIndent;e.blkIndent=0;let g=e.push(`blockquote_open`,`blockquote`,1);g.markup=`>`;let _=[t,0];g.map=_,e.md.block.tokenize(e,t,m);let v=e.push(`blockquote_close`,`blockquote`,-1);v.markup=`>`,e.lineMax=o,e.parentType=f,_[1]=e.line;for(let n=0;n<u.length;n++)e.bMarks[n+t]=s[n],e.tShift[n+t]=u[n],e.sCount[n+t]=l[n],e.bsCount[n+t]=c[n];return e.blkIndent=h,!0}function It(e,t,n,r){if(e.afterReference&&!r)return!1;let i=e.eMarks[t];if(e.sCount[t]-e.blkIndent>=4)return!1;let a=e.bMarks[t]+e.tShift[t],o=e.src.charCodeAt(a++);if(o!==42&&o!==45&&o!==95)return!1;let s=1;for(;a<i;){let t=e.src.charCodeAt(a++);if(t!==o&&!M(t))return!1;t===o&&s++}if(s<3)return!1;if(r)return!0;e.line=t+1;let c=e.push(`hr`,`hr`,0);return c.map=[t,e.line],c.markup=Array(s+1).join(String.fromCharCode(o)),!0}function Lt(e,t){let n=e.eMarks[t],r=e.bMarks[t]+e.tShift[t],i=e.src.charCodeAt(r++);return i!==42&&i!==45&&i!==43||r<n&&!M(e.src.charCodeAt(r))?-1:r}function Rt(e,t){let n=e.bMarks[t]+e.tShift[t],r=e.eMarks[t],i=n;if(i+1>=r)return-1;let a=e.src.charCodeAt(i++);if(a<48||a>57)return-1;for(;;){if(i>=r)return-1;if(a=e.src.charCodeAt(i++),a>=48&&a<=57){if(i-n>=10)return-1}else{if(a===41||a===46)break;return-1}}return i<r&&(a=e.src.charCodeAt(i),!M(a))?-1:i}function zt(e,t){let n=e.level+2;for(let r=t+2,i=e.tokens.length-2;r<i;r++)e.tokens[r].level===n&&e.tokens[r].type===`paragraph_open`&&(e.tokens[r+2].hidden=!0,e.tokens[r].hidden=!0,r+=2)}function Bt(e,t,n,r){if(e.afterReference&&!r)return!1;let i,a,o,s,c=t,l=!0;if(e.sCount[c]-e.blkIndent>=4||e.listIndent>=0&&e.sCount[c]-e.listIndent>=4&&e.sCount[c]<e.blkIndent)return!1;let u=!1;r&&(e.parentType===`paragraph`||e.parentType===`reference`)&&e.sCount[c]>=e.blkIndent&&(u=!0);let d,f,p;if((p=Rt(e,c))>=0){if(d=!0,o=e.bMarks[c]+e.tShift[c],f=Number(e.src.slice(o,p-1)),u&&f!==1)return!1}else if((p=Lt(e,c))>=0)d=!1;else return!1;if(u&&e.skipSpaces(p)>=e.eMarks[c])return!1;if(r)return!0;let m=e.src.charCodeAt(p-1),h=e.tokens.length;d?(s=e.push(`ordered_list_open`,`ol`,1),f!==1&&(s.attrs=[[`start`,f]])):s=e.push(`bullet_list_open`,`ul`,1);let g=[c,0];s.map=g,s.markup=String.fromCharCode(m);let _=!1,v=e.md.block.ruler.getRules(`list`),y=e.parentType;for(e.parentType=`list`;c<n;){a=p,i=e.eMarks[c];let t=e.sCount[c]+p-(e.bMarks[c]+e.tShift[c]),r=t;for(;a<i;){let t=e.src.charCodeAt(a);if(t===9)r+=4-(r+e.bsCount[c])%4;else if(t===32)r++;else break;a++}let u=a,f;f=u>=i?1:r-t,f>4&&(f=1);let h=t+f;s=e.push(`list_item_open`,`li`,1),s.markup=String.fromCharCode(m);let g=[c,0];s.map=g,d&&(s.info=e.src.slice(o,p-1));let y=e.tight,b=e.tShift[c],x=e.sCount[c],S=e.listIndent;if(e.listIndent=e.blkIndent,e.blkIndent=h,e.tight=!0,e.tShift[c]=u-e.bMarks[c],e.sCount[c]=r,u>=i&&e.isEmpty(c+1)?e.line=Math.min(e.line+2,n):e.md.block.tokenize(e,c,n),(!e.tight||_)&&(l=!1),_=e.line-c>1&&e.isEmpty(e.line-1),e.blkIndent=e.listIndent,e.listIndent=S,e.tShift[c]=b,e.sCount[c]=x,e.tight=y,s=e.push(`list_item_close`,`li`,-1),s.markup=String.fromCharCode(m),c=e.line,g[1]=c,c>=n||e.sCount[c]<e.blkIndent||e.sCount[c]-e.blkIndent>=4)break;let C=!1;for(let t=0,r=v.length;t<r;t++)if(v[t](e,c,n,!0)){C=!0;break}if(C)break;if(d){if(p=Rt(e,c),p<0)break;o=e.bMarks[c]+e.tShift[c]}else if(p=Lt(e,c),p<0)break;if(m!==e.src.charCodeAt(p-1))break}return s=d?e.push(`ordered_list_close`,`ol`,-1):e.push(`bullet_list_close`,`ul`,-1),s.markup=String.fromCharCode(m),g[1]=c,e.line=c,e.parentType=y,l&&zt(e,h),!0}var Vt=999;function Ht(e){let t=e.length;for(let n=0;n<e.length-1;n++){let r=e.charCodeAt(n);if(r<55296||r>56319)continue;let i=e.charCodeAt(n+1);i>=56320&&i<=57343&&(t--,n++)}return t}function H(e,t){return Math.min(e.eMarks[t]+1,e.src.length)}function U(e,t){let n=e.lineMax;if(t>=n||e.isEmpty(t))return-1;let r=!1;if(e.sCount[t]-e.blkIndent>3&&(r=!0),e.sCount[t]<0&&(r=!0),!r){let r=e.md.block.ruler.getRules(`reference`),i=e.parentType;e.parentType=`reference`;let a=!1;for(let i=0,o=r.length;i<o;i++)if(r[i](e,t,n,!0)){a=!0;break}if(e.parentType=i,a)return-1}return e.bMarks[t]+e.tShift[t]}function Ut(e,t,n,r){let i=e.src,a=e.bMarks[t]+e.tShift[t],o=t+1;if(e.sCount[t]-e.blkIndent>=4&&(r||!e.afterReference)||i.charCodeAt(a)!==91)return!1;let s=H(e,t),c=``,l=-1,u=++a;for(;a<s;){if(c.length+a-u>Vt*2)return!1;let t=i.charCodeAt(a);if(t===91)return!1;if(t===93){l=a;break}if(t===92&&(t=i.charCodeAt(++a)),t===10&&a<s){let t=U(e,o);if(t<0)return!1;c+=i.slice(u,s),a=u=t,s=H(e,o++)}else a++}if(l<0||i.charCodeAt(l+1)!==58||(c+=i.slice(u,l),c.length>Vt&&Ht(c)>Vt))return!1;for(a=l+2;a<s;){let t=i.charCodeAt(a);if(t===10){let t=U(e,o);if(t<0)break;a=t,s=H(e,o++)}else if(M(t))a++;else break}let d=e.md.helpers.parseLinkDestination(i,a,s);if(!d.ok)return!1;let f=e.md.normalizeLink(d.str);if(!e.md.validateLink(f))return!1;a=d.pos;let p=a,m=s,h=o;for(;a<s;){let t=i.charCodeAt(a);if(t===10){let t=U(e,o);if(t<0)break;a=t,s=H(e,o++)}else if(M(t))a++;else break}let g=a,_=e.md.helpers.parseLinkTitle(i,a,s);for(;_.can_continue;){let t=U(e,o);if(t<0)break;a=t,s=H(e,o++),_=e.md.helpers.parseLinkTitle(i,a,s,_)}let v;for(g!==p&&_.ok?(v=_.str,a=_.pos):(v=``,a=p,s=m,o=h);a<s&&M(i.charCodeAt(a));)a++;if(a<s&&i.charCodeAt(a)!==10&&v)for(v=``,a=p,s=m,o=h;a<s&&M(i.charCodeAt(a));)a++;if(a<s&&i.charCodeAt(a)!==10)return!1;let y=I(c);if(!y)return!1;if(r)return!0;e.env.references===void 0&&(e.env.references={}),e.env.references[y]===void 0&&(e.env.references[y]={title:v,href:f});let b=e.push(`reference_definition`,``,0);b.map=[t,o],b.hidden=!0;let x=Object.create(null);return x.label=y,b.meta=x,e.line=o,!0}var Wt=`address.article.aside.base.basefont.blockquote.body.caption.center.col.colgroup.dd.details.dialog.dir.div.dl.dt.fieldset.figcaption.figure.footer.form.frame.frameset.h1.h2.h3.h4.h5.h6.head.header.hr.html.iframe.legend.li.link.main.menu.menuitem.nav.noframes.ol.optgroup.option.p.param.search.section.summary.table.tbody.td.tfoot.th.thead.title.tr.track.ul`.split(`.`),Gt=`[a-zA-Z_:][a-zA-Z0-9:._-]*`,Kt=`(?:[^"'=<>\`\\x00-\\x20]+|'[^']*'|"[^"]*")`,W=`[ \\t\\n\\r]`,qt=`<[A-Za-z][A-Za-z0-9\\-]*(?:${W}+${Gt}(?:${W}*=${W}*${Kt})?)*${W}*\\/?>`,Jt=`<\\/[A-Za-z][A-Za-z0-9\\-]*${W}*>`;RegExp(`^(?:${qt}|${Jt}|<!---?>|<!--(?:[^-]|-[^-]|--[^>])*-->|<[?][\\s\\S]*?[?]>|<![A-Za-z][^>]*>|<!\\[CDATA\\[[\\s\\S]*?\\]\\]>)`);var Yt=RegExp(`^(?:${qt}|${Jt})`),G=[[/^<(script|pre|style|textarea)(?=([ \t]|>|$))/i,/<\/(script|pre|style|textarea)>/i,!0],[/^<!--/,/-->/,!0],[/^<\?/,/\?>/,!0],[/^<![A-Za-z]/,/>/,!0],[/^<!\[CDATA\[/,/\]\]>/,!0],[RegExp(`^</?(${Wt.join(`|`)})(?=([ \\t]|/?>|$))`,`i`),/^$/,!0],[RegExp(`${Yt.source}[ \\t]*$`),/^$/,!1]];function Xt(e,t,n,r){if(e.afterReference&&!r)return!1;let i=e.bMarks[t]+e.tShift[t],a=e.eMarks[t];if(e.sCount[t]-e.blkIndent>=4||!e.md.options.html||e.src.charCodeAt(i)!==60)return!1;let o=e.src.slice(i,a),s=0;for(;s<G.length&&!G[s][0].test(o);s++);if(s===G.length)return!1;if(r)return G[s][2];let c=t+1,l=G[s][1].test(``);if(!G[s][1].test(o)){for(;c<n&&!(e.sCount[c]<e.blkIndent&&(l||!e.isEmpty(c)));c++)if(i=e.bMarks[c]+e.tShift[c],a=e.eMarks[c],o=e.src.slice(i,a),G[s][1].test(o)){o.length!==0&&c++;break}}e.line=c;let u=e.push(`html_block`,``,0);return u.map=[t,c],u.content=e.getLines(t,c,e.blkIndent,!0),!0}function Zt(e,t,n,r){if(e.afterReference&&!r)return!1;let i=e.bMarks[t]+e.tShift[t],a=e.eMarks[t];if(e.sCount[t]-e.blkIndent>=4)return!1;let o=e.src.charCodeAt(i);if(o!==35||i>=a)return!1;let s=1;for(o=e.src.charCodeAt(++i);o===35&&i<a&&s<=6;)s++,o=e.src.charCodeAt(++i);if(s>6||i<a&&!M(o))return!1;if(r)return!0;a=e.skipSpacesBack(a,i);let c=e.skipCharsBack(a,35,i);c>i&&M(e.src.charCodeAt(c-1))&&(a=c),e.line=t+1;let l=e.push(`heading_open`,`h${s}`,1);l.markup=`########`.slice(0,s),l.map=[t,e.line];let u=e.push(`inline`,``,0);u.content=L(e.src.slice(i,a)),u.map=[t,e.line],u.children=[];let d=e.push(`heading_close`,`h${s}`,-1);return d.markup=`########`.slice(0,s),!0}function Qt(e,t){if(e.sCount[t]<e.blkIndent)return 0;let n=e.bMarks[t]+e.tShift[t],r=e.src.charCodeAt(n);return r!==45&&r!==61?0:e.skipSpaces(e.skipChars(n,r))>=e.eMarks[t]?r:0}function $t(e,t,n,r){if(r)return Qt(e,t)!==0;if(e.sCount[t]-e.blkIndent>=4&&!e.afterReference)return!1;let i=e.md.block.ruler.getRules(`paragraph`),a=e.parentType;e.parentType=`paragraph`;let o=0,s=t+1;for(;s<n&&!e.isEmpty(s);s++){if(e.sCount[s]-e.blkIndent>3)continue;if(o=Qt(e,s))break;if(e.sCount[s]<0)continue;let t=!1;for(let r=0,a=i.length;r<a;r++)if(i[r](e,s,n,!0)){t=!0;break}if(t)break}if(!o)return e.parentType=a,!1;let c=o===61?1:2,l=L(e.getLines(t,s,e.blkIndent,!1));e.line=s+1;let u=e.push(`heading_open`,`h${c}`,1);u.markup=String.fromCharCode(o),u.map=[t,e.line];let d=e.push(`inline`,``,0);d.content=l,d.map=[t,e.line-1],d.children=[];let f=e.push(`heading_close`,`h${c}`,-1);return f.markup=u.markup,e.parentType=a,!0}function en(e,t,n){let r=e.md.block.ruler.getRules(`paragraph`),i=e.parentType,a=t+1;for(e.parentType=`paragraph`;a<n&&!e.isEmpty(a);a++){if(e.sCount[a]-e.blkIndent>3||e.sCount[a]<0)continue;let t=!1;for(let i=0,o=r.length;i<o;i++)if(r[i](e,a,n,!0)){t=!0;break}if(t)break}let o=L(e.getLines(t,a,e.blkIndent,!1));e.line=a;let s=e.push(`paragraph_open`,`p`,1);s.map=[t,e.line];let c=e.push(`inline`,``,0);return c.content=o,c.map=[t,e.line],c.children=[],e.push(`paragraph_close`,`p`,-1),e.parentType=i,!0}var K=[[`table`,Mt,[`paragraph`,`reference`]],[`code`,Nt],[`fence`,Pt,[`paragraph`,`reference`,`blockquote`,`list`]],[`blockquote`,Ft,[`paragraph`,`reference`,`blockquote`,`list`]],[`hr`,It,[`paragraph`,`reference`,`blockquote`,`list`]],[`list`,Bt,[`paragraph`,`reference`,`blockquote`]],[`reference`,Ut],[`html_block`,Xt,[`paragraph`,`reference`,`blockquote`]],[`heading`,Zt,[`paragraph`,`reference`,`blockquote`]],[`lheading`,$t,[`reference`]],[`paragraph`,en]],tn=class{constructor(){D(this,`ruler`,new z),D(this,`State`,kt);for(let e=0;e<K.length;e++)this.ruler.push(K[e][0],K[e][1],{alt:(K[e][2]||[]).slice()})}tokenize(e,t,n){let r=this.ruler.getRules(``),i=r.length,a=e.md.options.maxNesting,o=e.afterReference;e.afterReference=!1;let s=t,c=!1;for(;s<n&&(e.line=s=e.skipEmptyLines(s),!(s>=n));){if(e.afterReference&&e.sCount[s]>=0&&e.sCount[s]-e.blkIndent<4){let t=this.ruler.getRules(`paragraph`),r=e.parentType;e.parentType=`paragraph`;for(let r=0;r<t.length;r++)if(t[r](e,s,n,!0)){e.afterReference=!1;break}e.parentType=r}if(e.sCount[s]<e.blkIndent&&!e.afterReference)break;if(e.level>=a){e.line=n;break}let t=e.line,o=!1;for(let a=0;a<i;a++)if(o=r[a](e,s,n,!1)){if(t>=e.line)throw Error(`block rule didn't increment state.line`);e.afterReference=r[a]===Ut&&e.line<n&&!e.isEmpty(e.line);break}if(!o)throw Error(`none of the block rules matched`);e.tight=!c,e.isEmpty(e.line-1)&&(c=!0),s=e.line,s<n&&e.isEmpty(s)&&(c=!0,s++,e.line=s)}e.afterReference=o}parse(e,t,n,r){if(!e)return;let i=new this.State(e,t,n,r);this.tokenize(i,i.line,i.lineMax)}},nn=class{constructor(e,t,n,r){D(this,`pos`,0),D(this,`level`,0),D(this,`pending`,``),D(this,`pendingLevel`,0),D(this,`cache`,{}),D(this,`backticks`,{}),D(this,`backticksScanned`,!1),D(this,`linkLevel`,0),D(this,`delimiters`,[]),D(this,`_prev_delimiters`,[]),D(this,`Token`,R),this.src=e,this.env=n,this.md=t,this.tokens=r,this.tokens_meta=Array(r.length),this.posMax=e.length,this.htmlCommentEnd=e.length,this.htmlCdataEnd=e.length,this.htmlPiEnd=e.length,this.htmlDeclarationEnd=e.length}pushPending(){let e=new R(`text`,``,0);return e.content=this.pending,e.level=this.pendingLevel,this.tokens.push(e),this.pending=``,e}push(e,t,n){this.pending&&this.pushPending();let r=new R(e,t,n),i;return n<0&&(this.level--,this.delimiters=this._prev_delimiters.pop()),r.level=this.level,n>0&&(this.level++,this._prev_delimiters.push(this.delimiters),this.delimiters=[],i={delimiters:this.delimiters}),this.pendingLevel=this.level,this.tokens.push(r),this.tokens_meta.push(i),r}scanDelims(e,t){let n=this.posMax,r=this.src.charCodeAt(e),i;if(e===0)i=32;else if(e===1)i=this.src.charCodeAt(0),(i&63488)==55296&&(i=65533);else if(i=this.src.charCodeAt(e-1),(i&64512)==56320){let t=this.src.charCodeAt(e-2);i=(t&64512)==55296?65536+(t-55296<<10)+(i-56320):65533}else(i&64512)==55296&&(i=65533);let a=e;for(;a<n&&this.src.charCodeAt(a)===r;)a++;let o=a-e,s=a<n?this.src.charCodeAt(a):32;if((s&64512)==55296){let e=this.src.charCodeAt(a+1);s=(e&64512)==56320?65536+(s-55296<<10)+(e-56320):65533}else(s&64512)==56320&&(s=65533);let c=P(i),l=P(s),u=N(i),d=N(s),f=!d&&(!l||u||c),p=!u&&(!c||d||l);return{can_open:f&&(t||!p||c),can_close:p&&(t||!f||l),length:o}}};function rn(e){switch(e){case 10:case 33:case 35:case 36:case 37:case 38:case 42:case 43:case 45:case 58:case 60:case 61:case 62:case 64:case 91:case 92:case 93:case 94:case 95:case 96:case 123:case 125:case 126:return!0;default:return!1}}function an(e,t){let n=e.pos;for(;n<e.posMax&&!rn(e.src.charCodeAt(n));)n++;return n!==e.pos&&(t||(e.pending+=e.src.slice(e.pos,n)),e.pos=n,!0)}function on(e){return e>=65&&e<=90||e>=97&&e<=122}function sn(e){return e>=65&&e<=90||e>=97&&e<=122||e>=48&&e<=57||e===43||e===45||e===46}function cn(e,t){if(!e.md.options.linkify||e.linkLevel>0)return!1;let n=e.pos,r=e.posMax;if(n+3>r||e.src.charCodeAt(n)!==58||e.src.charCodeAt(n+1)!==47||e.src.charCodeAt(n+2)!==47)return!1;let i=n-Math.min(10,e.pending.length,n),a=n;for(;a>i&&sn(e.src.charCodeAt(a-1));)a--;if(a===n||!on(e.src.charCodeAt(a)))return!1;let o=n-a,s=e.md.linkify.matchAtStart(e.src.slice(a));if(!s)return!1;let c=s.url;if(c.length<=o)return!1;let l=c.length;for(;l>0&&c.charCodeAt(l-1)===42;)l--;l!==c.length&&(c=c.slice(0,l));let u=e.md.normalizeLink(c);if(!e.md.validateLink(u))return!1;if(!t){e.pending=e.pending.slice(0,-o);let t=e.push(`link_open`,`a`,1);t.attrs=[[`href`,u]],t.markup=`linkify`,t.info=`auto`;let n=e.push(`text`,``,0);n.content=e.md.normalizeLinkText(c);let r=e.push(`link_close`,`a`,-1);r.markup=`linkify`,r.info=`auto`}return e.pos+=c.length-o,!0}function ln(e,t){let n=e.pos;if(e.src.charCodeAt(n)!==10)return!1;let r=e.pending.length-1,i=e.posMax;if(!t){if(r>=0&&e.pending.charCodeAt(r)===32){if(r>=1&&e.pending.charCodeAt(r-1)===32){let t=r-1;for(;t>=1&&e.pending.charCodeAt(t-1)===32;)t--;e.pending=e.pending.slice(0,t),e.push(`hardbreak`,`br`,0)}else e.pending=e.pending.slice(0,-1),e.push(`softbreak`,`br`,0)}else e.push(`softbreak`,`br`,0)}for(n++;n<i&&M(e.src.charCodeAt(n));)n++;return e.pos=n,!0}var un=[];for(let e=0;e<256;e++)un.push(0);`\\!"#$%&'()*+,./:;<=>?@[]^_\`{|}~-`.split(``).forEach(function(e){un[e.charCodeAt(0)]=1});function dn(e,t){let n=e.pos,r=e.posMax;if(e.src.charCodeAt(n)!==92||(n++,n>=r))return!1;let i=e.src.charCodeAt(n);if(i===10){for(t||e.push(`hardbreak`,`br`,0),n++;n<r&&(i=e.src.charCodeAt(n),M(i));)n++;return e.pos=n,!0}if(i===32){if(!t){let t=e.push(`text_special`,``,0);t.content=`\\`,t.markup=`\\`,t.info=`escape`}return e.pos=n,!0}let a=e.src[n];if(i>=55296&&i<=56319&&n+1<r){let t=e.src.charCodeAt(n+1);t>=56320&&t<=57343&&(a+=e.src[n+1],n++)}let o=`\\`+a;if(!t){let t=e.push(`text_special`,``,0);t.content=i<256&&un[i]!==0?a:o,t.markup=o,t.info=`escape`}return e.pos=n+1,!0}function fn(e){let t={},n=0;for(;(n=e.indexOf("`",n))!==-1;){let r=n;for(;e.charCodeAt(++n)===96;);t[n-r]=r}return t}function pn(e,t){var n;let r=e.pos;if(e.src.charCodeAt(r)!==96)return!1;let i=e.posMax,a=r+1;for(;a<i&&e.src.charCodeAt(a)===96;)a++;let o=e.src.slice(r,a),s=o.length;if(e.backticksScanned||(e.backticks=fn(e.src),e.backticksScanned=!0),((n=e.backticks[s])==null?-1:n)>=a){let n=a,r;for(;(r=e.src.indexOf("`",n))!==-1&&r<i;){for(n=r+1;e.src.charCodeAt(n)===96;)n++;if(n>i)break;if(n-r===s){if(!t){let t=e.push(`code_inline`,`code`,0);t.markup=o;let n=e.src.slice(a,r).replace(/\n/g,` `);n.startsWith(` `)&&n.endsWith(` `)&&/[^ ]/.test(n)&&(n=n.slice(1,-1)),t.content=n}return e.pos=n,!0}}}return t||(e.pending+=o),e.pos=a,!0}function mn(e,t){let n=e.pos,r=e.src.charCodeAt(n);if(t||r!==126)return!1;let i=e.scanDelims(e.pos,!0),a=i.length,o=String.fromCharCode(r);if(a<2)return!1;let s;a%2&&(s=e.push(`text`,``,0),s.content=o,a--);for(let t=0;t<a;t+=2)s=e.push(`text`,``,0),s.content=o+o,e.delimiters.push({marker:r,length:0,token:e.tokens.length-1,end:-1,open:i.can_open,close:i.can_close});return e.pos+=i.length,!0}function hn(e,t){let n,r=[],i=t.length;for(let a=0;a<i;a++){let i=t[a];if(i.marker!==126||i.end===-1)continue;let o=t[i.end];n=e.tokens[i.token],n.type=`s_open`,n.tag=`s`,n.nesting=1,n.markup=`~~`,n.content=``,n=e.tokens[o.token],n.type=`s_close`,n.tag=`s`,n.nesting=-1,n.markup=`~~`,n.content=``,e.tokens[o.token-1].type===`text`&&e.tokens[o.token-1].content===`~`&&r.push(o.token-1)}for(;r.length;){let t=r.pop(),i=t+1;for(;i<e.tokens.length&&e.tokens[i].type===`s_close`;)i++;i--,t!==i&&(n=e.tokens[i],e.tokens[i]=e.tokens[t],e.tokens[t]=n)}}function gn(e){let t=e.tokens_meta,n=e.tokens_meta.length;hn(e,e.delimiters);for(let i=0;i<n;i++){var r;let n=(r=t[i])==null?void 0:r.delimiters;n&&hn(e,n)}}var _n={tokenize:mn,postProcess:gn};function vn(e,t){let n=e.pos,r=e.src.charCodeAt(n);if(t||r!==95&&r!==42)return!1;let i=e.scanDelims(e.pos,r===42);for(let t=0;t<i.length;t++){let t=e.push(`text`,``,0);t.content=String.fromCharCode(r),e.delimiters.push({marker:r,length:i.length,token:e.tokens.length-1,end:-1,open:i.can_open,close:i.can_close})}return e.pos+=i.length,!0}function yn(e,t){let n=t.length;for(let r=n-1;r>=0;r--){let n=t[r];if(n.marker!==95&&n.marker!==42||n.end===-1)continue;let i=t[n.end],a=r>0&&t[r-1].end===n.end+1&&t[r-1].marker===n.marker&&t[r-1].token===n.token-1&&t[n.end+1].token===i.token+1,o=String.fromCharCode(n.marker),s=e.tokens[n.token];s.type=a?`strong_open`:`em_open`,s.tag=a?`strong`:`em`,s.nesting=1,s.markup=a?o+o:o,s.content=``;let c=e.tokens[i.token];c.type=a?`strong_close`:`em_close`,c.tag=a?`strong`:`em`,c.nesting=-1,c.markup=a?o+o:o,c.content=``,a&&(e.tokens[t[r-1].token].content=``,e.tokens[t[n.end+1].token].content=``,r--)}}function bn(e){let t=e.tokens_meta,n=e.tokens_meta.length;yn(e,e.delimiters);for(let i=0;i<n;i++){var r;let n=(r=t[i])==null?void 0:r.delimiters;n&&yn(e,n)}}var xn={tokenize:vn,postProcess:bn};function Sn(e,t){let n,r,i,a,o=``,s=``,c=e.pos,l=!0;if(e.src.charCodeAt(e.pos)!==91)return!1;let u=e.pos,d=e.posMax,f=e.pos+1,p=e.md.helpers.parseLinkLabel(e,e.pos,!0);if(p<0)return!1;let m=p+1;if(m<d&&e.src.charCodeAt(m)===40){for(m++;m<d&&(n=e.src.charCodeAt(m),M(n)||n===10);m++);if(c=m,i=e.md.helpers.parseLinkDestination(e.src,m,e.posMax),i.ok){for(o=e.md.normalizeLink(i.str),e.md.validateLink(o)?m=i.pos:o=``,c=m;m<d&&(n=e.src.charCodeAt(m),M(n)||n===10);m++);if(i=e.md.helpers.parseLinkTitle(e.src,m,e.posMax),m<d&&c!==m&&i.ok)for(s=i.str,m=i.pos;m<d&&(n=e.src.charCodeAt(m),M(n)||n===10);m++);}m<d&&e.src.charCodeAt(m)===41?(m++,l=!1):m=p+1}if(l){if(e.env.references===void 0)return!1;if(m<d&&e.src.charCodeAt(m)===91){let t=m+1,i=!1;for(let a=0;t<d&&a<=999&&(n=e.src.charCodeAt(t),i||n!==91);a++){if(!i&&n===93){r=e.src.slice(m+1,t),m=t+1;break}if(i=!i&&n===92,t++,n>=55296&&n<=56319&&t<d){let n=e.src.charCodeAt(t);n>=56320&&n<=57343&&t++}}}if(r||(r=e.src.slice(f,p)),r=I(r),a=e.env.references[r],!a)return e.pos=u,!1;if(o=a.href,s=a.title,e.env.referenceBudget!==void 0){var h;let n=o.length+((h=s==null?void 0:s.length)==null?0:h);if(n>e.env.referenceBudget)return e.pos=u,!1;t||(e.env.referenceBudget-=n)}}if(!t){e.pos=f,e.posMax=p;let t=e.push(`link_open`,`a`,1),n=[[`href`,o]];if(t.attrs=n,s&&n.push([`title`,s]),r){let e=Object.create(null);e.label=r,t.meta=e}e.linkLevel++,e.md.inline.tokenize(e),e.linkLevel--,e.push(`link_close`,`a`,-1)}return e.pos=m,e.posMax=d,!0}function Cn(e,t){let n,r,i,a,o=``,s=``,c=e.pos,l=!0;if(e.src.charCodeAt(e.pos)!==33||e.src.charCodeAt(e.pos+1)!==91)return!1;let u=e.pos,d=e.posMax,f=e.pos+2,p=e.md.helpers.parseLinkLabel(e,e.pos+1,!1);if(p<0)return!1;let m=p+1;if(m<d&&e.src.charCodeAt(m)===40){for(m++;m<d&&(n=e.src.charCodeAt(m),M(n)||n===10);m++);if(c=m,i=e.md.helpers.parseLinkDestination(e.src,m,e.posMax),i.ok){for(o=e.md.normalizeLink(i.str),e.md.validateLink(o)?m=i.pos:o=``,c=m;m<d&&(n=e.src.charCodeAt(m),M(n)||n===10);m++);if(i=e.md.helpers.parseLinkTitle(e.src,m,e.posMax),m<d&&c!==m&&i.ok)for(s=i.str,m=i.pos;m<d&&(n=e.src.charCodeAt(m),M(n)||n===10);m++);}m<d&&e.src.charCodeAt(m)===41?(m++,l=!1):m=p+1}if(l){if(e.env.references===void 0)return!1;if(m<d&&e.src.charCodeAt(m)===91){let t=m+1,i=!1;for(let a=0;t<d&&a<=999&&(n=e.src.charCodeAt(t),i||n!==91);a++){if(!i&&n===93){r=e.src.slice(m+1,t),m=t+1;break}if(i=!i&&n===92,t++,n>=55296&&n<=56319&&t<d){let n=e.src.charCodeAt(t);n>=56320&&n<=57343&&t++}}}if(r||(r=e.src.slice(f,p)),r=I(r),a=e.env.references[r],!a)return e.pos=u,!1;if(o=a.href,s=a.title,e.env.referenceBudget!==void 0){var h;let n=o.length+((h=s==null?void 0:s.length)==null?0:h);if(n>e.env.referenceBudget)return e.pos=u,!1;t||(e.env.referenceBudget-=n)}}if(!t){let t=e.src.slice(f,p),n=[];e.md.inline.parse(t,e.md,e.env,n);let i=e.push(`image`,`img`,0),a=[[`src`,o],[`alt`,``]];if(i.attrs=a,i.children=n,i.content=t,s&&a.push([`title`,s]),r){let e=Object.create(null);e.label=r,i.meta=e}}return e.pos=m,e.posMax=d,!0}var wn=/^([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)$/,Tn=/^([a-zA-Z][a-zA-Z0-9+.-]{1,31}):([^<>\x00-\x20]*)$/;function En(e,t){let n=e.pos;if(e.src.charCodeAt(n)!==60)return!1;let r=e.pos,i=e.posMax;for(;;){if(++n>=i)return!1;let t=e.src.charCodeAt(n);if(t===60)return!1;if(t===62)break}let a=e.src.slice(r+1,n);if(Tn.test(a)){let n=e.md.normalizeLink(a);if(!e.md.validateLink(n))return!1;if(!t){let t=e.push(`link_open`,`a`,1);t.attrs=[[`href`,n]],t.markup=`autolink`,t.info=`auto`;let r=e.push(`text`,``,0);r.content=e.md.normalizeLinkText(a);let i=e.push(`link_close`,`a`,-1);i.markup=`autolink`,i.info=`auto`}return e.pos+=a.length+2,!0}if(wn.test(a)){let n=e.md.normalizeLink(`mailto:${a}`);if(!e.md.validateLink(n))return!1;if(!t){let t=e.push(`link_open`,`a`,1);t.attrs=[[`href`,n]],t.markup=`autolink`,t.info=`auto`;let r=e.push(`text`,``,0);r.content=e.md.normalizeLinkText(a);let i=e.push(`link_close`,`a`,-1);i.markup=`autolink`,i.info=`auto`}return e.pos+=a.length+2,!0}return!1}function Dn(e){return/^<a[>\s]/i.test(e)}function On(e){return/^<\/a\s*>/i.test(e)}function kn(e){let t=e|32;return t>=97&&t<=122}function An(e,t){let n=e.src;if(n.startsWith(`<!--`,t)){let r=t+4;if(n.startsWith(`>`,r))return r+1;if(n.startsWith(`->`,r))return r+2;if(r>e.htmlCommentEnd)return-1;let i=n.indexOf(`-->`,r);if(i>=0)return i+3;e.htmlCommentEnd=n.lastIndexOf(`-->`,r-1)}else if(n.startsWith(`<![CDATA[`,t)){let r=t+9;if(r>e.htmlCdataEnd)return-1;let i=n.indexOf(`]]>`,r);if(i>=0)return i+3;e.htmlCdataEnd=n.lastIndexOf(`]]>`,r-1)}else if(n.charCodeAt(t+1)===63){let r=t+2;if(r>e.htmlPiEnd)return-1;let i=n.indexOf(`?>`,r);if(i>=0)return i+2;e.htmlPiEnd=n.lastIndexOf(`?>`,r-1)}else if(kn(n.charCodeAt(t+2))){let r=t+3;if(r>e.htmlDeclarationEnd)return-1;let i=n.indexOf(`>`,r);if(i>=0)return i+1;e.htmlDeclarationEnd=n.lastIndexOf(`>`,r-1)}return-1}function jn(e,t){if(!e.md.options.html)return!1;let n=e.posMax,r=e.pos;if(e.src.charCodeAt(r)!==60||r+2>=n)return!1;let i,a=e.src.charCodeAt(r+1);if(a===33||a===63)i=An(e,r);else if(a===47||kn(a)){let t=e.src.slice(r).match(Yt);i=t?r+t[0].length:-1}else return!1;if(i<0)return!1;if(!t){let t=e.push(`html_inline`,``,0);t.content=e.src.slice(r,i),Dn(t.content)&&e.linkLevel++,On(t.content)&&e.linkLevel--}return e.pos=i,!0}var Mn=/^&#((?:x[a-f0-9]{1,6}|[0-9]{1,7}));/i,Nn=/^&([a-z][a-z0-9]{1,31});/i;function Pn(e,t){let n=e.pos,r=e.posMax;if(e.src.charCodeAt(n)!==38||n+1>=r)return!1;if(e.src.charCodeAt(n+1)===35){let r=e.src.slice(n).match(Mn);if(r){if(!t){let t=r[1][0].toLowerCase()===`x`?parseInt(r[1].slice(1),16):parseInt(r[1],10),n=e.push(`text_special`,``,0);n.content=Ne(t)?k(t):k(65533),n.markup=r[0],n.info=`entity`}return e.pos+=r[0].length,!0}}else{let r=e.src.slice(n).match(Nn);if(r){let n=ke(r[0]);if(n!==r[0]){if(!t){let t=e.push(`text_special`,``,0);t.content=n,t.markup=r[0],t.info=`entity`}return e.pos+=r[0].length,!0}}}return!1}function Fn(e){let t={},n=e.length;if(!n)return;let r=0,i=-2,a=[];for(let o=0;o<n;o++){let n=e[o];if(a.push(0),(e[r].marker!==n.marker||i!==n.token-1)&&(r=o),i=n.token,n.length=n.length||0,!n.close)continue;t.hasOwnProperty(n.marker)||(t[n.marker]=[-1,-1,-1,-1,-1,-1]);let s=t[n.marker][(n.open?3:0)+n.length%3],c=r-a[r]-1,l=c;for(;c>s;c-=a[c]+1){let t=e[c];if(t.marker===n.marker&&t.open&&t.end<0){let r=!1;if((t.close||n.open)&&(t.length+n.length)%3==0&&(t.length%3!=0||n.length%3!=0)&&(r=!0),!r){let r=c>0&&!e[c-1].open?a[c-1]+1:0;a[o]=o-c+r,a[c]=r,n.open=!1,t.end=o,t.close=!1,l=-1,i=-2;break}}}l!==-1&&(t[n.marker][(n.open?3:0)+(n.length||0)%3]=l)}}function In(e){let t=e.tokens_meta,n=e.tokens_meta.length;Fn(e.delimiters);for(let e=0;e<n;e++){var r;let n=(r=t[e])==null?void 0:r.delimiters;n&&Fn(n)}}function Ln(e){let t,n,r=0,i=e.tokens,a=e.tokens.length;for(t=n=0;t<a;t++)i[t].nesting<0&&r--,i[t].level=r,i[t].nesting>0&&r++,i[t].type===`text`&&t+1<a&&i[t+1].type===`text`?i[t+1].content=i[t].content+i[t+1].content:(t!==n&&(i[n]=i[t]),n++);t!==n&&(i.length=n)}var Rn=[[`text`,an],[`linkify`,cn],[`newline`,ln],[`escape`,dn],[`backticks`,pn],[`strikethrough`,_n.tokenize],[`emphasis`,xn.tokenize],[`link`,Sn],[`image`,Cn],[`autolink`,En],[`html_inline`,jn],[`entity`,Pn]],zn=[[`balance_pairs`,In],[`strikethrough`,_n.postProcess],[`emphasis`,xn.postProcess],[`fragments_join`,Ln]],Bn=class{constructor(){D(this,`ruler`,new z),D(this,`ruler2`,new z),D(this,`State`,nn);for(let e=0;e<Rn.length;e++)this.ruler.push(Rn[e][0],Rn[e][1]);for(let e=0;e<zn.length;e++)this.ruler2.push(zn[e][0],zn[e][1])}skipToken(e){let t=e.pos,n=this.ruler.getRules(``),r=n.length,i=e.md.options.maxNesting,a=e.cache;if(a[t]!==void 0){e.pos=a[t];return}let o=!1;if(e.level<i){for(let i=0;i<r;i++)if(e.level++,o=n[i](e,!0),e.level--,o){if(t>=e.pos)throw Error(`inline rule didn't increment state.pos`);break}}else e.pos=e.posMax;o||e.pos++,a[t]=e.pos}tokenize(e){let t=this.ruler.getRules(``),n=t.length,r=e.posMax,i=e.md.options.maxNesting;for(;e.pos<r;){let a=e.pos,o=!1;if(e.level<i){for(let r=0;r<n;r++)if(o=t[r](e,!1)){if(a>=e.pos)throw Error(`inline rule didn't increment state.pos`);break}}if(o){if(e.pos>=r)break}else e.pending+=e.src[e.pos++]}e.pending&&e.pushPending()}parse(e,t,n,r){if(!e)return;let i=new this.State(e,t,n,r);this.tokenize(i);let a=this.ruler2.getRules(``),o=a.length;for(let e=0;e<o;e++)a[e](i)}};function Vn(e,t){var n=Object.keys(e);if(Object.getOwnPropertySymbols){var r=Object.getOwnPropertySymbols(e);t&&(r=r.filter(function(t){return Object.getOwnPropertyDescriptor(e,t).enumerable})),n.push.apply(n,r)}return n}function q(e){for(var t=1;t<arguments.length;t++){var n=arguments[t]==null?{}:arguments[t];t%2?Vn(Object(n),!0).forEach(function(t){D(e,t,n[t])}):Object.getOwnPropertyDescriptors?Object.defineProperties(e,Object.getOwnPropertyDescriptors(n)):Vn(Object(n)).forEach(function(t){Object.defineProperty(e,t,Object.getOwnPropertyDescriptor(n,t))})}return e}function Hn(e,t){if(e==null)return{};var n={};for(var r in e)if({}.hasOwnProperty.call(e,r)){if(t.indexOf(r)!==-1)continue;n[r]=e[r]}return n}function Un(e,t){if(e==null)return{};var n,r,i=Hn(e,t);if(Object.getOwnPropertySymbols){var a=Object.getOwnPropertySymbols(e);for(r=0;r<a.length;r++)n=a[r],t.indexOf(n)===-1&&{}.propertyIsEnumerable.call(e,n)&&(i[n]=e[n])}return i}var Wn=[`rebuilder`],Gn=class{constructor(e={}){D(this,`src_Any`,C.source),D(this,`src_Cc`,ee.source),D(this,`src_Z`,ie.source),D(this,`src_P`,ne.source),D(this,`src_ZPCc`,[this.src_Z,this.src_P,this.src_Cc].join(`|`)),D(this,`src_ZCc`,[this.src_Z,this.src_Cc].join(`|`)),D(this,`cache`,{}),D(this,`opts`,{maxLength:1e4,urlAuth:!1,schema_names:[]}),this.opts=q(q({},this.opts),e)}set(e={}){return this.opts=q(q({},this.opts),e),this.cache={},this}escapeRE(e){return e.replace(/[.?*+^$[\]\\(){}|-]/g,`\\$&`)}nestedPairRE(e,t,n=4){let r=this.escapeRE(e),i=this.escapeRE(t),a=`(?:(?!${this.src_ZCc}|${r}|${i}).)`,o=`${r}${a}{0,1000}${i}`;for(let e=2;e<=n;e++)o=`${r}(?:${a}|${o}){0,1000}${i}`;return o}get_text_separators(){var e,t;return(t=(e=this.cache).text_separators)==null?e.text_separators=/[><\uff5c]/:t}get_pseudo_letter(){var e,t;return(t=(e=this.cache).src_pseudo_letter)==null?e.src_pseudo_letter=RegExp(`(?:(?!${this.get_text_separators().source}|${this.src_ZPCc})(?:${this.src_Any}))`):t}get_ipv4_addr(){var e,t;return(t=(e=this.cache).src_ip4)==null?e.src_ip4=RegExp(`(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9][0-9]|[0-9])[.]){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9][0-9]|[0-9])`):t}get_ipv6_addr(){var e,t;let n=`[0-9A-Fa-f]{1,4}`,r=`(?:(?:${n}:${n})|${this.get_ipv4_addr().source})`;return(t=(e=this.cache).src_ip6_addr)==null?e.src_ip6_addr=RegExp(`(?:(?:${n}:){6}${r}|::(?:${n}:){5}${r}|(?:${n})?::(?:${n}:){4}${r}|(?:(?:${n}:){0,1}${n})?::(?:${n}:){3}${r}|(?:(?:${n}:){0,2}${n})?::(?:${n}:){2}${r}|(?:(?:${n}:){0,3}${n})?::${n}:${r}|(?:(?:${n}:){0,4}${n})?::${r}|(?:(?:${n}:){0,5}${n})?::${n}|(?:(?:${n}:){0,6}${n})?::)`):t}get_ipv6_url_host(){var e,t;return(t=(e=this.cache).src_ip6_host)==null?e.src_ip6_host=RegExp(`\\[${this.get_ipv6_addr().source}\\]`):t}get_ipv6_mail_host(){var e,t;return(t=(e=this.cache).src_ipv6_mail_host)==null?e.src_ipv6_mail_host=RegExp(`\\[IPv6:${this.get_ipv6_addr().source}\\]`):t}get_auth(){var e,t;return(t=(e=this.cache).src_auth)==null?e.src_auth=RegExp(`(?:(?:(?!${this.src_ZCc}|[@/\\[\\]()]).){1,50}@)?`):t}get_port(){var e,t;return(t=(e=this.cache).src_port)==null?e.src_port=RegExp(`(?::(?:6(?:[0-4]\\d{3}|5(?:[0-4]\\d{2}|5(?:[0-2]\\d|3[0-5])))|[1-5]?\\d{1,4}))?`):t}get_host_terminator(){var e,t;return(t=(e=this.cache).src_host_terminator)==null?e.src_host_terminator=RegExp(`(?=$|${this.get_text_separators().source}|${this.src_ZPCc})(?!${this.opts[`---`]?`-(?!--)|`:`-|`}_|:\\d|\\.-|\\.(?!$|${this.src_ZPCc}))`):t}get_path_terminator(){var e,t;return(t=(e=this.cache).src_path_terminator)==null?e.src_path_terminator=RegExp(`${this.src_ZPCc}|${this.get_text_separators().source}`):t}get_path(){var e,t;return(t=(e=this.cache).src_path)==null?e.src_path=RegExp(`(?:[/?#](?:${this.nestedPairRE(`[`,`]`)}|${this.nestedPairRE(`(`,`)`)}|${this.nestedPairRE(`{`,`}`)}|\\"(?:(?!${this.src_ZCc}|["]).){1,100}\\"|\\'(?:(?!${this.src_ZCc}|[']).){1,100}\\'|\\'(?=${this.get_pseudo_letter().source}|[-]|:[a-zA-Z0-9])|\\.{2,20}[:]?[a-zA-Z0-9%/&]|\\.(?!${this.src_ZCc}|[.)]|$)|`+(this.opts[`---`]?`\\-(?!--(?:[^-]|$))(?:-{0,19})|`:`\\-{1,20}|`)+`,(?!${this.src_ZCc}|$)|;(?!${this.src_ZCc}|$)|\\!{1,20}(?!${this.src_ZCc}|[!]|$)|\\?(?!${this.src_ZCc}|[?]|$)|`+this.get_path_extra().source+`[\\\\/:%@#&=_~*]|(?!${this.get_path_terminator().source}).){1,${this.opts.maxLength}}|\\/)?`):t}get_mail_name(){var e,t;return(t=(e=this.cache).src_mail_name)==null?e.src_mail_name=RegExp("[-!#$%&'*+/=?^_`{|}~a-zA-Z0-9](?:[-!#$%&'*+/=?^_`{|}~a-zA-Z0-9]|[.](?=[-!#$%&'*+/=?^_`{|}~a-zA-Z0-9])){0,63}"):t}get_xn(){var e,t;return(t=(e=this.cache).src_xn)==null?e.src_xn=RegExp(`xn--[a-z0-9\\-]{1,59}`):t}get_tld(){if(this.cache.tld)return this.cache.tld;let e=[...new Set(this.opts.tlds||[])].sort().reverse().join(`|`);return this.cache.tld=RegExp(`${e||`$#none#$`}|${this.get_xn().source}`),this.cache.tld}get_domain_root(){var e,t;return(t=(e=this.cache).src_domain_root)==null?e.src_domain_root=RegExp(`(?:`+this.get_xn().source+`|${this.get_pseudo_letter().source}{1,63})`):t}get_domain(){var e,t;return(t=(e=this.cache).src_domain)==null?e.src_domain=RegExp(`(?:(?:${this.get_pseudo_letter().source})|(?:${this.get_pseudo_letter().source}(?:-|${this.get_pseudo_letter().source}){0,61}${this.get_pseudo_letter().source}))`):t}get_url_host_port(){var e,t;return(t=(e=this.cache).url_host_port)==null?e.url_host_port=RegExp(`(?:`+this.get_ipv6_url_host().source+`|(?:(?:(?:${this.get_domain().source})\\.){0,10}${this.get_domain().source}))`+this.get_port().source+this.get_host_terminator().source):t}get_fuzzy_url_host(){var e,t;return(t=(e=this.cache).fuzzy_url_host)==null?e.fuzzy_url_host=RegExp(`(?:(?:${this.get_domain().source})\\.){1,10}(?:${this.get_tld().source})`+this.get_host_terminator().source,`i`):t}get_mail_host(){var e,t;return(t=(e=this.cache).src_mail_host)==null?e.src_mail_host=RegExp(`(?:`+this.get_ipv6_mail_host().source+`|(?:(?:(?:${this.get_domain().source})\\.){0,4}${this.get_domain().source}))`+this.get_host_terminator().source):t}get_fuzzy_mail_host(){var e,t;return(t=(e=this.cache).src_fuzzy_mail_host)==null?e.src_fuzzy_mail_host=RegExp(`(?:`+this.get_ipv6_mail_host().source+`|(?:(?:(?:${this.get_domain().source})[.]){1,4}${this.get_domain_root().source}))`+this.get_host_terminator().source):t}get_path_extra(){var e,t;return(t=(e=this.cache).src_path_extra)==null?e.src_path_extra=RegExp(``):t}get_fuzzy_mail_host_search(){var e,t;return(t=(e=this.cache).mail_fuzzy_host_search)==null?e.mail_fuzzy_host_search=RegExp(`@${this.get_fuzzy_mail_host().source}`,`ig`):t}get_tld_search(){var e,t;return(t=(e=this.cache).tld_search)==null?e.tld_search=RegExp(`\\.(?:${this.get_tld().source})`+this.get_host_terminator().source,`ig`):t}get_fuzzy_ipv4_search(){var e,t;return(t=(e=this.cache).fuzzy_ipv4_search)==null?e.fuzzy_ipv4_search=RegExp(`(?:^|(?![.:/\\-_@])(?:[$+<=>^\`|\uff5c]|${this.src_ZPCc}))(${this.get_ipv4_addr().source})`+this.get_host_terminator().source,`ig`):t}get_fuzzy_link_host_validator(){var e,t;return(t=(e=this.cache).fuzzy_link_host_validator)==null?e.fuzzy_link_host_validator=RegExp(`(?![.:/\\-_@])(?:[$+<=>^\`|\uff5c]|${this.src_ZPCc})((?![$+<=>^\`|\uff5c])${this.get_fuzzy_url_host().source})$`,`i`):t}get_fuzzy_link_host_at_start_validator(){var e,t;return(t=(e=this.cache).fuzzy_link_host_at_start_validator)==null?e.fuzzy_link_host_at_start_validator=RegExp(`(?:^|(?![.:/\\-_@])(?:[$+<=>^\`|\uff5c]|${this.src_ZPCc}))((?![$+<=>^\`|\uff5c])${this.get_fuzzy_url_host().source})$`,`i`):t}get_path_validator(){var e,t;return(t=(e=this.cache).path_validator)==null?e.path_validator=new RegExp(this.get_path().source,`iy`):t}get_http_validator(){var e,t;return(t=(e=this.cache).http_validator)==null?e.http_validator=RegExp(`\\/\\/`+(this.opts.urlAuth?this.get_auth().source:``)+this.get_url_host_port().source+this.get_path().source,`iy`):t}get_relative_proto_validator(){var e,t;return(t=(e=this.cache).relative_proto_validator)==null?e.relative_proto_validator=RegExp((this.opts.urlAuth?this.get_auth().source:``)+`(?:localhost|${this.get_ipv6_url_host().source}|(?:(?:${this.get_domain().source})[.]){1,10}${this.get_domain_root().source})`+this.get_port().source+this.get_host_terminator().source+this.get_path().source,`iy`):t}get_mail_name_validator(){var e,t;return(t=(e=this.cache).mail_name_validator)==null?e.mail_name_validator=RegExp(`(?:^|${this.get_text_separators().source}|"|\\(|${this.src_ZCc})(${this.get_mail_name().source})$`):t}get_mailto_validator(){var e,t;return(t=(e=this.cache).mailto_validator)==null?e.mailto_validator=RegExp(`${this.get_mail_name().source}@${this.get_mail_host().source}`,`iy`):t}get_schema_names(){var e,t;return(t=(e=this.cache).schema_names)==null?e.schema_names=new RegExp((this.opts.schema_names||[]).map(e=>this.escapeRE(e)).join(`|`)):t}get_schema_search(){var e,t;return(t=(e=this.cache).schema_search)==null?e.schema_search=RegExp(`(^|(?!_)(?:[><\uff5c]|${this.src_ZPCc}))(${this.get_schema_names().source})`,`ig`):t}get_schema_at_start(){var e,t;return(t=(e=this.cache).schema_at_start)==null?e.schema_at_start=RegExp(`^${this.get_schema_search().source}`,`i`):t}},Kn={validate:(e,t,n)=>{let r=n.re.get_http_validator();r.lastIndex=t;let i=r.exec(e);return i?i[0].length:0},normalize:(e,t)=>t.normalize(e)},qn={"http:":Kn,"https:":Kn,"ftp:":Kn,"//":{validate:function(e,t,n){if(t>=3&&(e[t-3]===`:`||e[t-3]===`/`))return 0;let r=n.re.get_relative_proto_validator();r.lastIndex=t;let i=r.exec(e);return i?i[0].length:0},normalize:(e,t)=>t.normalize(e)},"mailto:":{validate:function(e,t,n){let r=n.re.get_mailto_validator();r.lastIndex=t;let i=r.exec(e);return i?i[0].length:0},normalize:(e,t)=>t.normalize(e)}},Jn=`a:cdefgilmnoqrstuwxz|b:abdefghijmnorstvwyz|c:acdfghiklmnoruvwxyz|d:ejkmoz|e:cegrstu|f:ijkmor|g:abdefghilmnpqrstuwy|h:kmnrtu|i:delmnoqrst|j:emop|k:eghimnprwyz|l:abcikrstuvy|m:acdeghklmnopqrstuvwxyz|n:acefgilopruz|o:m|p:aefghklmnrstwy|q:a|r:eosuw|s:abcdeghijklmnortuvxyz|t:cdfghjklmnortvwz|u:agksyz|v:aceginu|w:fs|y:et|z:amw`,Yn=`biz|com|edu|gov|net|org|pro|web|xxx|aero|asia|coop|info|museum|name|shop|рф`;function Xn(){let e=Yn.split(`|`);return Jn.split(`|`).forEach(t=>{let n=t.indexOf(`:`),r=t.slice(0,n);for(let i of t.slice(n+1))e.push(r+i)}),e}var Zn={fuzzyLink:!1,fuzzyEmail:!0,fuzzyIP:!1,"---":!1,tlds:Xn(),urlAuth:!1,maxLength:1e4},Qn=class{constructor(e,t,n,r){D(this,`schema`,void 0),D(this,`index`,void 0),D(this,`lastIndex`,void 0),D(this,`raw`,void 0),D(this,`text`,void 0),D(this,`url`,void 0);let i=e.slice(n,r);this.schema=t.toLowerCase(),this.index=n,this.lastIndex=r,this.raw=i,this.text=i,this.url=i}},$n=class{constructor(e={}){D(this,`__opts__`,void 0),D(this,`__schemas__`,void 0),D(this,`re`,void 0);let{rebuilder:t}=e,n=Un(e,Wn);this.__opts__=q(q({},Zn),n),this.__schemas__=q({},qn),this.re=t||new Gn,this.re.set(q(q({},this.__opts__),{},{schema_names:Object.keys(this.__schemas__)}))}add(e,t=null){if(!t)delete this.__schemas__[e];else{let n=q({normalize:(e,t)=>t.normalize(e)},t);this.__schemas__[e]=n}return this.re.set(q(q({},this.__opts__),{},{schema_names:Object.keys(this.__schemas__)})),this}set(e={}){return this.__opts__=q(q({},this.__opts__),e),this.re.set(q(q({},this.__opts__),{},{schema_names:Object.keys(this.__schemas__)})),this}test(e){if(!e.length)return!1;let t,n;for(n=this.re.get_schema_search(),n.lastIndex=0;(t=n.exec(e))!==null;)if(this.testSchemaAt(e,t[2],n.lastIndex))return!0;if(this.__opts__.fuzzyLink&&this.__schemas__[`http:`]&&(this.__opts__.fuzzyIP&&(n=this.re.get_fuzzy_ipv4_search(),n.lastIndex=0,n.test(e))||this.findFuzzyLinkHost(e,0)))return!0;if(this.__opts__.fuzzyEmail&&this.__schemas__[`mailto:`]&&e.indexOf(`@`)>=0){let n=this.re.get_fuzzy_mail_host_search(),r=this.re.get_mail_name_validator();for(n.lastIndex=0;(t=n.exec(e))!==null;){let n=e.slice(Math.max(0,t.index-65),t.index);if(r.test(n))return!0}}return!1}findFuzzyLinkHost(e,t){let n=this.re.get_tld_search();n.lastIndex=t;let r;for(;(r=n.exec(e))!==null;){let i=Math.max(0,t-2,r.index-64);i>0&&e.charCodeAt(i)>=56320&&e.charCodeAt(i)<=57343&&e.charCodeAt(i-1)>=55296&&e.charCodeAt(i-1)<=56319&&i--;let a=(i===0?this.re.get_fuzzy_link_host_at_start_validator():this.re.get_fuzzy_link_host_validator()).exec(e.slice(i,n.lastIndex));if(!a)continue;let o=n.lastIndex-a[1].length;if(!(o<t)){if(this.__opts__[`---`]&&e[n.lastIndex]===`-`){let t=this.re.get_fuzzy_url_host().exec(e.slice(o));if(t&&t[0].length>a[1].length)continue}return{schema:``,index:o,lastIndex:n.lastIndex}}}}testSchemaAt(e,t,n){return this.__schemas__[t.toLowerCase()]?this.__schemas__[t.toLowerCase()].validate(e.slice(0,n+this.__opts__.maxLength),n,this):0}match(e){let t=[],n=this.re.get_schema_search(),r,i,a,o,s,c,l,u,d=!1,f=!this.__opts__.fuzzyLink||!this.__schemas__[`http:`],p=f||!this.__opts__.fuzzyIP,m=!1,h=0;if(!e.length)return null;for(n.lastIndex=0,p||(r=this.re.get_fuzzy_ipv4_search(),r.lastIndex=0),this.__opts__.fuzzyEmail&&this.__schemas__[`mailto:`]&&(i=this.re.get_fuzzy_mail_host_search(),i.lastIndex=0,a=this.re.get_mail_name_validator());;){let g=Math.max(h-1,0);if(i&&a&&!m&&(!l||l.index<h))for(i.lastIndex<g&&(i.lastIndex=g);;){let t=i.exec(e);if(!t){m=!0,l=void 0;break}let n=a.exec(e.slice(Math.max(0,t.index-65),t.index));if(n){if(l={schema:`mailto:`,index:t.index-n[1].length,lastIndex:t.index+t[0].length},l.index>=h)break;i.lastIndex<g&&(i.lastIndex=g)}}if((!f||!p)&&(!c||c.index<h)){if(!f&&(!o||o.index<h)&&(o=this.findFuzzyLinkHost(e,h),o||(f=!0)),r&&!p&&(!s||s.index<h))for(r.lastIndex<h-2&&(r.lastIndex=h-2);;){let t=r.exec(e);if(!t){p=!0,s=void 0;break}if(s={schema:``,index:r.lastIndex-t[1].length,lastIndex:r.lastIndex},s.index>=h)break}c=o,s&&(!c||s.index<=c.index)&&(c=s)}let _=l;(!_||c&&c.index<_.index)&&(_=c);let v;if(!d)for(;;){if(!u){n.lastIndex<g&&(n.lastIndex=g);let t=n.exec(e);if(!t){d=!0;break}u={schema:t[2],index:t.index+t[1].length,lastIndex:t.index+t[0].length}}if(u.index<h){u=void 0;continue}if(_&&u.index>_.index)break;let t=u;u=void 0;let r=this.testSchemaAt(e,t.schema,t.lastIndex);if(r){v={schema:t.schema,index:t.index,lastIndex:t.lastIndex+r};break}}let y=v;if((!y||l&&(l.index<y.index||l.index===y.index&&l.lastIndex>y.lastIndex))&&(y=l),c&&(!y||c.index<=y.index)){let t=this.re.get_path_validator();t.lastIndex=c.lastIndex;let n=t.exec(e);c={schema:``,index:c.index,lastIndex:n?t.lastIndex:c.lastIndex}}if((!y||c&&(c.index<y.index||c.index===y.index&&c.lastIndex>y.lastIndex))&&(y=c),!y)break;y===l?l=void 0:y===c&&(c=void 0);let b=new Qn(e,y.schema,y.index,y.lastIndex);b.schema?this.__schemas__[b.schema].normalize(b,this):this.normalize(b),t.push(b),h=y.lastIndex}return t.length?t:null}matchAtStart(e){if(!e.length)return null;let t=this.re.get_schema_at_start().exec(e);if(!t)return null;let n=this.testSchemaAt(e,t[2],t[0].length);if(!n)return null;let r=new Qn(e,t[2],t.index+t[1].length,t.index+t[0].length+n);return this.__schemas__[r.schema].normalize(r,this),r}tlds(e,t=!1){return e=Array.isArray(e)?e:[e],t?this.__opts__.tlds=this.__opts__.tlds.concat(e):this.__opts__.tlds=e,this.re.set(q(q({},this.__opts__),{},{schema_names:Object.keys(this.__schemas__)})),this}normalize(e){e.schema||(e.url=`http://${e.url}`),e.schema===`mailto:`&&!/^mailto:/i.test(e.url)&&(e.url=`mailto:${e.url}`)}},J=0x7fffffff,Y=36,er=1,X=26,tr=38,nr=700,rr=72,ir=128,ar=`-`,or=/^xn--/,sr=/[^\0-\x7F]/,cr=/[\x2E\u3002\uFF0E\uFF61]/g,lr={overflow:`Overflow: input needs wider integers to process`,"not-basic":`Illegal input >= 0x80 (not a basic code point)`,"invalid-input":`Invalid input`},ur=35,Z=Math.floor,dr=String.fromCharCode;function Q(e){throw RangeError(lr[e])}function fr(e,t){let n=[],r=e.length;for(;r--;)n[r]=t(e[r]);return n}function pr(e,t){let n=e.split(`@`),r=``;n.length>1&&(r=n[0]+`@`,e=n[1]),e=e.replace(cr,`.`);let i=fr(e.split(`.`),t).join(`.`);return r+i}function mr(e){let t=[],n=0,r=e.length;for(;n<r;){let i=e.charCodeAt(n++);if(i>=55296&&i<=56319&&n<r){let r=e.charCodeAt(n++);(r&64512)==56320?t.push(((i&1023)<<10)+(r&1023)+65536):(t.push(i),n--)}else t.push(i)}return t}var hr=e=>String.fromCodePoint(...e),gr=function(e){return e>=48&&e<58?26+(e-48):e>=65&&e<91?e-65:e>=97&&e<123?e-97:Y},_r=function(e,t){return e+22+75*(e<26)-((t!=0)<<5)},vr=function(e,t,n){let r=0;for(e=n?Z(e/nr):e>>1,e+=Z(e/t);e>455;r+=Y)e=Z(e/ur);return Z(r+36*e/(e+tr))},yr=function(e){let t=[],n=e.length,r=0,i=ir,a=rr,o=e.lastIndexOf(ar);o<0&&(o=0);for(let n=0;n<o;++n)e.charCodeAt(n)>=128&&Q(`not-basic`),t.push(e.charCodeAt(n));for(let s=o>0?o+1:0;s<n;){let o=r;for(let t=1,i=Y;;i+=Y){s>=n&&Q(`invalid-input`);let o=gr(e.charCodeAt(s++));o>=Y&&Q(`invalid-input`),o>Z((J-r)/t)&&Q(`overflow`),r+=o*t;let c=i<=a?er:i>=a+X?X:i-a;if(o<c)break;let l=Y-c;t>Z(J/l)&&Q(`overflow`),t*=l}let c=t.length+1;a=vr(r-o,c,o==0),Z(r/c)>J-i&&Q(`overflow`),i+=Z(r/c),r%=c,t.splice(r++,0,i)}return String.fromCodePoint(...t)},br=function(e){let t=[];e=mr(e);let n=e.length,r=ir,i=0,a=rr;for(let n of e)n<128&&t.push(dr(n));let o=t.length,s=o;for(o&&t.push(ar);s<n;){let n=J;for(let t of e)t>=r&&t<n&&(n=t);let c=s+1;n-r>Z((J-i)/c)&&Q(`overflow`),i+=(n-r)*c,r=n;for(let n of e)if(n<r&&++i>J&&Q(`overflow`),n===r){let e=i;for(let n=Y;;n+=Y){let r=n<=a?er:n>=a+X?X:n-a;if(e<r)break;let i=e-r,o=Y-r;t.push(dr(_r(r+i%o,0))),e=Z(i/o)}t.push(dr(_r(e,0))),a=vr(i,c,s===o),i=0,++s}++i,++r}return t.join(``)},xr={version:`2.3.1`,ucs2:{decode:mr,encode:hr},decode:yr,encode:br,toASCII:function(e){return pr(e,function(e){return sr.test(e)?`xn--`+br(e):e})},toUnicode:function(e){return pr(e,function(e){return or.test(e)?yr(e.slice(4).toLowerCase()):e})}},Sr={default:{options:{html:!1,xhtmlOut:!1,breaks:!1,langPrefix:`language-`,linkify:!1,typographer:!1,quotes:`“”‘’`,highlight:null,maxNesting:100},components:{core:{},block:{},inline:{}}},zero:{options:{html:!1,xhtmlOut:!1,breaks:!1,langPrefix:`language-`,linkify:!1,typographer:!1,quotes:`“”‘’`,highlight:null,maxNesting:20},components:{core:{rules:[`normalize`,`block`,`strip_references`,`inline`,`text_join`]},block:{rules:[`paragraph`]},inline:{rules:[`text`],rules2:[`balance_pairs`,`fragments_join`]}}},commonmark:{options:{html:!0,xhtmlOut:!0,breaks:!1,langPrefix:`language-`,linkify:!1,typographer:!1,quotes:`“”‘’`,highlight:null,maxNesting:20},components:{core:{rules:[`normalize`,`block`,`strip_references`,`inline`,`text_join`]},block:{rules:[`blockquote`,`code`,`fence`,`heading`,`hr`,`html_block`,`lheading`,`list`,`reference`,`paragraph`]},inline:{rules:[`autolink`,`backticks`,`emphasis`,`entity`,`escape`,`html_inline`,`image`,`link`,`newline`,`text`],rules2:[`balance_pairs`,`emphasis`,`fragments_join`]}}}},Cr=/^(vbscript|javascript|file|data):/,wr=/^data:image\/(gif|png|jpeg|webp);/,Tr=[`http:`,`https:`,`mailto:`],$=class{validateLink(e){let t=e.trim().toLowerCase();return!Cr.test(t)||wr.test(t)}normalizeLink(e){let t=b(e,!0);if(t.hostname&&(!t.protocol||Tr.indexOf(t.protocol)>=0))try{t.hostname=xr.toASCII(t.hostname)}catch(e){}return t.auth&&(t.auth=s(t.auth)),t.hostname&&(t.hostname=s(t.hostname)),t.pathname&&(t.pathname=s(t.pathname)),t.search&&(t.search=s(t.search)),t.hash&&(t.hash=s(t.hash)),c(t)}normalizeLinkText(e){let t=b(e,!0);if(t.hostname&&(!t.protocol||Tr.indexOf(t.protocol)>=0))try{t.hostname=xr.toUnicode(t.hostname)}catch(e){}return i(c(t),i.defaultChars+`%`)}constructor(...e){D(this,`inline`,new Bn),D(this,`block`,new tn),D(this,`core`,new Ot),D(this,`renderer`,new Qe),D(this,`linkify`,new $n),D(this,`utils`,Ae),D(this,`helpers`,Object.assign({},Ze));let[t,n]=e;typeof t==`string`?(this.configure(t),n&&this.set(n)):(this.configure(`default`),this.set(t||{}))}set(e){return Object.assign(this.options,e),this}configure(e){let t;if(typeof e==`string`){let n=e;if(t=Sr[n],!t)throw Error(`Wrong 'markdown-it' preset "${n}", check name`)}else t=e;if(!t)throw Error("Wrong `markdown-it` preset, can't be empty");t.options&&(this.options=q({},t.options));let n=t.components;if(n){var r;[`core`,`block`,`inline`].forEach(e=>{var t;let r=(t=n[e])==null?void 0:t.rules;r&&this[e].ruler.enableOnly(r)});let e=(r=n.inline)==null?void 0:r.rules2;e&&this.inline.ruler2.enableOnly(e)}return this}enable(e,t=!1){let n=[];Array.isArray(e)||(e=[e]),[`core`,`block`,`inline`].forEach(t=>{n=n.concat(this[t].ruler.enable(e,!0))}),n=n.concat(this.inline.ruler2.enable(e,!0));let r=e.filter(e=>n.indexOf(e)<0);if(r.length&&!t)throw Error(`MarkdownIt. Failed to enable unknown rule(s): ${r}`);return this}disable(e,t=!1){let n=[];Array.isArray(e)||(e=[e]),[`core`,`block`,`inline`].forEach(t=>{n=n.concat(this[t].ruler.disable(e,!0))}),n=n.concat(this.inline.ruler2.disable(e,!0));let r=e.filter(e=>n.indexOf(e)<0);if(r.length&&!t)throw Error(`MarkdownIt. Failed to disable unknown rule(s): ${r}`);return this}use(e,...t){return e.apply(e,[this,...t]),this}parse(e,t){if(typeof e!=`string`)throw Error(`Input data should be a String`);let n=new this.core.State(e,this,t);return this.core.process(n),n.tokens}render(e,t={}){return this.renderer.render(this.parse(e,t),this.options,t)}parseInline(e,t){let n=new this.core.State(e,this,t);return n.inlineMode=!0,this.core.process(n),n.tokens}renderInline(e,t={}){return this.renderer.render(this.parseInline(e,t),this.options,t)}};return D($,`Token`,R),D($,`Ruler`,z),D($,`Renderer`,Qe),D($,`ParserCore`,Ot),D($,`StateCore`,$e),D($,`ParserBlock`,tn),D($,`StateBlock`,kt),D($,`ParserInline`,Bn),D($,`StateInline`,nn),je($)});
  return module.exports
}
