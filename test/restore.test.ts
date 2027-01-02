import assert from 'node:assert/strict'
import { test } from 'node:test'
import { restore, save, switchOff } from '../src/trial.ts'
import type { Resource } from '../src/trial.ts'
import { fn, HOUR, MINUTE, schedule, setup } from './fakes.ts'

const crash = () => { throw new Error('crash') }

async function midOutage(resource: Resource, concurrency: number | null = null) {
  const world = setup()
  world.aws.functions.get('report')!.concurrency = concurrency
  await save(world.deps, 't1', resource)
  await switchOff(world.deps, 't1', world.clock.time + HOUR)
  return world
}

for (const original of [null, 5]) {
  test(`restore puts a concurrency of ${original} back, and frees the next trial`, async () => {
    const { deps, concurrency } = await midOutage(fn, original)
    assert.deepEqual(await restore(deps, 't1'), { outcome: 'restored', alerts: [] })
    assert.equal(concurrency(), original)
    await save(deps, 't2', fn)
  })
}

test('restore puts a schedule back exactly', async () => {
  const before = setup().schedule()
  const { deps, schedule: current } = await midOutage(schedule)
  assert.deepEqual(await restore(deps, 't1'), { outcome: 'restored', alerts: [] })
  assert.deepEqual(current(), before)
})

test('restore keeps an edit made to a schedule mid-trial, and alerts', async () => {
  const { deps, schedule: current } = await midOutage(schedule)
  current()!.ScheduleExpression = 'rate(1 hour)'
  assert.deepEqual(await restore(deps, 't1'), { outcome: 'restored', alerts: ['edited-by-someone-else'] })
  assert.equal(current()!.State, 'ENABLED')
  assert.equal(current()!.ScheduleExpression, 'rate(1 hour)')
})

test('restore works after the allowed tag is removed', async () => {
  const { deps, aws, concurrency } = await midOutage(fn)
  delete aws.functions.get('report')!.tag
  assert.equal((await restore(deps, 't1')).outcome, 'restored')
  assert.equal(concurrency(), null)
})

test('restore accepts a resource someone already switched back on', async () => {
  const lambda = await midOutage(fn, 5)
  lambda.aws.functions.get('report')!.concurrency = 5
  assert.deepEqual(await restore(lambda.deps, 't1'), { outcome: 'restored', alerts: [] })

  const scheduled = await midOutage(schedule)
  scheduled.schedule()!.State = 'ENABLED'
  assert.deepEqual(await restore(scheduled.deps, 't1'), { outcome: 'restored', alerts: [] })
})

test('restore hands over when someone changed the switch to another value', async () => {
  const { deps, aws, concurrency } = await midOutage(fn)
  aws.functions.get('report')!.concurrency = 7
  assert.deepEqual(await restore(deps, 't1'), { outcome: 'handed-over', alerts: ['switch-changed-by-someone-else'] })
  assert.equal(concurrency(), 7)
  await save(deps, 't2', fn)
})

test('restore hands over a resource someone else switched off before last-call did', async () => {
  const { deps, aws, concurrency } = setup()
  await save(deps, 't1', fn)
  aws.functions.get('report')!.concurrency = 0
  assert.deepEqual(await restore(deps, 't1'), { outcome: 'handed-over', alerts: ['switch-changed-by-someone-else'] })
  assert.equal(concurrency(), 0)
})

for (const resource of [fn, schedule]) {
  test(`restore hands over a deleted ${resource.type}`, async () => {
    const { deps, aws } = await midOutage(resource)
    aws.functions.clear()
    aws.schedules.clear()
    assert.deepEqual(await restore(deps, 't1'), { outcome: 'handed-over', alerts: ['resource-deleted'] })
  })
}

test('restore ends a trial that never switched anything off', async () => {
  const { deps } = setup()
  await save(deps, 't1', fn)
  assert.deepEqual(await restore(deps, 't1'), { outcome: 'restored', alerts: [] })
})

test('restore refuses an unknown trial', async () => {
  await assert.rejects(restore(setup().deps, 't1'), { reason: 'no-snapshot' })
})

test('repeating restore returns the same answer and leaves later changes alone', async () => {
  const { deps, aws, concurrency } = await midOutage(fn)
  const first = await restore(deps, 't1')
  aws.functions.get('report')!.concurrency = 0
  assert.deepEqual(await restore(deps, 't1'), first)
  assert.equal(concurrency(), 0)
})

test('restore does not hand over while a switchOff may still land', async () => {
  const { deps, aws, clock } = setup()
  await save(deps, 't1', fn)
  aws.before.setConcurrency = crash
  await assert.rejects(switchOff(deps, 't1', clock.time + HOUR), /crash/)
  aws.functions.get('report')!.concurrency = 7
  await assert.rejects(restore(deps, 't1'), /may still be running/)
  clock.time += MINUTE
  assert.equal((await restore(deps, 't1')).outcome, 'handed-over')
})

for (const later of [0, 7]) {
  test(`an overlapping restore leaves a concurrency of ${later} set after the trial ended`, async () => {
    const { deps, aws, concurrency } = await midOutage(fn)
    aws.before.getConcurrency = async () => {
      await restore(deps, 't1')
      aws.functions.get('report')!.concurrency = later
    }
    assert.deepEqual(await restore(deps, 't1'), { outcome: 'restored', alerts: [] })
    assert.equal(concurrency(), later)
  })
}

test('a failed restore blocks new trials until a later attempt succeeds', async () => {
  const { deps, aws, concurrency } = await midOutage(fn)
  aws.before.setConcurrency = crash
  await assert.rejects(restore(deps, 't1'), /crash/)
  await assert.rejects(save(deps, 't2', schedule), { reason: 'trial-open' })
  assert.equal((await restore(deps, 't1')).outcome, 'restored')
  assert.equal(concurrency(), null)
})

test('a restore that cannot be confirmed fails and keeps the trial open', async () => {
  const { deps, aws } = await midOutage(fn)
  aws.after.setConcurrency = () => { aws.functions.get('report')!.concurrency = 0 }
  await assert.rejects(restore(deps, 't1'), /not confirmed/)
  await assert.rejects(save(deps, 't2', schedule), { reason: 'trial-open' })
  assert.equal((await restore(deps, 't1')).outcome, 'restored')
})

for (const resource of [fn, schedule]) {
  const write = resource.type === 'lambda' ? 'setConcurrency' : 'updateSchedule'
  const get = resource.type === 'lambda' ? 'getConcurrency' : 'getSchedule'
  const tag = resource.type === 'lambda' ? 'getFunctionTag' : 'getScheduleGroupTag'
  const isOn = ({ concurrency, schedule }: ReturnType<typeof setup>) =>
    concurrency() === null && schedule()?.State === 'ENABLED'

  for (const when of ['before', 'after'] as const) {
    for (const method of [tag, get, write] as const) {
      test(`a ${resource.type} is restored when switchOff crashes ${when} ${method}`, async () => {
        const world = setup()
        await save(world.deps, 't1', resource)
        world.aws[when][method] = crash
        await assert.rejects(switchOff(world.deps, 't1', world.clock.time + HOUR), /crash/)
        world.clock.time += MINUTE
        assert.equal((await restore(world.deps, 't1')).outcome, 'restored')
        assert.ok(isOn(world))
      })
    }
    for (const method of [get, write] as const) {
      test(`a ${resource.type} is restored when restore crashes ${when} ${method} and is retried`, async () => {
        const world = await midOutage(resource)
        world.aws[when][method] = crash
        await assert.rejects(restore(world.deps, 't1'), /crash/)
        assert.equal((await restore(world.deps, 't1')).outcome, 'restored')
        assert.ok(isOn(world))
      })
    }
  }

  test(`a ${resource.type} is restored when the confirming read crashes and restore is retried`, async () => {
    const world = await midOutage(resource)
    world.aws.after[write] = () => { world.aws.before[get] = crash }
    await assert.rejects(restore(world.deps, 't1'), /crash/)
    await assert.rejects(save(world.deps, 't2', resource), { reason: 'trial-open' })
    const first = await restore(world.deps, 't1')
    assert.deepEqual(first, { outcome: 'restored', alerts: [] })
    assert.deepEqual(await restore(world.deps, 't1'), first)
    assert.ok(isOn(world))
  })

  test(`a crash during save leaves a ${resource.type} on and the next trial free`, async () => {
    for (const method of [tag, get] as const) {
      const world = setup()
      world.aws.after[method] = crash
      await assert.rejects(save(world.deps, 't1', resource), /crash/)
      assert.ok(isOn(world))
      await save(world.deps, 't2', resource)
    }
  })

  test(`a late switchOff cannot turn a restored ${resource.type} off`, async () => {
    const world = setup()
    await save(world.deps, 't1', resource)
    await restore(world.deps, 't1')
    await assert.rejects(switchOff(world.deps, 't1', world.clock.time + HOUR), { reason: 'restore-started' })
    assert.ok(isOn(world))
  })

  for (const crashes of [false, true]) {
    test(`a ${resource.type} can be restored when switchOff's AWS call lands after a restore attempt${crashes ? ' and then crashes' : ''}`, async () => {
      const world = setup()
      await save(world.deps, 't1', resource)
      world.aws.before[write] = () => assert.rejects(restore(world.deps, 't1'), /may still be running/)
      if (crashes) world.aws.after[write] = crash
      await assert.rejects(switchOff(world.deps, 't1', world.clock.time + HOUR), crashes ? /crash/ : { reason: 'restore-started' })
      await assert.rejects(save(world.deps, 't2', resource === fn ? schedule : fn), { reason: 'trial-open' })
      assert.equal((await restore(world.deps, 't1')).outcome, 'restored')
      assert.ok(isOn(world))
    })
  }

  test(`a ${resource.type} stays on when a restore starts while switchOff is checking`, async () => {
    const world = setup()
    await save(world.deps, 't1', resource)
    world.aws.after[get] = () => restore(world.deps, 't1')
    await assert.rejects(switchOff(world.deps, 't1', world.clock.time + HOUR), { reason: 'restore-started' })
    assert.ok(isOn(world))
  })
}
