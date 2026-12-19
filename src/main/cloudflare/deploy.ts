/**
 * Deploying the built site to a Worker with static assets and an R2 binding.
 *
 * There is no git and no CI: the app builds locally and uploads directly, so a
 * build failure surfaces in the app before anything is published, rather than
 * remotely afterwards where the owner cannot see it.
 *
 * The upload is a three-step dance, the same one wrangler performs:
 *   1. POST a manifest of {path: {hash, size}} and get back a JWT plus the
 *      buckets of hashes Cloudflare does not already have.
 *   2. Upload only those files, base64, against the JWT.
 *   3. PUT the script with the resulting completion token in its metadata.
 * Step 1 is what makes republishing cheap: unchanged assets are never re-sent.
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { CloudflareClient } from './api.js'
import { contentTypeFor } from './r2.js'
import { ensureCommentsDatabase } from './comments.js'

const COMPATIBILITY_DATE = '2026-07-26'

/**
 * The Worker: static assets, /media/* read from the R2 binding, and
 * /api/comments, /api/subscribe and /api/unsubscribe backed by the visitors'
 * database (see comments.ts and newsletter.ts).
 *
 * Comment rules enforced here, since the page's script is only a courtesy:
 * the post must be a published page, a reply always joins the top comment's
 * thread, lengths are capped, and one address can post a few per ten minutes.
 * POST demands a JSON body, which a form on another site cannot send without
 * a CORS preflight this Worker never answers.
 *
 * Subscribing follows the same rules, works only while the owner has the box
 * turned on, and answers the same whether or not the address was already on
 * the list, so the box cannot tell anyone who subscribed. Unsubscribing takes
 * the token from the email's link: opening the link only asks, since mail
 * scanners open links, and the button (or a mail app's one-click unsubscribe,
 * RFC 8058) is the POST that removes the address.
 *
 * Comment emails are the one thing the Worker sends itself, because a comment
 * can come while the app is closed. The app puts the Resend key, the sending
 * address and the owner's choices in the `MAIL` secret (see
 * newsletter/worker-mail.ts); without it, or with no key in it, nothing is
 * sent and commenters are not offered reply emails. Each new comment can email
 * the owner, and each reply emails the people who asked to hear about replies
 * in that thread, except its own author. Sending runs after the answer
 * (`waitUntil`), so a slow or failing Resend never holds up or loses a
 * comment, and every attempt is written to `notifications`. Watchers stop
 * with `/api/unwatch`, which asks before it removes, as unsubscribing does.
 */
export const WORKER_SOURCE = `const MAX_NAME = 60
const MAX_BODY = 2000
const RATE_WINDOW_MS = 10 * 60 * 1000
const RATE_MAX = 5
const SLUG = /^[a-z0-9][a-z0-9-]{0,119}$/
const MAX_EMAIL = 254
const EMAIL = /^[^\\s@<>"]+@[^\\s@<>"]+\\.[^\\s@<>"]+$/
const TOKEN = /^[0-9a-f]{32}$/
const REPLY_EMAILS_PER_HOUR = 20
const EXCERPT = 400

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function ipHash(req) {
  const ip = req.headers.get('cf-connecting-ip') || ''
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('comments:' + ip))
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function comments(req, env, url, ctx) {
  if (!env.COMMENTS) return json({ error: 'Comments are not available.' }, 503)
  const db = env.COMMENTS

  if (req.method === 'GET') {
    const post = url.searchParams.get('post') || ''
    if (!SLUG.test(post)) return json({ error: 'Unknown post.' }, 400)
    const { results } = await db
      .prepare('SELECT id, parent_id AS parent, name, body, created_at AS at FROM comments WHERE post = ? ORDER BY id')
      .bind(post)
      .all()
    return json({ comments: results, replyEmails: !!mailConfig(env) })
  }

  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
  if (!/^application\\/json/i.test(req.headers.get('content-type') || '')) {
    return json({ error: 'Expected JSON.' }, 415)
  }
  const raw = await req.text()
  if (raw.length > 16000) return json({ error: 'That comment is too long.' }, 413)
  let input
  try {
    input = JSON.parse(raw)
  } catch (e) {
    return json({ error: 'Expected JSON.' }, 400)
  }
  if (!input || typeof input !== 'object') return json({ error: 'Expected JSON.' }, 400)

  // A field people never see. Bots fill it in; pretend it worked.
  if (input.website) return json({ ok: true }, 201)

  const post = typeof input.post === 'string' ? input.post : ''
  const name = typeof input.name === 'string' ? input.name.trim().replace(/\\s+/g, ' ') : ''
  const body = typeof input.body === 'string' ? input.body.trim().replace(/\\r\\n?/g, '\\n') : ''
  if (!SLUG.test(post)) return json({ error: 'Unknown post.' }, 400)
  if (!name) return json({ error: 'Please add your name.' }, 400)
  if (!body) return json({ error: 'Please write a comment.' }, 400)
  if (name.length > MAX_NAME) return json({ error: 'Please use a shorter name.' }, 400)
  if (body.length > MAX_BODY) return json({ error: 'Please keep comments under ' + MAX_BODY + ' characters.' }, 400)
  // The address is kept only when reply emails are asked for. Without that it
  // is just who wrote this, so they are not emailed about their own reply.
  const watch = input.notify === true && !!mailConfig(env)
  const email = typeof input.email === 'string' ? input.email.trim() : ''
  const valid = !!email && email.length <= MAX_EMAIL && EMAIL.test(email)
  if (watch && !valid) return json({ error: 'Please check your email address.' }, 400)

  // Only published posts take comments: drafts have no page.
  const page = await env.ASSETS.fetch(new Request(new URL('/posts/' + post + '/', url), { method: 'GET' }))
  if (!page.ok) return json({ error: 'Unknown post.' }, 404)

  let parent = null
  if (input.parent != null) {
    const id = Number(input.parent)
    if (!Number.isInteger(id)) return json({ error: 'That comment no longer exists.' }, 404)
    const row = await db.prepare('SELECT id, parent_id, post FROM comments WHERE id = ?').bind(id).first()
    if (!row || row.post !== post) return json({ error: 'That comment no longer exists.' }, 404)
    parent = row.parent_id == null ? row.id : row.parent_id
  }

  const now = Date.now()
  const hash = await ipHash(req)
  const recent = await db
    .prepare('SELECT COUNT(*) AS n FROM comments WHERE ip_hash = ? AND created_at > ?')
    .bind(hash, now - RATE_WINDOW_MS)
    .first()
  if (recent && recent.n >= RATE_MAX) {
    return json({ error: 'You have commented a lot just now. Please wait a few minutes.' }, 429)
  }

  const row = await db
    .prepare(
      'INSERT INTO comments (post, parent_id, name, body, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?) ' +
        'RETURNING id, parent_id AS parent, name, body, created_at AS at',
    )
    .bind(post, parent, name, body, hash, now)
    .first()

  const thread = parent == null ? row.id : parent
  if (watch) {
    await db
      .prepare('INSERT OR IGNORE INTO reply_watchers (thread_id, email, token, created_at) VALUES (?, ?, ?, ?)')
      .bind(thread, email, newToken(), now)
      .run()
  }
  const job = notify(env, url.origin, { post, thread, comment: row, author: valid ? email : '', html: await page.text() }).catch(
    () => {},
  )
  if (ctx && ctx.waitUntil) ctx.waitUntil(job)
  return json({ comment: row }, 201)
}

// ---------------------------------------------------------------- comment emails

/** The app's sending settings, or null when comment emails are off. */
function mailConfig(env) {
  try {
    const c = JSON.parse(env.MAIL || 'null')
    return c && typeof c.key === 'string' && c.key && typeof c.from === 'string' && c.from ? c : null
  } catch (e) {
    return null
  }
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function unesc(s) {
  return s
    .replace(/&#(\\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** The post's title, from the page's "Post · Blog" title. */
function postTitle(html, slug, blogTitle) {
  const m = /<title>([^<]*)<\\/title>/i.exec(html || '')
  if (!m) return slug
  let t = unesc(m[1]).trim()
  if (blogTitle && t.endsWith(' · ' + blogTitle)) t = t.slice(0, -(' · ' + blogTitle).length)
  else if (t.lastIndexOf(' · ') > 0) t = t.slice(0, t.lastIndexOf(' · '))
  return t || slug
}

function excerpt(text) {
  return text.length > EXCERPT ? text.slice(0, EXCERPT).trimEnd() + '…' : text
}

/**
 * One email in the newsletter's look (see newsletter/mail.ts): inline styles,
 * one table, no images.
 */
function alertEmail(cfg, m) {
  const font = 'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif'
  const quote = m.quote
    .split(/\\n/)
    .map((l) => esc(l))
    .join('<br>')
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"></head>' +
    '<body style="margin:0;padding:0;background:#f6f6f4">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f6f4">' +
    '<tr><td align="center" style="padding:32px 16px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" ' +
    'style="max-width:560px;background:#ffffff;border-radius:10px">' +
    '<tr><td style="padding:28px 32px;' + font + ';color:#1f2328;font-size:16px;line-height:1.55">' +
    '<p style="margin:0 0 18px;font-size:13px;color:#6b7280">' + esc(cfg.blogTitle || '') + '</p>' +
    '<h1 style="margin:0 0 16px;font-size:20px;line-height:1.3">' + esc(m.heading) + '</h1>' +
    '<p style="margin:0 0 14px;padding:12px 16px;border-left:3px solid #d1d5db;background:#f9fafb">' +
    quote + '</p>' +
    '<p style="margin:22px 0 4px"><a href="' + esc(m.link) + '" ' +
    'style="display:inline-block;padding:10px 20px;background:#2563eb;color:#ffffff;' +
    'text-decoration:none;border-radius:8px">' + esc(m.linkLabel) + '</a></p>' +
    '</td></tr></table>' +
    '<p style="' + font + ';font-size:12px;color:#6b7280;max-width:560px;margin:16px auto 0">' +
    esc(m.footer) +
    (m.stopUrl ? ' <a href="' + esc(m.stopUrl) + '" style="color:#6b7280">Stop these emails</a>' : '') +
    '</p></td></tr></table></body></html>'
  const text =
    m.heading + '\\n\\n' + m.quote + '\\n\\n' + m.linkLabel + ': ' + m.link +
    '\\n\\n--\\n' + m.footer + (m.stopUrl ? '\\nStop these emails: ' + m.stopUrl : '') + '\\n'
  const email = { from: cfg.from, to: [m.to], subject: m.subject, html, text }
  if (m.stopUrl) {
    email.headers = { 'List-Unsubscribe': '<' + m.stopUrl + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
  }
  return email
}

/**
 * Email the owner about a new comment, and the thread's watchers about a reply.
 * Never throws: whatever happens is written to notifications.
 */
async function notify(env, origin, c) {
  const cfg = mailConfig(env)
  if (!cfg) return
  const db = env.COMMENTS
  const now = Date.now()
  const comment = c.comment
  const isReply = comment.parent != null
  const title = postTitle(c.html, c.post, cfg.blogTitle)
  const link = origin + '/posts/' + c.post + '/#comment-' + comment.id
  const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase()
  const owner = cfg.ownerAlerts && cfg.owner && !same(cfg.owner, c.author) ? cfg.owner : null

  const out = []
  if (owner) {
    out.push({
      kind: 'owner',
      to: owner,
      email: alertEmail(cfg, {
        to: owner,
        subject: (isReply ? 'New reply on "' : 'New comment on "') + title + '"',
        heading: comment.name + (isReply ? ' replied on "' : ' commented on "') + title + '"',
        quote: excerpt(comment.body),
        link,
        linkLabel: isReply ? 'See the reply' : 'See the comment',
        footer: 'You get this because you turned on comment emails in Blog Editor.',
      }),
    })
  }

  const skipped = []
  if (isReply) {
    const { results } = await db
      .prepare('SELECT email, token FROM reply_watchers WHERE thread_id = ? ORDER BY id')
      .bind(c.thread)
      .all()
    // The author does not need their own reply, and the owner already has one.
    const watchers = results.filter((w) => !same(w.email, c.author) && !same(w.email, owner))
    const recent = await db
      .prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'reply' AND thread_id = ? AND status = 'sent' AND created_at > ?")
      .bind(c.thread, now - 60 * 60 * 1000)
      .first()
    const room = Math.max(0, REPLY_EMAILS_PER_HOUR - ((recent && recent.n) || 0))
    for (const w of watchers.slice(room)) skipped.push(w.email)
    for (const w of watchers.slice(0, room)) {
      out.push({
        kind: 'reply',
        to: w.email,
        email: alertEmail(cfg, {
          to: w.email,
          subject: comment.name + ' replied on "' + title + '"',
          heading: comment.name + ' replied to a conversation you are in on "' + title + '"',
          quote: excerpt(comment.body),
          link,
          linkLabel: 'See the reply',
          footer: 'You get this because you asked for an email when someone replies to your comment.',
          stopUrl: origin + '/api/unwatch?t=' + w.token,
        }),
      })
    }
  }

  let status = 'sent'
  let error = null
  if (out.length) {
    try {
      const res = await fetch('https://api.resend.com/emails/batch', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + cfg.key,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'comment-' + origin + '-' + comment.id,
        },
        body: JSON.stringify(out.map((o) => o.email)),
      })
      if (!res.ok) {
        const b = await res.json().catch(() => ({}))
        status = 'failed'
        error = (res.status + ' ' + (b.name || '') + ' ' + (b.message || '')).trim()
      }
    } catch (e) {
      status = 'failed'
      error = String(e)
    }
  }

  const log = db.prepare(
    'INSERT INTO notifications (kind, comment_id, thread_id, recipient, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  for (const o of out) await log.bind(o.kind, comment.id, c.thread, o.to, status, error, now).run()
  for (const to of skipped) {
    await log.bind('reply', comment.id, c.thread, to, 'skipped', 'Too many reply emails in this conversation this hour.', now).run()
  }
}

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function subscribe(req, env) {
  if (!env.COMMENTS) return json({ error: 'Subscribing is not available.' }, 503)
  const db = env.COMMENTS
  const state = await db.prepare('SELECT open FROM newsletter WHERE id = 1').first().catch(() => null)
  const open = !!state && state.open === 1
  if (req.method === 'GET') return json({ open })
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
  if (!open) return json({ error: 'Subscribing is not available.' }, 404)
  if (!/^application\\/json/i.test(req.headers.get('content-type') || '')) {
    return json({ error: 'Expected JSON.' }, 415)
  }
  const raw = await req.text()
  if (raw.length > 2000) return json({ error: 'Please check your email address.' }, 413)
  let input
  try {
    input = JSON.parse(raw)
  } catch (e) {
    return json({ error: 'Expected JSON.' }, 400)
  }
  if (!input || typeof input !== 'object') return json({ error: 'Expected JSON.' }, 400)
  if (input.website) return json({ ok: true }, 201)

  const email = typeof input.email === 'string' ? input.email.trim() : ''
  if (!email || email.length > MAX_EMAIL || !EMAIL.test(email)) {
    return json({ error: 'Please check your email address.' }, 400)
  }

  const now = Date.now()
  const hash = await ipHash(req)
  const recent = await db
    .prepare('SELECT COUNT(*) AS n FROM subscribers WHERE ip_hash = ? AND created_at > ?')
    .bind(hash, now - RATE_WINDOW_MS)
    .first()
  if (recent && recent.n >= RATE_MAX) {
    return json({ error: 'Too many sign-ups from here just now. Please wait a few minutes.' }, 429)
  }

  await db
    .prepare('INSERT OR IGNORE INTO subscribers (email, token, ip_hash, created_at) VALUES (?, ?, ?, ?)')
    .bind(email, newToken(), hash, now)
    .run()
  return json({ ok: true }, 201)
}

function page(title, body, status) {
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<meta name="robots" content="noindex, nofollow"><title>' + title + '</title>' +
      '<style>body{font-family:ui-sans-serif,system-ui,sans-serif;max-width:32rem;margin:15vh auto;' +
      'padding:0 20px;line-height:1.5;color:#1f2328;background:#fff}' +
      '@media (prefers-color-scheme:dark){body{color:#e6e6e6;background:#16181c}}' +
      'h1{font-size:1.4rem}a{color:#2563eb}button{font:inherit;padding:9px 18px;border-radius:8px;' +
      'border:0;background:#2563eb;color:#fff;cursor:pointer}</style></head><body><main><h1>' +
      title + '</h1>' + body + '<p><a href="/">Go to the blog</a></p></main></body></html>',
    {
      status: status || 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    },
  )
}

async function unsubscribe(req, env, url) {
  const token = url.searchParams.get('t') || ''
  if (!env.COMMENTS || !TOKEN.test(token)) {
    return page('That link does not work', '<p>Try the unsubscribe link in a newer email.</p>', 400)
  }
  const db = env.COMMENTS
  if (req.method === 'POST') {
    await db.prepare('DELETE FROM subscribers WHERE token = ?').bind(token).run()
    return page('You are unsubscribed', '<p>You will not get any more emails from this blog.</p>')
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return page('Method not allowed', '', 405)
  const row = await db.prepare('SELECT id FROM subscribers WHERE token = ?').bind(token).first()
  if (!row) return page('You are unsubscribed', '<p>This address is not on the list any more.</p>')
  return page(
    'Unsubscribe?',
    '<p>You will stop getting an email when there is a new post.</p>' +
      '<form method="post"><button type="submit">Unsubscribe</button></form>',
  )
}

async function unwatch(req, env, url) {
  const token = url.searchParams.get('t') || ''
  if (!env.COMMENTS || !TOKEN.test(token)) {
    return page('That link does not work', '<p>Try the link in a newer email.</p>', 400)
  }
  const db = env.COMMENTS
  if (req.method === 'POST') {
    await db.prepare('DELETE FROM reply_watchers WHERE token = ?').bind(token).run()
    return page('No more reply emails', '<p>You will not get any more emails about replies in this conversation.</p>')
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return page('Method not allowed', '', 405)
  const row = await db.prepare('SELECT id FROM reply_watchers WHERE token = ?').bind(token).first()
  if (!row) return page('No more reply emails', '<p>You are not getting emails about this conversation any more.</p>')
  return page(
    'Stop reply emails?',
    '<p>You will stop getting an email when someone replies in this conversation.</p>' +
      '<form method="post"><button type="submit">Stop these emails</button></form>',
  )
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url)
    if (url.pathname === '/api/comments') return comments(req, env, url, ctx)
    if (url.pathname === '/api/unwatch') return unwatch(req, env, url)
    if (url.pathname === '/api/subscribe') return subscribe(req, env)
    if (url.pathname === '/api/unsubscribe') return unsubscribe(req, env, url)
    if (!url.pathname.startsWith('/media/')) return env.ASSETS.fetch(req)

    const key = decodeURIComponent(url.pathname.slice('/media/'.length))
    const obj = await env.MEDIA.get(key)
    if (!obj) return new Response('Not found', { status: 404 })

    const headers = new Headers()
    obj.writeHttpMetadata(headers)
    headers.set('etag', obj.httpEtag)
    // Media keys are never reused, so this can be immutable. Cloudflare's CDN
    // caches on it, which is why repeat views never reach the Worker.
    headers.set('cache-control', 'public, max-age=31536000, immutable')
    // Pages carry a robots meta tag; photos and videos can only say it here.
    headers.set('x-robots-tag', 'noindex')
    return new Response(obj.body, { headers })
  },
}
`

const SITE_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}

function siteContentType(sitePath: string): string {
  return SITE_TYPES[path.extname(sitePath).toLowerCase()] ?? contentTypeFor(sitePath)
}

interface ManifestEntry {
  hash: string
  size: number
}

/** Cloudflare keys assets by a 32-char hash of contents. */
function assetHash(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 32)
}

async function walk(dir: string, base = dir): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full, base)))
    else if (entry.isFile()) out.push(path.relative(base, full))
  }
  return out
}

export interface DeployResult {
  uploaded: number
  skipped: number
  totalBytes: number
}

export async function deploySite(
  cf: CloudflareClient,
  opts: {
    accountId: string
    scriptName: string
    bucket: string
    publicDir: string
    onProgress?: (done: number, total: number) => void
  },
): Promise<DeployResult> {
  const files = await walk(opts.publicDir)
  if (!files.length) throw new Error('nothing to deploy: the build produced no files')

  // ---- 1. manifest
  const contents = new Map<string, Buffer>()
  const manifest: Record<string, ManifestEntry> = {}
  let totalBytes = 0

  for (const rel of files) {
    const buf = await readFile(path.join(opts.publicDir, rel))
    const hash = assetHash(buf)
    // Keys are site paths with a leading slash.
    manifest['/' + rel.split(path.sep).join('/')] = { hash, size: buf.length }
    contents.set(hash, buf)
    totalBytes += buf.length
  }

  const session = await cf.request<{
    jwt?: string
    buckets?: string[][]
  }>(`/accounts/${opts.accountId}/workers/scripts/${opts.scriptName}/assets-upload-session`, {
    method: 'POST',
    body: JSON.stringify({ manifest }),
  })

  let completionToken = session?.jwt
  let uploaded = 0
  const buckets = session?.buckets ?? []

  // ---- 2. upload only the hashes Cloudflare is missing
  if (session?.jwt && buckets.some((b) => b.length)) {
    const total = buckets.reduce((n, b) => n + b.length, 0)
    for (const bucket of buckets) {
      if (!bucket.length) continue
      const form = new FormData()
      for (const hash of bucket) {
        const buf = contents.get(hash)
        if (!buf) continue
        const sitePath = Object.keys(manifest).find((k) => manifest[k].hash === hash)!
        // The endpoint only accepts base64 file bodies (and ?base64=true).
        form.append(
          hash,
          new File([buf.toString('base64')], hash, { type: siteContentType(sitePath) }),
        )
      }

      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/workers/assets/upload?base64=true`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.jwt}` },
          body: form,
        },
      )
      const json = (await res.json()) as any
      if (!res.ok || !json?.success) {
        throw new Error(
          `asset upload failed: ${json?.errors?.[0]?.message ?? res.statusText}`,
        )
      }
      uploaded += bucket.length
      opts.onProgress?.(uploaded, total)
      if (json.result?.jwt) completionToken = json.result.jwt
    }
  }

  // ---- 3. deploy the script
  // Every deploy makes sure the comments database exists, so a blog gains
  // comments and subscriptions at its next publish with no setup step. A token without D1 (a
  // blog from before 0.2 that has not moved yet) still publishes; the page
  // just shows no comment section until it can.
  const commentsDb = await ensureCommentsDatabase(cf, opts.accountId, opts.scriptName).catch(() => null)

  const metadata = {
    main_module: 'index.js',
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: ['nodejs_compat'],
    assets: completionToken
      ? { jwt: completionToken, config: { html_handling: 'auto-trailing-slash' } }
      : { config: { html_handling: 'auto-trailing-slash' } },
    bindings: [
      { type: 'assets', name: 'ASSETS' },
      { type: 'r2_bucket', name: 'MEDIA', bucket_name: opts.bucket },
      ...(commentsDb ? [{ type: 'd1', name: 'COMMENTS', id: commentsDb }] : []),
    ],
    observability: { enabled: true },
    // The MAIL secret (comment emails) is set by the app, not here: keep it.
    keep_bindings: ['secret_text'],
  }

  const form = new FormData()
  form.append('metadata', JSON.stringify(metadata))
  form.append(
    'index.js',
    new File([WORKER_SOURCE], 'index.js', { type: 'application/javascript+module' }),
  )

  await cf.request(`/accounts/${opts.accountId}/workers/scripts/${opts.scriptName}`, {
    method: 'PUT',
    body: form,
    raw: form,
  })

  // workers.dev serving must be enabled explicitly; without it the deploy
  // succeeds and the URL still 404s, which is a confusing place to stop.
  await cf
    .request(
      `/accounts/${opts.accountId}/workers/scripts/${opts.scriptName}/subdomain`,
      { method: 'POST', body: JSON.stringify({ enabled: true }) },
    )
    .catch(() => {
      /* already enabled */
    })

  return { uploaded, skipped: files.length - uploaded, totalBytes }
}

/**
 * Poll a URL until it answers 200.
 *
 * Used after both deploy and custom-domain attachment. For a custom domain this
 * is not optional: Cloudflare provisions the certificate automatically but it
 * takes a minute or two, and in that window the site answers with an SSL
 * warning. Someone non-technical who visits then concludes they have broken
 * their blog and paid for the privilege.
 */
export async function waitForLive(
  url: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const timeout = opts.timeoutMs ?? 180_000
  const interval = opts.intervalMs ?? 3_000
  const deadline = Date.now() + timeout

  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'follow' })
      if (res.ok) return true
    } catch {
      /* DNS or TLS not ready yet */
    }
    await new Promise((r) => setTimeout(r, interval))
  }
  return false
}
