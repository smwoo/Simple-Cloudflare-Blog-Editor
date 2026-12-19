/**
 * Comments: what visitors write to the blog, with newsletter subscriptions
 * (see newsletter.ts).
 *
 * They live in their own database, not the shared one. The Worker has to bind
 * this one to accept comments, and the shared one holds the storage keys, so
 * keeping them apart means the public site can reach visitors' data and nothing else.
 *
 * Threads are one level deep: a comment, then its replies in order. A reply to
 * a reply joins the same thread, so `parent_id` always names a top comment.
 *
 * A commenter can leave an email address to hear about replies. It goes in
 * `reply_watchers`, keyed by thread, and never into `comments`, so nothing that
 * lists comments can show it. `notifications` logs every comment email the
 * Worker tried to send (see deploy.ts), for Settings to show.
 */
import type { CloudflareClient } from './api.js'
import { RestD1, ensureDatabase, listDatabases, type D1 } from './d1.js'
import { NEWSLETTER_SCHEMA_SQL } from './newsletter.js'

export const COMMENTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post TEXT NOT NULL,
  parent_id INTEGER,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  ip_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_post ON comments(post, id);
CREATE INDEX IF NOT EXISTS comments_ip ON comments(ip_hash, created_at);
CREATE TABLE IF NOT EXISTS reply_watchers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  UNIQUE (thread_id, email)
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  comment_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_thread ON notifications(thread_id, created_at);
`

/** `alice-blog` → `alice-blog-comments`. */
export const commentsDatabaseName = (blogName: string) => `${blogName}-comments`

/** Create the database if needed and bring its schema up to date. Returns its id. */
export async function ensureCommentsDatabase(
  cf: CloudflareClient,
  accountId: string,
  blogName: string,
): Promise<string> {
  const database = await ensureDatabase(cf, accountId, commentsDatabaseName(blogName))
  await new RestD1(cf, accountId, database.uuid).exec(COMMENTS_SCHEMA_SQL + NEWSLETTER_SCHEMA_SQL)
  return database.uuid
}

/** The database if a deploy has made it yet, without creating it. */
export async function findCommentsDatabase(
  cf: CloudflareClient,
  accountId: string,
  blogName: string,
): Promise<string | null> {
  const name = commentsDatabaseName(blogName)
  return (await listDatabases(cf, accountId)).find((d) => d.name === name)?.uuid ?? null
}

export interface Comment {
  id: number
  /** The top comment this replies to; null for a top comment. */
  parent: number | null
  name: string
  body: string
  /** Milliseconds since the epoch. */
  at: number
}

export async function listComments(d1: D1, post: string): Promise<Comment[]> {
  const { rows } = await d1.query<Comment>(
    `SELECT id, parent_id AS parent, name, body, created_at AS at
       FROM comments WHERE post = ? ORDER BY id`,
    [post],
  )
  return rows
}

/** Deletes a comment and, for a top comment, its replies. Returns how many went. */
export async function deleteComment(d1: D1, id: number): Promise<number> {
  // Watchers of a deleted thread go with it. For a reply this matches nothing,
  // since watchers are keyed by the top comment.
  await d1.query(`DELETE FROM reply_watchers WHERE thread_id = ?`, [id])
  const { changes } = await d1.query(`DELETE FROM comments WHERE id = ? OR parent_id = ?`, [id, id])
  return changes
}

export async function deletePostComments(d1: D1, post: string): Promise<void> {
  await d1.query(
    `DELETE FROM reply_watchers WHERE thread_id IN (SELECT id FROM comments WHERE post = ?)`,
    [post],
  )
  await d1.query(`DELETE FROM comments WHERE post = ?`, [post])
}

export interface Notification {
  id: number
  /** `owner`: a new comment, to the owner. `reply`: a reply, to someone watching the thread. */
  kind: 'owner' | 'reply'
  commentId: number
  recipient: string
  /** `skipped` means a limit stopped it: too many for one thread in an hour. */
  status: 'sent' | 'failed' | 'skipped'
  error: string | null
  at: number
}

/** The comment emails the Worker tried to send, newest first. */
export async function listNotifications(d1: D1, limit = 20): Promise<Notification[]> {
  const { rows } = await d1.query<Notification>(
    `SELECT id, kind, comment_id AS commentId, recipient, status, error, created_at AS at
       FROM notifications ORDER BY id DESC LIMIT ?`,
    [limit],
  )
  return rows
}
