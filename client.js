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
  id: "dsh-page-annotator",
  factory(require) {
    const React = require('react')
    const { defineStore } = require('@deepseek-ai/dsh-client-store')

    const h = React.createElement

    /** This package's reserved name. */
    const PKG = "dsh-page-annotator"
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

    /** Files this page can draw: HTML as-is, Markdown and plain text as text. */
    const TEXT_PATH = /\.(md|markdown|txt|text|log)$/i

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

    /** Keep a numeric value inside both ends of a range. */
    function clamp(value, min, max) {
      return Math.min(Math.max(value, min), max)
    }

    const zh = {
      'tab.title': '页面批注',
      'tab.guide': '把工作区里的 HTML 页面放在右栏，选中文字写批注，再一起发回对话。',
      'frame.title': '页面正文',
      'kind.text': 'Markdown / 文本文件按原文显示，方便引用原句。',
      'path.label': '页面路径',
      'path.placeholder': '工作区里的 HTML 路径，例如 /root/General/report.html',
      'path.load': '读取',
      'path.none': '未选择页面',
      'status.empty': '还没有读取页面。',
      'status.emptyDetail': '在对话里点 HTML 文件会直接打开这一页；也可以在上面填入工作区里的 HTML 路径，点「读取」。切换会话不会自动打开页面。',
      'head.reload': '重新读取',
      'status.loading': '正在读取页面……',
      'status.failed': '无法读取页面文件。',
      'status.detail': '路径必须在当前会话的工作区内，并且文件仍然存在。',
      'status.retry': '重新读取',
      'status.timeout': '读取超时：文件服务没有响应。',
      'status.workspaceHint': '当前会话的工作区：{path}',
      'status.notUtf8': '这个文件不是 UTF-8 文本，无法按 HTML 预览。',
      'notes.title': '批注',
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
      'tab.title': 'Page annotator',
      'tab.guide': 'Open a workspace HTML page beside the chat, select passages to annotate, then send the group back to the conversation.',
      'frame.title': 'Page content',
      'kind.text': 'Markdown and text files are shown verbatim so quoted passages stay exact.',
      'path.label': 'Page path',
      'path.placeholder': 'An HTML path inside the workspace, e.g. /root/work/article.html',
      'path.load': 'Read',
      'path.none': 'No page selected',
      'status.empty': 'No page is open yet.',
      'status.emptyDetail': 'Clicking an HTML file in the chat opens it here; you can also enter an HTML path above and press Read. Switching Sessions opens nothing on its own.',
      'head.reload': 'Read again',
      'status.loading': 'Reading the page…',
      'status.failed': 'The page file could not be read.',
      'status.detail': 'The path must be inside this Session\'s workspace and the file must still exist.',
      'status.retry': 'Read again',
      'status.timeout': 'Read timed out: the file service did not answer.',
      'status.workspaceHint': 'This Session\'s workspace: {path}',
      'status.notUtf8': 'This file is not UTF-8 text, so it cannot be previewed as HTML.',
      'notes.title': 'Annotations',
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
.pa-root { display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); }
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
.pa-preview { position: relative; flex: 1 1 auto; min-height: 120px; overflow: hidden; background: var(--dsw-alias-bg-layer-1); }
.pa-frame { display: block; width: 100%; height: 100%; border: 0; background: #ffffff; }
.pa-status { position: absolute; inset: 0; display: flex; flex-direction: column; gap: 10px; align-items: center; justify-content: center; padding: 16px; text-align: center; background: var(--dsw-alias-bg-base); }
.pa-status-text { font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.pa-status-detail { font-size: 11px; line-height: 17px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.pa-notes { display: flex; flex: none; flex-direction: column; max-height: 45%; min-height: 0; border-top: 1px solid var(--dsw-alias-border-l2); }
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
            entry.status = 'loading'
            if (typeof path === 'string') entry.path = path
            entry.failure = undefined
            entry.sendState = 'idle'
          },
          read: (draft, tabId, html) => {
            const entry = bucket(draft, tabId)
            entry.status = 'ready'
            entry.html = html
            entry.failure = undefined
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
            entry.sendState = 'idle'
            entry.annotations = []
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
      const { t, useTabInfo, useStore, actions, readSource, sendToConversation } = props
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
      const [sandboxed, setSandboxed] = React.useState(true)
      const [notice, setNotice] = React.useState(undefined)
      const [pathDraft, setPathDraft] = React.useState(source === undefined ? (view.path ?? '') : source.path)

      const request = React.useCallback((nextPath, explicitSessionId) => {
        const path = (typeof nextPath === 'string' ? nextPath : (view.path || pathDraft)).trim()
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
          if (!live) return
          live = false
          actions.readFailed(tab.id, 'timeout')
        }, 12000)
        const settle = (failure) => {
          window.clearTimeout(timer)
          if (!live) return
          live = false
          if (failure === undefined) return
          actions.readFailed(tab.id, failure)
        }
        void readSource(tab.signal, path, explicitSessionId).then((result) => {
          if (result.ok) {
            window.clearTimeout(timer)
            if (!live) return
            live = false
            actions.read(tab.id, result.html)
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
        if (source === undefined) return undefined
        const key = source.sessionId + ':' + source.path
        if (sourceKeyRef.current === key) return undefined
        sourceKeyRef.current = key
        if (state !== undefined && state.html !== undefined && state.path === source.path) return undefined
        // Fire and forget: a store update from this read must not cancel it, and
        // the source key stops the effect from asking twice.
        request(source.path, source.sessionId)
        return undefined
      }, [source, state, request])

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
        if (doc === null) {
          // A host that refuses same-origin access still needs selectable content.
          setSandboxed(current => current ? false : current)
          return
        }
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
        const onClick = (event) => {
          const target = event.target
          const anchor = target !== null && target !== undefined && typeof target.closest === 'function'
            ? target.closest('a[href]') : null
          if (anchor === null || anchor === undefined) return
          event.preventDefault()
          event.stopPropagation()
          flashNotice(t('frame.linkBlocked'))
        }
        doc.addEventListener('pointerup', onPointerUp)
        doc.addEventListener('mouseup', onPointerUp)
        doc.addEventListener('keyup', onKeyUp)
        doc.addEventListener('selectionchange', onSelectionChange)
        doc.addEventListener('click', onClick, true)
        attachedDocRef.current = doc
        detachRef.current = () => {
          if (settle !== 0) window.clearTimeout(settle)
          settle = 0
          doc.removeEventListener('pointerup', onPointerUp)
          doc.removeEventListener('mouseup', onPointerUp)
          doc.removeEventListener('keyup', onKeyUp)
          doc.removeEventListener('selectionchange', onSelectionChange)
          doc.removeEventListener('click', onClick, true)
          attachedDocRef.current = undefined
          detachRef.current = undefined
        }
      }, [flashNotice, t])

      // Re-attach whenever a new document has been drawn, and poll briefly in case
      // the frame's load callback lands on a document created later.
      React.useEffect(() => {
        if (view.status !== 'ready') return undefined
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
      }, [view.status, view.html, sandboxed, attach])

      const closeComposer = () => {
        setDraft('')
        setComposer(undefined)
      }

      const addAnnotation = () => {
        if (composer === undefined) return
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

      const send = () => {
        if (view.annotations.length === 0 || view.sendState === 'sending') return
        actions.sending(tab.id)
        const text = composeMessage(view.annotations, t, view.path)
        void Promise.resolve(sendToConversation(text)).then(() => {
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

      return h('div', { className: 'pa-root' },
        h('div', { className: 'pa-head' },
          h('div', { className: 'pa-head-text' },
            h('span', { className: 'pa-file', title: view.path }, view.path === '' ? t('path.none') : fileName(view.path)),
            h('span', { className: 'pa-path', title: view.path }, view.path === '' ? t('path.none') : view.path),
          ),
          h('button', {
            type: 'button', className: 'pa-icon', title: t('head.reload'),
            'aria-label': t('head.reload'), onClick: () => { request(view.path) },
          }, h(RefreshGlyph, null)),
        ),
        TEXT_PATH.test(view.path === '' ? '' : view.path) && h('p', { className: 'pa-notice' }, t('kind.text')),
        notice !== undefined && h('p', { className: 'pa-notice', role: 'status' }, notice),
        h('div', { className: 'pa-bar' },
          h('input', {
            className: 'pa-input',
            value: pathDraft,
            placeholder: t('path.placeholder'),
            'aria-label': t('path.label'),
            spellCheck: false,
            onChange: event => { setPathDraft(event.target.value) },
            onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); request(pathDraft) } },
          }),
          h('button', {
            type: 'button', className: 'pa-btn pa-load', disabled: view.status === 'loading',
            onClick: () => { request(pathDraft) },
          }, t('path.load')),
        ),
        h('div', { className: 'pa-preview', ref: wrapRef },
          view.status === 'ready' && view.html !== undefined && h('iframe', {
            ref: frameRef,
            className: 'pa-frame',
            title: t('frame.title'),
            srcDoc: view.html,
            sandbox: sandboxed ? 'allow-same-origin' : undefined,
            onLoad: event => { attach(event.currentTarget, true) },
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
              type: 'button', className: 'pa-btn', onClick: () => { request(view.path) },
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
                disabled: draft.trim() === '', onClick: addAnnotation,
              }, t('popover.add')),
            ),
          ),
        ),
        h('section', { className: 'pa-notes' },
          h('div', { className: 'pa-notes-head' },
            h('span', null, t('notes.title')),
            h('span', null, String(count)),
          ),
          h('div', { className: 'pa-list' },
            count === 0
              ? h('p', { className: 'pa-empty' }, t('notes.empty'))
              : view.annotations.map(item => h('article', { key: item.id, className: 'pa-item' },
                h('p', { className: 'pa-quote' }, item.quote),
                h('p', { className: 'pa-comment' }, item.comment),
              )),
          ),
          view.sendState === 'failed' && h('p', { className: 'pa-error', role: 'alert' }, t('notes.sendFailed')),
          h('div', { className: 'pa-foot' },
            h('button', {
              type: 'button', className: 'pa-send',
              disabled: count === 0 || sending, onClick: send,
            }, sendLabel),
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
        readSource: (signal, path, explicitSessionId) => ctx.remote.workspaceFiles.readBytes(
          typeof explicitSessionId === 'string' ? explicitSessionId : sessionId, path, {}, signal,
        ).then((result) => {
          if (!result.ok) return { ok: false, failure: result.error.message }
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(result.value.data)
            return { ok: true, html: TEXT_PATH.test(path) ? textDocument(text) : text }
          } catch (_decodeFailure) {
            return { ok: false, failure: 'not-utf8' }
          }
        }),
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
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'remote', 'remote.workspaceFiles', 'sessions'],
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
            return parsed !== undefined && isSupportedPath(parsed.path)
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
    }
  },
})
