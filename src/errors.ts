/** The options make no sense. Nothing was started. */
export class UsageError extends Error {}

/** The test could not be done, so there is nothing to say about the server. */
export class NotTested extends Error {
  /** The last lines the server printed, when they can explain it. */
  readonly output: string

  constructor(message: string, output = '') {
    super(message)
    this.output = output
  }
}
