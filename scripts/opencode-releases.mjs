// The independent baseline job in ci.yml uses its own pinned checksum.
const baseline = "2.2.7"
const assetName = "opencode-linux-x64.tar.gz"
const tag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

async function githubPage(page) {
  const headers = { Accept: "application/vnd.github+json" }
  if (process.env.GH_TOKEN) headers.Authorization = "Bearer " + process.env.GH_TOKEN
  const url = "https://api.github.com/repos/anomalyco/opencode/releases?per_page=100&page=" + page
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`OpenCode releases page ${page} returned HTTP ${response.status}`)
  return {
    releases: await response.json(),
    hasNext: response.headers.get("link")?.includes('rel="next"') ?? false,
  }
}

export async function discoverReleases(fetchPage = githubPage) {
  const latest = new Map()
  for (let page = 1; ; page++) {
    // Fail rather than return partial results if pagination never terminates.
    if (page > 50) throw new Error("OpenCode release discovery exceeded 50 pages")
    const { releases, hasNext } = await fetchPage(page)
    if (!Array.isArray(releases)) throw new Error(`Invalid OpenCode releases page ${page}`)
    for (const release of releases) {
      if (release.draft !== false || release.prerelease !== false || !release.published_at) continue
      const match = tag.exec(release.tag_name)
      if (!match) continue
      const [major, minor, patch] = match.slice(1).map(Number)
      if (major < 2 || ![major, minor, patch].every(Number.isSafeInteger)) continue
      const version = release.tag_name.slice(1)
      const asset = release.assets?.find(item => item.name === assetName && item.state === "uploaded")
      const current = latest.get(major)
      if (!current || minor > current.minor || (minor === current.minor && patch > current.patch)) {
        latest.set(major, { minor, patch, version, asset })
      } else if (version === current.version && asset?.digest !== current.asset?.digest) {
        current.conflict = true
      }
    }
    if (!hasNext) break
  }
  if (!latest.size) throw new Error("No published stable OpenCode CLI releases found from v2 onwards")

  // Keep a broken release in the matrix so only its own job fails.
  return [...latest.keys()].sort((a, b) => a - b)
    .map(major => latest.get(major))
    .filter(({ version }) => version !== baseline)
    .map(target)
}

function target({ version, asset, conflict }) {
  if (conflict) return { version, error: "Conflicting release digests" }
  if (!asset) return { version, error: `Missing ${assetName}` }
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest)
  if (!digest) return { version, error: `Invalid SHA-256 digest for ${assetName}` }
  return { version, sha256: digest[1] }
}

if (process.argv[1] === import.meta.filename) {
  console.log(JSON.stringify(await discoverReleases()))
}
