import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
    schedules: { peak: { timezone: 'UTC', mode: 'block', windows: [{ start: '06:00', end: '10:00' }] } },
    models: { 'lab/primary': { schedule: 'peak', fallback: 'other/backup#low' } },
  }
  await writeFile(env.OPENCODE_CONFIG, JSON.stringify({ ...config, plugins: [{ package: fixture, options }] }))

  const offset = requestLog.length
  const expected = []
  await withServer({ binary, cwd, env, signal }, async (url, authorization) => {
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

    async function pin() {
      const session = await api('session', 'POST', {
        title: 'Schedule smoke', location: { directory: cwd }, model: preferred,
      })
      assert.deepEqual(session.model, preferred)
      return 'session/' + session.id
    }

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
    async function status() {
      const input = { sessionID: session.slice('session/'.length) }
      const report = await api('rpc/opencode-model-windows/status?location[directory]=' + encodeURIComponent(cwd), 'POST', { input })
      assert.doesNotMatch(report, /smoke-turn-|offline-smoke-|smoke-response-/)
      assert.deepEqual(requestLog.slice(offset), expected)
      return report
    }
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
    const queuedReport = await status()
    assert.match(queuedReport, /Last confirmed: lab\/primary#high/)
    assert.match(queuedReport, /Predicted: other\/backup#low/)

    await prompt(session, fallback)
    await check(session, fallback)
    console.log('PASS: next eligible prompt at 06:00 → other/backup#low')

    await at('09:59:59')
    const changed = await changeVariant()
    // Only a live selection event can distinguish this deliberate reselection
    // from an untouched fallback when the next prompt arrives.
    const reselected = await changeVariant()
    await api(reselected + '/model', 'POST', { model: fallback })
    assert.deepEqual((await api(reselected)).model, fallback)

    await at('10:00:00')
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
  assert.deepEqual(requestLog.slice(offset), expected, 'Unexpected provider traffic during the server lifetime')
}
