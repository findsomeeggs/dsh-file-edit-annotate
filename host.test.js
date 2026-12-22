import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, saveFile } from './index.js'

const requireDsh = createRequire(join(process.env.DSH_INSTALL_DIR ?? '/usr/lib/node_modules/@deepseek-ai/dsh', 'package.json'))
const { Context } = await import(requireDsh.resolve('@deepseek-ai/cordis'))
const { SandboxedFileSystem } = await import(requireDsh.resolve('@deepseek-ai/dsh-fs-sandbox'))
const { LocalFileSystem } = await import(requireDsh.resolve('@deepseek-ai/dsh-fs-local'))
const { RemoteAccessService } = await import(requireDsh.resolve('@deepseek-ai/dsh-api-remote-access'))

async function fixture(t, Backend = SandboxedFileSystem) {
  const temp = await mkdtemp(join(tmpdir(), 'annotator-host-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const workspace = join(temp, 'workspace')
  await mkdir(workspace)
  const path = join(workspace, 'draft.md')
  await writeFile(path, 'first\n')
  const session = { id: 'test-session' }
  const policy = { mode: 'workspace-write', workspaceRoot: workspace }
  const sandboxPolicy = {
    defaultMode: 'workspace-write',
    resolve(request) {
      assert.equal(request.session, session)
      assert.equal(request.mode, undefined)
      return policy
    },
  }
  const native = new Context()
  native.provide('sandboxPolicy', sandboxPolicy)
  const fs = new Backend(native, { cwd: workspace, diffBasisMaxBytes: 4096 })
  const remoteAccess = new RemoteAccessService(native)
  const handlers = new Map()
  const ctx = {
    connection: { fetch: { register(route) { handlers.set(route.path, route) } } },
    fs, remoteAccess, sandboxPolicy,
    sessions: { get: (id) => id === session.id ? session : undefined },
  }
  apply(ctx)
  const version = async (file = path) => (await fs.stat(await fs.resolve(file))).version
  const sourceVersion = await version()
  const payload = { sessionId: session.id, path: 'draft.md', version: sourceVersion, text: 'changed 中文\n' }
  const rpc = (overrides, { endpoint = 'save', principal = { kind: 'owner' }, signal = new AbortController().signal } = {}) =>
    saveFile(ctx, endpoint, { ...payload, ...overrides }, signal, { principal })
  return { fs, remoteAccess, path, policy, rpc, session, sourceVersion, temp, version, workspace, handlers, payload }
}

test('saves an existing workspace file and returns its native version', async (t) => {
  const { path, rpc, sourceVersion, version } = await fixture(t)
  const result = await rpc()
  const newVersion = await version()
  assert.notEqual(newVersion, sourceVersion)
  assert.deepEqual(result, { ok: true, value: { path, version: newVersion } })
  assert.equal(await readFile(path, 'utf8'), 'changed 中文\n')
})

test('denies a non-owner without the save action on the requested session', async (t) => {
  const { path, rpc } = await fixture(t)
  const result = await rpc({}, { principal: { kind: 'viewer' } })
  assert.equal(result.error?.code, 'remote-access/denied')
  assert.equal(await readFile(path, 'utf8'), 'first\n')
})

test('rejects a workspace child alias whose canonical target is outside', async (t) => {
  const { rpc, version, workspace } = await fixture(t)
  const sibling = `${workspace}-other`
  await mkdir(sibling)
  const outside = join(sibling, 'outside.md')
  await writeFile(outside, 'untouched\n')
  await symlink(sibling, join(workspace, 'alias'), 'junction')
  const result = await rpc({ path: 'alias/outside.md', version: await version(outside) })
  assert.equal(result.error?.code, 'workspace-file/outside-workspace')
  assert.equal(await readFile(outside, 'utf8'), 'untouched\n')
})

test('rejects a stale source version without overwriting a later edit', async (t) => {
  const { path, rpc } = await fixture(t)
  await writeFile(path, 'outside change\n')
  assert.equal((await rpc()).error?.code, 'FS_STALE_VERSION')
  assert.equal(await readFile(path, 'utf8'), 'outside change\n')
})

test('obeys the session’s read-only filesystem policy', async (t) => {
  const { path, policy, rpc } = await fixture(t)
  policy.mode = 'read-only'
  assert.equal((await rpc()).error?.code, 'FS_SANDBOX_DENIED')
  assert.equal(await readFile(path, 'utf8'), 'first\n')
})

test('rejects saves for sessions that are not live', async (t) => {
  const { path, rpc } = await fixture(t)
  assert.equal((await rpc({ sessionId: 'not-live' })).error?.code, 'workspace-file/unknown-workspace')
  assert.equal(await readFile(path, 'utf8'), 'first\n')
})

test('rejects unknown RPC endpoints', async (t) => {
  const { path, rpc } = await fixture(t)
  assert.equal((await rpc({}, { endpoint: 'other' })).error?.code, 'gateway/unknown-method')
  assert.equal(await readFile(path, 'utf8'), 'first\n')
})

test('requires a nonempty version and an actual text string', async (t) => {
  const { path, rpc } = await fixture(t)
  assert.equal((await rpc({ version: '' })).error?.code, 'gateway/bad-request')
  assert.equal((await rpc({ text: 42 })).error?.code, 'gateway/bad-request')
  assert.equal(await readFile(path, 'utf8'), 'first\n')
})

test('rejects a final symlink even when its destination is inside the workspace', async (t) => {
  const { path, rpc, workspace } = await fixture(t)
  await symlink(path, join(workspace, 'alias.md'), 'file')
  assert.equal((await rpc({ path: 'alias.md' })).error?.code, 'workspace-file/not-regular-file')
  assert.equal(await readFile(path, 'utf8'), 'first\n')
})

test('refuses to save when the filesystem backend cannot enforce policy', async (t) => {
  const { path, rpc } = await fixture(t, LocalFileSystem)
  assert.equal((await rpc()).error?.code, 'FS_SANDBOX_DENIED')
  assert.equal(await readFile(path, 'utf8'), 'first\n')
})

test('rejects a save when the original file was deleted', async (t) => {
  const { path, rpc } = await fixture(t)
  await rm(path)
  assert.equal((await rpc()).error?.code, 'FS_STALE_VERSION')
  await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('limits saves to the file types the annotator opens', async (t) => {
  const { rpc, version, workspace } = await fixture(t)
  const path = join(workspace, 'other.js')
  await writeFile(path, 'original\n')
  assert.equal((await rpc({ path, version: await version(path) })).error?.code, 'workspace-file/unsupported-type')
  assert.equal(await readFile(path, 'utf8'), 'original\n')
})

test('registers a shared authenticated route and saves through the RPC envelope', async t => {
  const { handlers, payload, path } = await fixture(t)
  const route = handlers.get('/api/dsh-page-annotator-edit/save')
  assert.ok(route, 'must use the shared authenticated Fetch registry')
  const response = await route.fetch(new Request('http://localhost/api/dsh-page-annotator-edit/save', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'one', method: 'dsh-page-annotator-edit/save', payload }),
  }))
  assert.equal((await response.json()).result.ok, true)
  assert.equal(await readFile(path, 'utf8'), payload.text)
})
