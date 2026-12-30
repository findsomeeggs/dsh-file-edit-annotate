const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')

function setup(extra = {}) {
  let bundle, store, body, plugin
  const source = fs.readFileSync(`${__dirname}/client.js`, 'utf8')
  vm.runInNewContext(source, { TextDecoder, window: { setTimeout: () => 1, __ModuleLoader__: { load: x => { bundle = x } } } })
  plugin = bundle.factory(name => name === 'react' ? {} : { defineStore: x => x })
  plugin.apply({
    effect: f => f(), locale: { bind: () => k => k, register() {} }, sidebarRightTabs: { register() {} },
    slots: { inject: (_, f) => f(), register: spec => { if (spec.store) { store = spec.store; body = spec; body.internals = plugin.internals } } },
    ...extra,
  })
  return { store, body }
}

test('source edits stay with the file and a successful save preserves its annotations', () => {
  const { store } = setup()
  const state = store.init(), a = store.actions
  a.reading(state, 'tab', 'report.md')
  a.read(state, 'tab', { html:'old preview', text:'原文', version:'v1', path:'/work/report.md', editable:true })
  a.added(state, 'tab', '原文', '保留线索')
  assert.equal(state.byTab.tab.text, '原文')
  a.edited(state, 'tab', '改后文字')
  a.saved(state, 'tab', '改后文字', 'v2')
  assert.equal(state.byTab.tab.text, '改后文字')
  assert.equal(state.byTab.tab.editText, '改后文字')
  assert.equal(state.byTab.tab.version, 'v2')
  assert.equal(state.byTab.tab.annotations[0].comment, '保留线索')
  assert.match(state.byTab.tab.html, /改后文字/)
  a.reading(state, 'tab', 'other.md')
  assert.equal(state.byTab.tab.annotations.length, 0)
})

test('the file opened from the conversation supplies source bytes and a guarded save uses that session', async () => {
  const calls = []
  const {body} = setup({
    remote: { workspaceFiles: { readBytes: async () => ({ok:true,value:{ data:Buffer.from('\ufeff# 原文\r\n'), absolutePath:'/work/report.md',version:'v1' }}) } },
    connection:{rpc:{ call: async (...args) => { calls.push(args); return {ok:true,value:{version:'v2'}} } }},
  })
  const api = body.inject('current')
  const signal = new AbortController().signal
  const read = await api.readSource(signal, 'report.md')
  assert.equal(read.text, '\ufeff# 原文\r\n')
  assert.equal(read.path, '/work/report.md')
  assert.equal(read.version, 'v1')
  assert.equal(read.editable, true)
  assert.equal((await api.readSource(signal, 'report.md', 'other')).editable, false)
  for (const suffix of ['md', 'markdown', 'html', 'htm', 'txt', 'text', 'log']) {
    assert.equal((await api.readSource(signal, `report.${suffix}`, 'current')).editable, true, suffix)
  }
  await api.saveSource('/work/report.md', 'v1', '新文', signal)
  assert.equal(calls[0][2].sessionId, 'current')
  assert.equal(calls[0][2].version, 'v1')
  assert.equal(calls[0][2].text, '新文')
})

test('file reads support the legacy path on argument rejection, but never retry access denials', async () => {
  const calls = []
  const { body } = setup({ remote: { workspaceFiles: { readBytes: async (_scope, location) => {
    calls.push(location)
    if (location.path === '/denied.md') return { ok: false, error: { code: 'gateway/forbidden', message: 'denied' } }
    if (typeof location !== 'string') return { ok: false, error: { code: 'gateway/input-invalid' } }
    return { ok: true, value: { data: Buffer.from('# Readable'), version: 'v1' } }
  } } } })
  const read = body.inject('current').readSource
  const signal = new AbortController().signal
  assert.equal((await read(signal, '/legacy.md')).text, '# Readable')
  assert.equal((await read(signal, '/denied.md')).failure, 'denied')
  assert.deepEqual(calls.map(value => typeof value === 'string' ? value : value.path), ['/legacy.md', '/legacy.md', '/denied.md'])
  assert.deepEqual(calls.map(value => typeof value), ['object', 'string', 'object'])
})

// --- visual in-page text editing: source mapping -----------------------------

test('scan finds text runs in document order and skips script, style and comments', () => {
  const { body } = setup()
  const html = '<!doctype html><html><head><title>标题</title><style>p{color:red}</style></head>'
    + '<body class="x"><p>你好<strong>世界</strong>！</p><!-- 注释 --><script>var a = "x"</script><p>尾</p></body></html>'
  const runs = body.internals.scanTextRuns(html)
  assert.equal(runs.length, 4)
  assert.deepEqual(Array.from(runs, r => r.text), ['你好', '世界', '！', '尾'])
  assert.equal(html.slice(runs[0].start, runs[0].end), '你好')
})

test('replacing one text run keeps every tag, attribute and other run intact', () => {
  const { body } = setup()
  const html = '<!doctype html><html><body class="a"><p>你好<strong>世界</strong>！</p></body></html>'
  const runs = body.internals.scanTextRuns(html)
  const out = body.internals.replaceRun(html, runs, 1, '墨')
  assert.equal(out.ok, true)
  assert.equal(out.source, '<!doctype html><html><body class="a"><p>你好<strong>墨</strong>！</p></body></html>')
})

test('replacement re-encodes characters that would break the markup', () => {
  const { body } = setup()
  const html = '<p>a&amp;b</p>'
  const runs = body.internals.scanTextRuns(html)
  assert.equal(runs[0].text, 'a&b')
  assert.equal(body.internals.replaceRun(html, runs, 0, 'x & <y>').source, '<p>x &amp; &lt;y&gt;</p>')
})

test('scan finds nothing to edit when the body holds no text', () => {
  const { body } = setup()
  const runs = body.internals.scanTextRuns('<html><head><title>t</title></head><body><img src="x"></body></html>')
  assert.equal(runs.length, 0)
})

test('a visual patch marks the file dirty and saving sends the patched source', () => {
  const { store } = setup()
  const state = store.init(), a = store.actions
  a.reading(state, 'tab', 'page.html')
  a.read(state, 'tab', { html: '<p>旧</p>', text: '<p>旧</p>', version: 'v1', path: '/work/page.html', editable: true })
  a.patched(state, 'tab', '<p>新</p>', { index: 0, before: '旧', after: '新' })
  assert.equal(state.byTab.tab.editText, '<p>新</p>')
  assert.equal(state.byTab.tab.html, '<p>新</p>')
  assert.notEqual(state.byTab.tab.editText, state.byTab.tab.text)
  a.saved(state, 'tab', '<p>新</p>', 'v2')
  assert.equal(state.byTab.tab.text, '<p>新</p>')
})

test('the tab body renders a ready HTML file with its visual-edit toolbar', () => {
  const fs = require('node:fs')
  const source = fs.readFileSync(`${__dirname}/client.js`, 'utf8')
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'fragment',
    useState: initial => [initial === false ? true : initial, () => {}],
    useRef: value => ({ current: value }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect: () => {},
  }
  let bundle, spec, Body
  const context = {
    TextDecoder,
    window: { setTimeout: () => 1, clearTimeout: () => {}, __ModuleLoader__: { load: x => { bundle = x } } },
  }
  vm.runInNewContext(source, context)
  const plugin = bundle.factory(name => name === 'react' ? react : { defineStore: x => x })
  plugin.apply({
    effect: f => f(),
    locale: { bind: () => k => k, register() {} },
    sidebarRightTabs: { register() {} },
    slots: { inject: (_, f) => f(), register: (s, component) => { if (s.store) { spec = s; Body = component } } },
  })
  const bucket = { status: 'ready', text: '<p>你好</p>', html: '<p>你好</p>', version: 'v1', path: '/w/a.html', editable: true, annotations: [], sendState: 'idle' }
  const props = {
    t: k => k,
    useTabInfo: () => ({ tab: { id: 't1', title: 'a.html', signal: new AbortController().signal, contentId: 'sidebar://page-annotator' } }),
    useStore: () => bucket,
    actions: { patched() {}, edited() {}, saveStatus() {}, editMode() {}, readFailed() {}, reading() {}, read() {}, added() {}, sending() {}, sent() {}, sendFailed() {}, forget() {} },
    readSource: async () => ({ ok: false, failure: 'x' }),
    saveSource: async () => ({ ok: true, value: { version: 'v2' } }),
    sendToConversation: async () => {},
  }
  const tree = Body(props)
  assert.equal(tree.type, 'div')
  assert.equal(tree.props.className, 'pa-root')
  const flat = []
  const walk = node => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    flat.push(node); (node.children ?? []).forEach(walk)
  }
  walk(tree)
  const toolbar = flat.find(node => node.props?.className === 'pa-bar pa-editbar')
  const switchIndex = toolbar.children.findIndex(node => node?.type === 'label' && node.children.some(child => child?.props?.role === 'switch'))
  assert.ok(switchIndex >= 0)
  const star = toolbar.children[switchIndex + 1]
  assert.equal(star.type, 'a')
  assert.equal(star.props.href, 'https://github.com/findsomeeggs/dsh-file-edit-annotate')
  assert.equal(star.props.target, '_blank')
  assert.equal(star.props.rel, 'noopener noreferrer')
  assert.equal(star.props.title, 'project.starHint')
  assert.equal(star.children[0].type, 'svg')
  assert.equal(star.children[0].props.fill, 'none')
  assert.equal(star.children[1], 'project.star')
  assert.ok(flat.some(node => node.type === 'p' && node.props.className === 'pa-notice'), 'shows the visual-edit hint')
  assert.ok(flat.some(node => node.type === 'textarea' && node.props.className === 'pa-editor') === false, 'preview mode hides the source editor')
  for (const suffix of ['md', 'markdown', 'html', 'htm', 'txt', 'text', 'log']) {
    flat.length = 0
    walk(Body({ ...props, useStore: () => ({ ...bucket, path: `/w/report.${suffix}` }) }))
    assert.ok(flat.some(node => node.type === 'button' && node.children.includes('edit.open')), suffix)
  }
  flat.length = 0
  walk(Body({ ...props, useStore: () => ({ ...bucket, path: '/w/report.md', editing: true, editText: '# Live draft' }) }))
  assert.ok(flat.some(node => node.type === 'textarea' && node.props.value === '# Live draft'))
  assert.ok(flat.some(node => node.type === 'iframe' && /<h1[^>]*>Live draft<\/h1>/.test(node.props.srcDoc)))
})

test('rewriting UI is a pane card, never an overlay on the page', () => {
  const source = require('node:fs').readFileSync(`${__dirname}/client.js`, 'utf8')
  const cardState = { index: 0, text: '新句子', original: '旧句子', ticket: 0, path: '/w/a.html', version: 'v1', source: '<p>旧句子</p>', contentId: 'sidebar://page-annotator' }
  let stateIndex = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'fragment',
    useState: initial => { const i = stateIndex++; return [i === 2 ? true : i === 3 ? cardState : initial, () => {}] },
    useRef: value => ({ current: value }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect: () => {},
  }
  let bundle, Body
  vm.runInNewContext(source, { TextDecoder, window: { setTimeout: () => 1, clearTimeout: () => {}, __ModuleLoader__: { load: x => { bundle = x } } } })
  const plugin = bundle.factory(name => name === 'react' ? react : { defineStore: x => x })
  plugin.apply({
    effect: f => f(),
    locale: { bind: () => k => k, register() {} },
    sidebarRightTabs: { register() {} },
    slots: { inject: (_, f) => f(), register: (s, component) => { if (s.store) Body = component } },
  })
  const bucket = { status: 'ready', text: '<p>旧句子</p>', html: '<p>旧句子</p>', version: 'v1', path: '/w/a.html', editable: true, annotations: [], sendState: 'idle' }
  const props = {
    t: k => k,
    useTabInfo: () => ({ tab: { id: 't1', title: 'a.html', signal: new AbortController().signal, contentId: 'sidebar://page-annotator' } }),
    useStore: () => bucket,
    actions: { patched() {}, edited() {}, saveStatus() {}, editMode() {}, readFailed() {}, reading() {}, read() {}, added() {}, sending() {}, sent() {}, sendFailed() {}, forget() {} },
    readSource: async () => ({ ok: false, failure: 'x' }), saveSource: async () => ({ ok: true, value: { version: 'v2' } }), sendToConversation: async () => {},
  }
  const tree = Body(props)
  const find = (node, pred, ancestors = []) => {
    if (node === null || node === undefined) return undefined
    if (Array.isArray(node)) return node.map(child => find(child, pred, ancestors)).find(Boolean)
    if (typeof node !== 'object') return undefined
    if (pred(node, ancestors)) return { node, ancestors }
    return (node.children ?? []).map(child => find(child, pred, [...ancestors, node])).find(Boolean)
  }
  const card = find(tree, node => node.props?.className === 'pa-editcard')
  assert.ok(card, 'renders the rewriting card while a passage is being rewritten')
  const overlay = find(tree, node => node.props?.className === 'pa-pop' && node.children?.some(child => child?.props?.className?.includes('pa-pop-long')))
  assert.equal(overlay, undefined, 'does not draw a floating box over the page')
  assert.ok(!card.ancestors.some(node => node.props?.className === 'pa-preview'), 'card lives outside the preview surface')
  assert.ok(card.ancestors.some(node => node.props?.className === 'pa-dock'), 'card sits in the capped dock with the notes')
  const render = overrides => {
    stateIndex = 0
    return Body({ ...props, useStore: () => ({ ...bucket, ...overrides }) })
  }
  assert.equal(find(render({ path: '/w/b.html' }), node => node.props?.['data-pa-editcard']), undefined)
  const readonly = render({ editable: false })
  assert.equal(find(readonly, node => node.props?.['data-pa-editcard'] || node.children?.includes('edit.visualHint')), undefined)
  assert.ok(find(readonly, node => node.type === 'iframe'))
  const saving = render({ saveStatus: 'saving' })
  assert.equal(find(saving, node => node.props?.['aria-label'] === 'edit.textLabel').node.props.readOnly, true)
  assert.equal(find(saving, node => node.children?.includes('edit.textApply')).node.props.disabled, true)
})


test('source mapping verifies text and rejects equal-count reorder and duplicate targets', () => {
  const { body } = setup()
  const { scanTextRuns, verifiedRunIndex } = body.internals
  const map = (source, values, targetIndex) => {
    const nodes = values.map(nodeValue => ({ nodeValue, parentNode: { nodeName: 'P' } }))
    const doc = { body: {}, createTreeWalker: () => {
      let i = 0
      return { nextNode: () => nodes[i++] ?? null }
    } }
    return verifiedRunIndex(doc, nodes[targetIndex], scanTextRuns(source))
  }
  const source = '<body><p>A &amp; B</p><p>C</p></body>'
  assert.equal(map(source, ['A & B', 'C'], 1), 1)
  assert.equal(map(source, ['C', 'A & B'], 0), -1)
  assert.equal(map(source, ['A & B', 'Different'], 0), -1)
  assert.equal(map('<body><p>A</p><p>&#65;</p></body>', ['A', 'A'], 1), -1)
})

test('source and visual edits cannot mutate a save snapshot or a readonly file', () => {
  const { store } = setup()
  const state = store.init(), a = store.actions
  const base = { html: '<p>one</p>', text: '<p>one</p>', version: 'v1', path: '/work/page.html' }
  a.read(state, 'tab', { ...base, editable: true })
  a.patched(state, 'tab', '<p>saving</p>', { index: 0, before: '旧', after: '新' })
  a.saveStatus(state, 'tab', 'saving')
  a.patched(state, 'tab', '<p>lost visual edit</p>', { index: 0, before: '旧', after: '新' })
  a.edited(state, 'tab', '<p>lost source edit</p>')
  assert.equal(state.byTab.tab.editText, '<p>saving</p>')
  assert.equal(state.byTab.tab.saveStatus, 'saving')
  a.read(state, 'tab', { ...base, editable: false })
  a.patched(state, 'tab', '<p>blocked</p>', { index: 0, before: '旧', after: '新' })
  a.edited(state, 'tab', '<p>also blocked</p>')
  assert.equal(state.byTab.tab.editText, base.text)
  assert.equal(state.byTab.tab.html, base.html)
})


test('Markdown renders headings and tables without executing HTML', () => {
  const { body } = setup()
  const html = body.internals.htmlForSource('a.md', '# Title\n\n| A |\n| --- |\n| **B** |\n\n<script>alert(1)</script>')
  assert.match(html, /<h1[^>]*>Title<\/h1>/)
  assert.match(html, /<table>/)
  assert.match(html, /<strong><span[^>]*>B<\/span><\/strong>/)
  assert.doesNotMatch(html, /<script>/)
})

test('Markdown visual edits target one source span and preserve surrounding syntax', () => {
  const { markdownParts, replaceMarkdownRun } = setup().body.internals
  const source = '# 标题\r\n\r\n同一句\r\n\r\n同一句\r\n\r\n**保留格式**\r\n'
  const { runs, html } = markdownParts(source)
  assert.match(html, /data-pa-md-run="2">同一句/)
  assert.equal(replaceMarkdownRun(source, runs, 2, '只改第二句').source, source.replace('同一句\r\n\r\n**', '只改第二句\r\n\r\n**'))
  assert.equal(replaceMarkdownRun(source, runs, 2, '**改变格式**').ok, false)
  assert.equal(replaceMarkdownRun(source, runs, 2, '两行\n文字').ok, false)
  assert.equal(runs.some(run => run.text === '保留格式'), true)
})

test('formatted table leaves preserve nested markup, link destinations and code delimiters', () => {
  const { markdownParts, replaceMarkdownRun } = setup().body.internals
  const source = '| A | B | C |\n|---|---|---|\n| **粗体** | [**_详情_**](https://example.com/详情) | `npm install` |\n'
  const { runs } = markdownParts(source)
  for (const [before, after, fragment, expected] of [
    ['粗体', '加粗', '**粗体**', '**加粗**'],
    ['详情', '帮助', '**_详情_**', '**_帮助_**'],
    ['npm install', 'npm test', '`npm install`', '`npm test`'],
  ]) {
    const index = runs.findIndex(run => run.text === before)
    assert.notEqual(index, -1, before)
    assert.equal(replaceMarkdownRun(source, runs, index, after).source, source.replace(fragment, expected))
    assert.equal(replaceMarkdownRun(source, runs, index, '破|坏').ok, false)
  }
})

test('Markdown table cells edit by row and column without changing table syntax', () => {
  const { markdownParts, replaceMarkdownRun } = setup().body.internals
  const source = '| 名称 | 数值 |\r\n| :--- | ---: |\r\n| 相同 | 相同 |\r\n'
  const { runs, html } = markdownParts(source)
  assert.match(html, /<th[^>]*data-pa-md-run="0">名称/)
  assert.match(html, /<td[^>]*data-pa-md-run="3">相同/)
  assert.equal(replaceMarkdownRun(source, runs, 3, '更新').source, '| 名称 | 数值 |\r\n| :--- | ---: |\r\n| 相同 | 更新 |\r\n')
  assert.equal(replaceMarkdownRun(source, runs, 3, '误|拆列').ok, false)
})

test('refresh clears sent notes on changed content, but preserves unsent notes', () => {
  const { store } = setup()
  const state = store.init(), a = store.actions
  const read = text => { a.reading(state, 'tab', '/a.md'); a.read(state, 'tab', { path: '/a.md', text }) }
  read('first')
  a.added(state, 'tab', 'first', 'sent')
  a.sent(state, 'tab')
  a.added(state, 'tab', 'first', 'pending')
  read('first')
  assert.equal(state.byTab.tab.sentAnnotations.length, 1)
  read('second')
  assert.equal(state.byTab.tab.sentAnnotations.length, 0)
  assert.equal(state.byTab.tab.annotations[0].comment, 'pending')
})

test('preview scroll is restored only after the replacement srcdoc loads', () => {
  const { restorePreviewScroll } = setup().body.internals
  const calls = []
  const scroller = { scrollTo: value => calls.push([value.top, value.left, value.behavior]) }
  const outgoing = { URL: 'about:srcdoc', scrollingElement: scroller }
  const incoming = { URL: 'about:srcdoc', scrollingElement: scroller }
  const snapshot = { doc: outgoing, top: 2400, left: 80 }
  assert.equal(restorePreviewScroll(outgoing, snapshot, true), false)
  assert.equal(restorePreviewScroll(incoming, snapshot, false), false)
  assert.equal(restorePreviewScroll({ URL: 'about:blank' }, snapshot, true), false)
  assert.deepEqual(calls, [])
  assert.equal(restorePreviewScroll(incoming, snapshot, true), true)
  assert.deepEqual(calls, [[2400, 80, 'instant']])
})
