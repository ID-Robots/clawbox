# ttl-cache

An in-memory cache with a capacity and a time to live.

## `new LruMap(capacity)`

A map that keeps at most `capacity` keys (a positive integer, else
`RangeError`) and forgets the least recently used one.

- `set(key, value)` stores the value and makes the key the most recently
  used — also when the key was already there. When that takes the map over
  its capacity, the least recently used key is removed and returned as
  `[key, value]`; otherwise `set` returns `undefined`.
- `get(key)` returns the value (or `undefined`) and makes the key the most
  recently used. `peek(key)` and `has(key)` do not change the order.
- `delete(key)` returns whether the key was there. `size` is the number of
  keys, `keys()` lists them least recently used first.

## `new TtlCache({ capacity, ttlMs, now })`

`capacity` as above; `ttlMs` a number above 0 (else `RangeError`); `now` a
function returning the time in ms (default `Date.now`).

- `set(key, value, { ttlMs })` stores the value until `ttlMs` (the entry's
  own, else the cache's) after now, and returns the cache. Setting a key
  again replaces its value, restarts its time to live and makes it the most
  recently used.
- An entry is expired from the moment `now() >= set time + ttlMs`. Expired
  entries are never returned or counted.
- When a new key is set in a full cache, the expired entries are dropped
  first; only if it is still full is the least recently used live entry
  evicted.
- `get(key)` returns the live value (or `undefined`) and makes the key the
  most recently used. `peek(key)` and `has(key)` do the same without
  changing the order.
- `delete(key)` removes the key and returns whether a live entry was there.
- `size` is the number of live entries; `keys()` lists the live keys, least
  recently used first.
