/**
 * What the Worker needs to send comment emails itself: the Resend key, the
 * From line, the blog's title and the owner's choices, as one secret, `MAIL`.
 *
 * The newsletter is sent by the app, but a comment can come while the app is
 * closed, so these emails have to go from the Worker. The settings stay in the
 * shared database; this is a copy the app writes whenever they change and
 * after each publish. Deploys keep it (see deploy.ts, `keep_bindings`).
 */
import type { CloudflareClient } from '../cloudflare/api.js'
import { fromHeader } from './mail.js'
import type { CommentAlerts, SenderSettings } from './settings.js'

export interface WorkerMail {
  key: string
  from: string
  blogTitle: string
  owner: string | null
  ownerAlerts: boolean
}

/** Null turns comment emails off: nothing to send with. */
export function workerMail(
  sender: SenderSettings | null,
  alerts: CommentAlerts | null,
  blogTitle: string,
): WorkerMail | null {
  if (!sender?.resendKey) return null
  return {
    key: sender.resendKey,
    from: fromHeader(sender),
    blogTitle,
    owner: alerts?.ownerEmail || null,
    ownerAlerts: !!alerts?.enabled && !!alerts.ownerEmail,
  }
}

export async function pushWorkerMail(
  cf: CloudflareClient,
  accountId: string,
  scriptName: string,
  mail: WorkerMail | null,
): Promise<void> {
  await cf.request(`/accounts/${accountId}/workers/scripts/${scriptName}/secrets`, {
    method: 'PUT',
    body: JSON.stringify({ name: 'MAIL', type: 'secret_text', text: JSON.stringify(mail ?? {}) }),
  })
}
