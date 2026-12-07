// ============================================================================
// S2sReplayDO — Strongly consistent, single-threaded Durable Object store
// for atomic S2S v2 nonce replay protection.
//
// Each shard serializes all incoming `/claim` operations via `_opQueue` on top
// of Durable Object transactional storage (`this.state.storage`), preventing
// concurrent check-then-set races across isolates or PoPs.
//
// Wrangler requires Durable Object classes to be NAMED EXPORTS from the Worker
// entrypoint (`worker-proxy.js` re-exports `export { S2sReplayDO };`).
// ============================================================================

const NONCE_KEY_PREFIX = 'n:';
const NONCE_RE = /^[A-Za-z0-9._:-]{4,128}$/;
const ALARM_INTERVAL_MS = 60_000;
const DELETE_BATCH_LIMIT = 128;

function isPositiveSafeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

class S2sReplayDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this._opQueue = Promise.resolve();
  }

  _runExclusive(fn) {
    const next = this._opQueue.then(fn, fn);
    this._opQueue = next.catch(() => {});
    return next;
  }

  async _ensureAlarmScheduled(nowMs) {
    try {
      if (typeof this.state?.storage?.getAlarm !== 'function' || typeof this.state?.storage?.setAlarm !== 'function') {
        return;
      }
      const existingAlarm = await this.state.storage.getAlarm();
      if (!existingAlarm) {
        await this.state.storage.setAlarm(nowMs + ALARM_INTERVAL_MS);
      }
    } catch {
      // Non-fatal: replay enforcement relies on storage.get/put, not alarm scheduling
    }
  }

  async fetch(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return Response.json({ ok: false, code: 'S2S_REPLAY_BAD_REQUEST', message: 'Invalid request' }, { status: 400 });
    }

    if (request.method !== 'POST' || url.pathname !== '/claim') {
      return Response.json({ ok: false, code: 'S2S_REPLAY_NOT_FOUND', message: 'Not found' }, { status: 404 });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false, code: 'S2S_REPLAY_BAD_REQUEST', message: 'Invalid JSON payload' }, { status: 400 });
    }

    const nonce = typeof body?.nonce === 'string' ? body.nonce.trim() : '';
    if (!NONCE_RE.test(nonce) || nonce.startsWith('mev:')) {
      return Response.json({ ok: false, code: 'S2S_INVALID_NONCE', message: 'Invalid nonce' }, { status: 400 });
    }

    const nowSec = Number(body?.nowSec);
    const expiresAt = Number(body?.expiresAt);
    const timestamp = Number(body?.timestamp);
    if (!isPositiveSafeInt(nowSec) || !isPositiveSafeInt(expiresAt) || !isPositiveSafeInt(timestamp) || expiresAt < nowSec) {
      return Response.json({ ok: false, code: 'S2S_REPLAY_BAD_REQUEST', message: 'Invalid expiry metadata' }, { status: 400 });
    }

    const action = typeof body?.action === 'string' ? body.action.slice(0, 128) : '';
    const method = typeof body?.method === 'string' ? body.method.slice(0, 16) : '';
    const path = typeof body?.path === 'string' ? body.path.slice(0, 256) : '';

    return await this._runExclusive(async () => {
      if (!this.state?.storage || typeof this.state.storage.get !== 'function' || typeof this.state.storage.put !== 'function') {
        return Response.json(
          { ok: false, code: 'S2S_REPLAY_STORE_UNAVAILABLE', message: 'S2S replay store unavailable' },
          { status: 503 }
        );
      }

      const storageKey = `${NONCE_KEY_PREFIX}${nonce}`;
      try {
        const existing = await this.state.storage.get(storageKey);
        if (existing && isPositiveSafeInt(existing.expiresAt) && existing.expiresAt >= nowSec) {
          return Response.json(
            {
              ok: false,
              replay: true,
              code: 'S2S_NONCE_REPLAY_DETECTED',
              message: 'Duplicate S2S nonce rejected',
            },
            { status: 409 }
          );
        }

        await this.state.storage.put(storageKey, {
          action,
          method,
          path,
          timestamp,
          expiresAt,
          createdAt: nowSec,
        });
      } catch {
        return Response.json(
          {
            ok: false,
            code: 'S2S_REPLAY_STORE_UNAVAILABLE',
            message: 'S2S replay store unavailable',
          },
          { status: 503 }
        );
      }

      await this._ensureAlarmScheduled(nowSec * 1000);

      return Response.json(
        {
          ok: true,
          claimed: true,
          expiresAt,
        },
        { status: 200 }
      );
    });
  }

  async alarm() {
    await this._runExclusive(async () => {
      if (!this.state?.storage || typeof this.state.storage.list !== 'function') {
        return;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      let entries;
      try {
        entries = await this.state.storage.list({ prefix: NONCE_KEY_PREFIX });
      } catch {
        return;
      }

      const expiredKeys = [];
      let hasActive = false;
      for (const [key, val] of entries) {
        if (!val || !isPositiveSafeInt(val.expiresAt) || val.expiresAt < nowSec) {
          expiredKeys.push(key);
        } else {
          hasActive = true;
        }
      }

      if (expiredKeys.length > 0 && typeof this.state.storage.delete === 'function') {
        for (let i = 0; i < expiredKeys.length; i += DELETE_BATCH_LIMIT) {
          const batch = expiredKeys.slice(i, i + DELETE_BATCH_LIMIT);
          try {
            await this.state.storage.delete(batch);
          } catch {
            // Best-effort cleanup; expired keys still fail expiration check on read
          }
        }
      }

      if (hasActive && typeof this.state.storage.setAlarm === 'function') {
        try {
          await this.state.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
        } catch {}
      }
    });
  }
}

export { S2sReplayDO };
