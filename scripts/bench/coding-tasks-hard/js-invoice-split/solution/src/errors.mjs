export class InvoiceError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvoiceError";
  }
}
