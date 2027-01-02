import { isDeepStrictEqual } from 'node:util'

export type Resource =
  | { type: 'lambda'; name: string }
  | { type: 'schedule'; group: string; name: string }

/** Every field `UpdateSchedule` accepts, and nothing else: no ARN or modification dates. */
export type Schedule = { State: 'ENABLED' | 'DISABLED'; [field: string]: unknown }

export type Alert = 'edited-by-someone-else' | 'switch-changed-by-someone-else' | 'resource-deleted'

/** `null` concurrency means the function has no limit of its own. */
export type Settings =
  | { type: 'lambda'; concurrency: number | null }
  | { type: 'schedule'; schedule: Schedule }

/** The AWS calls the core needs. Reads return undefined when the resource does not exist. */
export interface Aws {
  getFunctionTag(name: string): Promise<string | undefined>
  getScheduleGroupTag(group: string): Promise<string | undefined>
  getConcurrency(name: string): Promise<number | null | undefined>
  /** `null` removes the limit. */
  setConcurrency(name: string, concurrency: number | null): Promise<void>
  getSchedule(group: string, name: string): Promise<Schedule | undefined>
  updateSchedule(group: string, name: string, schedule: Schedule): Promise<void>
}

export type Trial = {
  id: string
  resource: Resource
  snapshot: Settings
  phase: 'saved' | 'switching-off' | 'off' | 'restoring' | 'restored' | 'handed-over'
  /** Set before the AWS call, so an "off" that last-call did not cause can be told apart. */
  switchOffAttempted?: true
  /** Times in milliseconds. Each is set only when last-call saw for itself that the resource was off. */
  outageStart?: number
  outageEnd?: number
  /** What the caller should tell a person about. Set when the trial ends. */
  alerts?: Alert[]
}

export interface Store {
  /** Atomically adds the trial unless another is open. Returns false if one is; throws if the id was used before. */
  create(trial: Trial): Promise<boolean>
  get(id: string): Promise<Trial | undefined>
  /** Atomically applies the changes if the trial is in one of the `from` phases. Returns false if it is not. */
  update(id: string, from: Trial['phase'][], changes: Partial<Trial>): Promise<boolean>
}

export type Deps = { aws: Aws; store: Store; now: () => number }

export type RefusalReason =
  | 'not-allowed' | 'not-found' | 'already-off' | 'trial-open'
  | 'no-snapshot' | 'no-restore-timer' | 'deadline-passed' | 'changed-since-snapshot' | 'already-started' | 'restore-started'

export class Refused extends Error {
  reason: RefusalReason
  constructor(reason: RefusalReason) {
    super(`Refused: ${reason}`)
    this.name = 'Refused'
    this.reason = reason
  }
}

/** Takes the snapshot and starts the trial. The caller picks the id, so it can restore even if this call's reply is lost. */
export async function save({ aws, store }: Deps, id: string, resource: Resource): Promise<void> {
  await requireAllowed(aws, resource)
  const snapshot = await read(aws, resource)
  if (!snapshot) throw new Refused('not-found')
  if (isOff(snapshot)) throw new Refused('already-off')
  if (!(await store.create({ id, resource, snapshot, phase: 'saved' }))) throw new Refused('trial-open')
}

/** Starts the outage. `restoreAt` is when the separate restore timer will fire, in milliseconds. */
export async function switchOff({ aws, store, now }: Deps, id: string, restoreAt: number | undefined): Promise<void> {
  const trial = await store.get(id)
  if (!trial) throw new Refused('no-snapshot')
  if (trial.phase !== 'saved') throw new Refused(startedReason(trial))
  if (restoreAt === undefined || !Number.isFinite(restoreAt)) throw new Refused('no-restore-timer')
  await requireAllowed(aws, trial.resource)
  const current = await read(aws, trial.resource)
  if (!current) throw new Refused('not-found')
  if (switchOf(current) !== switchOf(trial.snapshot)) throw new Refused('changed-since-snapshot')
  if (now() >= restoreAt) throw new Refused('deadline-passed')

  // Recorded before the AWS call, so a crash in between can still be restored.
  if (!(await store.update(id, ['saved'], { phase: 'switching-off', switchOffAttempted: true }))) {
    throw new Refused(startedReason((await store.get(id))!))
  }
  await setSwitch(aws, trial.resource, current, current.type === 'lambda' ? 0 : 'DISABLED')
  if (await store.update(id, ['switching-off'], { phase: 'off', outageStart: now() })) return

  // A restore started during the AWS call and may have looked before it landed, so undo it here.
  const latest = await read(aws, trial.resource)
  if (latest && isOff(latest)) await setSwitch(aws, trial.resource, latest, switchOf(trial.snapshot))
  throw new Refused('restore-started')
}

export type RestoreResult = { outcome: 'restored' | 'handed-over'; alerts: Alert[] }

/** Makes one attempt to end the outage. If it throws, the trial stays open: call it again. */
export async function restore({ aws, store, now }: Deps, id: string): Promise<RestoreResult> {
  await store.update(id, ['saved', 'switching-off', 'off'], { phase: 'restoring' })
  const trial = await store.get(id)
  if (!trial) throw new Refused('no-snapshot')
  if (trial.phase !== 'restoring') return { outcome: trial.phase as RestoreResult['outcome'], alerts: trial.alerts ?? [] }

  const end = async (outcome: RestoreResult['outcome'], alerts: Alert[]): Promise<RestoreResult> => {
    await store.update(id, ['restoring'], { phase: outcome, alerts })
    return { outcome, alerts }
  }

  const { resource, snapshot } = trial
  let current = await read(aws, resource)
  if (current && isOff(current) && trial.switchOffAttempted) {
    // Kept from the first attempt: if that attempt worked but its reply was lost, the outage ended then.
    if (trial.outageEnd === undefined) await store.update(id, ['restoring'], { outageEnd: now() })
    await setSwitch(aws, resource, current, switchOf(snapshot))
    current = await read(aws, resource)
    if (current && switchOf(current) !== switchOf(snapshot)) throw new Error(`Restore of trial ${id} was not confirmed`)
  }
  if (!current) return end('handed-over', ['resource-deleted'])
  if (switchOf(current) !== switchOf(snapshot)) return end('handed-over', ['switch-changed-by-someone-else'])
  return end('restored', isDeepStrictEqual(current, snapshot) ? [] : ['edited-by-someone-else'])
}

function startedReason({ phase }: Trial): RefusalReason {
  return phase === 'switching-off' || phase === 'off' ? 'already-started' : 'restore-started'
}

async function requireAllowed(aws: Aws, resource: Resource) {
  // Schedules cannot be tagged, only their group can.
  const tag = resource.type === 'lambda'
    ? await aws.getFunctionTag(resource.name)
    : await aws.getScheduleGroupTag(resource.group)
  if (tag !== 'allowed') throw new Refused('not-allowed')
}

async function read(aws: Aws, resource: Resource): Promise<Settings | undefined> {
  if (resource.type === 'lambda') {
    const concurrency = await aws.getConcurrency(resource.name)
    return concurrency === undefined ? undefined : { type: 'lambda', concurrency }
  }
  const schedule = await aws.getSchedule(resource.group, resource.name)
  return schedule && { type: 'schedule', schedule }
}

function switchOf(settings: Settings) {
  return settings.type === 'lambda' ? settings.concurrency : settings.schedule.State
}

/** Changes only the switch. A schedule's other current fields are sent back too, because AWS resets any left out. */
async function setSwitch(aws: Aws, resource: Resource, current: Settings, value: ReturnType<typeof switchOf>) {
  if (resource.type === 'lambda') {
    await aws.setConcurrency(resource.name, value as number | null)
  } else if (current.type === 'schedule') {
    await aws.updateSchedule(resource.group, resource.name, { ...current.schedule, State: value as Schedule['State'] })
  }
}

function isOff(settings: Settings) {
  return switchOf(settings) === 0 || switchOf(settings) === 'DISABLED'
}
