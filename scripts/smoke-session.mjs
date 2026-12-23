import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { deadline, withServer } from './smoke-server.mjs'

const preferred = { providerID: 'lab', id: 'primary', variant: 'high' }
const fallback = { providerID: 'other', id: 'backup', variant: 'low' }
const manual = { ...fallback, variant: 'manual' }

export async function continuousSession({ binary, cwd, env, signal, project, root, config, lab, requestLog }) {
  // Load the installed plugin with a clock that only this test controls.
  const clock = join(root, 'time.txt')
  const at = time => writeFile(clock, '2026-12-18T' + time + 'Z')
  await at('05:59:59')
  const fixture = join(root, 'controlled')
  await mkdir(fixture)
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'model-windows-fixture', type: 'module', exports: './index.js',
  }))
  const plugin = pathToFileURL(join(project, 'src', 'plugin.js')).href
  await writeFile(join(fixture, 'index.js'), `
    import { readFileSync } from 'node:fs'
    import { createPlugin } from ${JSON.stringify(plugin)}
    export default createPlugin(() => new Date(readFileSync(${JSON.stringify(clock)}, 'utf8')))
  `)
  const options = {
    crossProvider: true,
    statistics: {
      enabled: true, source: 'Smoke rates',
      rates: {
        'lab/primary': { input: 2, output: 1 },
        'other/backup': { input: 1, output: 1 },
      },
    },
    schedules: { peak: { timezone: 'UTC', mode: 'block', windows: [{ start: '06:00', end: '10:00' }] } },
    models: {
      'lab/primary': { schedule: 'peak', fallback: 'other/backup#low' },
      'lab/unrelated': { schedule: 'peak', fallback: 'lab/backup' },
    },
  }
  await writeFile(env.OPENCODE_CONFIG, JSON.stringify({ ...config, plugins: [{ package: fixture, options }] }))

  const offset = requestLog.length
  const expected = []
  const server = { binary, cwd, env, signal }
  function client(url, authorization) {
    async function api(path, method = 'GET', body) {
      const response = await fetch(url + '/api/' + path, {
        method, headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      })
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${(await response.text()).slice(0, 500)}`)
      if (response.status !== 204) {
        const result = await response.json()
        return path.startsWith('rpc/') ? result.output : result.data
      }
    }

    async function pin(model = preferred) {
      const session = await api('session', 'POST', {
        title: 'Schedule smoke', location: { directory: cwd }, model,
      })
      assert.deepEqual(session.model, model)
      return 'session/' + session.id
    }

    async function command(session, method, spec, selection) {
      const input = { sessionID: session.slice('session/'.length), spec, selection, period: method === 'stats' ? 'all' : undefined }
      const report = await api('rpc/opencode-model-windows/' + method + '?location[directory]=' + encodeURIComponent(cwd), 'POST', { input })
      assert.doesNotMatch(report, /smoke-turn-|offline-smoke-|smoke-response-/)
      assert.deepEqual(requestLog.slice(offset), expected)
      return report
    }
    return { api, pin, command }
  }

  async function waitForStatus(command, session) {
    // The catalogue can be ready before OpenCode registers plugin RPCs.
    // Probe with read-only status, never retry a mutation.
    const limit = Date.now() + 10_000
    for (;;) {
      try {
        return await command(session, 'status')
      } catch (error) {
        if (!error.message.includes('rpc.unavailable') || Date.now() >= limit) throw error
        await delay(100, undefined, { signal })
      }
    }
  }

  // Only durable storage survives this server restart.
  const local = { providerID: 'lab', id: 'unrelated', variant: 'high' }
  const paused = await withServer(server, async (...args) => {
    const { api, pin, command } = client(...args)
    // Load the location's plugins before the first command on a fresh server.
    await api('model?location[directory]=' + encodeURIComponent(cwd))
    const session = await pin(local)
    assert.match(await waitForStatus(command, session), /Selection: lab\/unrelated#high/)
    assert.match(await command(session, 'pause', 'until 08:30', 'lab/unrelated#high'), /2026-12-18T08:30:00/)
    return session
  })

  await withServer(server, async (...args) => {
    const { api, pin, command } = client(...args)
    async function prompt(session, target, delivery) {
      const marker = 'smoke-turn-' + (expected.length + 1)
      expected.push({
        marker, provider: target.providerID, model: target.id, variant: target.variant,
        stream: true, authenticated: true,
      })
      return api(session + '/prompt', 'POST', { text: marker, delivery })
    }

    async function check(session, target) {
      await api('experimental/' + session + '/wait', 'POST')
      const state = await api(session)
      assert.equal(state.outcome, 'succeeded')
      assert.deepEqual(state.model, target)
      assert.deepEqual(await api(session + '/inbox'), [])
      assert.deepEqual(requestLog.slice(offset), expected)
    }

    async function changeVariant() {
      const changed = await pin()
      await prompt(changed, fallback)
      await check(changed, fallback)
      await api(changed + '/model', 'POST', { model: manual })
      assert.deepEqual((await api(changed)).model, manual)
      return changed
    }

    // The first request spans the boundary. A queued prompt must wait for it
    // and use the existing selection, even though the block has started.
    const session = await pin()
    const status = () => command(session, 'status')
    const gate = lab.holdNext()
    try {
      await prompt(session, preferred)
      const stream = await deadline(gate.started, 15_000, 'Preferred provider did not start streaming')
      assert.deepEqual(requestLog.slice(offset), expected)
      assert.match(await status(), /Last confirmed: unknown/)
      await at('06:00:00')
      const queued = await prompt(session, preferred, 'queue')
      assert.equal(queued.delivery, 'queue')
      assert.deepEqual((await api(session + '/inbox')).map(item => item.id), [queued.id])
      assert.deepEqual((await api(session)).model, preferred)
      assert.equal(stream.destroyed, false)
      assert.equal(requestLog.length, offset + 1)
    } finally {
      gate.release()
    }
    await check(session, preferred)
    const replies = (await api(session + '/message')).filter(message => message.type === 'assistant')
    assert.deepEqual(replies.map(message => message.finish), ['stop', 'stop'])
    console.log('PASS: 05:59:59 response and queued 06:00 prompt → lab/primary#high')
    assert.match(await command(session, 'stats'), /Confirmed substitutions: 0 /)
    const queuedReport = await status()
    assert.match(queuedReport, /Last confirmed: lab\/primary#high/)
    assert.match(queuedReport, /Predicted: other\/backup#low/)

    await prompt(session, fallback)
    await check(session, fallback)
    console.log('PASS: next eligible prompt at 06:00 → other/backup#low')

    const crossReport = await command(session, 'stats')
    assert.match(crossReport, /Confirmed substitutions: 1 /)
    assert.match(crossReport, /lab\/primary#high -> other\/backup#low/)
    assert.match(crossReport, /Estimated savings: USD 0\.00001\b/)

    await at('08:00:00')
    assert.match(await command(paused, 'status'), /2026-12-18T08:30:00/)
    await prompt(paused, local)
    await check(paused, local)
    await at('08:30:00')
    await prompt(paused, { providerID: 'lab', id: 'backup' })
    await check(paused, local)
    const localReport = await command(paused, 'stats')
    assert.match(localReport, /Confirmed substitutions: 2 /)
    assert.match(localReport, /lab\/unrelated#high -> lab\/backup/)
    assert.match(localReport, /Missing prices: 1/)
    console.log('PASS: same-provider pause survives restart and expires at 08:30 without changing the pin')

    assert.match(await command(session, 'pause', 'until 10:30', 'lab/primary#high'), /Selection changed/)
    assert.match(await command(session, 'pause', 'until 10:30', 'other/backup#low'), /Selection: other\/backup#low/)
    await at('09:59:59')
    const changed = await changeVariant()
    // Only a live selection event can distinguish this deliberate reselection
    // from an untouched fallback when the next prompt arrives.
    const reselected = await changeVariant()
    await api(reselected + '/model', 'POST', { model: fallback })
    assert.deepEqual((await api(reselected)).model, fallback)

    await at('10:00:00')
    assert.match(await status(), /Predicted: other\/backup#low/)
    await prompt(session, fallback)
    await check(session, fallback)
    assert.match(await command(session, 'resume'), /resumed/i)
    const report = await status()
    assert.match(report, /Selection: other\/backup#low/)
    assert.match(report, /Preferred: lab\/primary#high/)
    assert.match(report, /Last confirmed: other\/backup#low/)
    assert.match(report, /Predicted: lab\/primary#high/)
    assert.deepEqual((await api(session)).model, fallback)
    console.log('PASS: status distinguishes the last response from a pending restoration without sending a prompt')
    await prompt(session, preferred)
    await check(session, preferred)
    console.log('PASS: 10:00 → lab/primary#high (restored)')
    await prompt(changed, manual)
    await check(changed, manual)
    console.log('PASS: 10:00 → other/backup#manual (manual selection preserved)')
    await prompt(reselected, fallback)
    await check(reselected, fallback)
    console.log('PASS: 10:00 → other/backup#low (manual reselection preserved)')
  })
  await withServer(server, async (...args) => {
    const { api, command } = client(...args)
    await api('model?location[directory]=' + encodeURIComponent(cwd))
    await waitForStatus(command, paused)
    assert.match(await command(paused, 'stats'), /Confirmed substitutions: 4 /)
    assert.match(await command(paused, 'clearStats'), /cleared/)
    assert.match(await command(paused, 'stats'), /Confirmed substitutions: 0 /)
    console.log('PASS: routing statistics survive a restart and clear without sending prompts')
  })
  assert.deepEqual(requestLog.slice(offset), expected, 'Unexpected provider traffic during the server lifetime')
}
