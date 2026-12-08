import NodeCache from 'node-cache';
import { NodeJSCache } from '../../../src';

describe('NodeJSCache', () => {
  const underlyingCache = new NodeCache();
  const cache = new NodeJSCache<string>(underlyingCache);

  it('set keys and batchGet', async () => {
    await Promise.all([
      cache.set('key1', 'value1'),
      cache.set('key2', 'value2'),
    ]);

    const batchGet = await cache.batchGet(new Set(['key1', 'key2', 'key3']));
    expect(batchGet['key1']).toEqual('value1');
    expect(batchGet['key2']).toEqual('value2');
    expect(batchGet['key3']).toBeUndefined();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('set keys with ttl', async () => {
    const now = Date.UTC(2026, 0, 1);
    jest.spyOn(Date, 'now').mockReturnValue(now);

    await Promise.all([
      cache.set('key1', 'value1', 600),
      cache.set('key2', 'value2', 10),
    ]);

    expect(underlyingCache.getTtl('key1')).toEqual(now + 600 * 1000);
    expect(underlyingCache.getTtl('key2')).toEqual(now + 10 * 1000);
  });
});
