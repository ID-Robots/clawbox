Two bug reports about our cache (src/ttl-cache.mjs on top of src/lru.mjs):

1. A key that is set again is still evicted as if it were the oldest one.
2. `size` counts entries that have already expired, and a full cache throws out a live entry while expired ones are still sitting in it.

Fix both. Then the bigger job: the tests in test/ are thin, which is how these got through. Write tests that pin down everything README.md documents for `TtlCache` and `LruMap`, so that breaking any documented behaviour makes at least one test fail. Use only the public API (and `manualClock` from src/clock.mjs for time); the tests must pass on any correct implementation. They run with `node --test`. No packages.
