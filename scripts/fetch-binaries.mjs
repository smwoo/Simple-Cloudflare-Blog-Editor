#!/usr/bin/env node
/**
 * Fetch the bundled binaries into resources/bin/<platform>-<arch>/.
 *
 * ffmpeg is deliberately NOT taken from npm: `ffmpeg-static` ships 6.1.1 and
 * `@ffmpeg-installer/ffmpeg` ships the 4.x series, while the HDR tone-mapping
 * path needs swscale colour conversion from ffmpeg >= 8.
 *
 * Hugo publishes darwin-universal and windows-amd64 extended builds but no
 * windows-arm64, which is why the app targets Windows x64 only — it runs under
 * emulation on ARM.
 *
 * Usage: node scripts/fetch-binaries.mjs [--platform darwin|win32] [--arch arm64|x64]
 */
import { mkdir, writeFile, rm, chmod, readdir, rename, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const HUGO_VERSION = '0.152.0'
const MIN_FFMPEG_MAJOR = 8

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const platform = flag('platform', process.platform)
const arch = flag('arch', process.arch)

const outDir = path.resolve('resources/bin', `${platform}-${arch}`)
const exe = (n) => (platform === 'win32' ? `${n}.exe` : n)

const HUGO_URLS = {
  'darwin-arm64': `https://github.com/gohugoio/hugo/releases/download/v${HUGO_VERSION}/hugo_extended_${HUGO_VERSION}_darwin-universal.tar.gz`,
  'darwin-x64': `https://github.com/gohugoio/hugo/releases/download/v${HUGO_VERSION}/hugo_extended_${HUGO_VERSION}_darwin-universal.tar.gz`,
  'win32-x64': `https://github.com/gohugoio/hugo/releases/download/v${HUGO_VERSION}/hugo_extended_${HUGO_VERSION}_windows-amd64.zip`,
}

// Static builds: Martin Riedl's (macOS) and BtbN's (Windows). Each archive
// lists mirrors in order; the first that answers wins.
// - evermeet.cx is 410 Gone as of Oct 2026.
// - osxexperts.net stopped resolving in Dec 2026 (no A record), which broke
//   CI; kept as a fallback in case it returns.
// - Riedl's "latest release" redirect, not a pinned build: his build folders
//   are not kept forever. The version check below guards against a bad one.
// - BtbN's *release* build, not master: master reports "ffmpeg version N-…",
//   which carries no major version to check. Its file names carry the
//   version and change with each ffmpeg release (n9.0 went 404 in Dec 2026),
//   so the newest one is looked up first, with known names as fallbacks.
const riedl = (arch, bin) => `https://ffmpeg.martin-riedl.de/redirect/latest/macos/${arch}/release/${bin}.zip`
const FFMPEG_URLS = {
  'darwin-arm64': [
    [riedl('arm64', 'ffmpeg'), 'https://www.osxexperts.net/ffmpeg9arm.zip'],
    [riedl('arm64', 'ffprobe'), 'https://www.osxexperts.net/ffprobe9arm.zip'],
  ],
  'darwin-x64': [
    [riedl('amd64', 'ffmpeg'), 'https://www.osxexperts.net/ffmpeg80intel.zip'],
    [riedl('amd64', 'ffprobe'), 'https://www.osxexperts.net/ffprobe80intel.zip'],
  ],
  'win32-x64': [[btbnNewest, btbn('9.1'), btbn('8.1')]],
}

function btbn(version) {
  return `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n${version}-latest-win64-gpl-${version}.zip`
}

/** The newest numbered win64 GPL build in BtbN's "latest" release. */
async function btbnNewest() {
  const headers = { accept: 'application/vnd.github+json' }
  // Unauthenticated calls are limited to 60 an hour per address; CI passes its token.
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  const res = await fetch('https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/tags/latest', { headers })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} looking up BtbN's builds`)
  const versions = ((await res.json()).assets ?? [])
    .map((a) => /^ffmpeg-n(\d+)\.(\d+)-latest-win64-gpl-\1\.\2\.zip$/.exec(a.name))
    .filter(Boolean)
    .map((m) => [Number(m[1]), Number(m[2])])
    .sort((a, b) => b[0] - a[0] || b[1] - a[1])
  if (!versions.length) throw new Error('no numbered win64 GPL build in BtbN\'s latest release')
  return btbn(versions[0].join('.'))
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** One URL, retried on network errors and 5xx: CI runners drop connections. */
async function fetchOne(url, attempts = 3) {
  for (let i = 1; ; i++) {
    let problem
    try {
      const res = await fetch(url, { redirect: 'follow' })
      if (res.ok) return Buffer.from(await res.arrayBuffer())
      problem = `${res.status} ${res.statusText}`
      if (res.status < 500) throw new Error(problem)
    } catch (e) {
      if (e.message === problem) throw e
      problem = e.cause?.code ?? e.cause?.message ?? e.message
    }
    if (i >= attempts) throw new Error(problem)
    console.log(`    ${problem}, retrying`)
    await sleep(2000 * i)
  }
}

/** The first mirror that works. */
async function download(urls, dest) {
  const errors = []
  for (const mirror of [urls].flat()) {
    try {
      // A mirror is a URL, or a function that looks one up.
      const url = typeof mirror === 'function' ? await mirror() : mirror
      console.log(`  ↓ ${url}`)
      await writeFile(dest, await fetchOne(url))
      return
    } catch (e) {
      errors.push(e.message)
      console.log(`    failed: ${e.message}`)
    }
  }
  throw new Error(errors.join('; '))
}

// bsdtar reads .zip and .tar.gz alike, and ships with both macOS and Windows.
// On Windows name System32's copy explicitly: Git Bash puts GNU tar first on
// PATH, which cannot read zips and treats "C:" as a remote host.
const TAR =
  process.platform === 'win32'
    ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'

function extract(archive, into) {
  execFileSync(TAR, ['-xf', archive, '-C', into])
}

/** Find a binary anywhere under `dir` and move it to `outDir`. */
async function hoist(dir, name) {
  const want = exe(name)
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name === want) {
        await rename(full, path.join(outDir, want))
        if (platform !== 'win32') await chmod(path.join(outDir, want), 0o755)
        return true
      }
    }
  }
  return false
}

async function main() {
  const key = `${platform}-${arch}`
  if (!HUGO_URLS[key]) {
    console.error(`No binaries published for ${key}.`)
    if (key === 'win32-arm64') {
      console.error('Hugo extended has no windows-arm64 build. Ship x64; it runs under emulation.')
    }
    process.exit(1)
  }

  await mkdir(outDir, { recursive: true })
  const tmp = path.resolve('.scratch/bin-fetch', key)
  await rm(tmp, { recursive: true, force: true })
  await mkdir(tmp, { recursive: true })

  console.log(`\nHugo ${HUGO_VERSION} for ${key}`)
  const hugoArchive = path.join(tmp, path.basename(new URL(HUGO_URLS[key]).pathname))
  await download(HUGO_URLS[key], hugoArchive)
  extract(hugoArchive, tmp)
  if (!(await hoist(tmp, 'hugo'))) throw new Error('hugo binary not found in archive')

  console.log(`\nffmpeg (>= ${MIN_FFMPEG_MAJOR}) for ${key}`)
  for (const mirrors of FFMPEG_URLS[key]) {
    const dest = path.join(tmp, `ff-${Math.random().toString(36).slice(2)}.zip`)
    await download(mirrors, dest)
    extract(dest, tmp)
  }
  if (!(await hoist(tmp, 'ffmpeg'))) throw new Error('ffmpeg binary not found in archive')
  if (!(await hoist(tmp, 'ffprobe'))) throw new Error('ffprobe binary not found in archive')

  // Assert the version here, at build time, so a stale mirror fails the build
  // rather than producing washed-out video months later.
  if (platform === process.platform && arch === process.arch) {
    const out = execFileSync(path.join(outDir, exe('ffmpeg')), ['-hide_banner', '-version'], {
      encoding: 'utf8',
    })
    const m = /ffmpeg version n?(\d+)\./.exec(out)
    if (!m || Number(m[1]) < MIN_FFMPEG_MAJOR) {
      throw new Error(
        `bundled ffmpeg is ${m?.[1] ?? 'unknown'}, need >= ${MIN_FFMPEG_MAJOR} for the HDR path`,
      )
    }
    console.log(`\n  ffmpeg ${m[1]}.x ✓`)
  }

  await rm(tmp, { recursive: true, force: true })
  for (const n of ['hugo', 'ffmpeg', 'ffprobe']) {
    const f = path.join(outDir, exe(n))
    const { size } = await stat(f)
    console.log(`  ${exe(n).padEnd(12)} ${(size / 1e6).toFixed(1)} MB`)
  }
  console.log(`\nDone → resources/bin/${key}\n`)
}

main().catch((e) => {
  console.error(`\nFailed: ${e.message}\n`)
  process.exit(1)
})
