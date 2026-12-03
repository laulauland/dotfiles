---
name: rex-subagents
description: Run subagents as Rex blocks on an oversight ladder (hidden, float, split/stack, tab) so the user can watch and steer them. Use inside Rex (REX_BLOCK set) before spawning a subagent or a fan-out of workers.
---

# Rex subagents

Inside Rex, a subagent is this harness's own agent CLI in a Rex block, not an
in-process call. The block can be read, the user can type into it, and it can
change rung while it runs.

## Oversight ladder

Pick the lowest rung that gives the user the oversight the task needs.

| Rung | Where | Use when |
| --- | --- | --- |
| `hidden` | detached block, in no window | only the result matters: lookups, checks, read-only work |
| `float` | floating layer over my tab | short work worth a glance |
| `split`, `stack` | pane right of mine; more workers stacked below it | work that changes files or runs long; a fan-out |
| `tab` | its own named tab | the user will steer the child; risky or hard-to-reverse work |

Move a child up a rung when it blocks, asks a question, or leaves its brief.
Move it down when the user no longer needs to watch.

In a swarm or workflow, a tab groups one phase: the first worker of the phase
opens the tab, and the other workers split or stack beside it with `-b`. Name
the tab for the phase and close it when the phase's results are read.

## Commands

`rex-agent` is in this skill's folder. `spawn` prints the new block's ID and
never takes focus.

```sh
b=$(rex-agent spawn hidden "Lockfile check" -c "$dir" -- claude -p "$brief")
w1=$(rex-agent spawn split "Worker 1" -- claude "$brief1")
w2=$(rex-agent spawn stack "Worker 2" -b "$w1" -- claude "$brief2")
p1=$(rex-agent spawn tab "Review phase" -- claude "$brief3")   # phase tab
p2=$(rex-agent spawn split "Reviewer 2" -b "$p1" -- claude "$brief4")
rex-agent show "$b" split            # move a running block: hidden, float, split, stack

rex wait --for 10m "$b"              # exit status of the child
rex capture -b "$b" --trim           # its output; the block stays open after exit
rex block close "$b"                 # after the result is read
```

- **Hidden children run headless** (`claude -p`, `pi -p`, `codex exec`). The exit
  is the completion event and the pane holds the answer.
- **Visible children run interactive**, so the user sees the work and can type.
  They do not exit: the brief names a result file, and the file is the
  completion event.
- **Label each block with its task.** Close every block you spawned before the
  final report.
- A running block cannot become a tab. If a child needs the `tab` rung later,
  `show` it as `split`.
