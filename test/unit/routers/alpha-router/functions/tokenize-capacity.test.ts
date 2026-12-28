import { CurrencyAmount, TradeType } from '@kittycorn-labs/sdk-core';
import { encodeSqrtRatioX96 } from '@kittycorn-labs/v3-sdk';
import {
  isTokenizeConversion,
  KITTYCORN_BASE_SEPOLIA as config,
  Pool,
} from '@kittycorn-labs/v4-sdk';
import { BigNumber } from 'ethers';
import { V4Route, V4RouteWithValidQuote } from '../../../../../src';
import { IMulticallProvider } from '../../../../../src/providers/multicall-provider';
import { PortionProvider } from '../../../../../src/providers/portion-provider';
import { V4PoolProvider } from '../../../../../src/providers/v4/pool-provider';
import { DEFAULT_ROUTING_CONFIG_BY_CHAIN } from '../../../../../src/routers/alpha-router/config';
import { getBestSwapRoute } from '../../../../../src/routers/alpha-router/functions/best-swap-route';
import { fitsTokenizeCapacity } from '../../../../../src/routers/alpha-router/functions/tokenize-capacity';

const [usdc, usdt] = config.tokens;
const zero = '0x0000000000000000000000000000000000000000';
const price = encodeSqrtRatioX96(1, 1);
const AMPLE = '1000000000000';
const TOTAL = 10000;
const PERCENTS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

type Capacity = { deposit: string; withdraw: string };

/** Conversion edges as the provider builds them, with each vault's limits for the PoolManager. */
async function conversions(capacity: Record<string, Partial<Capacity>>) {
  const values = (tokenize: string): Record<string, unknown> => {
    const pair = config.tokens.find((t) => t.tokenize.address === tokenize)!;
    return {
      totalAssets: BigNumber.from(AMPLE),
      totalSupply: BigNumber.from(AMPLE),
      asset: pair.underlying.address,
      bank: config.bank,
      pendingFeeShare: BigNumber.from(0),
      maxDeposit: BigNumber.from(capacity[tokenize]?.deposit ?? AMPLE),
      maxWithdraw: BigNumber.from(capacity[tokenize]?.withdraw ?? AMPLE),
    };
  };
  const provider = new V4PoolProvider(84532, {
    callMultipleFunctionsOnSameContract: async ({
      address,
      functionNames,
    }: {
      address: string;
      functionNames: string[];
    }) => ({
      blockNumber: BigNumber.from(1),
      results: functionNames.map((name) => ({
        success: true,
        result: [values(address)[name]],
      })),
    }),
    callSameFunctionOnContractWithMultipleParams: async () => ({
      results: [],
      blockNumber: BigNumber.from(1),
    }),
  } as unknown as IMulticallProvider);
  const pools = (await provider.getPools([])).getAllPools();
  const edge = (tokenize: string) =>
    pools.find(
      (p) =>
        isTokenizeConversion(p) &&
        p.involvesToken(
          config.tokens.find((t) => t.tokenize.address === tokenize)!.tokenize
        )
    )!;
  return {
    provider,
    usdcEdge: edge(usdc!.tokenize.address),
    usdtEdge: edge(usdt!.tokenize.address),
  };
}

/**
 * USDC -> USDT with a plain pool and two tokenized routes that share both conversion edges. The tokenized
 * routes price 1% better, so without limits the router puts the whole swap through the vaults.
 */
async function route(
  type: TradeType,
  capacity: Record<string, Partial<Capacity>>,
  withPlain = true
) {
  const { provider, usdcEdge, usdtEdge } = await conversions(capacity);
  const plain = new V4Route(
    [
      new Pool(
        usdc!.underlying,
        usdt!.underlying,
        3000,
        60,
        zero,
        price,
        '1000000',
        0
      ),
    ],
    usdc!.underlying,
    usdt!.underlying
  );
  const tokenized = [100, 500].map(
    (fee) =>
      new V4Route(
        [
          usdcEdge,
          new Pool(
            usdc!.tokenize,
            usdt!.tokenize,
            fee,
            fee === 100 ? 1 : 10,
            zero,
            price,
            '1000000',
            0
          ),
          usdtEdge,
        ],
        usdc!.underlying,
        usdt!.underlying
      )
  );
  const exactIn = type === TradeType.EXACT_INPUT;
  const specified = exactIn ? usdc!.underlying : usdt!.underlying;
  const quoteToken = exactIn ? usdt!.underlying : usdc!.underlying;
  const quotes = PERCENTS.flatMap((percent) =>
    [...(withPlain ? [plain] : []), ...tokenized].map((r) => {
      const amount = (TOTAL * percent) / 100;
      const better = r !== plain;
      return new V4RouteWithValidQuote({
        route: r,
        percent,
        amount: CurrencyAmount.fromRawAmount(specified, amount),
        rawQuote: BigNumber.from(
          better ? (exactIn ? amount * 1.01 : amount * 0.99) : amount
        ),
        quoteToken,
        tradeType: type,
        sqrtPriceX96AfterList: [],
        initializedTicksCrossedList: [],
        quoterGasEstimate: BigNumber.from(0),
        gasModel: {
          estimateGasCost: () => ({
            gasEstimate: BigNumber.from(0),
            gasCostInToken: CurrencyAmount.fromRawAmount(quoteToken, 0),
            gasCostInUSD: CurrencyAmount.fromRawAmount(usdc!.underlying, 0),
          }),
        },
        v4PoolProvider: provider,
      });
    })
  );
  const result = await getBestSwapRoute(
    CurrencyAmount.fromRawAmount(specified, TOTAL),
    PERCENTS,
    quotes,
    type,
    84532,
    {
      ...DEFAULT_ROUTING_CONFIG_BY_CHAIN(84532),
      maxSplits: 3,
      distributionPercent: 10,
      tokenizeRoutePercent: 0,
    },
    new PortionProvider()
  );
  if (!result) return null;
  const legs = result.routes.map((r) => ({
    tokenized: r.route !== plain,
    input: Number((exactIn ? r.amount : r.quote).quotient.toString()),
    output: Number((exactIn ? r.quote : r.amount).quotient.toString()),
    percent: r.percent,
  }));
  const sum = (f: (l: (typeof legs)[number]) => number) =>
    legs.filter((l) => l.tokenized).reduce((s, l) => s + f(l), 0);
  return {
    legs,
    tokenizedPercent: sum((l) => l.percent),
    deposited: sum((l) => l.input),
    withdrawn: sum((l) => l.output),
  };
}

const T_USDC = usdc!.tokenize.address;
const T_USDT = usdt!.tokenize.address;

describe('Tokenize conversion capacity', () => {
  test.each([TradeType.EXACT_INPUT, TradeType.EXACT_OUTPUT])(
    'routes through the vaults when capacity is ample (%s)',
    async (type) => {
      const result = await route(type, {});
      expect(result!.tokenizedPercent).toBe(100);
    }
  );

  test.each([
    ['deposit', TradeType.EXACT_INPUT, { [T_USDC]: { deposit: '0' } }],
    ['deposit', TradeType.EXACT_OUTPUT, { [T_USDC]: { deposit: '0' } }],
    ['withdraw', TradeType.EXACT_INPUT, { [T_USDT]: { withdraw: '0' } }],
    ['withdraw', TradeType.EXACT_OUTPUT, { [T_USDT]: { withdraw: '0' } }],
  ])(
    'routes around a vault with no %s capacity (%s)',
    async (_side, type, capacity) => {
      const result = await route(type, capacity);
      expect(result!.tokenizedPercent).toBe(0);
      expect(result!.legs.reduce((s, l) => s + l.percent, 0)).toBe(100);
    }
  );

  test.each([TradeType.EXACT_INPUT, TradeType.EXACT_OUTPUT])(
    'finds no route when every route needs a full vault (%s)',
    async (type) => {
      expect(
        await route(type, { [T_USDC]: { deposit: '0' } }, false)
      ).toBeNull();
    }
  );

  test.each([TradeType.EXACT_INPUT, TradeType.EXACT_OUTPUT])(
    'keeps the summed deposit of a split under partial headroom (%s)',
    async (type) => {
      const result = await route(type, { [T_USDC]: { deposit: '4500' } });
      expect(result!.tokenizedPercent).toBeGreaterThan(0);
      expect(result!.deposited).toBeLessThan(4500);
      expect(result!.legs.reduce((s, l) => s + l.percent, 0)).toBe(100);
    }
  );

  test.each([TradeType.EXACT_INPUT, TradeType.EXACT_OUTPUT])(
    'keeps the summed withdrawal of a split under partial headroom (%s)',
    async (type) => {
      const result = await route(type, { [T_USDT]: { withdraw: '4500' } });
      expect(result!.tokenizedPercent).toBeGreaterThan(0);
      expect(result!.withdrawn).toBeLessThan(4500);
      expect(result!.legs.reduce((s, l) => s + l.percent, 0)).toBe(100);
    }
  );

  test('leaves a margin for rounding at exactly full capacity', async () => {
    const result = await route(TradeType.EXACT_INPUT, {
      [T_USDC]: { deposit: String(TOTAL) },
    });
    expect(result!.deposited).toBeLessThan(TOTAL);
  });

  test.each([
    ['withdrawal', TradeType.EXACT_INPUT, { [T_USDT]: { withdraw: '10150' } }],
    ['deposit', TradeType.EXACT_OUTPUT, { [T_USDC]: { deposit: '9950' } }],
  ])(
    'keeps 1%% headroom on a quoted %s that slippage can raise (%s)',
    async (_side, type, capacity) => {
      const result = await route(type, capacity);
      expect(result!.tokenizedPercent).toBeLessThan(100);
    }
  );

  test('refuses a conversion edge built without a capacity read', async () => {
    const { usdtEdge } = await conversions({});
    const unread = new Pool(
      usdc!.underlying,
      usdc!.tokenize,
      0,
      1,
      zero,
      price,
      '1000000',
      0
    );
    const quote = (pools: Pool[]) =>
      new V4RouteWithValidQuote({
        route: new V4Route(pools, usdc!.underlying, usdt!.underlying),
        percent: 100,
        amount: CurrencyAmount.fromRawAmount(usdc!.underlying, 100),
        rawQuote: BigNumber.from(100),
        quoteToken: usdt!.underlying,
        tradeType: TradeType.EXACT_INPUT,
        sqrtPriceX96AfterList: [],
        initializedTicksCrossedList: [],
        quoterGasEstimate: BigNumber.from(0),
        gasModel: {
          estimateGasCost: () => ({
            gasEstimate: BigNumber.from(0),
            gasCostInToken: CurrencyAmount.fromRawAmount(usdt!.underlying, 0),
            gasCostInUSD: CurrencyAmount.fromRawAmount(usdc!.underlying, 0),
          }),
        },
        v4PoolProvider: new V4PoolProvider(84532, {} as IMulticallProvider),
      });
    const middle = new Pool(
      usdc!.tokenize,
      usdt!.tokenize,
      100,
      1,
      zero,
      price,
      '1000000',
      0
    );
    expect(
      fitsTokenizeCapacity(
        [quote([unread, middle, usdtEdge])],
        TradeType.EXACT_INPUT
      )
    ).toBe(false);
  });
});
