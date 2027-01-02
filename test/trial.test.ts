import assert from 'node:assert/strict'
import { test } from 'node:test'
import { save } from '../src/trial.ts'
import { fn, schedule, setup } from './fakes.ts'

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
