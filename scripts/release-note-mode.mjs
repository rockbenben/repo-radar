// Choose whether softprops/action-gh-release should preserve the existing draft body.
import fs from "node:fs"

const { GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN, TAG, GITHUB_OUTPUT } = process.env
if (!GITHUB_API_URL || !GITHUB_REPOSITORY || !GH_TOKEN || !GITHUB_OUTPUT || !/^v\d+\.\d+\.\d+$/.test(TAG ?? "")) {
  throw new Error("Expected GitHub release environment and stable tag")
}

let preserve = false
for (let page = 1; ; page++) {
  const response = await fetch(
    `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases?per_page=100&page=${page}`,
    { headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json" } },
  )
  if (!response.ok) throw new Error(`Release list: HTTP ${response.status}`)
  const releases = await response.json()
  if (!Array.isArray(releases)) throw new Error("Invalid release list")
  const release = releases.find((item) => item.tag_name === TAG)
  if (release) {
    if (!release.draft || release.prerelease) throw new Error("Expected the unpublished stable draft for this tag")
    preserve = typeof release.body === "string" && release.body.trim().length > 0
    break
  }
  if (releases.length < 100) break
}
fs.appendFileSync(GITHUB_OUTPUT, `preserve=${preserve}\n`)
