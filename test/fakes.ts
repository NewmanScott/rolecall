import type { Aws, Deps, Resource, Schedule, Store, Trial } from '../src/trial.ts'

type Hooks = Partial<Record<keyof Aws, () => unknown>>

/** In-memory AWS. A hook runs once, just before or after the call it is named for; throw in it to simulate a crash. */
export class FakeAws implements Aws {
  functions = new Map<string, { concurrency: number | null; tag?: string }>()
  groupTags = new Map<string, string>()
  schedules = new Map<string, Schedule>()
  before: Hooks = {}
  after: Hooks = {}

  async #call<T>(method: keyof Aws, action: () => T): Promise<T> {
    await this.#fire(this.before, method)
    const result = structuredClone(action())
    await this.#fire(this.after, method)
    return result
  }

  async #fire(hooks: Hooks, method: keyof Aws) {
    const hook = hooks[method]
    delete hooks[method]
    await hook?.()
  }

  getFunctionTag(name: string) {
    return this.#call('getFunctionTag', () => this.functions.get(name)?.tag)
  }

  getScheduleGroupTag(group: string) {
    return this.#call('getScheduleGroupTag', () => this.groupTags.get(group))
  }

  getConcurrency(name: string) {
    return this.#call('getConcurrency', () => this.functions.get(name)?.concurrency)
  }

  setConcurrency(name: string, concurrency: number | null) {
    return this.#call('setConcurrency', () => {
      const fn = this.functions.get(name)
      if (!fn) throw new Error('ResourceNotFoundException')
      fn.concurrency = concurrency
    })
  }

  getSchedule(group: string, name: string) {
    return this.#call('getSchedule', () => this.schedules.get(`${group}/${name}`))
  }

  // Like AWS, replaces the whole schedule: a field left out is lost.
  updateSchedule(group: string, name: string, schedule: Schedule) {
    return this.#call('updateSchedule', () => {
      if (!this.schedules.has(`${group}/${name}`)) throw new Error('ResourceNotFoundException')
      this.schedules.set(`${group}/${name}`, structuredClone(schedule))
    })
  }
}

export class FakeStore implements Store {
  trials = new Map<string, Trial>()

  async create(trial: Trial) {
    if (this.trials.has(trial.id)) throw new Error(`Trial ${trial.id} already exists`)
    for (const { phase } of this.trials.values()) {
      if (phase !== 'restored' && phase !== 'handed-over') return false
    }
    this.trials.set(trial.id, structuredClone(trial))
    return true
  }

  async get(id: string) {
    return structuredClone(this.trials.get(id))
  }

  async update(id: string, from: Trial['phase'][], changes: Partial<Trial>) {
    const trial = this.trials.get(id)
    if (!trial || !from.includes(trial.phase)) return false
    Object.assign(trial, structuredClone(changes))
    return true
  }
}

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

export const fn: Resource = { type: 'lambda', name: 'report' }
export const schedule: Resource = { type: 'schedule', group: 'nightly', name: 'cleanup' }

/** A world holding one allowed function with no concurrency limit and one allowed, enabled schedule. */
export function setup() {
  const aws = new FakeAws()
  aws.functions.set('report', { concurrency: null, tag: 'allowed' })
  aws.groupTags.set('nightly', 'allowed')
  aws.schedules.set('nightly/cleanup', {
    State: 'ENABLED',
    ScheduleExpression: 'rate(5 minutes)',
    Description: 'Deletes old files',
    Target: { Arn: 'cleanup-target', RoleArn: 'cleanup-role' },
  })
  const clock = { time: Date.UTC(2027, 0, 1) }
  const deps: Deps = { aws, store: new FakeStore(), now: () => clock.time }
  return {
    aws,
    clock,
    deps,
    concurrency: () => aws.functions.get('report')?.concurrency,
    schedule: () => aws.schedules.get('nightly/cleanup'),
  }
}
