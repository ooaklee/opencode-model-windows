import assert from "node:assert/strict"
import test from "node:test"
import baseline from "../scripts/opencode-baseline.json" with { type: "json" }
import { discoverReleases } from "../scripts/opencode-releases.mjs"

// Keep synthetic feeds independent of changes to the real pin.
const fixtureBaseline = "2.4.0"
const sha256 = "a".repeat(64)
const asset = { name: "opencode-linux-x64.tar.gz", state: "uploaded", digest: "sha256:" + sha256 }

function release(tag, overrides = {}) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-12-01T00:00:00Z",
    assets: [asset],
    ...overrides,
  }
}

function discover(...releases) {
  return discoverReleases(async () => ({ releases, hasNext: false }), fixtureBaseline)
}

test("discovery selects one numeric maximum per major across all pages in major order", async () => {
  const other = "b".repeat(64)
  const latest = release("v2.10.0", {
    assets: [{ ...asset, name: "opencode-linux-arm64.tar.gz" }, { ...asset, digest: "sha256:" + other }],
  })
  const pages = [
    [release("v3.1.10"), release("v2.9.0", { assets: [] })],
    [latest, release("v3.1.9")],
    [release("v10.0.0"), release("v2.8.0"), latest],
  ]
  const visited = []
  const selected = await discoverReleases(async page => {
    visited.push(page)
    return { releases: pages[page - 1], hasNext: page < pages.length }
  }, fixtureBaseline)
  assert.deepEqual(visited, [1, 2, 3])
  assert.deepEqual(selected, [
    { version: "2.10.0", sha256: other },
    { version: "3.1.10", sha256 },
    { version: "10.0.0", sha256 },
  ])
})

test("only published stable CLI tags with a canonical version from v2 onward qualify", async () => {
  const selected = await discover(
    release("v2.6.7"),
    release("v1.99.0"),
    release("v3.0.0", { draft: true }),
    release("v3.0.1", { prerelease: true }),
    release("v3.0.2", { published_at: null }),
    release("v3.0.3", { published_at: undefined }),
    release("v3.0.0-rc.1"),
    release("v3.0.0-preview"),
    release("cli-rs-v3.0.0"),
    release("process-daemon-v3.0.0"),
    release("3.0.0"),
    release("v3.0"),
    release("v03.0.0"),
    release("v3.01.0"),
    release("v3.0.01"),
    release("v2.9007199254740992.0"),
  )
  assert.deepEqual(selected, [{ version: "2.6.7", sha256 }])
})

test("the pinned baseline has a stable version and SHA-256 and is omitted by default", async () => {
  assert.match(baseline.version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/)
  assert.match(baseline.sha256, /^[a-f0-9]{64}$/)
  const releases = [release(`v${baseline.version}`)]
  assert.deepEqual(await discoverReleases(async () => ({ releases, hasNext: false })), [])
})

test("a selected baseline is omitted without falling back to an older v2 release", async () => {
  const pinned = release(`v${fixtureBaseline}`)
  assert.deepEqual(await discover(release("v2.3.9"), pinned, release("v3.0.0")), [
    { version: "3.0.0", sha256 },
  ])
  assert.deepEqual(await discover(pinned, release("v2.4.1")), [{ version: "2.4.1", sha256 }])
})

test("discovery rejects empty and fully filtered feeds", async () => {
  await assert.rejects(discover())
  await assert.rejects(discover(release("v1.9.9"), release("v2.5.0-beta")))
})

test("follow GitHub's next link and reject partial results on an HTTP error", async t => {
  t.mock.method(globalThis, "fetch", async url => {
    const page = new URL(url).searchParams.get("page")
    if (page === "1") return Response.json([release("v2.6.7")], {
      headers: { Link: '<https://api.github.com/repositories/123/releases?per_page=100&page=2>; rel="next"' },
    })
    return new Response(null, { status: 422 })
  })
  await assert.rejects(discoverReleases(), /page 2 returned HTTP 422/)
})

test("a non-terminating feed stops at the pagination limit", async () => {
  await assert.rejects(discoverReleases(async page => {
    assert.ok(page <= 50)
    return { releases: [release("v2.6.7")], hasNext: true }
  }), /exceeded 50 pages/)
})

test("duplicate tags with conflicting digests fail in either order", async () => {
  const first = release("v2.6.7")
  const other = release("v2.6.7", { assets: [{ ...asset, digest: "sha256:" + "b".repeat(64) }] })
  const expected = [{ version: "2.6.7", error: "Conflicting release digests" }]
  assert.deepEqual(await discover(first, other), expected)
  assert.deepEqual(await discover(other, first), expected)
})

test("missing or invalid assets on the newest release prevent fallback to an older version", async () => {
  for (const assets of [
    undefined,
    [],
    [{ ...asset, name: "opencode-linux-x64.tar.gz.sig" }],
    [{ ...asset, state: "starter" }],
    [{ ...asset, digest: null }],
    [{ ...asset, digest: "sha512:" + sha256 }],
    [{ ...asset, digest: "sha256:abcd" }],
    [{ ...asset, digest: "sha256:" + "z".repeat(64) }],
  ]) {
    const selected = await discover(release("v2.6.7"), release("v2.6.8", { assets }))
    assert.equal(selected.length, 1)
    assert.equal(selected[0].version, "2.6.8")
    assert.match(selected[0].error, /Missing|Invalid SHA-256/)
    assert.equal(selected[0].sha256, undefined)
  }
})

test("a broken future release leaves the stable v2 job runnable", async () => {
  const selected = await discover(release("v3.0.0", { assets: [] }), release("v2.10.0"))
  assert.deepEqual(selected, [
    { version: "2.10.0", sha256 },
    { version: "3.0.0", error: "Missing opencode-linux-x64.tar.gz" },
  ])
})

test("all matching archives must agree, even within one release", async () => {
  const other = { ...asset, digest: "sha256:" + "b".repeat(64) }
  for (const assets of [[asset, other], [other, asset]]) {
    assert.deepEqual(await discover(release("v2.6.7", { assets })), [
      { version: "2.6.7", error: "Conflicting release digests" },
    ])
  }
})

test("equivalent hex digests agree across releases and duplicate archives", async () => {
  const upper = { ...asset, digest: "sha256:" + sha256.toUpperCase() }
  const result = await discover(release("v2.6.7", { assets: [upper, asset] }), release("v2.6.7"))
  assert.deepEqual(result, [{ version: "2.6.7", sha256 }])
})

test("an invalid digest alongside a valid duplicate is a metadata error", async () => {
  const invalid = release("v2.6.7", { assets: [{ ...asset, digest: null }] })
  const [result] = await discover(release("v2.6.7"), invalid)
  assert.match(result.error, /Invalid SHA-256/)
  assert.equal(result.sha256, undefined)
})
