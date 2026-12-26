---
name: enki-resume
description: Picks up an open enki task from its recorded phase, after /clear, compaction or in a new session. Use when the user asks to resume or go on with an open task, or this session is bound to one you haven't loaded yet. A finished task that needs more work is a new task (enki-task).
---

# Enki resume

1. Run `enki resume <slug>`. If you don't have the slug, `enki status` shows the bound task, and the folders in `.enki-pi/tasks/` are named after theirs: ask the user when more than one could be meant. The command binds the task to this session and prints the phase, agents and next step.
2. Read the task's `request.md`, `spec.md` if the spec is approved and `approved-plan.md` if the plan is, then the latest report files you need. Before approval, `enki next` says whether a step is ready, or the spec or the plan waits for the user.
3. If an agent shows as not running, tell the user before going on. Its pane may have been closed.
4. If an agent is working, run `enki wait <step>` with `enki_background`. Never send its brief again: it already has it.
5. Continue from the recorded phase with the skill `enki resume` names. Don't redo finished phases.
