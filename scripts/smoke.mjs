import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir, userInfo } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import baseline from './opencode-baseline.json' with { type: 'json' }
import { deadline, killGroup } from './smoke-server.mjs'
import { continuousSession } from './smoke-session.mjs'

const project = process.env.PLUGIN_DIR ? resolve(process.env.PLUGIN_DIR) : fileURLToPath(new URL('..', import.meta.url))
const expectedVersion = process.env.OPENCODE_VERSION ?? baseline.version
const requestLog = []
const sockets = new Set()
const interrupted = new AbortController()

async function findBinary() {
  if (process.env.OPENCODE_BIN) return realpath(resolve(process.env.OPENCODE_BIN))
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = resolve(directory, 'opencode')
    try {
      await access(candidate, constants.X_OK)
      if (candidate.endsWith('/shims/opencode') && directory.includes('asdf')) {
        return realpath(execFileSync('asdf', ['which', 'opencode'], { encoding: 'utf8' }).trim())
      }
      return await realpath(candidate)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'ENOTDIR') throw error
    }
  }
  throw new Error(`OpenCode not found on PATH. Set OPENCODE_BIN to the OpenCode ${expectedVersion} executable.`)
}

async function assertNoManagedConfig() {
  // OpenCode can load managed config outside HOME/XDG. Refuse to run with it.
  const managed = process.platform === 'darwin'
    ? ['/Library/Application Support/opencode', '/Library/Managed Preferences/ai.opencode.managed.plist',
        join('/Library/Managed Preferences', userInfo().username, 'ai.opencode.managed.plist')]
    : ['/etc/opencode']
  for (const path of managed) {
    try {
      await lstat(path)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw new Error(`Cannot establish configuration isolation at ${path}: ${error.message}`)
    }
    throw new Error(`Refusing to run with a host OpenCode managed configuration path present: ${path}`)
  }
}

async function run(binary, args, cwd, env, timeout, expectedExit = 0) {
  interrupted.signal.throwIfAborted()
  const child = spawn(binary, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (data) => { stdout = (stdout + data).slice(-32_768) })
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr = (stderr + data).slice(-32_768) })
  const closed = new Promise((done) => child.once('close', (code, signal) => done({ code, signal })))
  const spawnFailed = new Promise((_, reject) => child.once('error', reject))
  const interrupt = () => killGroup(child)
  interrupted.signal.addEventListener('abort', interrupt, { once: true })
  const command = `opencode ${args.slice(0, -1).join(' ') || args[0]}`
  try {
    const { code, signal } = await deadline(Promise.race([closed, spawnFailed]), timeout, `${command} timed out`)
    interrupted.signal.throwIfAborted()
    if (code !== expectedExit) throw new Error(`${command} exited with ${signal ?? code}`)
    return { stdout, stderr }
  } catch (error) {
    throw new Error(`${error.message}\nstdout:\n${stdout}\nstderr:\n${stderr}`, { cause: error })
  } finally {
    interrupted.signal.removeEventListener('abort', interrupt)
    // Reap a private server or descendant even when the CLI itself exited.
    killGroup(child)
    try {
      await deadline(closed, 3_000, `${command} did not close after SIGKILL`)
    } finally {
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
    }
  }
}

const reply = (model) => `smoke-response-from-${model}`

function completion(model) {
  const chunk = (choices, usage) => `data: ${JSON.stringify({
    id: 'chatcmpl-smoke', object: 'chat.completion.chunk', created: 1, model, choices, usage,
  })}\n\n`
  const choice = (delta, finish_reason = null) => ({ index: 0, delta, finish_reason })
  return {
    start: chunk([choice({ role: 'assistant' })]),
    end: chunk([choice({ content: reply(model) })])
      + chunk([choice({}, 'stop')], { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 })
      + 'data: [DONE]\n\n',
  }
}

function createProvider(provider, models) {
  const apiKey = `offline-smoke-${provider}`
  let hold
  const mock = createServer({ requestTimeout: 5_000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      requestLog.push({ rejected: `${req.method} ${req.url}` })
      res.writeHead(404).end()
      return
    }
    try {
      let body = ''
      for await (const chunk of req.setEncoding('utf8')) {
        body += chunk
        if (body.length > 1_000_000) throw new Error('request too large')
      }
      const { model, stream, messages } = JSON.parse(body)
      const text = messages.findLast(m => m.role === 'user')?.content
      const marker = JSON.stringify(text)?.match(/smoke-turn-\d+/)?.[0]
      const authenticated = req.headers.authorization === `Bearer ${apiKey}`
      requestLog.push({ provider, model, stream, authenticated, ...(marker && { marker }), variant: req.headers['x-smoke-variant'] })
      if (!authenticated || !models.includes(model) || stream !== true) {
        res.writeHead(400).end('Expected a streaming request for a configured lab model')
        return
      }
      if (model === 'rejected') {
        // A non-retryable response isolates plugin behaviour from OpenCode's own retries.
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          error: { type: 'invalid_request_error', message: 'Mock rejected request' },
        }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const response = completion(model)
      res.write(response.start)
      if (hold) {
        const gate = hold
        hold = undefined
        gate.started.resolve(res)
        await gate.release.promise
      }
      res.end(response.end)
    } catch (error) {
      requestLog.push({ rejected: error.message })
      res.writeHead(400).end('Invalid mock request')
    }
  })
  mock.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  mock.on('connect', (req, socket) => {
    requestLog.push({ rejected: `CONNECT ${req.url}` })
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  })
  return {
    mock,
    holdNext() {
      hold = { started: Promise.withResolvers(), release: Promise.withResolvers() }
      return { started: hold.started.promise, release: hold.release.resolve }
    },
    async start() {
      mock.listen(0, '127.0.0.1')
      await deadline(once(mock, 'listening'), 3_000, 'Local provider did not start')
      return {
        name: `Smoke ${provider}`,
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `http://127.0.0.1:${mock.address().port}/v1`, apiKey },
        models: Object.fromEntries(models.map((id) => [id, {
          name: id, limit: { context: 100_000, output: 1_000 },
        }])),
      }
    },
  }
}

async function smoke() {
  if (!['darwin', 'linux'].includes(process.platform)) {
    throw new Error('This smoke uses POSIX process groups and is supported on macOS and Linux.')
  }
  await assertNoManagedConfig()
  const binary = await findBinary()
  const lab = createProvider('lab', ['primary', 'backup', 'unrelated', 'fast', 'rejected'])
  const other = createProvider('other', ['secondary', 'backup'])
  const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-model-windows-smoke-')))
  try {
    const paths = Object.fromEntries(['home', 'work', 'config', 'cache', 'data', 'state', 'runtime', 'tmp']
      .map((name) => [name, join(root, name)]))
    await Promise.all(Object.values(paths).map((path) => mkdir(path, { mode: 0o700 })))
    const catalog = join(root, 'models.json')
    await writeFile(catalog, '{}')
    const config = {
      model: 'lab/primary',
      update: 'disable',
      share: 'disabled',
      snapshots: false,
      compaction: { auto: false },
      plugins: [{
        package: project,
        options: { models: { 'lab/primary': {
          mode: 'block', windows: [{ start: '00:00', end: '00:00' }], fallback: 'lab/backup',
        } } },
      }],
      providers: { lab: await lab.start(), other: await other.start() },
    }
    const local = `http://127.0.0.1:${lab.mock.address().port}`
    const configPath = join(root, 'opencode.json')
    // Do not inherit provider credentials, service discovery, proxies, or config overrides.
    const env = {
      PATH: `${dirname(binary)}:/usr/bin:/bin`,
      HOME: paths.home,
      USERPROFILE: paths.home,
      XDG_CONFIG_HOME: paths.config,
      XDG_CACHE_HOME: paths.cache,
      XDG_DATA_HOME: paths.data,
      XDG_STATE_HOME: paths.state,
      XDG_RUNTIME_DIR: paths.runtime,
      TMPDIR: paths.tmp,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      OPENCODE_TEST_HOME: paths.home,
      OPENCODE_DB: join(root, 'opencode.db'),
      OPENCODE_CONFIG: configPath,
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_MODELS_PATH: catalog,
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_FILEWATCHER: '1',
      // Refuse incidental non-loopback fetches from clients that honour proxy variables.
      HTTP_PROXY: local,
      HTTPS_PROXY: local,
      ALL_PROXY: local,
      NO_PROXY: '127.0.0.1,localhost,::1',
    }

    const installed = await run(binary, ['--version'], paths.work, env, 10_000)
    const actualVersion = installed.stdout.trim().replace(/^opencode v/, '')
    assert.equal(actualVersion, expectedVersion, `Expected OpenCode ${expectedVersion}, found ${actualVersion}`)
    console.log(`Testing OpenCode ${actualVersion}`)
    await access(join(project, 'src', 'index.js'), constants.R_OK)

    async function prompt(args, provider, model, variant, expectedError) {
      await writeFile(configPath, JSON.stringify(config))
      const offset = requestLog.length
      const { stdout, stderr } = await run(binary, [
        'run', '--standalone', ...args, '--title', 'Model window smoke',
        'Reply with the lab smoke response. Do not use tools.',
      ], paths.work, env, 30_000, expectedError ? 1 : 0)
      const expected = `${provider}/${model}${variant ? '#' + variant : ''}`
      const context = `${args.join(' ')} should use ${expected}\nstdout:\n${stdout}\nstderr:\n${stderr}`
      assert.deepEqual(requestLog.slice(offset), [{ provider, model, stream: true, authenticated: true, variant }], context)
      if (expectedError) {
        assert.ok((stdout + stderr).includes(expectedError), context)
        console.log(`PASS: ${args.join(' ')} → ${expected} returned HTTP 400 without replay`)
        return
      }
      assert.ok(stdout.includes(reply(model)), `CLI did not render the mock response: ${context}`)
      console.log(`PASS: ${args.join(' ')} → ${expected}`)
    }

    const options = config.plugins[0].options
    const rule = options.models['lab/primary']
    await prompt(['--model', 'lab/primary'], 'lab', 'backup')
    await prompt(['--model', 'lab/unrelated'], 'lab', 'unrelated')
    rule.mode = 'allow'
    await prompt(['--model', 'lab/primary'], 'lab', 'primary')

    // Each standalone invocation restarts OpenCode against the same isolated DB. Flip
    // an all-day rule instead of waiting for a clock boundary. Pin the first turn only.
    const session = ['--session', 'ses_model_windows_smoke']
    const variant = (id) => ({ id, headers: { 'x-smoke-variant': id } })
    config.providers.lab.models.primary.variants = [variant('preferred')]
    config.providers.other.models.secondary.variants = [variant('economy'), variant('manual')]
    options.crossProvider = true
    rule.fallback = 'other/secondary#economy'
    await prompt([...session, '--model', 'lab/primary#preferred'], 'lab', 'primary', 'preferred')
    rule.mode = 'block'
    await prompt(session, 'other', 'secondary', 'economy')
    await prompt(['--session', 'ses_model_windows_unpinned'], 'lab', 'primary')
    await prompt(session, 'other', 'secondary', 'economy')

    // Another session pinned directly to the fallback must not inherit restoration.
    const direct = ['--session', 'ses_model_windows_direct']
    await prompt([...direct, '--model', 'other/secondary#economy'], 'other', 'secondary', 'economy')
    rule.mode = 'allow'
    await prompt(direct, 'other', 'secondary', 'economy')
    await prompt(session, 'lab', 'primary', 'preferred')

    // A fallback with no variant drops the preferred variant. A subsequent manual
    // variant change on that provider cancels restoration across the next restart.
    rule.mode = 'block'
    rule.fallback = 'other/secondary'
    await prompt(session, 'other', 'secondary')
    await prompt([...session, '--model', 'other/secondary#manual'], 'other', 'secondary', 'manual')
    rule.mode = 'allow'
    await prompt(session, 'other', 'secondary', 'manual')

    // Reuse the same ordered rule against four different live catalogues.
    const models = config.providers.lab.models
    const pinned = ['--model', 'lab/primary#preferred']
    rule.mode = 'block'
    delete rule.fallback
    rule.fallbacks = ['lab/fast#low', 'lab/backup']
    models.fast.variants = [variant('low')]
    await prompt(pinned, 'lab', 'fast', 'low')
    models.fast.disabled = true
    await prompt(pinned, 'lab', 'backup')
    delete models.fast.disabled
    models.fast.variants = [variant('high')]
    await prompt(pinned, 'lab', 'backup')
    delete models.fast
    await prompt(pinned, 'lab', 'backup')

    rule.fallbacks = ['lab/rejected', 'lab/backup']
    await prompt(pinned, 'lab', 'rejected', undefined, 'Mock rejected request')

    config.providers.lab.models.primary.variants = [variant('high')]
    config.providers.lab.models.unrelated.variants = [variant('high')]
    config.providers.other.models.backup.variants = [variant('low'), variant('manual')]
    await continuousSession({
      binary, cwd: paths.work, env, signal: interrupted.signal, project, root, config, lab, requestLog,
    })
  } finally {
    try {
      for (const socket of sockets) socket.destroy()
      await Promise.all([lab, other].map(async ({ mock }) => {
        if (!mock.listening) return
        await deadline(new Promise((done, reject) => mock.close((error) => error ? reject(error) : done())),
          3_000, 'Local provider did not close')
      }))
    } finally {
      await deadline(rm(root, { recursive: true, force: true }), 3_000, `Could not remove ${root} in time`)
    }
  }
}

const onSignal = (signal) => interrupted.abort(new Error(`Smoke interrupted by ${signal}`))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, onSignal)
try {
  await smoke()
} catch (error) {
  console.error(`OpenCode model-window smoke failed: ${error.message}`)
  if (requestLog.length) console.error('Mock requests:', JSON.stringify(requestLog))
  process.exitCode = 1
} finally {
  for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, onSignal)
}
