// A mutation that was applied in memory but could not be written to disk.
//
// `dispatch()` persists every mutating channel before it answers. Swallowing a failed
// save made the API answer "ok" while the change was already doomed: a restart would
// lose it and nothing in the UI would say so. This error makes that visible.
//
// The message is deliberately fixed text. The caller may be a paired phone, and a raw
// SQLite message can name a file path or a query; the detail stays in the server log.
export class PersistenceError extends Error {
  /** the channel whose result could not be made durable */
  readonly channel: string;
  /** the underlying failure, for the server log only */
  readonly detail: string;

  constructor(channel: string, detail: string) {
    super('the change was applied in memory but could not be saved to disk; it may be lost on restart');
    this.name = 'PersistenceError';
    this.channel = channel;
    this.detail = detail;
  }
}
