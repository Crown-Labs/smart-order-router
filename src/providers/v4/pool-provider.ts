import { Interface } from '@ethersproject/abi';
import { BigNumber } from '@ethersproject/bignumber';
import {
  ChainId,
  CHAIN_TO_ADDRESSES_MAP,
  Currency,
  SupportedChainsType,
  Token,
} from '@kittycorn-labs/sdk-core';
import { encodeSqrtRatioX96, TickMath } from '@kittycorn-labs/v3-sdk';
import { DYNAMIC_FEE_FLAG, Pool } from '@kittycorn-labs/v4-sdk';
import retry, { Options as RetryOptions } from 'async-retry';
import JSBI from 'jsbi';
import { getKittycornDeployment, getTokenizePairs } from '../../util/tokenize';

import { StateView__factory } from '../../types/other/factories/StateView__factory';
import { getAddress, log, STATE_VIEW_ADDRESSES } from '../../util';
import { IMulticallProvider, Result } from '../multicall-provider';
import { ILiquidity, ISlot0, PoolProvider } from '../pool-provider';
import { ProviderConfig } from '../provider';

type V4ISlot0 = ISlot0 & {
  poolId: string;
  protocolFee: number;
  lpFee: number;
};

type V4ILiquidity = ILiquidity;

export interface IV4PoolProvider {
  getPools(
    currencyPairs: V4PoolConstruct[],
    providerConfig?: ProviderConfig
  ): Promise<V4PoolAccessor>;

  getPoolId(
    currencyA: Currency,
    currencyB: Currency,
    fee: number,
    tickSpacing: number,
    hooks: string
  ): { poolId: string; currency0: Currency; currency1: Currency };
}

export type V4PoolAccessor = {
  getPool: (
    currencyA: Currency,
    currencyB: Currency,
    fee: number,
    tickSpacing: number,
    hooks: string
  ) => Pool | undefined;
  getPoolById: (poolId: string) => Pool | undefined;
  getAllPools: () => Pool[];
};

/** Raw underlying units a Tokenize vault accepts from, or pays out to, a swap right now. */
export type TokenizeCapacity = { deposit: JSBI; withdraw: JSBI };

/** An underlying <-> Tokenize conversion edge, priced at the vault rate and bounded by its capacity. */
export class TokenizeConversionPool extends Pool {
  constructor(
    public readonly underlying: Token,
    public readonly tokenize: Token,
    sqrtPriceX96: string,
    public readonly capacity: TokenizeCapacity
  ) {
    super(
      underlying,
      tokenize,
      0,
      1,
      '0x0000000000000000000000000000000000000000',
      sqrtPriceX96,
      '1000000000000000000',
      TickMath.getTickAtSqrtRatio(JSBI.BigInt(sqrtPriceX96))
    );
  }
}

export type V4PoolRetryOptions = RetryOptions;
export type V4PoolConstruct = [Currency, Currency, number, number, string];

// TODO: export sortsBefore from v4-sdk https://github.com/Uniswap/sdks/tree/main/sdks/v4-sdk/src/utils to avoid duplication
export function sortsBefore(currencyA: Currency, currencyB: Currency): boolean {
  if (currencyA.isNative) return true;
  if (currencyB.isNative) return false;
  return currencyA.wrapped.sortsBefore(currencyB.wrapped);
}

export function isPoolFeeDynamic(
  tokenA: Currency,
  tokenB: Currency,
  tickSpacing: number,
  hooks: string,
  poolId: string
): boolean {
  return (
    Pool.getPoolId(
      tokenA!,
      tokenB!,
      DYNAMIC_FEE_FLAG,
      tickSpacing,
      hooks
    ).toLowerCase() === poolId.toLowerCase()
  );
}

export class V4PoolProvider
  extends PoolProvider<
    Currency,
    V4PoolConstruct,
    V4ISlot0,
    V4ILiquidity,
    V4PoolAccessor
  >
  implements IV4PoolProvider
{
  // Computing pool id is slow as it requires hashing, encoding etc.
  // Addresses never change so can always be cached.
  private POOL_ID_CACHE: { [key: string]: string } = {};

  /**
   * Creates an instance of V4PoolProvider.
   * @param chainId The chain id to use.
   * @param multicall2Provider The multicall provider to use to get the pools.
   * @param retryOptions The retry options for each call to the multicall.
   */
  constructor(
    chainId: ChainId,
    multicall2Provider: IMulticallProvider,
    retryOptions: V4PoolRetryOptions = {
      retries: 2,
      minTimeout: 50,
      maxTimeout: 500,
    }
  ) {
    super(chainId, multicall2Provider, retryOptions);
  }

  public async getPools(
    currencyPairs: V4PoolConstruct[],
    providerConfig?: ProviderConfig
  ): Promise<V4PoolAccessor> {
    const conversionPairs = getTokenizePairs(this.chainId);
    const deployment = getKittycornDeployment(this.chainId);
    if (!deployment || !conversionPairs.length)
      return super.getPoolsInternal(currencyPairs, providerConfig);
    const conversionIds = new Set(
      conversionPairs.map((p) => this.getPoolId(...p).poolId)
    );
    const accessor = await super.getPoolsInternal(
      currencyPairs.filter(
        (p) => !conversionIds.has(this.getPoolId(...p).poolId)
      ),
      providerConfig
    );
    const pools: { [id: string]: Pool } = {};
    for (const pool of accessor.getAllPools()) pools[pool.poolId] = pool;
    const contractInterface = new Interface([
      'function totalAssets() view returns (uint256)',
      'function totalSupply() view returns (uint256)',
      'function asset() view returns (address)',
      'function bank() view returns (address)',
      'function pendingFeeShare() view returns (uint256)',
      'function maxDeposit(address) view returns (uint256)',
      'function maxWithdraw(address) view returns (uint256)',
    ]);
    const poolManager =
      CHAIN_TO_ADDRESSES_MAP[this.chainId as SupportedChainsType]
        ?.v4PoolManagerAddress;
    if (!poolManager) throw new Error('Kittycorn chain has no PoolManager');
    await Promise.all(
      deployment.tokens.map(async ({ underlying, tokenize }) => {
        const { results } =
          await this.multicall2Provider.callMultipleFunctionsOnSameContract<
            string[],
            [BigNumber | string]
          >({
            address: tokenize.address,
            contractInterface,
            functionNames: [
              'totalAssets',
              'totalSupply',
              'asset',
              'bank',
              'pendingFeeShare',
              'maxDeposit',
              'maxWithdraw',
            ],
            // KittycornRouter mints conversion shares to the PoolManager. maxWithdraw also caps by the owner's
            // balance, but a swap only redeems shares it takes out of the PoolManager, so that cap never rejects
            // a swap that would execute.
            functionParams: [[], [], [], [], [], [poolManager], [poolManager]],
            providerConfig,
          });
        if (results.length !== 7 || results.some((r) => !r.success))
          throw new Error('Cannot read Kittycorn ERC4626 reserve');
        const values = results.map((r) =>
          r.success ? r.result[0] : undefined
        );
        if (
          String(values[2]).toLowerCase() !==
            underlying.address.toLowerCase() ||
          String(values[3]).toLowerCase() !== deployment.bank.toLowerCase()
        ) {
          throw new Error('Kittycorn Tokenize registration mismatch');
        }
        // Match Tokenize previews, including unminted fee shares and the virtual unit.
        const assets = BigNumber.from(values[0]).add(1).toString();
        const shares = BigNumber.from(values[1])
          .add(values[4]!)
          .add(1)
          .toString();
        const underlyingFirst = underlying.sortsBefore(tokenize);
        const sqrtPrice = encodeSqrtRatioX96(
          underlyingFirst ? shares : assets,
          underlyingFirst ? assets : shares
        );
        const pool = new TokenizeConversionPool(
          underlying,
          tokenize,
          sqrtPrice.toString(),
          {
            deposit: JSBI.BigInt(String(values[5])),
            withdraw: JSBI.BigInt(String(values[6])),
          }
        );
        pools[pool.poolId] = pool;
      })
    );
    return this.instantiatePoolAccessor(pools);
  }

  public getPoolId(
    currencyA: Currency,
    currencyB: Currency,
    fee: number,
    tickSpacing: number,
    hooks: string
  ): { poolId: string; currency0: Currency; currency1: Currency } {
    const { poolIdentifier, currency0, currency1 } = this.getPoolIdentifier([
      currencyA,
      currencyB,
      fee,
      tickSpacing,
      hooks,
    ]);
    return { poolId: poolIdentifier, currency0, currency1 };
  }

  protected override getLiquidityFunctionName(): string {
    return 'getLiquidity';
  }

  protected override getSlot0FunctionName(): string {
    return 'getSlot0';
  }

  protected override async getPoolsData<TReturn>(
    poolIds: string[],
    functionName: string,
    providerConfig?: ProviderConfig
  ): Promise<Result<TReturn>[]> {
    const { results, blockNumber } = await retry(async () => {
      // NOTE: V4 pools are a singleton living under PoolsManager.
      // We have to retrieve the pool data from the state view contract.
      // To begin with, we will be consistent with how v4 subgraph retrieves the pool state - via state view.
      return this.multicall2Provider.callSameFunctionOnContractWithMultipleParams<
        string[],
        TReturn
      >({
        address: STATE_VIEW_ADDRESSES[this.chainId]!,
        contractInterface: StateView__factory.createInterface(),
        functionName: functionName,
        functionParams: poolIds.map((poolId) => [poolId]),
        providerConfig,
      });
    }, this.retryOptions);

    log.debug(`Pool data fetched as of block ${blockNumber}`);

    return results;
  }

  protected override getPoolIdentifier(pool: V4PoolConstruct): {
    poolIdentifier: string;
    currency0: Currency;
    currency1: Currency;
  } {
    const [currencyA, currencyB, fee, tickSpacing, hooks] = pool;

    const [currency0, currency1] = sortsBefore(currencyA, currencyB)
      ? [currencyA, currencyB]
      : [currencyB, currencyA];
    const currency0Addr = getAddress(currency0);
    const currency1Addr = getAddress(currency1);

    const cacheKey = `${this.chainId}/${currency0Addr}/${currency1Addr}/${fee}/${tickSpacing}/${hooks}`;

    const cachedId = this.POOL_ID_CACHE[cacheKey];

    if (cachedId) {
      return { poolIdentifier: cachedId, currency0, currency1 };
    }

    const poolId = Pool.getPoolId(
      currency0,
      currency1,
      fee,
      tickSpacing,
      hooks
    );

    this.POOL_ID_CACHE[cacheKey] = poolId;

    return { poolIdentifier: poolId, currency0, currency1 };
  }

  protected instantiatePool(
    pool: V4PoolConstruct,
    slot0: V4ISlot0,
    liquidity: V4ILiquidity
  ): Pool {
    const [currency0, currency1, fee, tickSpacing, hooks] = pool;

    return new Pool(
      currency0,
      currency1,
      fee,
      tickSpacing,
      hooks,
      slot0.sqrtPriceX96.toString(),
      liquidity.toString(),
      slot0.tick
    );
  }

  protected instantiatePoolAccessor(poolIdentifierToPool: {
    [p: string]: Pool;
  }): V4PoolAccessor {
    return {
      getPool: (
        currencyA: Currency,
        currencyB: Currency,
        fee: number,
        tickSpacing: number,
        hooks: string
      ): Pool | undefined => {
        const { poolIdentifier } = this.getPoolIdentifier([
          currencyA,
          currencyB,
          fee,
          tickSpacing,
          hooks,
        ]);
        return poolIdentifierToPool[poolIdentifier];
      },
      getPoolById: (poolId: string): Pool | undefined =>
        poolIdentifierToPool[poolId],
      getAllPools: (): Pool[] => Object.values(poolIdentifierToPool),
    };
  }
}
