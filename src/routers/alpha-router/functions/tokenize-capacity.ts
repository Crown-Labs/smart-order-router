import { Protocol } from '@kittycorn-labs/router-sdk';
import { Currency, CurrencyAmount, TradeType } from '@kittycorn-labs/sdk-core';
import JSBI from 'jsbi';

import {
  TokenizeCapacity,
  TokenizeConversionPool,
} from '../../../providers/v4/pool-provider';
import { RouteWithValidQuote } from '../entities/route-with-valid-quote';

type Flow = {
  pool: TokenizeConversionPool;
  side: keyof TokenizeCapacity;
  underlying: JSBI;
};

const BPS = JSBI.BigInt(10000);
const ONE = JSBI.BigInt(1);

function underlyingAmount(
  pool: TokenizeConversionPool,
  end: Currency,
  raw: JSBI
): JSBI {
  if (end.wrapped.equals(pool.underlying)) return raw;
  return pool
    .priceOf(pool.tokenize)
    .quote(CurrencyAmount.fromRawAmount(pool.tokenize, raw)).quotient;
}

/** Underlying each end conversion of a route pays into, or takes out of, its Tokenize vault. */
function flows(route: RouteWithValidQuote, tradeType: TradeType): Flow[] {
  if (route.protocol === Protocol.V2) return [];
  const { pools, input, output } = route.route;
  const exactIn = tradeType === TradeType.EXACT_INPUT;
  const amountIn = (exactIn ? route.amount : route.quote).quotient;
  const amountOut = (exactIn ? route.quote : route.amount).quotient;
  const first = pools[0];
  const last = pools[pools.length - 1];
  const result: Flow[] = [];
  if (first instanceof TokenizeConversionPool)
    result.push({
      pool: first,
      side: input.wrapped.equals(first.underlying) ? 'deposit' : 'withdraw',
      underlying: underlyingAmount(first, input, amountIn),
    });
  if (last instanceof TokenizeConversionPool && last !== first)
    result.push({
      pool: last,
      side: output.wrapped.equals(last.underlying) ? 'withdraw' : 'deposit',
      underlying: underlyingAmount(last, output, amountOut),
    });
  return result;
}

/**
 * True when the routes together stay inside every Tokenize vault's capacity. Splits share conversion edges,
 * so usage is summed per vault and side. Each sum keeps one raw unit plus one basis point of headroom,
 * because Tokenize.maxDeposit rounds through previewMint(convertToShares(amount)).
 */
export function fitsTokenizeCapacity(
  routes: RouteWithValidQuote[],
  tradeType: TradeType
): boolean {
  const used = new Map<string, { limit: JSBI; sum: JSBI }>();
  for (const route of routes)
    for (const { pool, side, underlying } of flows(route, tradeType)) {
      const key = `${pool.tokenize.address}:${side}`;
      const entry = used.get(key) ?? {
        limit: pool.capacity[side],
        sum: JSBI.BigInt(0),
      };
      entry.sum = JSBI.add(entry.sum, underlying);
      used.set(key, entry);
    }
  for (const { limit, sum } of used.values()) {
    const needed = JSBI.add(JSBI.add(sum, JSBI.divide(sum, BPS)), ONE);
    if (JSBI.greaterThan(needed, limit)) return false;
  }
  return true;
}
