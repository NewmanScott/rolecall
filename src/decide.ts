import { hasEnded, Refused } from './trial.ts'
import type { Alert, Deps } from './trial.ts'

/** What was seen during the outage. Leave a field out if it could not be read: missing data is never silence. */
export type WatchResults = {
  blockedCalls?: number
  newErrors?: string[]
  /** Only needed for schedules. */
  scheduledRunsDue?: number
}

export type Reason =
  | 'blocked-calls' | 'silence'
  | 'handed-over' | 'outage-length-unknown' | 'watch-data-missing' | 'new-errors' | 'no-run-due'

export type Report = {
  recommendation: 'keep' | 'delete-candidate' | 'inconclusive'
  /** Only set for a delete candidate. */
  confidence?: 'low' | 'medium' | 'high'
  reasons: Reason[]
  newErrors: string[]
  alerts: Alert[]
  /** How long the resource was off, or undefined if that is not known. */
  outageMs: number | undefined
  warning: string
}

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

export async function decide({ store }: Deps, id: string, watch: WatchResults): Promise<Report> {
  const trial = await store.get(id)
  if (!trial) throw new Refused('no-snapshot')
  if (!hasEnded(trial)) throw new Refused('trial-not-ended')

  const { newErrors } = watch
  const blockedCalls = validCount(watch.blockedCalls)
  const scheduledRunsDue = validCount(watch.scheduledRunsDue)
  const isSchedule = trial.resource.type === 'schedule'
  const outageMs = trial.outageStart === undefined || trial.outageEnd === undefined
    ? undefined
    : trial.outageEnd - trial.outageStart
  const facts = {
    newErrors: newErrors ?? [],
    alerts: trial.alerts ?? [],
    outageMs,
    warning: 'Events sent to the resource during the outage may have been lost. Restoring it does not bring them back.',
  }

  if (blockedCalls) return { recommendation: 'keep', reasons: ['blocked-calls'], ...facts }

  const doubts: Reason[] = []
  if (trial.phase === 'handed-over') doubts.push('handed-over')
  if (outageMs === undefined) doubts.push('outage-length-unknown')
  if (blockedCalls === undefined || !newErrors || (isSchedule && scheduledRunsDue === undefined)) doubts.push('watch-data-missing')
  if (newErrors?.length) doubts.push('new-errors')
  if (isSchedule && scheduledRunsDue === 0) doubts.push('no-run-due')
  if (doubts.length || outageMs === undefined) return { recommendation: 'inconclusive', reasons: doubts, ...facts }

  const confidence = isSchedule || outageMs < HOUR ? 'low' : outageMs < DAY ? 'medium' : 'high'
  return { recommendation: 'delete-candidate', confidence, reasons: ['silence'], ...facts }
}

/** A count that is not a whole number, such as NaN or null from JSON, is missing data. */
function validCount(count: number | undefined) {
  return Number.isInteger(count) && count! >= 0 ? count : undefined
}
