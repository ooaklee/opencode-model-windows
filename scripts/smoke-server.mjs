import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

export function deadline(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
  ]).finally(() => clearTimeout(timer))
}

export function killGroup(child) {
  if (!child.pid) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

export async function withServer({ binary, cwd, env, signal }, run) {
  signal.throwIfAborted()
  const password = randomUUID()
  const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
  const child = spawn(binary, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd, env: { ...env, OPENCODE_PASSWORD: password }, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  const failure = Promise.withResolvers()
  const interrupt = () => failure.reject(signal.reason)
  signal.addEventListener('abort', interrupt, { once: true })
  child.once('error', failure.reject)
  child.once('exit', (code, reason) => failure.reject(new Error(`opencode serve exited with ${reason ?? code}`)))

  // Let the OS allocate the port. Wait for a complete line even when stdout is split.
  const ready = Promise.withResolvers()
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (data) => {
    stdout = (stdout + data).slice(-32_768)
    const match = stdout.match(/^server listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/m)
    if (match) ready.resolve(match[1])
  })
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr = (stderr + data).slice(-32_768) })

  try {
    const url = await deadline(Promise.race([ready.promise, failure.promise]), 30_000, 'OpenCode did not start')
    return await deadline(Promise.race([run(url, authorization), failure.promise]), 90_000, 'Session test timed out')
  } catch (error) {
    const message = `${error.message}\nServer stderr:\n${stderr}`
    throw new Error(message.replaceAll(password, '[redacted]').replaceAll(authorization, '[redacted]'))
  } finally {
    signal.removeEventListener('abort', interrupt)
    killGroup(child)
    try {
      await deadline(closed, 3_000, 'OpenCode server did not close after SIGKILL')
    } finally {
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
    }
  }
}
