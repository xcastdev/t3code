# Upstream integration

This fork tracks [pingdotgg/t3code](https://github.com/pingdotgg/t3code).

**Last merged upstream commit:** `eca5cb0c0f51c33faeb75d7fc7115729a7f20e28`
(`fix(opencode): republish models when a catalog change only affects legacy flags (#46677)`, 2026-12-01).
The next integration starts from this commit. Update this line and the table below
in every integration.

| Integration date | Previous upstream baseline                 | Updated upstream baseline                  | Fork before integration                    |
| ---------------- | ------------------------------------------ | ------------------------------------------ | ------------------------------------------ |
| 2026-10-27       | `e07595714a467e18c750107137d2c2e50f0c3530` | `36d4d711b79c73eb33131944f73ea4a8c6156484` | `890e89f2e7b92c5524b47278da37ffd8fefc01dc` |
| 2026-11-02       | `36d4d711b79c73eb33131944f73ea4a8c6156484` | `47f2c8d29e981c7723467efe137ee19e91df924e` | `63e994493a87319bfd31bcd0c71d6bcfcd123ab7` |
| 2026-11-11       | `47f2c8d29e981c7723467efe137ee19e91df924e` | `31eea883c7f7849ada6eb49265cb11fc64d2ecbd` | `bec7f5fad7167ed8e897b3d91468779216a79123` |
| 2026-11-15       | `31eea883c7f7849ada6eb49265cb11fc64d2ecbd` | `40dcbc5f6a8c4039f5f8f0dceb1bfa17ad0e3961` | `393439fae83cb791c847f060d59d4d3c65f10f7d` |
| 2026-11-17       | `40dcbc5f6a8c4039f5f8f0dceb1bfa17ad0e3961` | `6ef2c05410b43a06eea6493a0dc66c1c92f5592f` | `93ffae9b0350dd67dfd90b727c703ab28d63a0d1` |
| 2026-11-24       | `6ef2c05410b43a06eea6493a0dc66c1c92f5592f` | `fb04b4d1994c776e374aea8b051459dbd55b68c1` | `09b04a5d492430296be9738698630debecc3239d` |
| 2026-11-25       | `fb04b4d1994c776e374aea8b051459dbd55b68c1` | `7d8c03fd999467843c70178fe655e05eeab2aeb5` | `701f7e1477d7f02137f3bb0a4906a9b8838427a2` |
| 2026-11-30       | `7d8c03fd999467843c70178fe655e05eeab2aeb5` | `4faed2aec0605078f6f7bf74b8c5f67a6906818a` | `34fdfebd8fbea61264f26882f7662e4ee3fbe027` |
| 2026-12-01       | `4faed2aec0605078f6f7bf74b8c5f67a6906818a` | `eca5cb0c0f51c33faeb75d7fc7115729a7f20e28` | `552cec1c50dbb906e322a0620c8a4b4efb4ddf3e` |

## Rule: nothing changes without a decision

An integration must not unintentionally or unknowingly change the intended behavior of
either side. Every upstream change since the previous baseline and every fork change
since that baseline must be present in the merged tree, unless a maintainer decided
otherwise and the decision is written under "Fork integration decisions". "It merged
cleanly" is not evidence: Git can silently drop a change in a region it does not mark
as conflicting, and a clean textual merge can still break behavior at runtime.

When in doubt, keep both behaviors and ask. A feature collision (both sides changed
the same feature in incompatible ways) is a maintainer decision, never a resolver
default.

## Procedure

Use `BASE` for the previous upstream baseline (the last merged commit above), `UP` for
the upstream commit being merged, and `FORK` for the fork's `main` before the merge.

1. **Survey.** `git fetch upstream`, pin `UP` to an exact SHA, and list
   `git log --no-merges BASE..UP`. Group the features, new migrations, dependency
   changes and refactors.
2. **Scope the conflicts without touching any branch.**
   `git merge-tree --write-tree --name-only FORK UP` lists the conflicted files. For
   each fork feature, look for upstream changes to the same feature. Bring every
   collision to the maintainer before resolving.
3. **Isolate.** Create a sibling worktree on `integration/upstream-<date>` from `main`,
   never in `/tmp` and never in the main checkout. Enable `rerere.enabled` and
   `merge.conflictStyle zdiff3`. Merge with `git merge --no-ff --no-commit UP`.
4. **Resolve.**
   - Compare each side against the base (`git diff BASE FORK -- <file>`,
     `git diff BASE UP -- <file>`), and keep both changes.
   - Port fork code to upstream's replacement APIs instead of reintroducing the old
     ones.
   - For a modify/delete conflict, port the fork's change onto upstream's replacement
     file.
   - Take upstream's `pnpm-lock.yaml` and regenerate it with `vp i`. Regenerate
     `apps/web/src/routeTree.gen.ts`; never hand-merge generated files.
   - Take upstream's `.github/workflows/` and run `.github/fork/use-github-runners.sh`.
     The fork runs CI on GitHub-hosted runners, because Blacksmith needs a GitHub
     organization and this fork belongs to a personal account.
5. **Find what Git did not mark.** After the markers are gone, look for:
   - fork code that still uses a removed dependency or API;
   - fork code that breaks a renamed or new lint rule or Effect diagnostic;
   - files upstream moved or split, such as CLI entry points;
   - test mocks missing new interface members;
   - schema columns that upstream fixtures now write.
6. **Run the preservation checks** below. Fix every unexplained difference.
7. **Run the verification checks** below. Classify every failure.
8. **Commit.**
   - Use one merge commit, `chore: integrate upstream updates through <short UP>`,
     with the decisions in its body.
   - Run the pre-commit hook; do not use `--no-verify`.
   - Put unrelated fixes the maintainer asks for in separate commits.
   - Update this document in the merge commit.
   - Fast-forward `main` only after the maintainer approves.

### Preservation checks

**Both sides, per line.** Commit the merge locally first, or pass the merged tree's
revision, then run:

```sh
vp exec node scripts/upstream-preservation-check.ts BASE UP FORK HEAD --json /path/outside/repo/preservation.json
```

For each file either side changed since `BASE`, the script compares the merged tree's
line counts with `base + (upstream - base) + (fork - base)`. It reports lines that are:

- **missing:** a side added the line, but the merged tree lost it;
- **not-removed:** a side removed the line, but the merged tree kept it;
- **whole files** either side changed that are missing from the merged tree.

Review every reported line and classify it:

- **ported:** the behavior survives in a rewrite, such as moved code or code adapted
  to the other side's replacement API. Name where it lives now.
- **decision:** covered by a recorded decision below.
- **superseded:** the other side deliberately replaced the behavior.
- **noise:** a comment, or a count artifact with no behavioral meaning.
- **lost:** fix it, with a test where the loss was behavioral.

Record the counts per category in Validation. The count check cannot see behavior
that changes without changing lines, which is why the verification checks below still
matter.

For a small range, `git show <commit> --format= | git apply -R --check --cached` per
upstream commit is a quicker exact check. Don't use it across a large range: once a
later commit touches the same lines, an earlier patch can't reverse-apply, so the
results are false positives.

Also confirm that every fork route, setting, RPC method, MCP tool, migration ledger
and provider is still registered.

**Measured surfaces.** Compare the MCP tool list per tool between `FORK` and the merge
(tool names, descriptions and input schemas), not only the total in
`agentContextBudget.json`. Explain every size change.

### Verification checks

Run each of these in the integration worktree:

- `vp run typecheck` in every workspace package and app, and in `evals`.
- `vp fmt --check`, `vp lint --report-unused-disable-directives` and `vp run knip:check`.
  These run across the whole repo. `vp run check:changed` would treat the whole merge
  as changed.
- **Web:** run `vp test run --project unit`. For `--project browser`, run four
  `--shard=<i>/4` runs. A single run on a cold Vite cache reloads tests mid-run.
  Re-run a shard if Vite reports newly optimized dependencies.
- **Other clients and packages:** run `vp test run` in `apps/mobile`, `apps/desktop`,
  `packages/client-runtime`, `packages/shared`, `packages/contracts` and every
  `packages/provider-*`.
- **Server:** run `vp test run` in `apps/server` in two halves:
  `--exclude 'src/orchestration-v2/**'` and `src/orchestration-v2`. Add
  `--reporter=json --outputFile.json=<file>`, because server test files run one at a
  time and the default reporter prints nothing until the end. A test that hits the
  120-second timeout is a hang to debug, not a slow test.
- **Classify every failure.**
  - Run the failing files at `FORK` in a detached sibling worktree
    (`git worktree add --detach ../t3code-fork-check FORK`, then `vp i`).
  - Failures that also fail there are pre-existing; record them below.
  - Anything that passes at `FORK` but fails after the merge is a regression to fix
    before committing.

The web `renders` project needs `T3CODE_RENDER_REPORT_DIR` and runs in its own CI
perf job, so leave it out. Remove the fork-check worktree when done.

## Included upstream changes

- MCP servers can use an OAuth client the user registered, and GitCafe issues can be
  browsed. Workflow runs open in the resizable right panel.
- OpenCode no longer stalls the server on large events. ACP sessions opened by an MCP
  initialize still in flight disconnect. Delegated worktrees in multi-repository folders
  keep the parent's repositories and branch. Workflow deadlines hold across agent restarts,
  and Codex goals stay eligible to resume after a failed wake.
- `pull_request_create` no longer reports failure after it opened or pushed, `device_open`
  no longer hands out a device an idle thread still holds, and an unlinked pull request
  stays unlinked. Sidebar cards no longer show a pin button on hover.
- Context menus stop key presses from reaching the layers beneath them. Prompt stash,
  Find in Thread, webhook parsing, scheduled tasks, voice model downloads, shell
  highlighting, and GitLab, Forgejo and Bitbucket each get fixes. Cursor SDK 1.5.3 and
  core migration 122 (opened workflow run receipts).

The [upstream comparison](https://github.com/pingdotgg/t3code/compare/4faed2aec0605078f6f7bf74b8c5f67a6906818a...eca5cb0c0f51c33faeb75d7fc7115729a7f20e28)
contains 120 commits for this integration.

### Previous integration

- Ordinary threads can move to linked environments with their conversation and working
  changes. Workflows gain subject lookup and fixes to queues, cancellation and recovery.
- Grok Build moves from ACP to the bundled Cursor SDK 1.5.2. MCP servers and skill
  overrides can be scoped to a project or thread. Provider usage reads require consent.
- Jira Cloud and Jira Service Management, GitLab CI job reads and retries, Forgejo
  auto-merge, and cross-worktree pull request creation.
- Custom thread rows, indefinite snooze, multi-select right-panel tabs, image annotations,
  file downloads, protected previews, browser capture attachments, and Polish localization.
  Mobile 2.4.0 adds model favorites, font settings, sharing, and Android inspector surfaces.
- Effect 4.1.6 and its command proxy, BetterOffice updates, a faster shell sync, and
  less mobile background traffic. Core migrations 119–121 cover workflow subjects, peer
  reachability errors and feedback deduplication. A relay migration records deletion notices.

The [upstream comparison](https://github.com/pingdotgg/t3code/compare/7d8c03fd999467843c70178fe655e05eeab2aeb5...4faed2aec0605078f6f7bf74b8c5f67a6906818a)
contains 1,667 commits since the previous integration.

## Fork integration decisions

Grok Build uses upstream's Cursor SDK driver. Fork skill deployment uses that driver's
supported Cursor locations. Old ACP conversations remain readable and can continue through
a new provider session. Previously deployed ACP skills can be redeployed to Grok Build.

Cross-machine handoff accepts ordinary threads. Work-bound and assistant-owned threads stay
on their original environment. The source checks ownership before offering, starting or
sending a move, and the event store checks again before recording a pending or departing move.

The fork's built-in resource gateway retains the `t3_catalog` name. Upstream's configurable
MCP servers reserve that name alongside the existing built-in names.

Work, teams, knowledge, guided approvals, guarded publication, assistants, private
memory, managed resources, shared project terminals, Home Assistant notifications,
plugins, the native OMP provider and attachment to an independently owned desktop
backend remain part of the fork. Their clients use the updated upstream navigation,
settings and mobile route structure.

Issues and Work coexist in navigation, panels and closed-view history. Mobile keeps
Work beside upstream's shared Pulls/Issues slot; both native clients register all
sections. The fork's GitHub issue search and explicit `#issue:`/`#iss:` composer
mentions remain available beside upstream's tracker APIs and thread links.

Upstream's shared mobile build action uses GitHub cache and ordinary Ubuntu sources.
The runner conversion also covers composite actions, preserves portable APT mirror
failover, and retains the fork's native OMP policy CI job.

Upstream's Claude startup retries and native fork/resume recovery retain managed
instruction delivery proofs and admission checks. ACP kept-history recovery and
unsent-image replay coexist with the same guards. The shared lock retains both
upstream's keyed runner and the fork's nonblocking lock used by Force stop.

Plugin panels retain their no-frame CSP and provider artifacts retain ownership
checks. HTML file previews use upstream's scroll restoration without taking the
MCP/plugin bootstrap path. Plugin archive uploads use the new Effect transport on
web and mobile, retaining typed failures and cancellation.

The context-window meter was removed with upstream's Labs cleanup. The fork's
"Latest turn" work summary it carried now sits in the Thread details Context section.

Upstream's tool-call visibility setting and the fork's timeline settings (live
activity, turn-end folding, thoughts, pinned last message) coexist. When tool calls
are hidden, the timeline drops those rows before the fork's live-step and folding
logic runs; otherwise the fork's settings apply unchanged.

Scheduled tasks take upstream's thread modes and moves. Assistant routines stay bound
to their assistant's thread: a move or `new_thread` mode is refused, while
fresh-session runs stay in that thread.

Feature migrations retain their independent ledger and run inside upstream's shared
database setup, after the core migrations. The CLI takes the server's ownership lock
when either core or feature migrations are pending. Unsupported core migration
histories remain refused before commands; read-only CLI commands do not bypass
this guard.

Image description and web search can't run on an upstream text generator; like
review guides, they fall back to a capable coding agent. Memory extraction may run on
a text generator. Both also follow upstream's text-generation rules: a disabled
provider never runs, and a model that can't generate text falls back to that provider's
default text model. A disabled Codex therefore refuses image description, because no
other provider can see images.

Mobile thread-history operations persist through `expo-sqlite/kv-store`, since
upstream dropped `@react-native-async-storage/async-storage`. Pending operations
stored before the update are not carried over.

`@modelcontextprotocol/sdk` remains a fork-owned server dependency for the catalog
gateway and connections to users' own MCP servers. `pnpm-workspace.yaml` relaxes the
`@opentelemetry/api` peer range only for the OpenTelemetry SDKs that
`@oh-my-pi/pi-coding-agent`, a `provider-omp` dev dependency, brings in.

The MCP tool list grows from 99 tools and 97,623 bytes to 111 tools and 107,187 bytes.
No fork tools are removed and every fork-only tool is unchanged. Upstream adds twelve
tools: seven pull request tools, `ci_logs`, `ci_rerun`, `t3_workflow`, `t3_feedback` and
`t3_submit_output`. Twelve existing tools take upstream's revised descriptions or
schemas; the fork had changed none of them. Claude's system append grows from 5,930 to
6,245 bytes and Codex context from 7,324 to 7,639, both exactly upstream's.

Queued-run promotion follows upstream's recovery retry: an accepted promotion receipt
no longer ends promotion, so a run that recovery returned to the queue is promoted again
under a new receipt id. A rejected receipt still refuses, and only runs still queued can
be promoted.

Thread details pages long server lists four at a time, as upstream does, inside the
fork's Processes section. When a tool's output is only images, such as a screenshot,
they lead the tool details on web and mobile, as upstream shows them; images that come
with text stay beside that text in the output. Without a known threshold, the
compaction note no longer names the model, because upstream's shared message dropped
that parameter.

Assistant chats keep their `"chat"` lineage relationship next to upstream's
`sideChat` flag; the two are separate features. Direct subagents of an assistant Home
follow their own project's idle and merge settlement settings while Home stays open.
Idle-compaction modes use upstream's `idleCompaction` field and still read the legacy
`compactIdleThreads` field.

Pi memory extraction requires the exact selected thinking level, preserving
provenance. Other background text generation uses upstream's fallback when that
level is unavailable. Cursor native resume keeps the previously delivered managed
instruction snapshot; a changed snapshot requires a fresh prompt. Reopened Cursor
sessions recover delivery proof from persisted receipts only when that run's
checkpoint is still the checkpoint Cursor resumes from. Missing or stale proof
requires a fresh prompt. This does not synchronize writes by another Cursor process
between the checkpoint check and resume.

No project scratch folders hide the source-control launcher and its shortcuts,
while linked pull-request details remain available. Real projects retain the
fork's source-control workspace and guarded publication.

Unreadable ordinary outbox effects fail and release later work, as upstream does.
Unreadable `workflow-owner-control:` effects remain retained so managed workflow
controls can recover when their decoder is available again.

OpenCode 2 reports completed when a timed-out Stop is followed by confirmed native
success. It reports interrupted only for a confirmed interruption. Either outcome
keeps subsequent turns blocked until the original native turn ends.

Force stop bridges delayed promotion only on the thread's active provider session,
when every unheld queued run is non-fresh and bound to that session. Same-instance
model changes remain eligible; mixed queues and older sessions use the existing
release-and-reopen path. A retained session is checked again after ten seconds and
released unless a follow-up has started on it. A slower promotion reopens the
session. Already-started follow-ups keep their session and normal idle lifecycle;
pending background work can extend that lifecycle beyond the default idle timeout. The
delayed pass repeats shared-thread protection and detaches the stopped thread
instead of releasing a process another thread is using.

Upstream workflows, behind the Labs setting, coexist with Work, teams and assistant
routines. They share no tables, RPC methods, routes or MCP tool names. Mobile keeps its
Agents and Work tabs beside upstream's unlisted Workflows tab.

Mobile Settings stays a header button. Upstream's new iPad tab dock and the Android tab
bar leave it out, and the dock carries the fork's New chat and New agent long-press
menu. Upstream's iOS question-card placement and its TalkBack spacer fix are dropped:
they position the in-flow card that the fork's live bar replaced.

Web right-panel tabs use upstream's thread and linked-thread surfaces; the side-chat
kind is gone and saved side-chat tabs migrate. The fork's grouped rail stays, gains one
Linked items action for upstream's linked pull requests and issues, and keeps Terminal
off the launcher. Sidebar search still collapses to an icon and expands into upstream's
combobox. Thread details keeps its Agents title and collapsed summaries and adds
upstream's workflow rows and open target. The fork's turn-fold changed-files chip
stays although upstream removed the changed-files card. The fork's checklist label stays.
Upstream's no-worktree rule for thread details applies only in the composer, because
the fork removed the Workspace section there.

Fork copy inside upstream files is wrapped for translation. Fork-only files with
English copy are listed in a `no-untranslated-copy` override in `vite.config.ts`;
a follow-up translates them, empties the list, and replaces the English that the other
locales show for the fork's new keys.

A Work task targets one repository. Dispatch takes an optional repository; without one
it uses the project folder's repository, or the only tracked repository, and refuses
when the choice is ambiguous. The task folder holds only that repository, and the run
binding records its worktree, so verification, review and guarded publication still
compare one repository, one reviewed head and one authorization record. Verification
and publication refuse a target that is not its repository's top level. Web and mobile
show a repository picker when the project tracks Git folders. Issue bindings still use
the project folder.

Closing a shared project terminal sends SIGHUP before SIGTERM, as upstream does for
other terminals, through the owned-process signal path that keeps the drain proof.

Secret requests keep the fork's execution pinning and whitespace-significant single
secrets and add upstream's multi-field values. Upstream's per-run idempotency key
applies. Native provider prompts accept only a single secret.

A native turn resume on a provider without native resume fails, as upstream does,
instead of starting a fresh turn that reports a resume.

The server's core WebSocket RPC group is split in two, by tag prefix, to stay under the
type checker's instantiation depth; otherwise importers infer `unknown` layers depending
on check order.

The item inspector's Input card always shows a search's pattern; upstream hides it when
the row title already shows it. Its results use upstream's matched-line list and links.

Upstream re-reads `t3.json` when the project actions menu opens. The fork has no Scripts
section in Thread details, so the re-read lives in the chat header's scripts control.

Deleting a thread also releases its rewind history archives: archived rows, retained
refs and attachment claims. The content purge releases them best effort, and a
background pass releases archives of threads any purge path already emptied, including
archives left `executing`, which a deleted thread can no longer settle. A release never
fails the purge. Files of messages a rewind removed are not freed, as with a manual release.

A thread instance's own HTTP quota rows win: with quota rows, Thread details shows only
that instance's own account, limits or pool beside them, never another account of the
same provider.

## Validation

### Integration through `eca5cb0c0f` (2026-12-01)

Git reported 26 conflicted paths, including one modify/delete: upstream described usage
rows to screen readers in `ThreadDetailsUsage.tsx`, which the fork had split. The fork's
usage bar rows now take the tooltip as a title and detail strings, so the screen-reader
description and the tooltip come from one list. The preservation audit reviewed 21 files,
41 upstream and 55 fork lines. Upstream lines classify as 7 ported and 34 noise; fork
lines as 32 ported and 23 noise. Every flagged translation key is present in the merged
catalogs; the rest are count artifacts where both sides reformatted the same union.

Git did not mark five breaks. Upstream's restart interrupt for workflow deadlines
(`4d1ac6e92b`) passed `dispatchCommandWithReceipt` arguments by position, which the fork's
added owner-deadline and exact-stop parameters shifted. Upstream's workflow run panel
passed terminal props the fork's right panel no longer has. Four tests and test helpers
needed the other side's new `RunAdmission`, `SourceControlDrivers`, `laysOutFolder` or
`interruptRunFollowingRestart`. Upstream's second Mod+T test assumed an empty right panel
shows the Add menu; in the fork it shows the launcher rail, so the test keeps a tab open,
and it fails without upstream's guard. Upstream removed the sidebar card's hover pin
button, and the fork's other row call follows.

The merged contracts keep the `t3_catalog` reservation, which also covers upstream's new
MCP OAuth settings. The model-visible tool list grows 426 bytes to 108,881, all from
`t3_mcp_server_update` advertising an `oauth` client. Codex context shrinks 3 bytes to
7,980. An isolated server applied core migration 122 to a pruned copy of real data, and a
dark-mode Replay turn completed after approval.

All 47 workspace typechecks and `evals` pass, along with formatting, lint, Knip and the
translation catalog check. Web passes 6,756 unit tests and 2,248 of 2,249 browser tests.
Mobile passes 4,225, desktop 1,376 with one skipped, client runtime 3,314, shared 2,725
with five skipped, and contracts 307. Provider packages pass 1,729 of 1,731. Orchestration
passes all 3,917 tests, and the rest of the server passes 8,503 of 8,521 with 17 skipped.
The four failures (upward file preview drag, ACP Registry readiness, OpenCode in-place
upgrade, background Git fetch) fail identically on the pre-merge fork. No paid eval ran.

### Adversarial review (2026-12-01)

Independent adversarial audits by Claude Opus 5.5 and Codex GPT-6.2 Sol found no lost
change on either side. Sol found one interaction: upstream lets Mod+S move an edited
queued reply to the stash, and the fork lets a plugin reference attach to that edit, but
the stash kept only the reference's token. The stash now saves the draft's plugin
references, which also fixes stashing an ordinary prompt that holds one, and a browser
test covers it. Opus found that usage bars announced the reset twice; the label now gives
only the room left, and the description carries the reset time.

### Integration through `4faed2aec0` (2026-11-30)

Git reported 138 conflicted paths. The preservation audit reviewed 127 paths, including
434 upstream and 331 fork line differences. The upstream differences classify as 179
ported, 9 decision, 1 superseded and 245 noise. The fork differences classify as 237
ported, 12 decision, 2 superseded and 80 noise. The audit also covered five removed
files: three behaviors moved to their replacement UI and two old Grok ACP
files were superseded by the approved SDK switch. The line review caught the missing
OMP policy check gate and the slim sidebar's missing Assistant Home settlement guard.

The integrated contracts retain all 361 prior RPC method names and all 96 prior server
settings fields. Fork routes, mobile screens, the OMP provider and the feature ledger
remain registered. An isolated web server reached readiness with core migrations through
121 and the fork's feature migrations through 20. A dark-mode Replay turn completed
after approval. Thread details showed the checklist, MCP, usage and context. The native
device panel offered no simulator or emulator, and the Mac host timed out over SSH.

The MCP inventory retains all 111 fork tools and registers four more:
`t3_thread_handoff`, `t3_thread_import`, `t3_mcp_servers_read` and
`t3_mcp_server_update`. The model-visible budget measures 108,455 bytes. The Claude
system append measures 6,414 bytes and Codex context measures 7,983 bytes.

- `comment_on_issue` grows 335 bytes for the Jira Service Management audience.
- `create_threads`, `delegate_task` and `t3_project_work_write` each shrink 176 bytes
  when the advertised provider options become an object. The decoder still accepts arrays.
- `t3_project_create`, `t3_project_update`, `t3_thread_configure` and `t3_thread_launch`
  each grow 15 bytes as the schema explicitly advertises an options object.
- `html_preview` keeps the same byte count with revised theme wording.
  `preview_status` shrinks 37 bytes with shorter instructions.
  `preview_dialog` shrinks 5 bytes overall after adding the HTTP auth challenge ID.
- `pull_request_create` grows 149 bytes for explicit heads and labels.
  `t3_environment_read` grows 108 bytes for machine load guidance.
  `t3_workflow` grows 85 bytes for subject lookup.

The review added an import-side guard before checkout preparation so an ordinary thread
can never create an unrelated root in an Assistant backing project. Focused handoff and
toolkit tests cover the allowed and refused paths. The test suite also caught the
provider-session replacement race, browser draft fixtures that leaked across suites,
and the three fork shortcuts missing labels.

All 47 workspace typechecks pass, along with formatting, lint, Knip and the translation catalog check. Web passes 6,729 unit tests and 2,214 of 2,215 browser tests. The upward file
preview drag fails identically on the pre-merge fork. Mobile passes 4,215 tests and
desktop passes 1,375 with one skipped. Client runtime passes 3,282 tests, shared
passes 2,684 with five skipped, and the eval unit suite passes 1,057. The contracts
suite passed 300 tests and the subsequent reservation regression passed in the
focused schema run. Provider packages pass 1,724 of 1,726. The ACP Registry
readiness check and OpenCode in-place upgrade fail identically on the pre-merge
fork. Orchestration passes all 3,899 tests, with the subsequent destination guard
covered by the focused import, handoff and MCP toolkit rerun. No paid eval ran.

The full non-orchestration server run passed 8,461 of 8,482 tests with 17 skipped.
The two skill target failures came from running across the SDK skill-root edit and
passed in a clean rerun. A usage fixture now grants Pi consent and points it at the
shared transcript directory. All 76 usage tests passed after the fix. The remaining
background Git fetch test fails identically on the pre-merge fork.

### Initial integration (2026-11-15)

Workspace packages, apps and evals typecheck without errors. Formatting and knip
pass; lint reports warnings but no errors.

Web unit tests pass (396 files, 5,796 tests), as do all four browser shards
(1,336 tests). Desktop, client-runtime, contracts and shared suites pass. Mobile
passes apart from the two Work/Assistants import-cycle checks reproduced on the
pre-merge fork.

All twelve provider packages typecheck. Their eleven test-bearing packages run
1,573 tests: 1,572 pass; the OpenCode upgrade HTTP test fails identically before
and after the merge. The provider-testing package has no tests.

The server suites ran in the prescribed two halves. Failures identified during
that run were fixed and the affected files rerun; the full halves were not rerun
on the final merge tree. The recorded baseline failures reproduce in
the detached fork checkout: six Codex private-listener cases, the legacy cutover
ledger fixture, OpenCode replay and pending-snapshot evidence, the queued provider
switch fixture, and the background-fetch test under inherited GIT_SSH_COMMAND.
The new upstream background-wake fixture reaches its output assertions but shares
the existing replay cleanup remainder; importing its data into the fork also
reproduces the five unconsumed cleanup frames.

Plugin panels retain their no-frame CSP even though generic MCP apps support
upstream blob frames.

Regression checks cover atomic launch receipts and legacy recovery, retained
admission during native resume, revoked and expired same-attempt recovery, rejected
fork admission rollback, shared-terminal binary input and query reply ownership,
and plugin CSP isolation alongside upstream MCP blob frames. Fork fixture schemas
were brought forward without weakening provenance or permission guards.

The per-tool MCP inventory preserves every fork tool. Registration review covers
routes, settings, RPC schemas/groups/handlers, providers and both migration ledgers;
the two changed layer expressions are upstream API ports. The preservation check
reviewed 111 files at merge commit `9e97eee3ca`: 259 upstream lines and 364 fork
lines. Classifications are
380 ported, 10 decision, 58 superseded and 175 noise, with no unexplained losses.

An isolated worktree server ran migrations and recovery, served the web client
(HTTP 200), and enforced authentication (HTTP 302); it was then stopped. No native
device or Electron UI verification, real provider turn or paid-model eval was run.
MCP eval unit tests and ten credential-free request constructions pass.

### Final-branch review (2026-11-16, `b5b23afa45`)

The full server halves ran again: 6,950 tests outside orchestration (6,930 pass,
7 fail, 13 skipped) and 3,214 orchestration tests (3,202 pass, 12 fail). Eighteen
failures match the recorded baselines; one additional failure exposed a Force stop
race that closes a promoted queued follow-up's session. All provider packages ran
1,573 tests: 1,571 pass and 2 fail. Besides the recorded OpenCode failure, ACP
Registry's readiness-version test times out at both this tree and pure upstream;
the environment-sensitive cause is unknown.

The preservation check at this tree reports 113 files, 261 upstream lines and 367
fork lines. The five lines added to the historical report are ported: the extended
InstructionDelivery service return and the Cursor test runner/session refactor.
No additional functionality loss was found.

### Review fixes (2026-11-16, working tree based on `b5b23afa45`)

The deterministic Force stop regression fails before the retention fix and passes
after it. Cursor's real local SDK store test rejects a stale proof when the agent
checkpoint advances before its run record is patched, while still allowing an
uncheckpointed newer run and preserving historical checkpoint queries. Adapter
tests reject stale proof and assert the specific refusal reasons. Server tests
cover lazy proof forwarding, typed lookup failure, missing receipt rows and newer
unnamed turns. These are local tests, not a real provider turn or a reproduction of
the hypothesized crash plus instruction-revert sequence.

Focused server checks pass: five files / 290 tests, followed by queue/session,
admission and Force stop checks (four files / 137 tests, with overlap). All 161
Cursor package tests pass. Server and Cursor typechecks, scoped formatting/lint,
knip and diff checks pass. No full client or server suites were repeated for these
follow-up fixes; the full-branch results above remain the latest broad run.

The audited code tree `331b228083b55d340fc721fdfbe4559c4e544d8c` reports
117 files, 278 upstream lines and 367 fork lines. Compared with `b5b23afa45`,
17 additional reported lines are accounted for: 13 ported (expanded session
retention, checkpoint API and test harnesses) and 4 noise (rewritten comments and
an unchanged typed-error fallback appearing at another count). Including the
previous follow-up, totals are 398 ported, 10 decision, 58 superseded and 179 noise;
no unexplained loss remained at that stage. Subsequent Force stop refinements are
verified separately below.

### Force stop refinement (2026-11-16, working tree based on `b5b23afa45`)

Additional regressions cover explicit and follow-current model changes, mixed
queues with a shared continuation key, already-ended targets, a reordered fresh
context with a busy older session, and refused promotion. Five cases fail on the
preceding implementation and pass with the refined rule; forcing the ended-target
guard true also fails its regression case. All 57 ThreadStop and 35
ThreadManagementService tests pass, as does server typecheck. The ten-second grace
is tested with TestClock, including retention of a started follow-up. Background
work is simulated; no real provider turn was run.

An additional 206 queue/session/admission and managed-start tests pass (298 server
tests across seven files, without overlap). Scoped formatting/lint, knip and the
server typecheck pass. The gated positive cases delay promotion until Force stop
returns, start the follow-up nine seconds later, and keep its session through the
cleanup deadline.

The audited code tree `c3e6bfd0fc969323fe7a5d8ce28efd3df0388b75` still reports
117 files, 278 upstream lines and 367 fork lines. Three previously reported
predicate lines are now present again; three table/capability lines are ported
into the expanded regression harness instead. The classification totals remain
398 ported, 10 decision, 58 superseded and 179 noise, with no unexplained loss.
At that stage, only validation text changed after the audit.

### Shared-session review follow-up (2026-11-16)

The Opus review found a missing shared-thread check in delayed cleanup. A new
regression attaches a second thread during the grace period, completes its turn,
and persists background work in the projection. The old delayed pass kills that
shared process; repeating `otherWorkingThreads` and detaching instead preserves
it. All 58 ThreadStop and 35 ThreadManagementService tests pass, as do server
typecheck and scoped formatting/lint. No further delegated review was run for
this small safeguard.

The incremental audit at code tree `574ad7ca72a2fa1fbb27974a8493620af7483621`
rechecks the three files changed since the full audit, retaining the unchanged
files' results. It reports 117 files, 279 upstream lines and 367 fork lines. The
additional native-thread fixture line is ported into per-thread identifiers;
totals are 399 ported, 10 decision, 58 superseded and 179 noise. Only this
validation text changed after the incremental audit.

Main has not been advanced; no deployment or live database write was performed.

### Integration through `6ef2c05410` (2026-11-17)

All 46 workspace packages/apps, including evals, typecheck. Formatting, lint,
knip and the new translation-catalog check pass. The five fork labels absent
from upstream's catalogs were generated and translated in all eight locales.
Runner conversion is shell-valid and idempotent across 33 workflow/action files;
the credential-free native OMP policy proof passes without inference.

Web unit tests pass (5,887 tests), as do all four browser shards (1,390 tests).
Mobile passes 3,725 tests; desktop 1,221; client-runtime 2,382; contracts 250;
shared 1,907 with three skipped. Provider packages run 1,602 tests: 1,601 pass
and the OpenCode in-place upgrade HTTP test fails identically at the pre-merge
fork. The five issue-tracker adapter test files also pass all 28 tests.

The full server halves ran: orchestration passes all 3,278 tests. Outside
orchestration, 7,021 pass, seven fail and 13 skip. All seven failures reproduce
at `93ffae9b03`: two Codex chat-auth and four managed-runtime cases cannot start
the private token listener, and the non-interactive background Git fetch case
does not capture its SSH environment. No new test failure remains unexplained.
The temporary baseline checkout was removed after reproduction.

The preservation audit at code/documentation tree
`6f40e3410aeccf8b7434b17b5c4818227bfd21c1` reports 35 files, 56 upstream lines
and 89 fork lines. The 145 classifications are 94 ported, seven existing runner
policy decisions, 20 syntax/count artifacts and 24 superseded integration-summary
lines. No whole changed file or intended behavior was left unexplained. The audit
caught a missing OMP CI job, which was restored before this tree was measured.

Registration checks retain every fork route, RPC method and settings field. The
provider registry and separate feature-migration wiring are unchanged. Per-tool
MCP inventories retain all 91 existing tools and add eight issue tools; only the
existing theme tool's CSS limit changes. The measured budget test passes.

Independent source review found an Issues header reporting an open panel after
its last tab closed; the page now derives visibility from its selected surface.
Focused panel/history tests and web typecheck pass after that correction.
Other clean-merge repairs port plugin upload transports to Effect, retain Issues
in mobile detail restoration, and split Issues RPC handlers into a sibling group
to preserve inferred CLI requirements. Both sides' behavior is retained; no new
maintainer choice was needed.

The isolated worktree server starts and recovers, serves the web client and
environment descriptor (HTTP 200), and rejects an unauthenticated orchestration
read (HTTP 401). MCP eval unit tests and a credential-free request dry run pass.
Browser verification is the component suite; no full-client visual pass, native
device build/test, paid model eval or real provider turn was performed. Main has
not been advanced; nothing was pushed or deployed, and live userdata was not written.

### Integration through `fb04b4d199` (2026-11-24)

The merge had 218 conflicted files. Every workspace package and app, including evals,
typechecks; the server typecheck is stable across repeated parallel and single-threaded
runs. Formatting, lint, knip and the translation-catalog check pass.

Web unit tests pass (6,153 tests). The four browser shards pass 1,649 of 1,650: the
file preview "keeps an upward drag whose anchor unmounts" case fails identically on pure
upstream. Mobile passes 3,974 tests; desktop 1,315 with one skipped; client-runtime
2,747; contracts 274; shared 2,056 with five skipped; evals 1,055. Provider packages
pass 1,718 of 1,720: the ACP Registry readiness-version and OpenCode in-place upgrade
tests fail identically at the pre-merge fork.

The server halves ran in full. Orchestration passes all 3,656 tests. Outside
orchestration, 7,762 of 7,780 pass with 16 skipped. The background Git fetch case fails
identically at the pre-merge fork; the other failure, a fork test schema without
upstream's `tracked_folders_json`, was fixed and rerun.

Regressions fixed before committing include a native-start admission race that stopped
an already finished turn, now covered by a test; a desktop attached-target mismatch
reported as a transport error; harnesses missing upstream's new services; and stale fork
and upstream test expectations. The queued-run lock test now asserts that the run starts
while the other thread's lock is still held.

The preservation audit at merge commit `a294fa5725` reports 237 files, 1,202 upstream
lines and 955 fork lines. Upstream lines classify as 217 ported, 120 decision, 66
superseded and 799 noise. 720 of the noise lines are catalog entries for strings the
merged source no longer uses. Fork lines classify as 385 ported, 185 decision, 7
superseded and 378 noise. Web counts are hand tallies. No line was lost. The audit found
one unreachable mobile hint, removed as upstream removed it, and an unused thread-details
prop.

Registration checks retain every fork RPC method, web route, mobile screen, settings
field, provider driver and feature migration. Per-tool MCP inventories at the fork, pure
upstream and the merge match the decision above, and the measured budget test passes.

An isolated worktree server applied core migration 111 to a pruned copy of real data,
ran the feature migrations through 20, completed V2 recovery, served the web client and
environment descriptor (HTTP 200), and refused unauthenticated WebSocket-ticket and
pairing-token requests (HTTP 401); it was then stopped. No real-client visual pass,
native device build, paid model eval or real provider turn was run. Main has not been
advanced; nothing was pushed or deployed, and live userdata was not written.

### Adversarial review (2026-11-24)

Independent audits on Claude Opus 5.5 and Gemini 4 Neon found five losses in a first round,
fixed in a follow-up commit:

- **Work target check:** guarded publication's new check compared Git's top level and
  the stored worktree as strings, so a symlinked or Windows worktree path was refused.
  Publication and verification now compare the worktree's real parent folders and refuse a
  worktree that is itself a link, covered by symlink tests.
  Verification execution still requires a canonical worktree path, as it did before the
  merge.
- **Image hold:** an image-encoding send hold dropped the fork's plugin references from
  the refreshed draft.
- **Usage summary:** the collapsed summary ignored upstream's pooled hub limits.
- **Empty Version Control:** the titled section rendered an empty heading when only
  upstream's repository rows were enabled and rendered nothing.
- **Mobile drawer:** the live-details drawer did not pass upstream's tracked-repositories
  flag, so plain project folders could not review turn diffs from it.

A second round found three more, also fixed:

- **Cursor resume proof in the worker:** upstream's out-of-process Cursor worker, which
  production uses, did not carry the fork's current-checkpoint check. Native resume
  accepted any run that had ever checkpointed.
- **Cursor rewind:** upstream's Cursor rewind kept the fork's delivered and applied
  instruction snapshots, so a resume could trust instructions a discarded turn delivered.
- **Rewind archive lock:** the fork's history archive began executing before upstream's
  multi-repo checks could refuse a rewind, so a refused rewind blocked every later rewind
  on that thread.

Mobile automation schedules also follow the app language now.

A third round found five more, also fixed:

- **Work recovery:** assistant recovery compared a multi-repo binding with the thread's
  folder and quarantined healthy runs. It now resolves the bound worktree as admission does.
- **Setup interrupt:** upstream's interrupt handler closed a setup terminal the fork retains
  for its owned-process drain. It no longer closes retained terminals.
- **Rewind archive:** the archive now begins immediately before the provider rewind and file
  restore, so a failed session open no longer leaves it executing.
- **ACP receipts:** ACP no longer marks managed instructions applied on a refused or failed
  prompt, and clears them when a session is replaced, restarted or compacted.
- **Cursor Stop:** Cursor background commands, new upstream, now stop from Processes.

A final round found six more, also fixed:

- **Linked worktree:** the real-path root check resolved the worktree itself, so a worktree
  replaced by a link to another repository passed. Only parent folders are resolved now, and
  a linked worktree is refused. On Windows the comparison ignores case.
- **Rewind identity:** a refused file-restoring rewind and a conversation-only rewind of the
  same checkpoint shared an archive id and conflicted. Whether files are restored is now part
  of the identity.
- **ACP receipts:** managed instructions are acknowledged only after the prompt outcome check
  passes, and not for a turn already failed or compacted during the prompt.
- **Superseded ACP prompt:** a prompt a steer superseded skipped the outcome check, so its
  managed instructions were acknowledged even if it hid a failure. Flavors that check
  outcomes no longer acknowledge on that path; the next turn re-sends them.
- **Root-kind binding:** a project-checkout Work binding on a chosen repository is refused
  once its thread moves into a worktree.
- **Restored setup drain:** upstream's setup run for a restored worktree during turn start
  closed its terminal without proof on Stop, and Work's stop did not wait for it. For an
  owned run, as for a launch's managed preparation, turn start now counts as active
  preparation from its admission check, before the restore. It retains the setup terminal
  and keeps it until a drain proves its processes ended. Work's stop or settlement drains
  it, and a failed drain keeps Work waiting. Other threads keep upstream's behavior.

Known gaps: the OMP adapter does not take upstream's agent-feedback line or multi-folder
workspace list, as upstream's own Pi and Grok adapters do not.

Checklist titles, Work section labels and the folded thought count in upstream files are
now wrapped for translation; like the fork's other new keys, the other locales show English
until the translation follow-up. A raw-path task-folder lookup in run admission was
checked and left as is: the thread's path is written from the same task-folder value.
Shared project terminals already get SIGHUP, because node-pty's default kill signal is
SIGHUP.

### Integration through `7d8c03fd99` (2026-11-25)

The merge had 56 conflicted files and no feature collision beyond the decisions above.
Every workspace package and app typechecks. Formatting, lint, knip and the translation
check pass.

Web unit tests pass (6,239). The four browser shards pass 1,766 of 1,767; the file
preview upward-drag case fails on pure upstream. Mobile passes 3,992; desktop 1,341 with
one skipped; client-runtime 2,781; contracts 283; shared 2,099 with five skipped; evals
1,055. Provider packages pass apart from the ACP Registry readiness-version and OpenCode
in-place upgrade tests, which fail identically at the pre-merge fork. Orchestration passes
all 3,712 server tests; outside it 8,030 of 8,048 pass with 17 skipped, and the background
Git fetch case fails identically at the pre-merge fork.

The preservation audit reports 48 files, 117 upstream lines and 74 fork lines. Every
line was classified by hand as ported, decision, superseded or noise; translation catalog
entries are reordering and trailing-comma artifacts, or keys for upstream copy in screens
the fork rewrote. No line was lost. Per-category counts were not tallied.

The per-tool MCP inventory differs from the fork only in upstream's `t3_workflow` (+211
bytes) and `pull_request_review` (+135) descriptions; the list is 111 tools and 107,533
bytes. Registration checks retain every fork RPC method, settings field, provider driver
and feature migration.

An isolated worktree server applied core migrations 111–118 to a pruned copy of real
data, ran the feature migrations through 20, reported ready, and refused unauthenticated
WebSocket-ticket and pairing-token requests (HTTP 401); it was then stopped. No
real-client visual pass, native device build, paid model eval or real provider turn was
run.

### Review (2026-11-25)

Opus 5.5 and Gemini 4 Neon reviews found these, all fixed with tests where behavioral:

- **Terminal writes:** the fork's project terminal write borrowed upstream's data field,
  whose non-empty check upstream moved to a struct filter, so empty writes passed.
- **Plugin panels:** the add-surface button and Mod+T ignored pinned plugin panels.
- **Command palette:** upstream's palette thread actions listed the fork's
  thread-resources item as a dead row; the chat header's copy of it did nothing either.
- **Sidebar drag:** the floating notification bell now hides during a drag toward an
  open sidebar, and the titlebar leaves no bell gap while an open sidebar is dragged shut.
- **Usage, archives:** the two decisions above.
- **Fixture:** the upgrade-preservation fixture adds upstream's `fork_run_ids_json` for its
  migration-66 writes.

Known gaps: a release that cannot start Git in any candidate folder marks the archive
released and leaves its refs; a folder that now holds a different repository leaves them
too. A database copied into a dev worktree that shares the live repository can release
refs the live install still uses. The OMP adapter gap above remains.
