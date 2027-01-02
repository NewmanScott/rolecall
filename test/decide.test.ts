import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decide } from '../src/decide.ts'
import type { WatchResults } from '../src/decide.ts'
import { restore, save, switchOff } from '../src/trial.ts'
import type { Resource } from '../src/trial.ts'
import { DAY, fn, HOUR, MINUTE, schedule, setup } from './fakes.ts'

const silence: WatchResults = { blockedCalls: 0, newErrors: [], scheduledRunsDue: 1 }

type World = ReturnType<typeof setup>

async function trial(resource: Resource, watch: WatchResults, { length = MINUTE, during = (_: World) => {} } = {}) {
  const world = setup()
  await save(world.deps, 't1', resource)
  await switchOff(world.deps, 't1', world.clock.time + 2 * DAY)
  world.clock.time += length
  during(world)
  await restore(world.deps, 't1')
  return decide(world.deps, 't1', watch)
}

for (const [length, confidence] of [
  [MINUTE, 'low'], [HOUR - 1, 'low'], [HOUR, 'medium'], [DAY - 1, 'medium'], [DAY, 'high'],
] as const) {
  test(`silence for ${length} ms makes a function a delete candidate with ${confidence} confidence`, async () => {
    const report = await trial(fn, silence, { length })
    assert.equal(report.recommendation, 'delete-candidate')
    assert.equal(report.confidence, confidence)
    assert.equal(report.outageMs, length)
  })
}

test('confidence in a schedule is low however long the outage', async () => {
  const report = await trial(schedule, silence, { length: DAY })
  assert.equal(report.recommendation, 'delete-candidate')
  assert.equal(report.confidence, 'low')
})

test('a blocked call means keep, whatever else happened', async () => {
  const blocked = { blockedCalls: 1 }
  assert.equal((await trial(fn, { ...silence, ...blocked })).recommendation, 'keep')
  assert.equal((await trial(fn, blocked)).recommendation, 'keep')
  assert.equal((await trial(fn, { ...blocked, newErrors: ['checkout failed'] })).recommendation, 'keep')
  const during = ({ aws }: World) => { aws.functions.get('report')!.concurrency = 7 }
  assert.equal((await trial(fn, blocked, { during })).recommendation, 'keep')
})

test('new errors elsewhere are inconclusive, and listed', async () => {
  const report = await trial(fn, { ...silence, newErrors: ['checkout failed'] })
  assert.equal(report.recommendation, 'inconclusive')
  assert.deepEqual(report.reasons, ['new-errors'])
  assert.deepEqual(report.newErrors, ['checkout failed'])
  assert.equal(report.confidence, undefined)
})

for (const missing of ['blockedCalls', 'newErrors', 'scheduledRunsDue'] as const) {
  test(`missing ${missing} is never read as silence`, async () => {
    const report = await trial(schedule, { ...silence, [missing]: undefined })
    assert.equal(report.recommendation, 'inconclusive')
    assert.deepEqual(report.reasons, ['watch-data-missing'])
  })
}

for (const invalid of [NaN, null, -1]) {
  test(`a count of ${invalid} is missing data, not silence`, async () => {
    const count = invalid as number
    assert.deepEqual((await trial(fn, { ...silence, blockedCalls: count })).reasons, ['watch-data-missing'])
    assert.deepEqual((await trial(schedule, { ...silence, scheduledRunsDue: count })).reasons, ['watch-data-missing'])
  })
}

test('a schedule with no run due is inconclusive', async () => {
  const report = await trial(schedule, { ...silence, scheduledRunsDue: 0 })
  assert.equal(report.recommendation, 'inconclusive')
  assert.deepEqual(report.reasons, ['no-run-due'])
})

test('a function does not need scheduled runs', async () => {
  const report = await trial(fn, { blockedCalls: 0, newErrors: [] })
  assert.equal(report.recommendation, 'delete-candidate')
})

test('a handed-over trial without blocked calls is inconclusive, and passes its alerts on', async () => {
  const report = await trial(fn, silence, { during: ({ aws }) => { aws.functions.clear() } })
  assert.equal(report.recommendation, 'inconclusive')
  assert.ok(report.reasons.includes('handed-over'))
  assert.deepEqual(report.alerts, ['resource-deleted'])
})

test('silence is inconclusive when someone switched the resource back on early', async () => {
  const report = await trial(fn, silence, { length: DAY, during: ({ aws }) => { aws.functions.get('report')!.concurrency = null } })
  assert.equal(report.recommendation, 'inconclusive')
  assert.deepEqual(report.reasons, ['outage-length-unknown'])
  assert.equal(report.outageMs, undefined)
})

test('silence is inconclusive when there was no outage', async () => {
  const { deps } = setup()
  await save(deps, 't1', fn)
  await restore(deps, 't1')
  assert.deepEqual((await decide(deps, 't1', silence)).reasons, ['outage-length-unknown'])
})

test('the outage length includes time spent off after a failed restore', async () => {
  const { deps, aws, clock } = setup()
  await save(deps, 't1', fn)
  await switchOff(deps, 't1', clock.time + 2 * DAY)
  clock.time += MINUTE
  aws.before.setConcurrency = () => { throw new Error('throttled') }
  await assert.rejects(restore(deps, 't1'), /throttled/)
  clock.time += DAY
  await restore(deps, 't1')
  assert.equal((await decide(deps, 't1', silence)).outageMs, DAY + MINUTE)
})

test('the outage length stops at a restore that worked but lost its reply', async () => {
  const { deps, aws, clock } = setup()
  await save(deps, 't1', fn)
  await switchOff(deps, 't1', clock.time + 2 * DAY)
  clock.time += MINUTE
  aws.after.setConcurrency = () => { throw new Error('reply lost') }
  await assert.rejects(restore(deps, 't1'), /reply lost/)
  clock.time += DAY
  await restore(deps, 't1')
  assert.equal((await decide(deps, 't1', silence)).outageMs, MINUTE)
})

test('every report warns about lost events', async () => {
  for (const watch of [silence, {}, { blockedCalls: 1 }]) {
    assert.match((await trial(fn, watch)).warning, /events.*lost/i)
  }
})

test('decide refuses until the trial has ended', async () => {
  const { deps } = setup()
  await assert.rejects(decide(deps, 't1', silence), { reason: 'no-snapshot' })
  await save(deps, 't1', fn)
  await assert.rejects(decide(deps, 't1', silence), { reason: 'trial-not-ended' })
})
