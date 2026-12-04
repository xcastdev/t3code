# Prompt links

A prompt link opens X Code with a prefilled draft—useful for sharing prompts or adding one-click fixes in pull request comments.

Links **never** auto-send or change your permission mode, branch, or worktree. They only open a draft for you to review and send.

## Create a link

- **From the composer**: Open the command palette and choose **Copy prompt link** (or **Copy prompt link with repo and model** on GitHub projects).
- **From a sent message**: Click **Copy prompt link**.
- **By hand** (URL-encode the prompt, e.g. with `encodeURIComponent`). Use your server's web address, or `xcodeapp://` to open the desktop or mobile app:

```text
https://your-server.example/new?prompt=Rate%20my%20swearing
https://your-server.example/new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
xcodeapp://new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | GitHub repository (`owner/name` or URL).                          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | GitHub pull request (`owner/name/123` or URL).                    |

## How links open

A link copied in a browser uses that browser's X Code address and opens there. A link copied in the desktop or mobile app is an `xcodeapp://` link and opens in whichever X Code app is installed on the device that follows it.

- **No `repo`**: Opens a no-project draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`https://your-server.example/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

X Code strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Share a thread

**Copy thread** copies a link that opens the thread and pastes into any composer as a thread chip: `https://your-server.example/threads/<environment>/<thread>` from a browser, or `xcodeapp://threads/<environment>/<thread>` from the desktop or mobile app. Only someone connected to the machine running that thread can view it.
