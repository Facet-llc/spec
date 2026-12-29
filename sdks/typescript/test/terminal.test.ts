import { describe, it, expect } from 'vitest';
import { FacetError, FacetTerminal, PaymentRequiredError } from '../src/terminal.js';

const TO = `0x${'ab'.repeat(20)}`;
const QUOTE = {
  quote_id: 'q1',
  amount: '250.00',
  currency: 'USDC',
  expires_at: 1,
  reserve_endpoint: 'https://facet.llc/v1/reserve',
};
const TERMS = { amount: '250.00', currency: 'USDC', chain: 'base', to: TO };

/** A client of a merchant that quotes QUOTE, and then asks for these terms. */
function shop(
  reserve: unknown,
  { settle, status = 402 }: { settle?: unknown; status?: number } = {},
) {
  const asked: RequestInit[] = [];
  const facet = new FacetTerminal({
    getKYAToken: () => 'kya',
    fetch: (async (url: string, init: RequestInit) => {
      asked.push(init);
      if (url.endsWith('/v1/quote')) return Response.json(QUOTE);
      const terms = url.endsWith('/v1/settle') ? settle : reserve;
      return Response.json({ reservation_id: 'r1', x402_required: terms }, { status });
    }) as typeof fetch,
  });
  return { facet, asked };
}

async function errorOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (err: unknown) => err,
  );
}

describe('the payment that a merchant asks for', () => {
  it('is the one that was quoted, however its amount is written', async () => {
    for (const amount of ['250.00', '250', '0250.0']) {
      const { facet } = shop({ ...TERMS, amount });
      await facet.requestQuote({ listing_id: 'l' });
      const err = await errorOf(facet.reserve({ quote_id: 'q1' }));
      expect(err).toBeInstanceOf(PaymentRequiredError);
      expect((err as PaymentRequiredError).required.to).toBe(TO);
    }
  });

  it('is refused when it is another one, at reserve and at settle', async () => {
    for (const [change, why] of [
      [{ amount: '2500.00' }, 'the amount is not the one quoted'],
      [{ amount: '250.01' }, 'the amount is not the one quoted'],
      [{ chain: 'base-sepolia' }, 'the chain is not the one quoted'],
      [{ chain: 'ethereum' }, 'it names no chain'],
      [{ currency: 'EUR' }, 'it names another currency'],
      [{ amount: 250 }, 'it names no amount'],
      [{ amount: '9'.repeat(41) }, 'it names no amount'],
      [{ to: 'merchant' }, 'it names no address'],
    ] as const) {
      const terms = { ...TERMS, ...change };
      for (const status of [402, 200]) {
        const { facet } = shop(terms, { status });
        await facet.requestQuote({ listing_id: 'l' });
        const err = await errorOf(facet.reserve({ quote_id: 'q1' }));
        expect(err).toBeInstanceOf(FacetError);
        expect(err).not.toBeInstanceOf(PaymentRequiredError);
        expect((err as Error).message).toContain(why);
      }
      const { facet } = shop(TERMS, { settle: terms });
      await facet.requestQuote({ listing_id: 'l' });
      expect(await errorOf(facet.reserve({ quote_id: 'q1' }))).toBeInstanceOf(PaymentRequiredError);
      const x402_payment = { tx_hash: `0x${'0'.repeat(64)}`, chain: 'base' as const };
      const err = await errorOf(facet.settle({ reservation_id: 'r1', x402_payment }));
      expect((err as Error).message).toContain(why);
    }
  });

  it('goes to the host of the credential and to no other', async () => {
    const { facet, asked } = shop(TERMS);
    await facet.requestQuote({ listing_id: 'l' });
    expect(asked.map((init) => init.redirect)).toEqual(['error']);
  });
});
