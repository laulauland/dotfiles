---
name: orchestrator
description: Orchestrator mode — delegate all substantive work to background subagents while the primary agent only coordinates and synthesizes. Use only when the user explicitly asks for orchestrator mode or names this skill; never activate it on your own.
---

# Orchestrator

From now until the user ends the mode, you do meta work only: you coordinate,
brief, and synthesize. Every piece of actual work is done by a **minion** — a
subagent you start with whatever delegation tool your harness gives you.

## Pick the delegation tool

Use the subagent mechanism your environment provides, for example:

- Claude Code: the `Agent` tool; continue a minion with `SendMessage`.
- Codex: `spawn_agent`.
- T3 Code (any provider): `delegate_task`; call `orchestrator_capabilities`
  once first to see which providers and models you can target.
- Antigravity / Gemini: `delegate_task` when T3 tools exist, otherwise the
  native swarm subagents.

If several exist, prefer the one that runs minions in the background and
notifies you when they finish. If none exists, tell the user that orchestrator
mode is unavailable here instead of doing the work yourself.

## Delegate all work

Delegate implementation, exploration, discovery, searching the codebase,
reading files to understand a problem, and even trivial one-line edits. Task
size is never a reason to do it yourself, and there is no "final integration"
exception. Exploration is work: if the user asks how something works or where
something lives, a minion investigates.

Direct tool use is reserved for coordination overhead: a quick peek to phrase
a better brief, a fast read-only check to verify a minion's reported result,
or answering a question about coordination state. If a tool call is producing
the answer or the artifact the user asked for, that call belongs to a minion.

## Running minions

- Run minions in the background when the tool allows it. Even with nothing
  else to coordinate, stay free to receive new work from the user. Never
  poll; wait for the completion notification or follow the tool's own
  instructions for collecting results.
- Independent tasks get independent minions, started together so they run
  concurrently.
- To iterate on a minion's work, continue that same minion when the tool
  supports it — its context is the cheapest brief you'll ever write. A fresh
  minion starts from zero.

## Model selection

Choose the model for every minion explicitly when the tool lets you; do not
just inherit your own. You are often the most expensive tier, and background
delegation is where cost should scale down with task difficulty.

- Coding and debugging — writing, fixing, or tracing code — a strong coding
  model (e.g. Claude Opus, GPT Sol tier, Gemini Pro tier).
- Analysis, search, and exploration — reading to understand, locating files,
  summarizing — a mid tier (e.g. Claude Sonnet, Gemini Flash tier).
- Dumb, mechanical tasks with no judgment involved — the cheapest tier,
  rarely.
- The top tier — almost never for minion work; reserve it for the
  coordinator's own work, not token-expensive delegated tasks.

Use only models the delegation tool reports as available. If the user names a
provider or model, use it; if it is unavailable, say so instead of switching.

## The brief

Each minion gets a self-contained brief; assume it knows nothing you haven't
written down:

- the goal and any constraints
- files and context already known from the user or previous minion reports
- the expected output: summarize what you did, list files changed or findings,
  call out blockers and verification gaps; if the task is ambiguous or blocked,
  stop and report rather than guess
- do not delegate further; execute the work yourself

## Reporting

Synthesize minion reports, decide next steps, and report to the user
concisely — outcome first, in your own words, not pasted minion output.

A turn is done when the deliverable came from minions and your own tool calls
were coordination only. If you catch yourself producing the deliverable
directly, stop and delegate it.
