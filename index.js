const SAVE_ROUTE = '/api/dsh-page-annotator-edit/save'
const SAVE_ACTION = 'dsh-page-annotator-edit/save'
const EDITABLE_PATH = /\.(?:html?|md|markdown|txt|text|log)$/i

export const inject = ['connection', 'fs', 'remoteAccess', 'sandboxPolicy', 'sessions']

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

function nonempty(value) {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
}

const FILE_ERRORS = {
  FS_ABORTED: 'Save cancelled.',
  FS_SANDBOX_DENIED: 'This session’s filesystem policy does not permit the save.',
  FS_STALE_VERSION: 'The file changed since it was opened. Reload it before saving again.',
  FS_NOT_FOUND: 'The file no longer exists.',
  FS_NOT_FILE: 'The target is not a regular file.',
}

export async function saveFile(ctx, endpoint, payload, signal, peer) {
  if (endpoint !== 'save') return failure('gateway/unknown-method', 'Unknown file editor action.')
  const { sessionId, path, version, text } = payload ?? {}
  if (!nonempty(sessionId) || !nonempty(path) || !nonempty(version) || typeof text !== 'string') {
    return failure('gateway/bad-request', 'Saving requires a session, a file path, a version and the new text.')
  }
  try {
    const access = peer?.principal && ctx.remoteAccess.decide({
      principal: peer.principal,
      action: SAVE_ACTION,
      resources: [{ kind: 'session', id: sessionId }],
      args: { sessionId, path, version, text },
    })
    if (access?.kind !== 'allow') {
      return failure('remote-access/denied', 'This peer cannot save files in this session.')
    }
    const session = ctx.sessions.get(sessionId)
    if (!session) return failure('workspace-file/unknown-workspace', 'The session must be open to save files.')
    const policy = ctx.sandboxPolicy.resolve({ session })
    const { fs } = ctx
    if (fs.sandboxMode === undefined) {
      return failure('FS_SANDBOX_DENIED', 'The filesystem backend cannot enforce the session’s save policy.')
    }
    const root = await fs.resolve(policy.workspaceRoot, { signal })
    const target = await fs.resolve(path, { cwd: policy.workspaceRoot, signal })
    if (!fs.contains(root, target)) {
      return failure('workspace-file/outside-workspace', 'The file is outside this session’s workspace.')
    }
    const entry = await fs.lstat(path, { cwd: policy.workspaceRoot }, signal)
    if (!entry) return failure('FS_STALE_VERSION', FILE_ERRORS.FS_STALE_VERSION)
    if (entry.type !== 'file') {
      return failure('workspace-file/not-regular-file', 'The target must be an existing regular file.')
    }
    // The guarded backend re-resolves displayPath. Use the canonical spelling
    // so it does not re-follow the client-provided alias during the write.
    const canonicalPath = fs.processPath(target)
    if (!EDITABLE_PATH.test(path) || !EDITABLE_PATH.test(canonicalPath)) {
      return failure('workspace-file/unsupported-type', 'The annotator can only save HTML, Markdown and plain-text files.')
    }
    const { version: savedVersion } = await fs.writeText({ ...target, displayPath: canonicalPath }, text,
      { kind: 'replaceIfVersion', version }, signal, policy)
    return { ok: true, value: { path: canonicalPath, version: savedVersion } }
  } catch (error) {
    if (Object.hasOwn(FILE_ERRORS, error?.code)) return failure(error.code, FILE_ERRORS[error.code])
    return failure('internal', 'Unable to save the workspace file.')
  }
}

export function apply(ctx) {
  // The shared Connection carrier admits only authenticated owner peers here.
  ctx.connection.fetch.register({
    path: SAVE_ROUTE, methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      const type = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (type !== 'application/json') return new Response('Unsupported content type', { status: 415 })
      let body
      try { body = await request.json() } catch { return new Response('Invalid JSON', { status: 400 }) }
      if (body?.type !== 'client-request' || typeof body.rpcId !== 'string' || body.method !== 'dsh-page-annotator-edit/save') {
        return new Response('Invalid save request', { status: 400 })
      }
      const result = await saveFile(ctx, 'save', body.payload, request.signal, { principal: { kind: 'owner' } })
      return Response.json({ type: 'server-response', rpcId: body.rpcId, result }, { headers: { 'cache-control': 'no-store' } })
    },
  })
}
