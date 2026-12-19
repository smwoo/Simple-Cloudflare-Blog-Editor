import { describe, it, expect, beforeEach } from 'vitest'
import { FakeD1 } from '../../sync/__tests__/fakeD1.js'
import { COMMENTS_SCHEMA_SQL, listComments, deleteComment, deletePostComments, listNotifications } from '../comments.js'

let d1: FakeD1
const add = (post: string, parent: number | null, name: string) =>
  d1.query(`INSERT INTO comments (post, parent_id, name, body, created_at) VALUES (?, ?, ?, 'x', 1)`, [
    post,
    parent,
    name,
  ])

beforeEach(async () => {
  d1 = new FakeD1()
  await d1.exec(COMMENTS_SCHEMA_SQL)
  await add('a', null, 'Bob') // 1
  await add('a', 1, 'Cy') // 2
  await add('a', null, 'Di') // 3
  await add('b', null, 'Ed') // 4
})

describe('comments, from the app', () => {
  it('lists one post’s comments in order', async () => {
    expect((await listComments(d1, 'a')).map((c) => [c.id, c.parent, c.name])).toEqual([
      [1, null, 'Bob'],
      [2, 1, 'Cy'],
      [3, null, 'Di'],
    ])
  })

  it('deleting a top comment takes its replies; a reply goes alone', async () => {
    expect(await deleteComment(d1, 1)).toBe(2)
    expect((await listComments(d1, 'a')).map((c) => c.name)).toEqual(['Di'])
    await add('a', 3, 'Fay')
    expect(await deleteComment(d1, 5)).toBe(1)
    expect((await listComments(d1, 'a')).map((c) => c.name)).toEqual(['Di'])
  })

  it('removing a post clears only its comments', async () => {
    await deletePostComments(d1, 'a')
    expect(await listComments(d1, 'a')).toEqual([])
    expect(await listComments(d1, 'b')).toHaveLength(1)
  })

  it('forgets who watched a thread when the thread goes', async () => {
    const watch = (thread: number, email: string) =>
      d1.query(`INSERT INTO reply_watchers (thread_id, email, token, created_at) VALUES (?, ?, ?, 1)`, [
        thread,
        email,
        email.padEnd(32, '0'),
      ])
    const left = async () =>
      (await d1.query<{ email: string }>(`SELECT email FROM reply_watchers ORDER BY id`)).rows.map((r) => r.email)
    await watch(1, 'bob')
    await watch(3, 'di')
    await watch(4, 'ed')
    await deleteComment(d1, 2) // a reply: the thread stays
    expect(await left()).toEqual(['bob', 'di', 'ed'])
    await deleteComment(d1, 1)
    expect(await left()).toEqual(['di', 'ed'])
    await deletePostComments(d1, 'a')
    expect(await left()).toEqual(['ed'])
  })

  it('lists the comment emails the Worker sent, newest first', async () => {
    await d1.query(
      `INSERT INTO notifications (kind, comment_id, thread_id, recipient, status, error, created_at)
       VALUES ('owner', 1, 1, 'me@al.com', 'sent', NULL, 5), ('reply', 2, 1, 'bob', 'failed', '429', 6)`,
    )
    expect((await listNotifications(d1)).map((n) => [n.kind, n.commentId, n.status, n.error])).toEqual([
      ['reply', 2, 'failed', '429'],
      ['owner', 1, 'sent', null],
    ])
  })
})
