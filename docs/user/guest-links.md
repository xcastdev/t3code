# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live, and any message they send waits for your approval before running.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Turn on **Guest access** for that environment under **Settings → Relay → Enrolled environments** (turning it off also pauses its guest links).
- Pair the host with a [self-hosted relay](./self-hosted-relay.md#guest-links) whose binding has a public domain, for example one behind Cloudflare Tunnel; the link opens on that domain. Without one, **Share with guest** reports that guest links need a public address. Keep the host online while the guest uses the link; the link stops working if the host moves to a different relay domain.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**. Turn on **Read-only thread** if the guest should watch live without proposing messages.
2. Send the copied link to one person (works in one browser and expires after 24 hours).
3. Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.

Choose **Read-only** / **Allow messages** in the thread header (or on mobile) to change a live link's mode without replacing it, or **Stop sharing** to revoke it immediately. Archiving the thread or generating a new link also ends the link.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
