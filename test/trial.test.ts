import assert from 'node:assert/strict'
import { test } from 'node:test'
import { save, switchOff } from '../src/trial.ts'
import { fn, HOUR, schedule, setup } from './fakes.ts'

for (const resource of [fn, schedule]) {
  test(`save starts a trial on an allowed ${resource.type}, and blocks a second trial`, async () => {
    const { deps } = setup()
    await save(deps, 't1', resource)
    await assert.rejects(save(deps, 't2', fn), { reason: 'trial-open' })
    await assert.rejects(save(deps, 't3', schedule), { reason: 'trial-open' })
  })
}

for (const tag of [undefined, 'internal', 'Allowed']) {
  test(`save refuses a resource tagged ${tag}`, async () => {
    const { deps, aws } = setup()
    aws.functions.set('report', { concurrency: null, tag })
    if (tag) aws.groupTags.set('nightly', tag)
    else aws.groupTags.delete('nightly')
    await assert.rejects(save(deps, 't1', fn), { reason: 'not-allowed' })
    await assert.rejects(save(deps, 't1', schedule), { reason: 'not-allowed' })
  })
}

test('save refuses a resource that is already off', async () => {
  const { deps, aws } = setup()
  aws.functions.set('report', { concurrency: 0, tag: 'allowed' })
  aws.schedules.get('nightly/cleanup')!.State = 'DISABLED'
  await assert.rejects(save(deps, 't1', fn), { reason: 'already-off' })
  await assert.rejects(save(deps, 't1', schedule), { reason: 'already-off' })
})

test('save refuses a schedule that does not exist', async () => {
  const { deps } = setup()
  await assert.rejects(save(deps, 't1', { type: 'schedule', group: 'nightly', name: 'gone' }), { reason: 'not-found' })
})

test('switchOff sets concurrency to 0', async () => {
  const { deps, clock, concurrency } = setup()
  await save(deps, 't1', fn)
  await switchOff(deps, 't1', clock.time + HOUR)
  assert.equal(concurrency(), 0)
})

test('switchOff disables a schedule and leaves its other fields unchanged', async () => {
  const { deps, clock, schedule: current } = setup()
  await save(deps, 't1', schedule)
  await switchOff(deps, 't1', clock.time + HOUR)
  assert.deepEqual(current(), {
    State: 'DISABLED',
    ScheduleExpression: 'rate(5 minutes)',
    Description: 'Deletes old files',
    Target: { Arn: 'cleanup-target', RoleArn: 'cleanup-role' },
  })
})

test('switchOff refuses without a snapshot', async () => {
  const { deps, clock } = setup()
  await assert.rejects(switchOff(deps, 't1', clock.time + HOUR), { reason: 'no-snapshot' })
})

for (const [name, restoreAt, reason] of [
  ['without a restore timer', () => undefined, 'no-restore-timer'],
  ['with an invalid restore timer', () => NaN, 'no-restore-timer'],
  ['once the restore deadline is reached', (now: number) => now, 'deadline-passed'],
] as const) {
  test(`switchOff refuses ${name}`, async () => {
    const { deps, clock, concurrency } = setup()
    await save(deps, 't1', fn)
    await assert.rejects(switchOff(deps, 't1', restoreAt(clock.time)), { reason })
    assert.equal(concurrency(), null)
  })
}

test('switchOff refuses if the deadline passes while it is checking', async () => {
  const { deps, aws, clock, concurrency } = setup()
  await save(deps, 't1', fn)
  aws.after.getConcurrency = () => { clock.time += 2 * HOUR }
  await assert.rejects(switchOff(deps, 't1', clock.time + HOUR), { reason: 'deadline-passed' })
  assert.equal(concurrency(), null)
})

test('switchOff refuses if the allowed tag is gone', async () => {
  const { deps, aws, clock, concurrency } = setup()
  await save(deps, 't1', fn)
  delete aws.functions.get('report')!.tag
  await assert.rejects(switchOff(deps, 't1', clock.time + HOUR), { reason: 'not-allowed' })
  assert.equal(concurrency(), null)
})

for (const changed of [0, 7]) {
  test(`switchOff refuses if someone set concurrency to ${changed} after the snapshot`, async () => {
    const { deps, aws, clock, concurrency } = setup()
    await save(deps, 't1', fn)
    aws.functions.get('report')!.concurrency = changed
    await assert.rejects(switchOff(deps, 't1', clock.time + HOUR), { reason: 'changed-since-snapshot' })
    assert.equal(concurrency(), changed)
  })
}

test('switchOff refuses to run twice', async () => {
  const { deps, clock } = setup()
  await save(deps, 't1', fn)
  await switchOff(deps, 't1', clock.time + HOUR)
  await assert.rejects(switchOff(deps, 't1', clock.time + HOUR), { reason: 'already-started' })
})

test("switchOff refuses if the allowed tag is gone from a schedule's group", async () => {
  const { deps, aws, clock, schedule: current } = setup()
  await save(deps, 't1', schedule)
  aws.groupTags.delete('nightly')
  await assert.rejects(switchOff(deps, 't1', clock.time + HOUR), { reason: 'not-allowed' })
  assert.equal(current()!.State, 'ENABLED')
})
