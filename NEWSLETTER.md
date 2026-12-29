# Newsletter

Visitors leave their email address in a box at the end of each post. When the
owner publishes with **Publish + email** instead of **Publish**, every subscriber
gets one email with a link to the post. Settings → Newsletter also
sends an email the owner writes to everyone, lists and edits the subscribers,
and shows what was sent. Every email has its own unsubscribe link and a
one-click unsubscribe header, which mail apps show as a button.

The same Resend account also sends **comment emails**. Someone leaving a
comment can tick **Email me when someone replies** and give an address; they
then get an email for each reply in that conversation, except their own. The
owner can turn on **Email me when someone comments** in Settings → Newsletter
to get one email per new comment. The owner replies on the website, with the
normal comment form.

## How the email is sent

Sending email to people who did not sign up for an account at the sender is
the one thing a Cloudflare-only blog cannot do for free. Options considered
(October 2026):

| | Cloudflare Email Sending | Resend | Email Routing `send_email` | MailChannels |
| --- | --- | --- | --- | --- |
| Sends to anyone | Yes | Yes | **No** — verified addresses only | — |
| Cost | Workers Paid, $5/mo, 3,000 included, then $0.35 per 1,000 | Free: 100/day, 3,000/month. Pro $20/mo for 50,000 | Free | Free Workers integration ended in 2024 |
| Extra account | No | Yes, plus an API key | No | Yes |
| Per request | 1 email (50 recipients max) | 100 emails (`/emails/batch`) | — | — |
| Status | Beta; new accounts start on a low daily quota | Generally available | GA | — |
| Domain setup | Onboard the domain under Email Service → Email Sending (dashboard only) | Add the domain under Domains, then add its DNS records | — | — |

**The app sends with Resend only.** Cloudflare Email Sending would keep the
blog on one service, but it needs the Workers Paid plan, and the blog is meant
to cost nothing. Resend's free plan covers a family blog with up to 100
subscribers per post (the free limit is 100 emails a day). More subscribers
than that still works: a send stops at the day's limit, and **Send the rest**
carries on the next day. The cost is a second account.

Resend cannot send from `*.workers.dev`, so the newsletter needs a custom
domain attached first.

To set up Resend:

1. Make a free account at [resend.com](https://resend.com).
2. Under **Domains**, add the blog's domain, then add the DNS records Resend
   shows to that domain in the Cloudflare dashboard (**DNS → Records**).
3. Under **API Keys**, create a key with **Sending access**.
4. In the app, open **Settings → Newsletter**. Enter the sending address (for
   example `newsletter@alice.com`) and paste the key. Send yourself a test.

## Design

- **Subscribers live in the visitors' database** (`<name>-comments`, bound to
  the Worker as `COMMENTS`), beside comments, because the Worker writes them.
  Its schema is ensured at every deploy, and by the app on first use.
- **Sending settings live in the shared database** (`newsletter_sender`), so
  every computer sends the same way. The Resend key sits beside the R2 secret,
  where the Worker cannot read it, and is never passed to the renderer.
- **The app sends the newsletter, not the Worker.** Sending runs only when the
  owner presses something, and the app already holds the credentials.
- **The Worker sends comment emails.** A comment can come while the app is
  closed, so these cannot wait for it. The app copies the Resend key, the From
  line, the blog's title and the owner's choices into one Worker secret,
  `MAIL`, when sending settings are saved and after each publish. Deploys keep
  it (`keep_bindings: ["secret_text"]`). The Worker can therefore send from the
  owner's Resend account; it still cannot read the shared database or R2 keys.
  Without `MAIL`, the comment form offers no reply emails and nothing is sent.
- **Comment emails never hold up a comment.** They are sent after the answer
  (`waitUntil`), in one Resend batch per comment, and every attempt is a row in
  `notifications` (sent, failed, or skipped), shown in Settings. A failure is
  not retried.
- **Reply watchers** are `reply_watchers` rows keyed by thread (the top
  comment), so watching any comment means watching its whole conversation. The
  address is never in `comments` and never returned by `GET /api/comments`.
  The page also sends a commenter's saved address with later comments, only so
  the Worker does not email them about their own reply; it is not stored.
  Deleting a thread or a post deletes its watchers.
- **Stopping reply emails** is `/api/unwatch?t=<token>`, the same as
  unsubscribing: GET only asks, POST removes, and the email carries the
  one-click headers. Owner emails have no such link; the owner turns them off
  in the app.
- **Limits.** Comment emails share Resend's 100 a day with the newsletter. One
  conversation sends at most 20 reply emails an hour; the rest are logged as
  skipped. The owner gets no email for their own comment (matched by address),
  and at most one when they are also watching the thread.
- **Mailings and deliveries.** Every email is a `mailings` row, and every
  subscriber it reached is a `deliveries` row, written after each batch. A send
  that stops at a daily limit resumes with **Send the rest** and reaches only
  the people it missed. A new-post email is unique per post, so two computers
  (or two presses) cannot both send it.
- **The database clock.** Mailings are timed by the database clock, and
  subscriptions by the Worker's. A mailing goes to those subscribed when it was
  written, whatever the laptop's clock says.
- **One email per subscriber**, never a shared `to` list: each carries its own
  unsubscribe link, and nobody sees anyone else's address.
- **The blog password**, if one is set, is in every new-post email, under the
  link. It is read when the email is sent and is not stored with the mailing.
  Emails the owner writes do not include it.
- **Unsubscribe** is `/api/unsubscribe?t=<token>`. GET only asks, because mail
  scanners open links. POST removes the address. The POST is also the RFC 8058
  one-click target in `List-Unsubscribe` / `List-Unsubscribe-Post`.
- **Subscribing** follows the comment rules: JSON body only, honeypot, five per
  address per ten minutes. It answers the same whether or not the address
  was already subscribed.

## Not done

- **Double opt-in.** Anyone can enter someone else's address, for the
  newsletter or for reply emails. That person gets only post notices or reply
  notices, each with a working stop link. The Worker could now send a
  confirmation email, but it was left out on purpose: each one costs an email
  from the 100 a day.
- **Bounce handling.** Addresses that bounce stay on the list. Resend
  suppresses repeat bounces on its side.
- **Domain setup from the app.** Resend's domain records could be added
  automatically if the token had the Zone DNS Edit permission.
- **Live testing.** Resend has not been exercised from the app against a real
  account. The request shape follows its documentation, and the first test
  email from Settings → Newsletter is the check.
