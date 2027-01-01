function setEntry(heap, index, bucket) {
  heap[index] = bucket;
  bucket.index = index;
}

function siftUp(heap, index, bucket) {
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (heap[parent].expiresAt <= bucket.expiresAt) break;
    setEntry(heap, index, heap[parent]);
    index = parent;
  }
  setEntry(heap, index, bucket);
}

function siftDown(heap, index, bucket) {
  for (let child = index * 2 + 1; child < heap.length; child = index * 2 + 1) {
    const right = child + 1;
    if (right < heap.length && heap[right].expiresAt < heap[child].expiresAt) child = right;
    if (bucket.expiresAt <= heap[child].expiresAt) break;
    setEntry(heap, index, heap[child]);
    index = child;
  }
  setEntry(heap, index, bucket);
}

function canAdmit(pool, now) {
  return pool.heap.length < pool.capacity || pool.heap[0]?.expiresAt <= now;
}

function updateExpiry(bucket, expiresAt) {
  const previous = bucket.expiresAt;
  bucket.expiresAt = expiresAt;
  if (expiresAt < previous) siftUp(bucket.heap, bucket.index, bucket);
  if (expiresAt > previous) siftDown(bucket.heap, bucket.index, bucket);
}

// Each pool reuses at most one expired heap entry per admission.
class ExpiringBuckets {
  #buckets = new Map();
  #reserves;
  #shared;

  constructor(capacity, { groups = [], reserve = 0 } = {}) {
    this.#reserves = new Map(groups.map(group => [group, { heap: [], capacity: reserve }]));
    this.#shared = { heap: [], capacity: capacity - this.#reserves.size * reserve };
    if (this.#shared.capacity < 0) throw new RangeError('Bucket reserves exceed capacity');
  }

  get size() { return this.#buckets.size; }

  get(key) { return this.#buckets.get(key); }

  clear() {
    this.#buckets.clear();
    this.#shared.heap.length = 0;
    for (const { heap } of this.#reserves.values()) heap.length = 0;
  }

  admit(key, value, now, expiresAt, group) {
    const reserved = this.#reserves.get(group);
    const pool = reserved && canAdmit(reserved, now) ? reserved : this.#shared;
    if (!canAdmit(pool, now)) return;
    const { heap } = pool;
    const bucket = { key, value, expiresAt, heap, index: heap.length };
    if (heap[0]?.expiresAt <= now) {
      this.#buckets.delete(heap[0].key);
      siftDown(heap, 0, bucket);
    } else {
      siftUp(heap, heap.length, bucket);
    }
    this.#buckets.set(key, bucket);
    return bucket;
  }
}

export function createFixedWindowLimiter(capacity, options) {
  const buckets = new ExpiringBuckets(capacity, options);
  return {
    get size() { return buckets.size; },
    clear() { buckets.clear(); },
    allow(key, limit, windowMs, now = Date.now(), group) {
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = buckets.admit(key, 0, now, now + windowMs, group);
      } else if (now >= bucket.expiresAt) {
        bucket.value = 0;
        updateExpiry(bucket, now + windowMs);
      }
      if (!bucket) return false;
      bucket.value += 1;
      return bucket.value <= limit;
    }
  };
}

// Keep ordinary login identities exact and separate from HTTP action slots.
// At capacity, two rows indexed by a salted digest share a fixed overflow
// window. One collision alone cannot throttle a new identity. Never evict a
// live exact bucket or drop accumulated overflow attempts on promotion.
export function createIdentityLimiter(capacity = 8192) {
  const exact = new ExpiringBuckets(capacity);
  const overflow = new Uint16Array(2 * 65536);
  let overflowUntil = 0;
  return {
    clear() { exact.clear(); overflow.fill(0); overflowUntil = 0; },
    allow(digest, limit, windowMs, now = Date.now()) {
      const bucket = exact.get(digest);
      if (bucket) {
        if (now >= bucket.expiresAt) {
          bucket.value = 0;
          updateExpiry(bucket, now + windowMs);
        }
        return ++bucket.value <= limit;
      }
      if (overflowUntil && now >= overflowUntil) {
        overflow.fill(0);
        overflowUntil = 0;
      }
      const a = parseInt(digest.slice(0, 4), 16);
      const b = 65536 + parseInt(digest.slice(4, 8), 16);
      const count = Math.min(overflow[a], overflow[b]);
      if (count >= limit) return false;
      if (exact.admit(digest, count + 1, now, count ? overflowUntil : now + windowMs)) return true;
      if (!overflowUntil) overflowUntil = now + windowMs;
      if (overflow[a] === count) overflow[a]++;
      if (overflow[b] === count) overflow[b]++;
      return true;
    }
  };
}

export function createRollingWindowLimiter(capacity, limit, windowMs) {
  const buckets = new ExpiringBuckets(capacity);
  return {
    get size() { return buckets.size; },
    allow(key, now = Date.now()) {
      const expiresAt = now + windowMs;
      const bucket = buckets.get(key);
      if (!bucket) return Boolean(buckets.admit(key, [now], now, expiresAt));

      const recent = bucket.value.filter(stamp => now - stamp < windowMs);
      if (recent.length >= limit) return false;
      recent.push(now);
      bucket.value = recent;
      // The slot stays occupied until the last counted attempt has expired.
      updateExpiry(bucket, Math.max(bucket.expiresAt, expiresAt));
      return true;
    }
  };
}
