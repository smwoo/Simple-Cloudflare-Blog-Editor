/**
 * The deployed Worker's comment and newsletter APIs, run for real: the source string is
 * imported as a module and given a D1 binding over an in-memory SQLite.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { WORKER_SOURCE } from '../deploy.js'
import { COMMENTS_SCHEMA_SQL } from '../comments.js'
import { NEWSLETTER_SCHEMA_SQL } from '../newsletter.js'

// Loaded through require: Vite does not yet know node:sqlite is a builtin.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

/** Just the slice of Cloudflare's D1 binding the Worker uses. */
function d1Binding(db: InstanceType<typeof DatabaseSync>) {
  return {
    prepare(sql: string) {
      let params: any[] = []
      const stmt = {
        bind(...p: any[]) {
          params = p
          return stmt
        },
        async all() {
          return { results: db.prepare(sql).all(...params) }
        },
        async first() {
          return db.prepare(sql).get(...params) ?? null
        },
        async run() {
          return { meta: { changes: Number(db.prepare(sql).run(...params).changes) } }
        },
      }
      return stmt
    },
  }
}

const PUBLISHED = new Set(['/posts/nov-2026/', '/posts/other/'])
const BASE = 'https://alice-blog.alice.workers.dev/api/comments'

let worker: { fetch(req: Request, env: any, ctx?: any): Promise<Response> }
let env: any
let sqlite: InstanceType<typeof DatabaseSync>

beforeAll(async () => {
  worker = (await import('data:text/javascript,' + encodeURIComponent(WORKER_SOURCE))).default
})

beforeEach(() => {
  const db = new DatabaseSync(':memory:')
  db.exec(COMMENTS_SCHEMA_SQL + NEWSLETTER_SCHEMA_SQL)
  sqlite = db
  env = {
    COMMENTS: d1Binding(db),
    ASSETS: {
      fetch: async (req: Request) =>
        new Response('page', { status: PUBLISHED.has(new URL(req.url).pathname) ? 200 : 404 }),
    },
  }
})

const post = (body: object, ip = '1.2.3.4') =>
  worker.fetch(
    new Request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify(body),
    }),
    env,
  )

const added = async (body: object) => ((await (await post(body)).json()) as any).comment

const list = async (slug = 'nov-2026') =>
  ((await (await worker.fetch(new Request(`${BASE}?post=${slug}`), env)).json()) as any).comments

describe('comments API', () => {
  it('adds a comment and lists it with its name, text and time', async () => {
    const res = await post({ post: 'nov-2026', name: '  Bob  ', body: ' Lovely photos!\r\nMore please ' })
    expect(res.status).toBe(201)
    const { comment } = (await res.json()) as any
    expect(comment).toMatchObject({ parent: null, name: 'Bob', body: 'Lovely photos!\nMore please' })
    expect(typeof comment.at).toBe('number')
    expect(await list()).toEqual([comment])
    expect(await list('other')).toEqual([])
  })

  it('keeps one level of replies: a reply to a reply joins the top comment', async () => {
    const top = await added({ post: 'nov-2026', name: 'Bob', body: 'Hi' })
    const r1 = await added({ post: 'nov-2026', name: 'Cy', body: 'Hey', parent: top.id })
    const r2 = await added({ post: 'nov-2026', name: 'Di', body: 'Yo', parent: r1.id })
    expect(r1.parent).toBe(top.id)
    expect(r2.parent).toBe(top.id)
    expect((await list()).map((c: any) => [c.name, c.parent])).toEqual([
      ['Bob', null],
      ['Cy', top.id],
      ['Di', top.id],
    ])
  })

  it('refuses a reply to a comment on another post, or one that does not exist', async () => {
    const top = await added({ post: 'other', name: 'Bob', body: 'Hi' })
    expect((await post({ post: 'nov-2026', name: 'Cy', body: 'x', parent: top.id })).status).toBe(404)
    expect((await post({ post: 'nov-2026', name: 'Cy', body: 'x', parent: 999 })).status).toBe(404)
  })

  it('needs a name and a comment, within limits', async () => {
    expect((await post({ post: 'nov-2026', name: ' ', body: 'x' })).status).toBe(400)
    expect((await post({ post: 'nov-2026', name: 'Bob', body: '  ' })).status).toBe(400)
    expect((await post({ post: 'nov-2026', name: 'B'.repeat(61), body: 'x' })).status).toBe(400)
    expect((await post({ post: 'nov-2026', name: 'Bob', body: 'x'.repeat(2001) })).status).toBe(400)
    expect(await list()).toEqual([])
  })

  it('only takes comments on published posts', async () => {
    expect((await post({ post: 'a-draft', name: 'Bob', body: 'x' })).status).toBe(404)
    expect((await post({ post: '../etc', name: 'Bob', body: 'x' })).status).toBe(400)
  })

  it('demands JSON, so a form on another site cannot post', async () => {
    const res = await worker.fetch(
      new Request(BASE, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'post=nov-2026&name=Bob&body=x',
      }),
      env,
    )
    expect(res.status).toBe(415)
  })

  it('quietly drops what a bot puts in the hidden field', async () => {
    expect((await post({ post: 'nov-2026', name: 'Bot', body: 'buy', website: 'spam.example' })).status).toBe(201)
    expect(await list()).toEqual([])
  })

  it('limits how fast one address can comment', async () => {
    for (let i = 0; i < 5; i++) expect((await post({ post: 'nov-2026', name: 'Bob', body: `${i}` })).status).toBe(201)
    expect((await post({ post: 'nov-2026', name: 'Bob', body: 'again' })).status).toBe(429)
    expect((await post({ post: 'nov-2026', name: 'Cy', body: 'me too' }, '5.6.7.8')).status).toBe(201)
  })

  it('answers 503 when the blog has no comments database', async () => {
    delete env.COMMENTS
    expect((await worker.fetch(new Request(`${BASE}?post=nov-2026`), env)).status).toBe(503)
  })

  it('leaves pages to the static assets', async () => {
    expect((await worker.fetch(new Request('https://x.dev/posts/nov-2026/'), env)).status).toBe(200)
  })
})

const SITE = 'https://alice-blog.alice.workers.dev'

const subscribe = (body: object | string, ip = '1.2.3.4', type = 'application/json') =>
  worker.fetch(
    new Request(`${SITE}/api/subscribe`, {
      method: 'POST',
      headers: { 'content-type': type, 'cf-connecting-ip': ip },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env,
  )

const emails = () => (sqlite.prepare('SELECT email FROM subscribers ORDER BY id').all() as any[]).map((r) => r.email)
const tokenOf = (email: string) => (sqlite.prepare('SELECT token FROM subscribers WHERE email = ?').get(email) as any).token
const open = () => sqlite.exec('INSERT INTO newsletter (id, open) VALUES (1, 1)')

describe('subscribe API', () => {
  it('says whether the box is on, and takes nobody while it is off', async () => {
    const state = async () => ((await (await worker.fetch(new Request(`${SITE}/api/subscribe`), env)).json()) as any).open
    expect(await state()).toBe(false)
    expect((await subscribe({ email: 'bob@example.com' })).status).toBe(404)
    open()
    expect(await state()).toBe(true)
    expect(emails()).toEqual([])
  })

  it('adds an address once and answers the same the second time', async () => {
    open()
    expect((await subscribe({ email: '  bob@example.com ' })).status).toBe(201)
    const again = await subscribe({ email: 'BOB@example.com' }, '5.6.7.8')
    expect(again.status).toBe(201)
    expect(await again.json()).toEqual({ ok: true })
    expect(emails()).toEqual(['bob@example.com'])
    expect(tokenOf('bob@example.com')).toMatch(/^[0-9a-f]{32}$/)
  })

  it('refuses what is not an email address, a form post, and a bot', async () => {
    open()
    expect((await subscribe({ email: 'bob' })).status).toBe(400)
    expect((await subscribe({ email: 'a@b.c'.padStart(260, 'x') })).status).toBe(400)
    expect((await subscribe('email=bob@example.com', '1.2.3.4', 'application/x-www-form-urlencoded')).status).toBe(415)
    expect((await subscribe({ email: 'bot@example.com', website: 'spam.example' })).status).toBe(201)
    expect(emails()).toEqual([])
  })

  it('limits how many addresses one place can sign up', async () => {
    open()
    for (let i = 0; i < 5; i++) expect((await subscribe({ email: `p${i}@example.com` })).status).toBe(201)
    expect((await subscribe({ email: 'p5@example.com' })).status).toBe(429)
    expect((await subscribe({ email: 'p5@example.com' }, '9.9.9.9')).status).toBe(201)
  })
})

describe('unsubscribe link', () => {
  const link = (t: string, init?: RequestInit) =>
    worker.fetch(new Request(`${SITE}/api/unsubscribe?t=${t}`, init), env)

  beforeEach(async () => {
    open()
    await subscribe({ email: 'bob@example.com' })
  })

  it('only asks when opened, since mail scanners open links', async () => {
    const res = await link(tokenOf('bob@example.com'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/text\/html/)
    expect(await res.text()).toContain('<form method="post">')
    expect(emails()).toEqual(['bob@example.com'])
  })

  it('removes the address on the button, or on a mail app\'s one-click POST', async () => {
    const token = tokenOf('bob@example.com')
    const res = await link(token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('You are unsubscribed')
    expect(emails()).toEqual([])
    // Opening the link again does no harm.
    expect(await (await link(token)).text()).toContain('not on the list')
  })

  it('turns away a malformed token', async () => {
    expect((await link('<script>')).status).toBe(400)
    expect((await link('0'.repeat(32), { method: 'POST' })).status).toBe(200)
    expect(emails()).toEqual(['bob@example.com'])
  })
})

describe('comment emails', () => {
  const MAIL = { key: 're_test', from: '"Alice\'s blog" <news@alice.com>', blogTitle: "Alice's blog", owner: 'alice@alice.com', ownerAlerts: true }
  let sent: any[][]
  let resend: (batch: any[]) => Response
  let jobs: Promise<unknown>[]
  const realFetch = globalThis.fetch

  beforeEach(() => {
    sent = []
    jobs = []
    resend = () => new Response(JSON.stringify({ data: [] }), { status: 200 })
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      expect(url).toBe('https://api.resend.com/emails/batch')
      expect((init.headers as any).Authorization).toBe('Bearer re_test')
      const batch = JSON.parse(init.body as string)
      sent.push(batch)
      return resend(batch)
    }) as any
    env.MAIL = JSON.stringify(MAIL)
    env.ASSETS.fetch = async (req: Request) =>
      PUBLISHED.has(new URL(req.url).pathname)
        ? new Response('<html><head><title>November &amp; more · Alice&#39;s blog</title></head></html>')
        : new Response('', { status: 404 })
  })
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  /** Posts a comment, then waits for the emails it set off. */
  const comment = async (body: object, ip = '1.2.3.4') => {
    const res = await worker.fetch(
      new Request(BASE, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify({ post: 'nov-2026', name: 'Bob', body: 'Hello', ...body }),
      }),
      env,
      { waitUntil: (p: Promise<unknown>) => jobs.push(p) },
    )
    await Promise.all(jobs)
    jobs = []
    return res
  }
  const added = async (body: object, ip?: string) => ((await (await comment(body, ip)).json()) as any).comment
  const to = () => sent.flat().map((e) => e.to[0])
  const log = () =>
    sqlite.prepare('SELECT kind, recipient, status FROM notifications ORDER BY id').all().map((r: any) => ({ ...r }))
  const watchers = () =>
    sqlite.prepare('SELECT thread_id AS thread, email FROM reply_watchers ORDER BY id').all().map((r: any) => ({ ...r }))

  it('offers reply emails only when the app has set up sending', async () => {
    const offered = async () => ((await (await worker.fetch(new Request(`${BASE}?post=nov-2026`), env)).json()) as any).replyEmails
    expect(await offered()).toBe(true)
    env.MAIL = JSON.stringify({})
    expect(await offered()).toBe(false)
    delete env.MAIL
    expect(await offered()).toBe(false)
    // Asked for anyway: the comment goes in, the address does not.
    expect((await comment({ notify: true, email: 'bob@example.com' })).status).toBe(201)
    expect(watchers()).toEqual([])
    expect(sent).toEqual([])
  })

  it('emails the owner about each new comment, with the post title and a link to it', async () => {
    const c = await added({ body: 'Lovely <b>photos</b>' })
    expect(to()).toEqual(['alice@alice.com'])
    const [email] = sent[0]
    expect(email.from).toBe(MAIL.from)
    expect(email.subject).toBe('New comment on "November & more"')
    expect(email.text).toContain('Lovely <b>photos</b>')
    expect(email.html).toContain('Lovely &lt;b&gt;photos&lt;/b&gt;')
    expect(email.html).toContain(`/posts/nov-2026/#comment-${c.id}`)
    expect(email.headers).toBeUndefined()
    expect(log()).toEqual([{ kind: 'owner', recipient: 'alice@alice.com', status: 'sent' }])
  })

  it('sends the owner nothing when that is turned off', async () => {
    env.MAIL = JSON.stringify({ ...MAIL, ownerAlerts: false })
    await added({})
    expect(sent).toEqual([])
  })

  it('keeps a commenter\'s address out of the comment list', async () => {
    const c = await added({ notify: true, email: ' bob@example.com ' })
    expect(watchers()).toEqual([{ thread: c.id, email: 'bob@example.com' }])
    const res = await worker.fetch(new Request(`${BASE}?post=nov-2026`), env)
    expect(await res.text()).not.toContain('bob@example.com')
  })

  it('wants a real address when reply emails are asked for', async () => {
    expect((await comment({ notify: true, email: 'bob' })).status).toBe(400)
    expect((await comment({ notify: true })).status).toBe(400)
    expect(watchers()).toEqual([])
  })

  it('knows the author by the address the page sends, without keeping it', async () => {
    const top = await added({ notify: true, email: 'bob@example.com' })
    sent = []
    await added({ parent: top.id, email: 'bob@example.com' }, '5.6.7.8')
    expect(to()).toEqual(['alice@alice.com'])
    await added({ parent: top.id, name: 'Eve', email: 'eve@example.com' }, '9.9.9.9')
    expect(watchers()).toEqual([{ thread: top.id, email: 'bob@example.com' }])
  })

  it('emails everyone in the thread who asked, except the reply\'s author', async () => {
    const top = await added({ notify: true, email: 'bob@example.com' })
    await added({ parent: top.id, name: 'Carol', notify: true, email: 'carol@example.com' })
    sent = []
    sqlite.exec('DELETE FROM notifications')

    // Dave replies to Carol's reply: it joins Bob's thread.
    const carolReply = (sqlite.prepare('SELECT id FROM comments WHERE name = ?').get('Carol') as any).id
    const r = await added({ parent: carolReply, name: 'Dave', body: 'Me too' })
    expect(to().sort()).toEqual(['alice@alice.com', 'bob@example.com', 'carol@example.com'])
    const bobs = sent.flat().find((e) => e.to[0] === 'bob@example.com')
    expect(bobs.subject).toBe('Dave replied on "November & more"')
    expect(bobs.html).toContain(`#comment-${r.id}`)
    const token = (sqlite.prepare('SELECT token FROM reply_watchers WHERE email = ?').get('bob@example.com') as any).token
    expect(bobs.headers['List-Unsubscribe']).toBe(`<https://alice-blog.alice.workers.dev/api/unwatch?t=${token}>`)
    expect(bobs.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')

    // Bob answers: Carol hears, Bob does not.
    sent = []
    await added({ parent: top.id, notify: true, email: 'BOB@example.com' }, '5.6.7.8')
    expect(to().sort()).toEqual(['alice@alice.com', 'carol@example.com'])
    expect(watchers().filter((w) => w.email.toLowerCase() === 'bob@example.com')).toHaveLength(1)
  })

  it('does not email the owner twice when they reply on the site', async () => {
    const top = await added({ notify: true, email: 'bob@example.com' })
    await added({ parent: top.id, name: 'Alice', notify: true, email: 'alice@alice.com' })
    sent = []
    await added({ parent: top.id, name: 'Bob', email: 'bob@example.com' }, '5.6.7.8')
    // Alice is watching and has owner alerts on: one email, the owner's.
    expect(to().sort()).toEqual(['alice@alice.com'])
    sent = []
    // The owner's own reply sends the owner nothing.
    await added({ parent: top.id, name: 'Alice', email: 'alice@alice.com', notify: true }, '9.9.9.9')
    expect(to()).toEqual(['bob@example.com'])
  })

  it('caps reply emails per thread per hour', async () => {
    const top = await added({ notify: true, email: 'bob@example.com' })
    for (let i = 0; i < 25; i++) {
      sqlite
        .prepare('INSERT INTO reply_watchers (thread_id, email, token, created_at) VALUES (?, ?, ?, ?)')
        .run(top.id, `w${i}@example.com`, i.toString(16).padStart(32, '0'), Date.now())
    }
    sqlite.exec('DELETE FROM notifications')
    await added({ parent: top.id, name: 'Carol' }, '5.6.7.8')
    const rows = log().filter((r) => r.kind === 'reply')
    expect(rows.filter((r) => r.status === 'sent')).toHaveLength(20)
    expect(rows.filter((r) => r.status === 'skipped')).toHaveLength(6)
  })

  it('keeps the comment when Resend fails, and writes the failure down', async () => {
    resend = () => new Response(JSON.stringify({ name: 'daily_quota_exceeded', message: 'quota' }), { status: 429 })
    const res = await comment({})
    expect(res.status).toBe(201)
    expect(await list()).toHaveLength(1)
    expect(log()).toEqual([{ kind: 'owner', recipient: 'alice@alice.com', status: 'failed' }])
    globalThis.fetch = (async () => {
      throw new Error('offline')
    }) as any
    expect((await comment({}, '5.6.7.8')).status).toBe(201)
    expect(log()[1].status).toBe('failed')
  })

  it('stops reply emails from the link: asks on GET, removes on POST', async () => {
    await added({ notify: true, email: 'bob@example.com' })
    const token = (sqlite.prepare('SELECT token FROM reply_watchers').get() as any).token
    const link = (t: string, init?: RequestInit) => worker.fetch(new Request(`${SITE}/api/unwatch?t=${t}`, init), env)
    expect(await (await link(token)).text()).toContain('<form method="post">')
    expect(watchers()).toHaveLength(1)
    expect(await (await link(token, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).text()).toContain(
      'No more reply emails',
    )
    expect(watchers()).toEqual([])
    expect((await link('nope')).status).toBe(400)
  })
})
