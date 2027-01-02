# Step 1: core logic

Save, switch off, restore and decide, for one **trial** against one resource. Terms are defined in [GLOSSARY.md](../GLOSSARY.md).

## Scope

- Lambda functions and EventBridge Scheduler schedules. Older EventBridge scheduled rules wait for a later version.
- TypeScript on Node 24, tested with Node's built-in test runner. TypeScript is used only for type checking.
- No AWS calls. In-memory fakes stand in for AWS and the database.

Out of scope: finding unused resources, watching CloudWatch, creating the restore timer, retries, sending alerts, deploying. The core takes watch results and the restore timer's deadline as input, and returns alerts for the caller to send.

## Operations

Each operation can be called on its own, so a later workflow can run them separately and a timer can run restore alone. Trial state lives in the database, not in memory.

### Save

Takes the snapshot and starts the trial. Refuses if:

- another trial is open anywhere in the project
- the resource is already off (Lambda concurrency is 0, or the schedule is disabled)
- the resource is not tagged exactly `last-call: allowed`

Schedules cannot be tagged, so their schedule group's tag is checked. last-call's own resources are tagged `last-call: internal`, so they are always refused.

The snapshot must tell "no concurrency limit" apart from a number. For schedules it holds every field, because `UpdateSchedule` resets any field left out.

### Switch off

Records "switching off" before calling AWS, so a crash in between can still be restored. Then sets concurrency to 0, or disables the schedule and leaves its other fields unchanged.

Refuses if:

- there is no snapshot or no restore timer
- the restore deadline has passed
- a restore has started or the trial has ended
- the `allowed` tag is gone
- someone changed the switch after the snapshot, because restoring would overwrite their change

Whatever runs it must stop it well within 1 minute. Restore relies on a crashed switch-off having no effect after that.

### Restore

Makes one attempt and is safe to repeat. Does not require the tag, so removing it mid-trial cannot leave a resource stuck off.

| What it finds | What it does | Trial |
|---|---|---|
| Our off switch is untouched | Puts the switch back, keeps anyone else's edits and alerts about them | Restored |
| The switch already matches the snapshot | Changes nothing | Restored |
| Someone set the switch to something else | Leaves it alone and alerts | Handed over |
| The resource was deleted | Alerts | Handed over |
| A switch-off may still be running (unfinished and under 1 minute old) and the switch is not off | Reports that it should be tried again | Stays open and blocks new trials |
| The attempt fails, or the check afterwards does not match | Reports the failure | Stays open and blocks new trials |

It reads the resource again afterwards to confirm the switch is back on.

### Decide

The first matching rule wins:

1. Any blocked call: **keep**, even if the trial was handed over.
2. Handed over, outage length unknown, watch data missing, new errors elsewhere, or no scheduled run due during the outage: **inconclusive**, with the reason and any errors listed.
3. Otherwise: **delete candidate**.

The outage length is unknown if nothing was switched off, switch-off crashed, or someone switched the resource back on early. Otherwise a short silence could be reported as a long one.

Confidence in a delete candidate depends on the actual outage length:

- **Low:** under 1 hour, and always for schedules
- **Medium:** 1 hour to under 1 day
- **High:** 1 day or more

Every report says how long the outage lasted and warns that events may have been lost ([ADR 0001](adr/0001-allow-trials-that-can-lose-events.md)).

## Tests

Tests call the four operations from the outside and never check internals. They must cover:

- every refusal listed above
- every row of the restore table, for both resource types where it applies
- a function with no concurrency limit going back to no limit
- a crash before and after each AWS call, followed by a restore
- running restore twice
- a late switch-off after a restore
- every decision rule, and the confidence cutoffs at exactly 1 hour and 1 day

## Known limits

- An edit made between an operation's read and its write, in switch off or restore, could be overwritten. AWS offers no conditional update here.
- A switch-off that somehow takes effect more than 1 minute after it started could leave the resource off with its trial ended. The step 4 crash tests should target this.
- Fakes prove our logic, not how AWS behaves.

## To check in later steps

- **Early in step 2:** concurrency can be set to 0 in this project, whose total limit is 10.
- **Step 3:** the function that runs switch off needs a timeout of 30 seconds or less, and restore must be retried for longer than 1 minute.
- **Step 3:** IAM must allow restore on a resource whose tag was removed.
- Restoring a limit such as 5 probably cannot be tested on real AWS here, because AWS requires some concurrency to stay unreserved.
