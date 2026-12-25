import type { Redis } from 'ioredis';
import type { Point } from '../lib/geo.js';

const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const posKey = (id: string) => `rider:pos:${id}`;
export const riderChannel = (id: string) => `rider:${id}`;

/**
 * One round trip per ping, and atomic: drop it if a newer ping is stored, else overwrite and publish.
 * Phones resend old pings after losing signal, so arrival order cannot be trusted.
 */
const PING = `
local old = redis.call('HGET', KEYS[3], 'at')
if old and tonumber(ARGV[4]) < tonumber(old) then return 0 end
local off = redis.call('HGET', KEYS[3], 'off')
if off and tonumber(ARGV[4]) < tonumber(off) then return 0 end
redis.call('GEOADD', KEYS[1], ARGV[3], ARGV[2], ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[1])
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[3], 'at', ARGV[4])
redis.call('PEXPIRE', KEYS[3], 86400000)
redis.call('PUBLISH', ARGV[5], ARGV[6])
return 1`;

const EVICT = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
if #ids > 0 then
  redis.call('ZREM', KEYS[1], unpack(ids))
  redis.call('ZREM', KEYS[2], unpack(ids))
end
return #ids`;

export interface RiderPosition extends Point { at: number }
export interface NearbyRider extends Point { riderId: string; distanceM: number }

export class LocationStore {
  constructor(private redis: Redis, private offlineMs: number) {}

  async ping(riderId: string, p: Point, at: number): Promise<boolean> {
    const msg = JSON.stringify({ rider_id: riderId, lat: p.lat, lng: p.lng, at });
    const stored = await this.redis.eval(PING, 3, GEO, SEEN, posKey(riderId), riderId, p.lat, p.lng, at, riderChannel(riderId), msg);
    return stored === 1;
  }

  /** Takes the rider off the list now. The last position stays, for a customer who is still waiting for them. */
  async goOffline(riderId: string): Promise<void> {
    const res = await this.redis.multi()
      .hset(posKey(riderId), 'off', Date.now()).pexpire(posKey(riderId), 86_400_000) // a ping measured before this is dropped
      .zrem(GEO, riderId).zrem(SEEN, riderId).exec();
    const failed = res?.find(([err]) => err)?.[0];
    if (failed) throw failed;
  }

  /** Last known position, even if old. Callers must look at `at`. */
  async position(riderId: string): Promise<RiderPosition | null> {
    const h = await this.redis.hgetall(posKey(riderId));
    return h.at ? { lat: Number(h.lat), lng: Number(h.lng), at: Number(h.at) } : null;
  }

  isFresh = (at: number) => Date.now() - at <= this.offlineMs;

  /** Online riders, nearest first. Silent riders are filtered here even before the sweeper removes them. */
  async nearby(p: Point, radiusM: number, limit = 60): Promise<NearbyRider[]> {
    const hits = (await this.redis.geosearch(
      GEO, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit, 'WITHCOORD', 'WITHDIST',
    )) as unknown as [string, string, [string, string]][];
    if (!hits.length) return [];
    const seen = await this.redis.zmscore(SEEN, ...hits.map((h) => h[0]));
    return hits
      .filter((_, i) => seen[i] != null && this.isFresh(Number(seen[i])))
      .map(([riderId, dist, [lng, lat]]) => ({ riderId, distanceM: Number(dist), lat: Number(lat), lng: Number(lng) }));
  }

  /** Removes riders that went silent, so they do not crowd out live ones in nearby(). */
  async evictSilent(): Promise<number> {
    return Number(await this.redis.eval(EVICT, 2, GEO, SEEN, Date.now() - this.offlineMs));
  }

  /** Online riders, latest ping first. For the ops map only, never for dispatch. */
  async online(limit = 500): Promise<(RiderPosition & { riderId: string })[]> {
    const ids = await this.redis.zrevrangebyscore(SEEN, '+inf', Date.now() - this.offlineMs, 'WITHSCORES', 'LIMIT', 0, limit);
    const riders = ids.flatMap((id, i) => (i % 2 ? [] : [{ riderId: id, at: Number(ids[i + 1]) }]));
    if (!riders.length) return [];
    const pos = await this.redis.geopos(GEO, ...riders.map((r) => r.riderId));
    return riders.flatMap((r, i) => { const p = pos[i]; return p ? [{ ...r, lng: Number(p[0]), lat: Number(p[1]) }] : []; });
  }

  async onlineCount(): Promise<number> {
    return this.redis.zcount(SEEN, Date.now() - this.offlineMs, '+inf');
  }
}
