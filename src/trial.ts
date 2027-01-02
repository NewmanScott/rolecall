export type Resource =
  | { type: 'lambda'; name: string }
  | { type: 'schedule'; group: string; name: string }

/** Every field `UpdateSchedule` accepts, and nothing else: no ARN or modification dates. */
export type Schedule = { State: 'ENABLED' | 'DISABLED'; [field: string]: unknown }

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
}

export interface Store {
  /** Atomically adds the trial unless another is open. Returns false if one is; throws if the id was used before. */
  create(trial: Trial): Promise<boolean>
  get(id: string): Promise<Trial | undefined>
  /** Atomically applies the changes if the trial is in one of the `from` phases. Returns false if it is not. */
  update(id: string, from: Trial['phase'][], changes: Partial<Trial>): Promise<boolean>
}

export type Deps = { aws: Aws; store: Store; now: () => number }

export type RefusalReason = 'not-allowed' | 'not-found' | 'already-off' | 'trial-open'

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

function isOff(settings: Settings) {
  return switchOf(settings) === 0 || switchOf(settings) === 'DISABLED'
}
