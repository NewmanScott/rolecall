# Allow trials that can lose events

While a Lambda function's concurrency is 0, AWS does not retry background events sent to it. They are dropped unless the function has a dead-letter queue or failure destination, and restoring the function does not bring them back. We allow these trials anyway, treat the `last-call: allowed` tag as the owner's consent, and warn about possible loss in every report.

## Considered Options

- **Refuse functions without a failure destination:** safer, but probably rules out many of the forgotten functions last-call exists to find.
- **Add a failure destination for the trial:** keeps the events, but changes more of the resource than its switch and leaves more to restore.
