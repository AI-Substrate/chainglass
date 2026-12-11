---
name: chainglass
description: Send things to Jordan's chainglass web UI from any repo on this machine with the `cg` CLI — clip a piece of text so he can copy it from the clips popover, or add, read and edit items in the workspace scratchpad (markdown checklists, notes, plans, HTML pages) that he sees live beside the terminal. Use when the user says "add that to the scratchpad", "put it in chainglass", "make a checklist / list we can work through", "update the scratchpad", "clip that", "send that to chainglass", or can't copy text out of the terminal.
---

# chainglass — clips and scratchpad

Jordan runs chainglass (a web UI over his tmux terminals). The `cg` CLI lets you put things in front
of him there. It talks to the chainglass server running on this machine using a local token, so it
works from any repo or worktree on this machine and nowhere else.

**Invoke it by its full path** (there is no reliable global `cg`). Define a shell function first in the
same command; do NOT put it in a variable like `CG="node …"`, because zsh does not split `$CG` into
words and every call fails with "no such file or directory":

```bash
cg() { node /Users/jordanknight/substrate/chainglass/apps/cli/dist/cli.cjs "$@"; }
```

Each tool call runs in a fresh shell, so define `cg` again in every command that uses it.

If a command says no server was found, chainglass isn't running: tell Jordan, don't retry in a loop.

## Clips — text he needs to copy

He often can't copy text out of a terminal. A clip shows up instantly in the clips list above his
terminal, newest first, with a copy button and selectable text. Clips are global and kept until he
deletes them.

```bash
cg clip "the exact text"              # short text
some-command | cg clip                 # from stdin (multi-line is fine)
cg clip --source my-seat "..."          # label who sent it (default: $PIJ_SEAT_ID or folder name)
```

Use it for commands, paths, URLs, tokens of output he asked for — anything he will paste elsewhere.

### Removing clips

List clips to find ids, then delete specific clips or clear a batch:

```bash
cg clips list                          # newest first: id, time, source, first line
cg clips list --source my-seat         # filter by source (--json for machine output)
cg clips rm <id> [<id>...]             # delete specific clips
cg clips rm --all                      # delete all clips (only when asked)
cg clips rm --all --source my-seat     # delete all clips from one source
```

## Scratchpad — living documents you work through together

Each workspace has a scratchpad: markdown or HTML items he opens beside the terminal, shared by all
worktrees of that workspace (never across workspaces). Items are real files under
`~/.chainglass/scratch/<workspace>/`, so **you edit them with your normal file-edit tools**, and his
view refreshes live when you save. He can also edit them (rich text) and tick checkboxes; re-read the
file before editing if time has passed.

```bash
cg scratch add --title "Release checklist" --description "what's left before Friday" <<'EOF'
- [ ] fix the upload hang
- [ ] rebuild prod
EOF
# prints:  sp-0007  /Users/jordanknight/.chainglass/scratch/<workspace>/sp-0007.md

cg scratch list                 # id, title, updated — for the workspace of the current directory
cg scratch get sp-0007          # print the content
cg scratch path sp-0007         # print the file path, then edit that file directly
cg scratch rm sp-0007           # delete (only when asked)
# any command: --workspace <slug> to target another workspace; --json for machine output
```

- **Checklists:** use GitHub task lists (`- [ ]` / `- [x]`). To check an item off, edit the file and
  change `[ ]` to `[x]` — he sees it tick. Keep one item per line; don't reformat lines you aren't
  changing, so his view and his own edits stay stable.
- **HTML:** `--html` (or content starting with `<!doctype html` / `<html`) makes an HTML item: a single
  self-contained page, scripts allowed, rendered in a sandbox. It cannot call chainglass or read his
  session. Every save reloads the page.
- **Find before you add:** if he says "update the scratchpad" or names an item, `list` and edit the
  existing item rather than adding a duplicate.

## When to use which

| He says / needs | Do |
|---|---|
| "clip that", "send me that", can't copy from the terminal | `cg clip` |
| "add that to the scratchpad", "make a list we can work through", "keep notes of this" | `cg scratch add`, then edit by path |
| "tick off X", "update the list" | edit the item's file by path |
