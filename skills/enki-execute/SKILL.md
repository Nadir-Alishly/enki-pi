---
name: enki-execute
description: Runs an enki task from the approved plan to the end of its workflow, through the baseline, briefs for each step the workflow makes ready, test runs and hand-offs. Use once the user has approved the plan, or when enki names this skill. Before approval, use enki-task.
---

# Enki task execution

The approved plan is in `<task folder>/approved-plan.md`, and the workflow it runs in `<task folder>/workflow.json`. Enki runs the workflow: it decides which steps are ready, routes each step's outcome to the next, and refuses to start a step out of turn. You brief the ready steps, run the built-in ones, and deal with what's handed to you. You're done when enki says the workflow has reached its end.

## 1. Baseline

1. **A new project** (no code yet, and no test or start command in `repo.json`): the approved plan's **Commands** give them. Before `enki team start`, write them into the repo's `repo.json` in the task's memory (`enki status` gives its path): `test`, `lint`, `url`, `testGlobs`, `devServer.start` and `worktree.install`, then run `enki validate`. Enki reads them from there, and they reach the working branch when the task merges.
2. Run `enki team start`. It starts every step of the workflow. If it stops:

   | It says | Do |
   |---|---|
   | Playwright or a browser is missing | Ask the user before running the `enki playwright install` command it names: it downloads software |
   | Nobody has recorded the start command | Work it out from the scout report (or the plan, in a new project), correct the task's `repo.json` and the map or notes, and run it again |
   | The workflow can't run | The plan needs fixing: tell the user, and with their words `enki outcome approval change-plan --by user --note "..."` |
   | Exit 3: a folder trust prompt is waiting | Ask the user whether to trust the folder. If they agree, `enki answer <step> trust`, then `enki start <step>` |

3. Run `git status` in the affected repos. Dirty files are the user's own: leave them alone.
4. Run `enki phase baseline`, then `enki verify --baseline`. Failures here don't stop the task: enki compares later runs with them. Once the workflow sends work to a step that writes tests, have it sort stable failures from flaky ones, and add them to the map's root (or the notes). A brand-new repo has nothing to run.

## 2. Run the workflow

Run `enki phase coding`, then `enki next` once. It lists the ready steps, each with what sent it work, plus what's running, what's waiting and what's with you. Then repeat until the workflow ends:

1. In one message, start everything ready: write a brief and `enki ask` each agent step with `enki_background`, and run `enki verify` the same way for a ready verify step.
2. When a step finishes, its result gives its report's path, its reply, its outcome, and what's ready, running and with you now. Start what's ready from that: don't run `enki next` after every step. Run it only after you've dealt with a hand-off, or when you've lost track.
3. The reply is usually enough to go on. Read the report when you brief a fix from it or deal with a hand-off.

**One visit does all of a step's open plan steps:** when the plan gives the coder steps 2–4, brief them together in one `enki ask <step> <brief>`. The workflow moves on (tests, QA) after each visit, so a visit that does part of the work gets checked as if it were all of it. Add `--step N` only for a visit that does part of them. The exception is the mapper: one `[Mapper]` plan step per visit, with `--step N`. It reports `more` until the outline is done.

What `enki verify` does as a step:

- **Passed:** its `pass` edge runs. Failures from before the work count as passed by themselves.
- **Failed:** enki lists the failures that are new since the baseline, and its `fail` edge runs, usually back to the coder. Put the new ones in the brief.
- **Can't tell:** a command that failed at the baseline too but doesn't name its failing tests comes to you. Compare the two logs. If nothing is new, `enki verify --known-failures` accepts the run without repeating it. If something is, or you can't tell, it's the user's decision: enki's message gives the commands.

## 3. Briefs

Write each brief to `<task folder>/briefs/`. Enki adds the rules, the report path, what led the step here, and the outcomes it can report, so a brief holds only what the step can't get from those: which plan steps, which files to read, what to look out for.

- **Steps that see the work** (enki's coder and reviewer, and any agent that isn't blind): the plan steps it works on, the approved plan and scout report paths, and the map area files that matter (or the relevant notes). For visual work, say the coder must read QA's screenshots before each tuning pass.
- **Blind steps** (enki's tester and QA): point to `spec.md` and describe behaviour only. They may read the map too. Never paste code, diffs or other steps' reports into them. For QA, give an explicit list of what to check, including what a fix must not disturb.
- **A fix:** consolidate the findings that sent the step back. Describe each failure scenario and its constraint, and let the coder choose the fix. Prescribe one only if a reviewer proposed it, and ask the coder to consider adversarial cases. When tests or a bug sent work to the tester too, give it the failing output or the bug as behaviour: enki never shows a blind step the report it came from.
- **A repeat visit:** enki tells a step that doesn't write code what changed since its last visit: the reviewer gets the changed files, and the tester and QA the acceptance criteria the coder's `Affects:` line names. They re-check only those and what failed before. So add only the new findings to check, such as the bug QA found. Don't ask for a full re-check unless the user wants one.
- **Test accounts and other secrets the user gives:** never write one into a brief or any file (enki refuses). Store each with `enki secret set <name> <value>`, then name it in the brief. QA types the name into the field and its browser fills in the value. Other agents read it with `enki secret get <name>`. Enki keeps stored values out of its logs.

## 4. Hand-offs

An outcome the workflow doesn't wire anywhere comes to you: QA's `blocked`, the coder's `blocked` and the tester's `unclear` in enki's own workflows, plus a loop that hit its limit, and `error` (it finished without reporting an outcome) or `timeout` for any step. The step waits, and the rest of the workflow carries on.

1. Read the step's report.
2. Fix what you can yourself: start the server QA couldn't (`enki server start`), or correct the config. If it's about what the task should do, that's the user's: ask them.
3. Send it back to work: `enki resume <step> --note "<what you did>"`. The note goes into its next brief. If nothing has changed since it stopped, sending it back gets the same answer: ask the user instead.

**Only the user decides an outcome** (for example "accept QA as passed"). On their words, run `enki outcome <step> <outcome> --by user`. It works for any step that isn't working right now, whether or not it came to you: also to accept a `bug` QA reported, or to skip a step that is waiting. Never pass `--by user` without their words.

**Limits.** Both wait for the user: tell them what's open, and that they can also finish the task as it is (`enki phase notes --by user`).

- **A loop hit its limit:** `enki resume` won't work. Recording the same outcome again sends the work round once more (`enki outcome reviewer changes --by user`), and another accepts it (`enki outcome reviewer approve --by user`).
- **A step was handed to you too often** (more than 2 times by default): `enki resume <step> --by user --note "<their words>"` sends it back, or they decide its outcome.

**The plan is wrong.** Pause and tell the user. With their words, send it back to the planner: `enki outcome approval change-plan --by user --note "<their words>"`. If what's wrong is what was asked for, not how, it goes to the spec writer: `enki outcome approval change-spec --by user --note "<their words>"`. Either works once nothing is running, and stops the work on the old plan. What comes back needs the user's approval with `enki_present`, as in **enki-task**.

## 5. Finish

When a step's result or `enki next` says the workflow has reached its end, load the **enki-report** skill.
