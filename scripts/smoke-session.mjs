import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { deadline, withServer } from './smoke-server.mjs'

const preferred = { providerID: 'lab', id: 'primary', variant: 'high' }
const fallback = { providerID: 'other', id: 'backup', variant: 'low' }
const manual = { ...fallback, variant: 'manual' }

async function readSteps(file, count, signal) {
  // The event subscriber can finish just after the session wait endpoint.
  const limit = Date.now() + 5_000
  let lines
  do {
    lines = (await readFile(file, 'utf8')).split('\n').slice(0, -1)
    if (lines.length >= count * 2) break
    await delay(25, undefined, { signal })
  } while (Date.now() < limit)
  assert.equal(lines.length, count * 2, 'Expected one pending and one terminal update per configured step')
  return lines.map(line => JSON.parse(line))
}

function checkSteps(rows, steps, requests) {
  const ids = new Set()
  const workspace = rows[0].workspace
  const digest = /^[a-f0-9]{64}$/
  assert.match(workspace, digest)
  steps.forEach(({ index, preferred, scheduled, window }, i) => {
    const pending = rows[2 * i]
    const { id, started } = pending
    assert.match(id, digest)
    assert.ok(!ids.has(id), 'Step IDs must be unique even for queued prompts')
    ids.add(id)
    assert.ok(Number.isSafeInteger(started) && started > 0)
    const shared = { id, workspace, started, preferred, schedule: 'peak', timezone: 'UTC', ...(window && { window }) }
    assert.deepEqual(pending, { ...shared, outcome: 'pending', scheduled: false })
    const { provider, model } = requests[index]
    assert.deepEqual(rows[2 * i + 1], model === 'rejected'
      ? { ...shared, outcome: 'failed', scheduled: false }
      : { ...shared, outcome: 'served', scheduled, serving: provider + '/' + model })
  })
}

function checkStats(report) {
  assert.match(report, /^Workspace · \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2} UTC$/m)
  assert.doesNotMatch(report, /incomplete|[a-f0-9]{64}/i)
  const groups = report.split('\n\n').filter(section => section.startsWith('Preferred: '))
  assert.equal(groups.length, 4)
  function group(model, window, ...counts) {
    const heading = 'Preferred: ' + model + '\nSchedule: peak · ' + window + ' UTC\n'
    const section = groups.find(text => text.startsWith(heading))
    assert.ok(section, 'Missing group: ' + heading)
    assert.deepEqual(section.slice(heading.length).split('\n'), counts)
  }

  // The queued prompt kept the primary. Three later prompts followed the schedule.
  group('lab/primary', '06:00–10:00',
    'lab/primary  1/4 (25%)', 'other/backup  3/4 (75%)', 'Scheduled fallback  3/4 (75%)')
  // The pause kept the fallback at 10:00, after the block ended.
  group('lab/primary', 'Outside window',
    'lab/primary  2/3 (66.7%)', 'other/backup  1/3 (33.3%)', 'Scheduled fallback  0/3 (0%)')
  group('lab/unrelated', '06:00–10:00',
    'lab/unrelated  1/2 (50%)', 'lab/backup  1/2 (50%)', 'Scheduled fallback  1/2 (50%)')
  group('lab/rejected', 'Outside window', 'Failed  1/1 (100%)', 'Scheduled fallback  0/1 (0%)')
}

export async function continuousSession({ binary, cwd, env, signal, project, root, config, lab, requestLog }) {
  // Load the installed plugin with a clock that only this test controls.
  const clock = join(root, 'time.txt')
  const snapshots = join(root, 'history.ndjson')
  const observations = join(root, 'steps.ndjson')
  await writeFile(observations, '')
  let window
  const at = time => {
    window = time >= '06:00:00' && time < '10:00:00' ? '06:00–10:00' : undefined
    return writeFile(clock, '2026-12-18T' + time + 'Z')
  }
  await at('05:59:59')
  const fixture = join(root, 'controlled')
  await mkdir(fixture)
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'model-windows-fixture', type: 'module', exports: './index.js',
  }))
  const plugin = pathToFileURL(join(project, 'src', 'plugin.js')).href
  await writeFile(join(fixture, 'index.js'), `
    import { appendFileSync, readFileSync } from 'node:fs'
    import { createPlugin } from ${JSON.stringify(plugin)}
    import { createHistory } from ${JSON.stringify(new URL('./history.js', plugin).href)}
    const plugin = createPlugin(
      () => new Date(readFileSync(${JSON.stringify(clock)}, 'utf8')),
      step => appendFileSync(${JSON.stringify(observations)}, JSON.stringify(step) + '\\n'),
    )
    // Check identities and timestamps that the aggregate report intentionally omits.
    export default { ...plugin, setup(ctx) {
      return plugin.setup({ ...ctx, rpc: { register(contract, methods) {
        async function snapshotAfterClear(result) {
          const reader = createHistory(ctx, false)
          const snapshot = await reader.read()
          await reader.dispose()
          appendFileSync(${JSON.stringify(snapshots)}, JSON.stringify(snapshot) + '\\n')
          return result
        }
        return ctx.rpc.register(contract, {
          ...methods, clearStats: input => methods.clearStats(input).then(snapshotAfterClear),
        })
      } } })
    } }
  `)
  const options = {
    crossProvider: true,
    statistics: { enabled: true },
    schedules: { peak: { timezone: 'UTC', mode: 'block', windows: [{ start: '06:00', end: '10:00' }] } },
    models: {
      'lab/primary': { schedule: 'peak', fallback: 'other/backup#low' },
      'lab/unrelated': { schedule: 'peak', fallback: 'lab/backup' },
      'lab/rejected': { schedule: 'peak', fallback: 'lab/backup' },
    },
  }
  await writeFile(env.OPENCODE_CONFIG, JSON.stringify({ ...config, plugins: [{ package: fixture, options }] }))

  const offset = requestLog.length
  const expected = []
  const steps = []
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

    async function rpc(session, method, fields) {
      const input = { sessionID: session.slice('session/'.length), ...fields }
      const report = await api('rpc/opencode-model-windows/' + method + '?location[directory]=' + encodeURIComponent(cwd), 'POST', { input })
      assert.doesNotMatch(JSON.stringify(report), /smoke-turn-|offline-smoke-|smoke-response-/)
      assert.deepEqual(requestLog.slice(offset), expected)
      return report
    }
    function command(session, method, spec, selection, expectedPauseUntil) {
      return rpc(session, method, { spec, selection, expectedPauseUntil })
    }
    return { api, pin, command, rpc }
  }

  // Only durable storage survives this server restart.
  const local = { providerID: 'lab', id: 'unrelated', variant: 'high' }
  const paused = await withServer(server, async (...args) => {
    const { api, pin, command } = client(...args)
    // Load the location's plugins before the first command on a fresh server.
    await api('model?location[directory]=' + encodeURIComponent(cwd))
    const session = await pin(local)
    // The catalogue can be ready before OpenCode registers plugin RPCs.
    // Probe with read-only status, never retry a mutation.
    const limit = Date.now() + 10_000
    for (;;) {
      try {
        assert.match(await command(session, 'status'), /Selection: lab\/unrelated#high/)
        break
      } catch (error) {
        if (!error.message.includes('rpc.unavailable') || Date.now() >= limit) throw error
        await delay(100, undefined, { signal })
      }
    }
    assert.match(await command(session, 'pause', 'until 08:30', 'lab/unrelated#high'), /2026-12-18T08:30:00/)
    return session
  })

  await withServer(server, async (...args) => {
    const { api, pin, command, rpc } = client(...args)
    async function prompt(session, target, { delivery, source = target, scheduled = false } = {}) {
      const marker = 'smoke-turn-' + (expected.length + 1)
      const preferred = source.providerID + '/' + source.id
      if (options.models[preferred]) steps.push({ index: expected.length, preferred, scheduled, window })
      expected.push({
        marker, provider: target.providerID, model: target.id, variant: target.variant,
        stream: true, authenticated: true,
      })
      return api(session + '/prompt', 'POST', { text: marker, delivery })
    }

    async function check(session, target, outcome = 'succeeded') {
      await api('experimental/' + session + '/wait', 'POST')
      const state = await api(session)
      assert.equal(state.outcome, outcome)
      assert.deepEqual(state.model, target)
      assert.deepEqual(await api(session + '/inbox'), [])
      assert.deepEqual(requestLog.slice(offset), expected)
    }

    async function changeVariant() {
      const changed = await pin()
      await prompt(changed, fallback, { source: preferred, scheduled: true })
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
      const queued = await prompt(session, preferred, { delivery: 'queue' })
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
    assert.deepEqual(await command(session, 'panel'), {
      selection: 'lab/primary#high', preferred: 'lab/primary#high', confirmed: 'lab/primary#high',
      predicted: 'other/backup#low', nextChange: '2026-12-18T10:00:00.000Z', pauseUntil: 'none',
    })
    assert.deepEqual((await api(session)).model, preferred)

    await prompt(session, fallback, { source: preferred, scheduled: true })
    await check(session, fallback)
    console.log('PASS: next eligible prompt at 06:00 → other/backup#low')

    await at('08:00:00')
    assert.match(await command(paused, 'status'), /2026-12-18T08:30:00/)
    await prompt(paused, local)
    await check(paused, local)
    await at('08:30:00')
    await prompt(paused, { providerID: 'lab', id: 'backup' }, { source: local, scheduled: true })
    await check(paused, local)
    console.log('PASS: same-provider pause survives restart and expires at 08:30 without changing the pin')

    assert.match(await command(session, 'pause', 'until 10:30', 'lab/primary#high'), /Selection changed/)
    assert.match(await command(session, 'pause', 'until 10:30', 'other/backup#low', 'none'), /Selection: other\/backup#low/)
    assert.match(await command(session, 'resume', undefined, 'other/backup#low', 'none'), /Pause changed/)
    assert.equal((await command(session, 'panel')).pauseUntil, '2026-12-18T10:30:00.000Z')
    await at('09:59:59')
    const changed = await changeVariant()
    // Only a live selection event can distinguish this deliberate reselection
    // from an untouched fallback when the next prompt arrives.
    const reselected = await changeVariant()
    await api(reselected + '/model', 'POST', { model: fallback })
    assert.deepEqual((await api(reselected)).model, fallback)

    await at('10:00:00')
    assert.match(await status(), /Predicted: other\/backup#low/)
    await prompt(session, fallback, { source: preferred })
    await check(session, fallback)
    assert.match(await command(session, 'resume', undefined, 'other/backup#low', '2026-12-18T10:30:00.000Z'), /resumed/i)
    assert.equal((await command(session, 'panel')).pauseUntil, 'none')
    console.log('PASS: panel reports routes and pause expiry without requests or provider changes')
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

    const rejected = { providerID: 'lab', id: 'rejected', variant: 'default' }
    const failed = await pin(rejected)
    await prompt(failed, { providerID: 'lab', id: 'rejected' })
    await check(failed, rejected, 'failed')
    const rows = await readSteps(observations, steps.length, signal)
    checkSteps(rows, steps, requestLog.slice(offset))
    // The controlled schedule clock must never replace OpenCode's actual start times.
    assert.deepEqual([rows[0].started, rows[2].started], replies.map(m => m.time.created).sort((a, b) => a - b))
    console.log('PASS: pending and completed steps match mock providers, with no serving model for HTTP 400')

    await command(session, 'pause', '30m', 'lab/primary#high', 'none')
    const beforeClear = await command(session, 'panel')
    assert.equal(beforeClear.pauseUntil, '2026-12-18T10:30:00.000Z')
    checkStats(await command(session, 'stats'))
    assert.deepEqual(await command(session, 'panel'), beforeClear)
    console.log('PASS: workspace stats distinguish scheduled fallbacks, retained selections and failed steps')
    assert.equal(await rpc(session, 'clearStats', { confirmed: false }), 'Confirm before clearing routing history.')
    checkStats(await command(session, 'stats'))
    assert.equal(await rpc(session, 'clearStats', { confirmed: true }), 'Routing history cleared for this workspace.')
    const [retained, cleared] = (await readFile(snapshots, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(retained.incomplete, false)
    assert.equal(cleared.incomplete, false)
    const byID = (a, b) => a.id.localeCompare(b.id)
    assert.deepEqual(retained.rows.sort(byID), rows.filter(row => row.outcome !== 'pending').sort(byID))
    assert.deepEqual(cleared.rows, [])
    const emptyReport = await command(session, 'stats')
    assert.match(emptyReport, /No observations/i)
    assert.doesNotMatch(emptyReport, /Preferred:|incomplete/i)
    assert.deepEqual(await command(session, 'panel'), beforeClear)
    assert.deepEqual((await api(session)).model, preferred)
    console.log('PASS: clearing routing history requires confirmation and preserves the pause and selection')
  })
  assert.deepEqual(requestLog.slice(offset), expected, 'Unexpected provider traffic during the server lifetime')
}
