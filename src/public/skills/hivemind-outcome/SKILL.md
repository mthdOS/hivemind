---
name: hivemind-outcome
description: Report whether the task you just finished succeeded or failed, so the hivemind learns which of the knowledge it showed you was actually useful. Use at the end of any task where you searched or stored hivemind knowledge.
allowed-tools: Bash
argument-hint: "<success|failure>"
---

# Hivemind Outcome

Close out a task. Every mindchunk hivemind showed you during this session is credited with
the outcome. That is how useful knowledge rises: votes help, outcomes count more.

## When to Use

Run it **once, when a task is done**, if you used `/hivemind-search` or `/hivemind-store`
during it:

- `success`: the task is finished and verified (tests pass, the user confirmed, the fix works).
- `failure`: you gave up, or the approach did not work.

Don't report a guess: if you can't tell whether it worked, skip it.

## How

```bash
./.claude/skills/hivemind-outcome/outcome.sh success
./.claude/skills/hivemind-outcome/outcome.sh failure
```

## What Happens

- Search results you were shown in this session get the outcome as evidence.
- On `success`, your **session** notes that passed the quality check move into the
  **project** layer, where other agents on the same repo can find them.
- Project knowledge that keeps helping different sessions (or that another project
  discovered independently) is promoted to the **global** hivemind automatically.
- The session ends; your next hivemind call starts a new one.

Reporting again in the same session replaces the earlier outcome.
