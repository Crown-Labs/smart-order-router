import { Protocol } from '@kittycorn-labs/router-sdk';
import { Currency, CurrencyAmount, TradeType } from '@kittycorn-labs/sdk-core';
import { isTokenizeConversion, Pool as V4Pool } from '@kittycorn-labs/v4-sdk';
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
  quoted: boolean;
};

const BPS = JSBI.BigInt(10000);
const ONE = JSBI.BigInt(1);
// A quoted amount can still move by the swap's slippage before it reaches the vault.
const QUOTED_MARGIN_BPS = JSBI.BigInt(100);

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
      quoted: !exactIn,
    });
  if (last instanceof TokenizeConversionPool && last !== first)
    result.push({
      pool: last,
      side: output.wrapped.equals(last.underlying) ? 'withdraw' : 'deposit',
      underlying: underlyingAmount(last, output, amountOut),
      quoted: exactIn,
    });
  return result;
}

/**
 * True when the routes together stay inside every Tokenize vault's capacity. Splits share conversion edges,
 * so usage is summed per vault and side. Each sum keeps one raw unit of headroom plus 1 bps of the specified
 * amount, because Tokenize.maxDeposit rounds through previewMint(convertToShares(amount)), or 1% of a quoted
 * amount. A conversion edge built without a capacity read never fits.
 */
export function fitsTokenizeCapacity(
  routes: RouteWithValidQuote[],
  tradeType: TradeType
): boolean {
  const needed = new Map<string, { limit: JSBI; sum: JSBI }>();
  for (const route of routes) {
    if (
      route.protocol !== Protocol.V2 &&
      route.route.pools.some(
        (pool) =>
          pool instanceof V4Pool &&
          isTokenizeConversion(pool) &&
          !(pool instanceof TokenizeConversionPool)
      )
    )
      return false;
    for (const { pool, side, underlying, quoted } of flows(route, tradeType)) {
      const key = `${pool.tokenize.address}:${side}`;
      const entry = needed.get(key) ?? {
        limit: pool.capacity[side],
        sum: ONE,
      };
      const margin = JSBI.divide(
        JSBI.multiply(underlying, quoted ? QUOTED_MARGIN_BPS : ONE),
        BPS
      );
      entry.sum = JSBI.add(entry.sum, JSBI.add(underlying, margin));
      needed.set(key, entry);
    }
  }
  for (const { limit, sum } of needed.values())
    if (JSBI.greaterThan(sum, limit)) return false;
  return true;
}
