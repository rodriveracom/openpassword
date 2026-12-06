// A refusal whose message was written for the caller, agents included. The error handler marks only
// these as public; a message from the framework or a library is never marked.
export class Refusal extends Error {
  readonly statusCode: number
  // A closed-set code, for callers and contract cases that compare the code and never the text.
  readonly code?: string
  constructor(statusCode: number, message: string, code?: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}
