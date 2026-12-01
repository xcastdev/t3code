# Activity log

The activity log shows what an agent is doing during a turn—shell commands, file edits, searches, and tool calls—as expandable summaries in the conversation.

On web and desktop, consecutive tool calls appear as an expandable summary. Open it to inspect
commands, tool inputs, status, and exit codes. Expand a tool call to see its input and output as two
panes of one card, each scrolling on its own. Commands read like a terminal, a file read shows the
file's full path and its contents highlighted for the file type, and an edit shows the file and its
diff. A running command's output updates live, and long output shows only its most recent part. Use
**Open diff** on a file change to review its contents.

## While a turn runs

**Settings → Chat → Turn activity** controls how much of the agent's work you see as it happens:

- **Latest steps** (default) shows the last 7 tool calls and thoughts. Earlier ones fold into a row
  you can open.
- **Scrolling box** shows the current batch of tool calls in a short box that scrolls.
- **Every step** shows each tool call and thought as its own row.

With **Latest steps** and **Every step**, thoughts appear in full as they stream, in a shaded block
set apart from tool calls. Thoughts in a row share one block, with a line between each. Set
**Thoughts** to **Collapsed** to show each run of thoughts as one line with its first sentence, such as
**Thought (×3)**; select the line to read them in full.

Turn on **Pin your last message** to keep the last message you sent at the top of the conversation
once it scrolls out of view. Select it to jump back to it.

## When a turn ends

By default a finished turn folds its steps under one line that reports how long it worked, how many
steps it took, the files it changed, and anything that needs a look: failed steps, an unfinished
checklist, or background work still running. Select the file count to open the turn's diff. Replies,
pages the agent rendered, and plans stay in view. Choose **Keep every step** under **When a turn ends**
to leave finished turns unfolded.

## Inspect tool calls

- Expand a summary group on web and desktop to inspect commands, tool inputs, status, and exit codes.
- Expand an individual tool call to view its output. Running commands stream live, showing the most recent output for long logs.
- Select **Open diff** on a file change to review the edit.

## Hide tool calls

Configure **Settings → Chat → Tool calls in chat** (web and desktop) or **Settings → Appearance → Tool calls in chat** (mobile) to reduce noise in the conversation. This setting applies per device or browser.

| Mode                   | Behavior                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Show all** (default) | Shows all tool calls and summaries.                                                                                                                       |
| **Hide successful**    | Shows a call while it runs and keeps it only if it fails.                                                                                                 |
| **Hide all**           | Hides every tool call and shows **Thinking** while the agent works.                                                                                       |
| **Zen**                | Also hides intermediate agent messages, showing only your prompt and the agent's final reply once the turn ends (plus any reply finished before a steer). |

Approvals, questions, and errors are always shown. On web and desktop, opening Find temporarily reveals hidden intermediate messages.

## Screen reader announcements

On web and desktop, configure **Settings → Chat → Screen reader announcements** to hear turn progress for the open thread (per device/browser):

- **Status only**: Announces when a turn starts, needs approval or input, and finishes.
- **Status and messages**: Also reads intermediate agent messages once complete (long messages are truncated). The final reply is not read automatically so you can read it yourself after hearing **Done**.
- **Everything**: Adds the current step (such as the command running); rapid steps may be skipped for newer ones.

Agent reasoning text is never read. Announcements follow actual agent activity regardless of **Tool calls in chat**.

### Screen reader window title

Turn on **Settings → Chat → Screen reader window title** to prefix the window title with the open thread's status (**Working**, **Needs approval**, or **Needs your input**), thread title, and project name. The status prefix clears when the turn ends.

> Note: This title is visible in your taskbar, window switcher, and shared screens, and time trackers that group by window title will count each status separately.
