import type {
  SearchResponse,
  QuoteRequest,
  QuoteResponse,
  ReserveRequest,
  ReserveResponse,
  SettleRequest,
  SettleResponse,
  AuditRecord,
} from './types.js';

export interface TerminalConfig {
  /** Base URL of the Facet hosted Terminal. Defaults to https://facet.llc. */
  baseUrl?: string;
  /**
   * Returns a Facet KYA for the agent. Called per request so callers can
   * refresh tokens, swap scopes, or rotate issuers without rebuilding the
   * client.
   */
  getKYAToken: () => Promise<string> | string;
  /** Override fetch (Node 18+ has it native; pass a mock for tests). */
  fetch?: typeof globalThis.fetch;
  /** Per-request timeout in milliseconds. Defaults to 10000. */
  timeoutMs?: number;
}

export interface SearchOptions {
  q: string;
  k?: number;
  naics?: string;
  geo?: string;
}

export class FacetError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(message);
    this.name = 'FacetError';
  }
}

/** What a merchant asks to be paid, and where. */
export interface PaymentTerms {
  amount: string;
  currency: 'USDC';
  chain: 'base' | 'base-sepolia';
  to: string;
}

/**
 * Raised by the SDK when a /v1/reserve hits an x402 payment-required wall.
 * What it asks for has the form of a payment, and is what this client was
 * quoted (SPEC.md section 6.1).
 */
export class PaymentRequiredError extends FacetError {
  constructor(
    public readonly required: PaymentTerms,
    body: unknown,
  ) {
    super('payment required: x402', 402, body);
    this.name = 'PaymentRequiredError';
  }
}

/** An amount without the zeros that say nothing, to compare it with another. Undefined when it is no amount. */
function plainAmount(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 40) return undefined;
  const [whole = '', part = '0', ...more] = value.split('.');
  if (more.length > 0 || ![whole, part].every((digits) => /^\d+$/.test(digits))) return undefined;
  return `${BigInt(whole)}.${part.replace(/0+$/, '')}`;
}

/** The payment that an answer asks for, checked against the quote when this client has it. */
function termsOf(body: unknown, quote: QuoteResponse | undefined): PaymentTerms | undefined {
  const terms = (body as { x402_required?: PaymentTerms } | null | undefined)?.x402_required;
  if (terms === undefined || terms === null) return undefined;
  const refuse = (what: string): never => {
    throw new FacetError(`the payment asked for is not to be made: ${what}`, 402, body);
  };
  const amount = plainAmount(terms.amount);
  if (amount === undefined) refuse('it names no amount');
  if (terms.currency !== 'USDC') refuse('it names another currency');
  if (terms.chain !== 'base' && terms.chain !== 'base-sepolia') refuse('it names no chain');
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(terms.to))) refuse('it names no address');
  if (quote) {
    if (amount !== plainAmount(quote.amount)) refuse('the amount is not the one quoted');
    if (terms.currency !== quote.currency) refuse('the currency is not the one quoted');
    if (terms.chain !== (quote.chain ?? 'base')) refuse('the chain is not the one quoted');
  }
  return terms;
}

/** How many quotes and reservations a client keeps in mind. */
const MAX_REMEMBERED = 1000;

/**
 * Client for the hosted Facet Terminal. Wraps the six v0.1 endpoints
 * (capabilities, search, quote, reserve, settle, audit) with Facet KYA
 * authorization and typed responses.
 *
 * It remembers what it was quoted, and refuses a reserve or settle answer that
 * asks for another payment. A client that is made anew for each call cannot:
 * compare `required` with the quote yourself then.
 *
 * @example
 *   const facet = new FacetTerminal({ getKYAToken: () => process.env.KYA_TOKEN! });
 *   const { results } = await facet.searchListings({ q: 'dallas plumbing' });
 *   const quote = await facet.requestQuote({ listing_id: results[0].id });
 *   const reservation = await facet.reserve({ quote_id: quote.quote_id });
 *   const receipt = await facet.settle({
 *     reservation_id: reservation.reservation_id,
 *     x402_payment: { tx_hash: '0x...', chain: 'base' },
 *   });
 *   const audit = await facet.getAuditRecord(receipt.txn_id);
 */
export class FacetTerminal {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly getKYAToken: TerminalConfig['getKYAToken'];
  private readonly timeoutMs: number;
  /** What was quoted, by the id of the quote and by that of its reservation. */
  private readonly quoted = new Map<string, QuoteResponse>();

  constructor(config: TerminalConfig) {
    this.baseUrl = (config.baseUrl ?? 'https://facet.llc').replace(/\/$/, '');
    this.fetchImpl = config.fetch ?? globalThis.fetch;
    this.getKYAToken = config.getKYAToken;
    this.timeoutMs = config.timeoutMs ?? 10_000;
  }

  async getCapabilities(): Promise<unknown> {
    return this.send<unknown>('GET', '/v1/capabilities');
  }

  async searchListings(opts: SearchOptions): Promise<SearchResponse> {
    const params = new URLSearchParams();
    params.set('q', opts.q);
    if (opts.k !== undefined) params.set('k', String(opts.k));
    if (opts.naics !== undefined) params.set('naics', opts.naics);
    if (opts.geo !== undefined) params.set('geo', opts.geo);
    return this.send<SearchResponse>('GET', `/v1/search?${params.toString()}`);
  }

  async requestQuote(req: QuoteRequest): Promise<QuoteResponse> {
    const quote = await this.send<QuoteResponse>('POST', '/v1/quote', req);
    this.remember(`q:${quote?.quote_id}`, quote);
    return quote;
  }

  async reserve(req: ReserveRequest): Promise<ReserveResponse> {
    const quote = this.quoted.get(`q:${req.quote_id}`);
    const keep = (body: unknown) => {
      const id = (body as ReserveResponse | null)?.reservation_id;
      if (quote && id) this.remember(`r:${id}`, quote);
    };
    try {
      const reservation = await this.send<ReserveResponse>('POST', '/v1/reserve', req, quote);
      termsOf(reservation, quote);
      keep(reservation);
      return reservation;
    } catch (err) {
      if (err instanceof PaymentRequiredError) keep(err.body);
      throw err;
    }
  }

  async settle(req: SettleRequest): Promise<SettleResponse> {
    const quote = this.quoted.get(`r:${req.reservation_id}`);
    return this.send<SettleResponse>('POST', '/v1/settle', req, quote);
  }

  async getAuditRecord(txnId: string): Promise<AuditRecord> {
    if (!txnId || typeof txnId !== 'string') {
      throw new Error('txnId must be a non-empty string');
    }
    return this.send<AuditRecord>('GET', `/v1/audit/${encodeURIComponent(txnId)}`);
  }

  private remember(id: string, quote: QuoteResponse): void {
    const oldest = this.quoted.keys().next().value;
    if (this.quoted.size >= MAX_REMEMBERED && oldest !== undefined) this.quoted.delete(oldest);
    this.quoted.set(id, quote);
  }

  private async send<T>(
    method: string,
    path: string,
    body?: unknown,
    quote?: QuoteResponse,
  ): Promise<T> {
    const token = await this.getKYAToken();
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    let payload: unknown;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // The credential was made for this host, and goes to no other.
        redirect: 'error',
        signal: controller.signal,
      });
      const contentType = res.headers.get('content-type') ?? '';
      payload = contentType.includes('application/json')
        ? await res.json().catch(() => null)
        : await res.text().catch(() => '');
    } finally {
      clearTimeout(timeoutHandle);
    }

    if (res.status === 402) {
      const required = termsOf(payload, quote);
      if (required) {
        throw new PaymentRequiredError(required, payload);
      }
      throw new FacetError('payment required (no x402 instructions in body)', 402, payload);
    }

    if (!res.ok) {
      const message =
        (payload as { error?: { message?: string } })?.error?.message ??
        `${method} ${path} failed: ${res.status}`;
      throw new FacetError(message, res.status, payload);
    }

    return payload as T;
  }
}
