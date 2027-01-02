# last-call

Finds out which AWS resources are safe to delete by switching them off for a while, listening for anything that breaks, and switching them back on.

## Language

**Trial**:
One full run against one resource, from saving its settings to reporting a recommendation.
_Avoid_: Test, experiment, run

**Outage**:
The period within a trial when the resource is switched off.
_Avoid_: Downtime, pause

**Snapshot**:
The resource's original settings, saved before the outage so they can be put back exactly.
_Avoid_: Backup, saved state

**Switch**:
The one setting last-call changes to turn a resource off and on: a function's concurrency or a schedule's state.
_Avoid_: Toggle, flag

**Restore timer**:
A timer separate from the trial that ends the outage even if everything else fails.
_Avoid_: Watchdog, failsafe

**Blocked call**:
An attempt to use the resource that was refused because of the outage.
_Avoid_: Throttle, rejected request

**Restored**:
How a trial ends when the resource is confirmed to be switched back on as the snapshot recorded.
_Avoid_: Recovered, reverted

**Handed over**:
How a trial ends when someone else changed the resource's switch or deleted the resource, so last-call alerts and leaves it alone.
_Avoid_: Aborted, drifted

**Recommendation**:
The conclusion of a trial: keep, delete candidate or inconclusive.
_Avoid_: Verdict, result

**Delete candidate**:
A resource whose outage finished without anything breaking. It is never proof that deletion is safe.
_Avoid_: Unused, dead, safe to delete

**Confidence**:
How strongly silence supports a delete candidate: low, medium or high.
_Avoid_: Score, certainty
