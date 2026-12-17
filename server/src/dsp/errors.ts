/** The request conflicts with the current state (→ HTTP 409). */
export class DspConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DspConflictError';
  }
}

/** CamillaDSP rejected the generated config (→ HTTP 400). */
export class DspConfigRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DspConfigRejectedError';
  }
}
