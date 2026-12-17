import { Protocol, TPool } from '@kittycorn-labs/router-sdk';
import { ChainId, Currency, Percent } from '@kittycorn-labs/sdk-core';
import { Pair } from '@kittycorn-labs/v2-sdk';
import { Pool as V3Pool } from '@kittycorn-labs/v3-sdk';
import {
  isTokenizeConversion,
  getKittycornDeployment,
  Pool as V4Pool,
} from '@kittycorn-labs/v4-sdk';
import _ from 'lodash';

import { CachedRoutes } from '../providers';
import {
  AlphaRouterConfig,
  RouteWithValidQuote,
} from '../routers/alpha-router';
import { MixedRoute, SupportedRoutes } from '../routers/router';

import { V3_CORE_FACTORY_ADDRESSES } from './addresses';

import { CurrencyAmount, V4_ETH_WETH_FAKE_POOL } from '.';

export const routeToTokens = (route: SupportedRoutes): Currency[] => {
  switch (route.protocol) {
    case Protocol.V4:
      return route.currencyPath;
    case Protocol.V3:
      return route.tokenPath;
    case Protocol.V2:
    case Protocol.MIXED:
      return route.path;
    default:
      throw new Error(`Unsupported route ${JSON.stringify(route)}`);
  }
};

export const routeToPools = (route: SupportedRoutes): TPool[] => {
  switch (route.protocol) {
    case Protocol.V4:
    case Protocol.V3:
    case Protocol.MIXED:
      return route.pools;
    case Protocol.V2:
      return route.pairs;
    default:
      throw new Error(`Unsupported route ${JSON.stringify(route)}`);
  }
};

export const poolToString = (pool: TPool): string => {
  if (pool instanceof V4Pool) {
    // Conversions have no PoolManager liquidity or pool ID. Match exact identities,
    // not merely the presence of one Tokenize or a matching tick spacing.
    if (
      isTokenizeConversion(pool) ||
      pool.poolId === V4_ETH_WETH_FAKE_POOL[pool.chainId as ChainId]?.poolId
    )
      return ` -- 0% [${'0x' + '0'.repeat(64)}]`;
    return ` -- ${pool.fee / 10000}% [${pool.poolId}]`;
  } else if (pool instanceof V3Pool) {
    return ` -- ${pool.fee / 10000}% [${V3Pool.getAddress(
      pool.token0,
      pool.token1,
      pool.fee,
      undefined,
      V3_CORE_FACTORY_ADDRESSES[pool.chainId]
    )}]`;
  } else if (pool instanceof Pair) {
    return ` -- [${Pair.getAddress(
      (pool as Pair).token0,
      (pool as Pair).token1
    )}]`;
  } else {
    throw new Error(`Unsupported pool ${JSON.stringify(pool)}`);
  }
};

/** Format every currency and pool using the original CLI route representation. */
export const routeToString = (route: SupportedRoutes): string => {
  const tokens = routeToTokens(route);
  const pools = routeToPools(route);
  const path = tokens
    .map(
      (token, i) =>
        `${token.symbol}${i < pools.length ? poolToString(pools[i]!) : ''}`
    )
    .join('');
  const wrap =
    route.input.isNative && !tokens[0]!.isNative
      ? `${route.input.symbol} → `
      : '';
  const unwrap =
    route.output.isNative && !tokens[tokens.length - 1]!.isNative
      ? ` → ${route.output.symbol}`
      : '';
  return wrap + path + unwrap;
};

export const routeAmountsToString = (
  routeAmounts: RouteWithValidQuote[]
): string => {
  if (routeAmounts.length === 0) return '';
  const total = _.reduce(
    routeAmounts,
    (total: CurrencyAmount, cur: RouteWithValidQuote) => {
      return total.add(cur.amount);
    },
    CurrencyAmount.fromRawAmount(routeAmounts[0]!.amount.currency, 0)
  );

  const routeStrings = _.map(routeAmounts, ({ protocol, route, amount }) => {
    const portion = amount.divide(total);
    const percent = new Percent(portion.numerator, portion.denominator);
    /// @dev special case for MIXED routes we want to show user friendly V2+V3 instead
    return `[${
      protocol == Protocol.MIXED ? 'V2 + V3 + V4' : protocol
    }] ${percent.toFixed(2)}% = ${routeToString(route)}`;
  });

  return _.join(routeStrings, ', ');
};

export function shouldWipeoutCachedRoutes(
  cachedRoutes?: CachedRoutes,
  routingConfig?: AlphaRouterConfig
): boolean {
  // We want to roll out the mixed route with UR v1_2 with percent control,
  // along with the cached routes so that we can test the performance of the mixed route with UR v1_2ss
  if (
    routingConfig?.enableMixedRouteWithUR1_2 &&
    // In case of optimisticCachedRoutes, we don't want to wipe out the cache
    // This is because the upstream client will indicate that it's a perf sensitive (likely online) request,
    // such that we should still use the cached routes.
    // In case of routing-api,
    // when intent=quote, optimisticCachedRoutes will be true, it means it's an online quote request, and we should use the cached routes.
    // when intent=caching, optimisticCachedRoutes will be false, it means it's an async routing lambda invocation for the benefit of
    // non-perf-sensitive, so that we can nullify the retrieved cached routes, if certain condition meets.
    routingConfig?.optimisticCachedRoutes
  ) {
    return false;
  }

  const containsExcludedProtocolPools = cachedRoutes?.routes.find((route) => {
    switch (route.protocol) {
      case Protocol.MIXED:
        return (
          (route.route as MixedRoute).pools.filter((pool) => {
            return poolIsInExcludedProtocols(
              pool,
              routingConfig?.excludedProtocolsFromMixed
            );
          }).length > 0
        );
      default:
        return false;
    }
  });

  return containsExcludedProtocolPools !== undefined;
}

function poolIsInExcludedProtocols(
  pool: TPool,
  excludedProtocolsFromMixed?: Protocol[]
): boolean {
  if (pool instanceof V4Pool) {
    return excludedProtocolsFromMixed?.includes(Protocol.V4) ?? false;
  } else if (pool instanceof V3Pool) {
    return excludedProtocolsFromMixed?.includes(Protocol.V3) ?? false;
  } else if (pool instanceof Pair) {
    return excludedProtocolsFromMixed?.includes(Protocol.V2) ?? false;
  } else {
    return false;
  }
}

/** True only when volume earns swap fees in a real pool containing a registered Tokenize. */
export const isTokenizeRoute = (route: SupportedRoutes): boolean =>
  route.protocol !== Protocol.V2 &&
  route.pools.some(
    (pool) =>
      pool instanceof V4Pool &&
      !isTokenizeConversion(pool) &&
      (getKittycornDeployment(pool.chainId)?.tokens ?? []).some(
        ({ tokenize }) => pool.involvesToken(tokenize)
      )
  );
