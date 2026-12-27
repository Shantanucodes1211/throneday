/** An error whose message is safe and useful to show to the person who caused it. */
export class UserError extends Error {
  status: number;
  code: string;
  details: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const notFound = (what: string) => new UserError(404, 'not_found', `${what} not found.`);
