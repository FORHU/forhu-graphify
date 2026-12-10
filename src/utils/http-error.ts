export default class HttpError extends Error {
  statusCode: number;
  /** Optional machine-readable reason, sent alongside `message` (see error-handler.middleware). */
  code?: string;

  constructor(message: string, statusCode: number, code?: string) {
    super(message);
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}
