'use strict';

/**
 * Offline regression tests for RC-3.1 Crypto Admin authorization hardening.
 * - Uses Node's built-in node:test + node:assert/strict.
 * - Zero .env loading, zero Supabase/PostgreSQL connections, zero HTTP server,
 *   zero provider calls, zero real data mutations.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SERVER_ROOT = path.resolve(__dirname, '..');

// Deterministic RFC 4122-shaped test UUIDs (synthetic only)
const ACTIVE_ADMIN_1 = '11111111-1111-4111-8111-111111111111';
const ACTIVE_ADMIN_2 = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const SUPPORT_ID = '44444444-4444-4444-8444-444444444444';
const SUSPENDED_ADMIN = '55555555-5555-4555-8555-555555555555';
const DISABLED_ADMIN = '66666666-6666-4666-8666-666666666666';
const INACTIVE_ADMIN = '77777777-7777-4777-8777-777777777777';
const NULL_STATUS_ADMIN = '88888888-8888-4888-8888-888888888888';
const MISSING_ADMIN = '99999999-9999-4999-8999-999999999999';
const TX_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WALLET_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OUTBOX_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const VALID_TOKEN_PREFIX = 'synthetic_jwt_token_';

// ── In-memory stateful mocks ─────────────────────────────────────────────────
const state = {
  authHandler: null,
  profileQueryHandler: null,
  profiles: new Map(),
  transactions: new Map(),
  approvals: [],
  wallets: new Map(),
  auditLogs: [],
  outboxEvents: new Map(),
  poolQueries: [],
  acquireCount: 0,
  releaseCount: 0,
  rollbackCount: 0,
  commitCount: 0,
  workerCalls: {
    custodySync: 0,
    outboxMetrics: 0,
    outboxProcess: 0,
    reserveRatios: 0
  },
  injectErrors: {
    begin: null,
    auditInsert: null,
    approvalInsert: null,
    rollback: null
  },
  txMutex: Promise.resolve(),
  loggerCalls: []
};

function resetState() {
  state.profiles = new Map([
    [ACTIVE_ADMIN_1, { id: ACTIVE_ADMIN_1, role: 'admin', status: 'active', email: 'admin1@example.test' }],
    [ACTIVE_ADMIN_2, { id: ACTIVE_ADMIN_2, role: 'admin', status: 'active', email: 'admin2@example.test' }],
    [USER_ID, { id: USER_ID, role: 'user', status: 'active', email: 'user@example.test' }],
    [SUPPORT_ID, { id: SUPPORT_ID, role: 'support', status: 'active', email: 'support@example.test' }],
    [SUSPENDED_ADMIN, { id: SUSPENDED_ADMIN, role: 'admin', status: 'suspended', email: 'susp@example.test' }],
    [DISABLED_ADMIN, { id: DISABLED_ADMIN, role: 'admin', status: 'disabled', email: 'dis@example.test' }],
    [INACTIVE_ADMIN, { id: INACTIVE_ADMIN, role: 'admin', status: 'inactive', email: 'inact@example.test' }],
    [NULL_STATUS_ADMIN, { id: NULL_STATUS_ADMIN, role: 'admin', status: null, email: 'nullstat@example.test' }]
  ]);
  state.transactions = new Map();
  state.approvals = [];
  state.wallets = new Map([
    [
      `${USER_ID}:USDT`,
      { id: WALLET_ID, user_id: USER_ID, currency: 'USDT', status: 'ACTIVE', version: 1 }
    ]
  ]);
  state.auditLogs = [];
  state.outboxEvents = new Map([
    [OUTBOX_ID, { id: OUTBOX_ID, status: 'DEAD_LETTER', event_name: 'test.event' }]
  ]);
  state.poolQueries = [];
  state.acquireCount = 0;
  state.releaseCount = 0;
  state.rollbackCount = 0;
  state.commitCount = 0;
  state.workerCalls = { custodySync: 0, outboxMetrics: 0, outboxProcess: 0, reserveRatios: 0 };
  state.injectErrors = { begin: null, auditInsert: null, approvalInsert: null, rollback: null };
  state.txMutex = Promise.resolve();
  state.loggerCalls = [];
  state.authHandler = async (token) => {
    const map = {
      [`${VALID_TOKEN_PREFIX}active_admin_1`]: { id: ACTIVE_ADMIN_1, email: 'admin1@example.test' },
      [`${VALID_TOKEN_PREFIX}active_admin_2`]: { id: ACTIVE_ADMIN_2, email: 'admin2@example.test' },
      [`${VALID_TOKEN_PREFIX}standard_user`]: { id: USER_ID, email: 'user@example.test' },
      [`${VALID_TOKEN_PREFIX}support_user`]: { id: SUPPORT_ID, email: 'support@example.test' },
      [`${VALID_TOKEN_PREFIX}suspended_admin`]: { id: SUSPENDED_ADMIN, email: 'susp@example.test' },
      [`${VALID_TOKEN_PREFIX}disabled_admin`]: { id: DISABLED_ADMIN, email: 'dis@example.test' },
      [`${VALID_TOKEN_PREFIX}inactive_admin`]: { id: INACTIVE_ADMIN, email: 'inact@example.test' },
      [`${VALID_TOKEN_PREFIX}null_status_admin`]: { id: NULL_STATUS_ADMIN, email: 'nullstat@example.test' },
      [`${VALID_TOKEN_PREFIX}missing_profile`]: { id: MISSING_ADMIN, email: 'missing@example.test' }
    };
    const user = map[token];
    if (!user) return { data: { user: null }, error: { status: 401, message: 'Invalid JWT' } };
    return { data: { user }, error: null };
  };
  state.profileQueryHandler = async (userId) => {
    const profile = state.profiles.get(userId);
    if (!profile) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
    return { data: { ...profile }, error: null };
  };
}

function seedTx(overrides = {}) {
  const tx = {
    id: TX_ID,
    user_id: USER_ID,
    wallet_id: WALLET_ID,
    type: 'WITHDRAWAL',
    currency: 'USDT',
    amount: '5000',
    status: 'PENDING_APPROVAL',
    approval_status: 'PENDING_APPROVAL',
    required_approvals: 1,
    approvals_count: 0,
    ...overrides
  };
  state.transactions.set(tx.id, tx);
  return tx;
}

function cloneSnapshot() {
  return {
    transactions: new Map([...state.transactions.entries()].map(([k, v]) => [k, { ...v }])),
    approvals: state.approvals.map((a) => ({ ...a })),
    wallets: new Map([...state.wallets.entries()].map(([k, v]) => [k, { ...v }])),
    auditLogs: state.auditLogs.map((l) => ({ ...l }))
  };
}

function restoreSnapshot(snap) {
  state.transactions = snap.transactions;
  state.approvals = snap.approvals;
  state.wallets = snap.wallets;
  state.auditLogs = snap.auditLogs;
}

async function executeSql(sql, params = [], txCtx = null) {
  state.poolQueries.push({ sql, params });
  const normalized = sql.replace(/\s+/g, ' ').trim();

  if (normalized === 'BEGIN') {
    if (state.injectErrors.begin) throw state.injectErrors.begin;
    if (txCtx) {
      let releaseLock;
      const prev = state.txMutex;
      state.txMutex = new Promise((r) => { releaseLock = r; });
      await prev;
      txCtx.releaseLock = releaseLock;
      txCtx.snapshot = cloneSnapshot();
    }
    return { rows: [], rowCount: 0 };
  }

  if (normalized === 'COMMIT') {
    state.commitCount++;
    if (txCtx?.releaseLock) {
      txCtx.snapshot = null;
      const fn = txCtx.releaseLock;
      txCtx.releaseLock = null;
      fn();
    }
    return { rows: [], rowCount: 0 };
  }

  if (normalized === 'ROLLBACK') {
    state.rollbackCount++;
    if (state.injectErrors.rollback) {
      // Do NOT restore snapshot on a failed ROLLBACK; mirror unrolled-back state honestly.
      if (txCtx?.releaseLock) {
        const fn = txCtx.releaseLock;
        txCtx.releaseLock = null;
        fn();
      }
      throw state.injectErrors.rollback;
    }
    if (txCtx?.snapshot) {
      restoreSnapshot(txCtx.snapshot);
      txCtx.snapshot = null;
    }
    if (txCtx?.releaseLock) {
      const fn = txCtx.releaseLock;
      txCtx.releaseLock = null;
      fn();
    }
    return { rows: [], rowCount: 0 };
  }

  // Profiles lock query
  if (normalized.includes('FROM public.profiles WHERE id = $1')) {
    const profile = state.profiles.get(params[0]);
    return { rows: profile ? [{ ...profile }] : [], rowCount: profile ? 1 : 0 };
  }

  // Transactions lock query
  if (normalized.includes('FROM public.crypto_transactions WHERE id = $1')) {
    const tx = state.transactions.get(params[0]);
    return { rows: tx ? [{ ...tx }] : [], rowCount: tx ? 1 : 0 };
  }

  // Duplicate vote check
  if (normalized.includes('FROM public.crypto_payout_approvals WHERE transaction_id = $1 AND admin_id = $2')) {
    const hit = state.approvals.find(
      (a) => a.transaction_id === params[0] && a.admin_id === params[1]
    );
    return { rows: hit ? [{ id: hit.id, action: hit.action }] : [], rowCount: hit ? 1 : 0 };
  }

  // Insert approval vote
  if (normalized.startsWith('INSERT INTO public.crypto_payout_approvals')) {
    if (state.injectErrors.approvalInsert) throw state.injectErrors.approvalInsert;
    const row = {
      id: `vote_${state.approvals.length + 1}`,
      transaction_id: params[0],
      admin_id: params[1],
      action: params[2],
      reason: params[3],
      ip_address: params[4]
    };
    state.approvals.push(row);
    return { rows: [row], rowCount: 1 };
  }

  // Count distinct approvals (SQL embeds action = 'APPROVED')
  if (normalized.includes('COUNT(DISTINCT admin_id) FROM public.crypto_payout_approvals')) {
    const actionFilter = normalized.includes("action = 'APPROVED'") ? 'APPROVED' : params[1];
    const unique = new Set(
      state.approvals
        .filter((a) => a.transaction_id === params[0] && a.action === actionFilter)
        .map((a) => a.admin_id)
    );
    return { rows: [{ count: String(unique.size) }], rowCount: 1 };
  }

  // Update transaction approval state
  if (normalized.startsWith('UPDATE public.crypto_transactions SET approvals_count = $1')) {
    const tx = state.transactions.get(params[3]);
    if (!tx) return { rows: [], rowCount: 0 };
    tx.approvals_count = params[0];
    tx.approval_status = params[1];
    tx.status = params[2];
    return { rows: [{ ...tx }], rowCount: 1 };
  }

  // Wallet select FOR UPDATE
  if (normalized.includes('FROM public.crypto_wallets WHERE user_id = $1 AND currency = $2')) {
    const wallet = state.wallets.get(`${params[0]}:${params[1]}`);
    return { rows: wallet ? [{ id: wallet.id, status: wallet.status }] : [], rowCount: wallet ? 1 : 0 };
  }

  // Wallet state update
  if (normalized.startsWith('UPDATE public.crypto_wallets SET status = $1')) {
    for (const [key, wallet] of state.wallets.entries()) {
      if (wallet.id === params[1]) {
        const updated = { ...wallet, status: params[0], version: wallet.version + 1 };
        state.wallets.set(key, updated);
        return { rows: [{ ...updated }], rowCount: 1 };
      }
    }
    return { rows: [], rowCount: 0 };
  }

  // Audit log insert
  if (normalized.startsWith('INSERT INTO public.crypto_audit_logs')) {
    if (state.injectErrors.auditInsert) throw state.injectErrors.auditInsert;
    const row = {
      user_id: params[0],
      action: normalized.includes("'WALLET_STATE_CHANGE'") ? 'WALLET_STATE_CHANGE' : 'OUTBOX_EVENT_REPLAYED',
      entity_type: normalized.includes("'crypto_wallets'") ? 'crypto_wallets' : 'crypto_outbox_events',
      entity_id: params[1],
      details: JSON.parse(params[2]),
      ip_address: params[3] || null
    };
    state.auditLogs.push(row);
    return { rows: [row], rowCount: 1 };
  }

  // Route read/write queries for the 8 crypto admin endpoints
  if (normalized.includes('FROM public.custody_balances')) return { rows: [], rowCount: 0 };
  if (normalized.includes('GROUP BY currency')) return { rows: [], rowCount: 0 };
  if (normalized.includes('SELECT COUNT(*) FROM public.crypto_transactions')) return { rows: [{ count: '0' }], rowCount: 1 };
  if (normalized.includes('FROM public.crypto_reconciliation_reports')) return { rows: [], rowCount: 0 };
  if (normalized.includes('FROM public.crypto_transactions ct')) return { rows: [], rowCount: 0 };
  if (normalized.includes('FROM public.crypto_outbox_events WHERE id = $1')) {
    const ev = state.outboxEvents.get(params[0]);
    return { rows: ev ? [{ ...ev }] : [], rowCount: ev ? 1 : 0 };
  }
  if (normalized.startsWith('UPDATE public.crypto_outbox_events')) return { rows: [], rowCount: 1 };
  if (normalized.includes('FROM public.crypto_accounts')) return { rows: [{ total_assets: '0', total_liabilities: '0' }], rowCount: 1 };
  if (normalized.includes('FROM public.crypto_outbox_events WHERE status IN')) return { rows: [], rowCount: 0 };

  throw new Error(`Unexpected SQL in offline mock: ${normalized}`);
}

// ── Stub all external/DB/worker modules in require.cache BEFORE loading targets ─
function installStub(relPath, exportsObj) {
  const fullPath = require.resolve(path.join(SERVER_ROOT, relPath));
  require.cache[fullPath] = {
    id: fullPath,
    filename: fullPath,
    loaded: true,
    exports: exportsObj
  };
}

const mockLogger = {
  info: (msg) => state.loggerCalls.push({ level: 'info', msg }),
  warn: (msg) => state.loggerCalls.push({ level: 'warn', msg }),
  error: (msg) => state.loggerCalls.push({ level: 'error', msg }),
  debug: () => {}
};

const mockSupabase = {
  auth: {
    getUser: async (token) => state.authHandler(token)
  },
  from: (table) => {
    assert.equal(table, 'profiles', 'Middleware must query only profiles');
    return {
      select: (cols) => {
        assert.equal(cols, 'id, role, status');
        return {
          eq: (col, val) => {
            assert.equal(col, 'id');
            return {
              single: async () => state.profileQueryHandler(val)
            };
          }
        };
      }
    };
  }
};

const mockPool = {
  query: async (sql, params) => executeSql(sql, params, null),
  connect: async () => {
    state.acquireCount++;
    const txCtx = { releaseLock: null, snapshot: null };
    let released = false;
    return {
      query: async (sql, params) => executeSql(sql, params, txCtx),
      release: () => {
        assert.equal(released, false, 'pg client must not be released more than once');
        released = true;
        state.releaseCount++;
        if (txCtx.releaseLock) {
          const fn = txCtx.releaseLock;
          txCtx.releaseLock = null;
          fn();
        }
      }
    };
  }
};

installStub('utils/logger.js', mockLogger);
installStub('config/supabase.js', mockSupabase);
installStub('config/pgPool.js', mockPool);
installStub('services/treasury/TreasuryService.js', {
  calculateReserveRatios: async () => {
    state.workerCalls.reserveRatios++;
    return [];
  }
});
installStub('workers/CryptoCustodySyncWorker.js', {
  sync: async () => {
    state.workerCalls.custodySync++;
    return [];
  },
  getHeartbeat: () => ({ status: 'ACTIVE' })
});
installStub('workers/CryptoOutboxWorker.js', {
  getOutboxMetrics: async () => {
    state.workerCalls.outboxMetrics++;
    return [];
  },
  processOutboxEvents: async () => {
    state.workerCalls.outboxProcess++;
  },
  getHeartbeat: () => ({ status: 'ACTIVE' })
});
installStub('services/reconciliation/CryptoReconciliationEngine.js', {});
installStub('config/SystemState.js', { mode: 'NORMAL' });

const requireActiveCryptoAdmin = require(path.join(SERVER_ROOT, 'middleware/requireActiveCryptoAdmin.js'));
const cryptoRiskEngine = require(path.join(SERVER_ROOT, 'services/risk/CryptoRiskEngine.js'));
const cryptoAdminRouter = require(path.join(SERVER_ROOT, 'routes/admin/cryptoAdminRoutes.js'));

// ── Direct Express req/res/next harness (NO HTTP server / sockets) ───────────
function createMockReq({ headers = {}, query = {}, body = {}, method = 'GET', url = '/', ip = '127.0.0.1' } = {}) {
  return { headers, query, body, method, url, path: url, originalUrl: `/api/admin/crypto${url}`, ip };
}

function createMockRes() {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

async function invokeMiddleware(req) {
  const res = createMockRes();
  let nextCount = 0;
  let nextErr = null;
  await requireActiveCryptoAdmin(req, res, (err) => {
    nextCount++;
    if (err) nextErr = err;
  });
  return { res, nextCount, nextErr };
}

function getRouterLayers() {
  const middlewareLayers = [];
  const routeLayers = [];
  cryptoAdminRouter.stack.forEach((layer, index) => {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]);
      routeLayers.push({ index, methods, path: layer.route.path, stack: layer.route.stack });
    } else {
      middlewareLayers.push({ index, name: layer.name, handle: layer.handle });
    }
  });
  return { middlewareLayers, routeLayers };
}

async function dispatchRoute(method, routePath, reqOpts = {}) {
  const req = createMockReq({ ...reqOpts, method, url: routePath });
  const res = createMockRes();
  const { middlewareLayers, routeLayers } = getRouterLayers();
  const targetRoute = routeLayers.find(
    (r) => r.path === routePath && r.methods.includes(method.toLowerCase())
  );
  assert.ok(targetRoute, `Route ${method} ${routePath} must exist`);

  const chain = [
    ...middlewareLayers.filter((m) => m.index < targetRoute.index).map((m) => m.handle),
    ...targetRoute.stack.map((s) => s.handle)
  ];

  let idx = 0;
  const runNext = async (err) => {
    if (err) throw err;
    const handler = chain[idx++];
    if (!handler) return;
    let calledNext = false;
    await handler(req, res, async (nextErr) => {
      calledNext = true;
      await runNext(nextErr);
    });
    if (!calledNext) return;
  };
  await runNext();
  return { req, res };
}

const ALL_EIGHT_ROUTES = [
  { method: 'GET', path: '/custody', body: {} },
  { method: 'POST', path: '/sync', body: {} },
  { method: 'GET', path: '/approvals', body: {} },
  { method: 'POST', path: '/approvals/action', body: { transactionId: TX_ID, action: 'APPROVED' } },
  { method: 'GET', path: '/reconciliation', body: {} },
  { method: 'GET', path: '/outbox/metrics', body: {} },
  { method: 'POST', path: '/outbox/replay', body: { outboxId: OUTBOX_ID, dryRun: true } },
  { method: 'GET', path: '/health', body: {} }
];

// ── Tests: Middleware ────────────────────────────────────────────────────────
test('middleware rejects missing, malformed, non-Bearer, null, undefined, and short tokens with 401', async () => {
  resetState();
  let authCalls = 0;
  state.authHandler = async () => {
    authCalls++;
    return { data: { user: { id: ACTIVE_ADMIN_1 } }, error: null };
  };

  const badHeaders = [
    undefined,
    '',
    '   ',
    'Bearer ',
    'Bearer   ',
    'Basic c3ludGhldGljX3Rva2VuXzEyMzQ1',
    `Bearer ${VALID_TOKEN_PREFIX}active_admin_1 extra`,
    `Bearer  ${VALID_TOKEN_PREFIX}active_admin_1`,
    'Bearer null',
    'Bearer NULL',
    'Bearer undefined',
    'Bearer UNDEFINED',
    'Bearer short',
    `${VALID_TOKEN_PREFIX}active_admin_1`
  ];

  for (const authorization of badHeaders) {
    const req = createMockReq({ headers: authorization === undefined ? {} : { authorization } });
    const { res, nextCount } = await invokeMiddleware(req);
    assert.equal(res.statusCode, 401, `Expected 401 for header=${JSON.stringify(authorization)}`);
    assert.equal(res.body.success, false);
    assert.equal(nextCount, 0);
  }
  assert.equal(authCalls, 0);
});

test('middleware rejects query, body, and cookie tokens even when token belongs to an active admin', async () => {
  resetState();
  const validToken = `${VALID_TOKEN_PREFIX}active_admin_1`;
  const cases = [
    { query: { token: validToken } },
    { body: { token: validToken } },
    { headers: { cookie: `sb-access-token=${validToken}; token=${validToken}` } }
  ];

  for (const reqOpts of cases) {
    const { res, nextCount } = await invokeMiddleware(createMockReq(reqOpts));
    assert.equal(res.statusCode, 401);
    assert.equal(nextCount, 0);
  }
});

test('middleware distinguishes invalid auth (401), unavailable service (503), and unexpected errors (500)', async () => {
  resetState();

  state.authHandler = async () => ({ data: { user: null }, error: { status: 401, message: 'SECRET_JWT_DETAIL' } });
  let out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}bad_jwt_token` } }));
  assert.equal(out.res.statusCode, 401);
  assert.equal(JSON.stringify(out.res.body).includes('SECRET_JWT_DETAIL'), false);
  assert.equal(out.nextCount, 0);

  state.authHandler = async () => ({ data: { user: null }, error: { status: 503, message: 'UPSTREAM_503_SECRET' } });
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 503);
  assert.equal(JSON.stringify(out.res.body).includes('UPSTREAM_503_SECRET'), false);
  assert.equal(out.nextCount, 0);

  state.authHandler = async () => {
    const e = new Error('fetch failed SECRET_HOST');
    e.code = 'ECONNREFUSED';
    throw e;
  };
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 503);
  assert.equal(JSON.stringify(out.res.body).includes('SECRET_HOST'), false);

  state.authHandler = async () => {
    throw new Error('BOOM_UNEXPECTED_INTERNAL');
  };
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 500);
  assert.equal(JSON.stringify(out.res.body).includes('BOOM_UNEXPECTED_INTERNAL'), false);

  state.authHandler = async () => ({ data: { user: { id: ACTIVE_ADMIN_1 } }, error: null });
  state.profileQueryHandler = async () => ({ data: null, error: { code: '08006', message: 'connection failure SECRET_DB' } });
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 500);
  assert.equal(JSON.stringify(out.res.body).includes('SECRET_DB'), false);

  // Missing user with null error and whitespace-only user.id -> 401 with zero profile queries
  let profileLookups = 0;
  state.profileQueryHandler = async (id) => {
    profileLookups++;
    return { data: state.profiles.get(id) || null, error: null };
  };
  state.authHandler = async () => ({ data: { user: null }, error: null });
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 401);
  assert.equal(out.nextCount, 0);
  assert.equal(profileLookups, 0);

  state.authHandler = async () => ({ data: { user: { id: '   ' } }, error: null });
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 401);
  assert.equal(out.nextCount, 0);
  assert.equal(profileLookups, 0);

  // Profile returning { data: null, error: null } -> 403
  state.authHandler = async () => ({ data: { user: { id: ACTIVE_ADMIN_1 } }, error: null });
  state.profileQueryHandler = async () => ({ data: null, error: null });
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 403);
  assert.equal(out.nextCount, 0);

  // Thrown profile lookup errors -> 503 for outage, 500 for unexpected
  state.profileQueryHandler = async () => {
    const e = new Error('connect ECONNREFUSED SECRET_PROFILE_HOST');
    e.code = 'ECONNREFUSED';
    throw e;
  };
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 503);
  assert.equal(JSON.stringify(out.res.body).includes('SECRET_PROFILE_HOST'), false);

  state.profileQueryHandler = async () => {
    throw new Error('PROFILE_UNEXPECTED_BOOM');
  };
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 500);
  assert.equal(JSON.stringify(out.res.body).includes('PROFILE_UNEXPECTED_BOOM'), false);

  state.profileQueryHandler = async () => ({ data: null, error: { status: 503, message: 'temporarily unavailable SECRET' } });
  out = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(out.res.statusCode, 503);
  assert.equal(JSON.stringify(out.res.body).includes('SECRET'), false);
});

test('middleware enforces actual 8s timeout on both auth and profile lookups and clears timers on completion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clearedIds = [];
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.clearTimeout = (id) => {
    clearedIds.push(id);
    return origClearTimeout(id);
  };
  t.after(() => {
    globalThis.clearTimeout = origClearTimeout;
  });

  const flushMicrotasks = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  // 1. Auth lookup hangs -> does not settle at 7999ms, returns 503 at 8000ms
  resetState();
  let authStartedResolve;
  const authStarted = new Promise((r) => { authStartedResolve = r; });
  state.authHandler = () => {
    authStartedResolve();
    return new Promise(() => {});
  };
  let authSettled = false;
  const authPromise = invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }))
    .then((res) => { authSettled = true; return res; });
  await authStarted;
  await flushMicrotasks();
  t.mock.timers.tick(7999);
  await flushMicrotasks();
  assert.equal(authSettled, false, 'Auth lookup must not time out before 8000ms');
  t.mock.timers.tick(1);
  const authOut = await authPromise;
  assert.equal(authOut.res.statusCode, 503);
  assert.equal(authOut.res.body.error, 'Authentication service temporarily unavailable');
  assert.equal(authOut.nextCount, 0);

  // 2. Profile lookup hangs -> does not settle at 7999ms, returns 503 at 8000ms
  resetState();
  let profileStartedResolve;
  const profileStarted = new Promise((r) => { profileStartedResolve = r; });
  state.profileQueryHandler = () => {
    profileStartedResolve();
    return new Promise(() => {});
  };
  let profileSettled = false;
  const profilePromise = invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }))
    .then((res) => { profileSettled = true; return res; });
  await profileStarted;
  await flushMicrotasks();
  t.mock.timers.tick(7999);
  await flushMicrotasks();
  assert.equal(profileSettled, false, 'Profile lookup must not time out before 8000ms');
  t.mock.timers.tick(1);
  const profileOut = await profilePromise;
  assert.equal(profileOut.res.statusCode, 503);
  assert.equal(profileOut.res.body.error, 'Authentication service temporarily unavailable');
  assert.equal(profileOut.nextCount, 0);

  // 3. Fast completion clears both auth and profile timeout timers
  resetState();
  const clearedBefore = clearedIds.length;
  const fastOut = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(fastOut.nextCount, 1);
  assert.equal(clearedIds.length - clearedBefore, 2, 'Expected both auth and profile timers to be cleared');
});

test('middleware enforces active full-admin role freshly without caching', async () => {
  resetState();
  const deniedTokens = [
    'standard_user',
    'support_user',
    'suspended_admin',
    'disabled_admin',
    'inactive_admin',
    'null_status_admin',
    'missing_profile'
  ];

  for (const suffix of deniedTokens) {
    const req = createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}${suffix}` } });
    const { res, nextCount } = await invokeMiddleware(req);
    assert.equal(res.statusCode, 403, `Expected 403 for ${suffix}`);
    assert.equal(nextCount, 0);
  }

  // First request succeeds for active admin
  const okReq = createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } });
  const okOut = await invokeMiddleware(okReq);
  assert.equal(okOut.nextCount, 1);
  assert.equal(okReq.user.id, ACTIVE_ADMIN_1);
  assert.equal(okReq.userProfile.role, 'admin');
  assert.equal(okReq.userProfile.status, 'active');

  // Immediately suspend the admin and verify no stale cache allows access
  state.profiles.set(ACTIVE_ADMIN_1, { id: ACTIVE_ADMIN_1, role: 'admin', status: 'suspended' });
  const revokedOut = await invokeMiddleware(createMockReq({ headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` } }));
  assert.equal(revokedOut.res.statusCode, 403);
  assert.equal(revokedOut.nextCount, 0);
});

// ── Tests: Router structure & all 8 routes ───────────────────────────────────
test('router mounts requireActiveCryptoAdmin before all 8 expected crypto-admin routes', () => {
  const { middlewareLayers, routeLayers } = getRouterLayers();
  const authLayer = middlewareLayers.find((m) => m.handle === requireActiveCryptoAdmin);
  assert.ok(authLayer, 'requireActiveCryptoAdmin must be mounted at router level');
  assert.equal(routeLayers.length, 8, 'Expected exactly 8 routes');

  const actualKeys = routeLayers.map((r) => `${r.methods[0].toUpperCase()} ${r.path}`).sort();
  const expectedKeys = ALL_EIGHT_ROUTES.map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(actualKeys, expectedKeys);

  for (const r of routeLayers) {
    assert.ok(authLayer.index < r.index, `Auth middleware must precede ${r.methods[0]} ${r.path}`);
  }
});

test('all 8 routes deny unauthenticated, query-token, user, support, and inactive admins with zero DB/worker calls', async () => {
  for (const route of ALL_EIGHT_ROUTES) {
    const scenarios = [
      { label: 'missing token', opts: {}, expected: 401 },
      { label: 'query token', opts: { query: { token: `${VALID_TOKEN_PREFIX}active_admin_1` } }, expected: 401 },
      { label: 'standard user', opts: { headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}standard_user` } }, expected: 403 },
      { label: 'support user', opts: { headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}support_user` } }, expected: 403 },
      { label: 'suspended admin', opts: { headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}suspended_admin` } }, expected: 403 },
      { label: 'disabled admin', opts: { headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}disabled_admin` } }, expected: 403 },
      { label: 'null status admin', opts: { headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}null_status_admin` } }, expected: 403 }
    ];

    for (const sc of scenarios) {
      resetState();
      const { res } = await dispatchRoute(route.method, route.path, { ...sc.opts, body: route.body });
      assert.equal(res.statusCode, sc.expected, `${route.method} ${route.path} (${sc.label})`);
      assert.equal(state.poolQueries.length, 0, `Expected 0 pool queries on ${route.method} ${route.path} (${sc.label})`);
      assert.equal(state.acquireCount, 0, `Expected 0 pool connects on ${route.method} ${route.path} (${sc.label})`);
      assert.deepEqual(state.workerCalls, { custodySync: 0, outboxMetrics: 0, outboxProcess: 0, reserveRatios: 0 });
    }
  }
});

test('all 8 routes allow active full admin and return 200', async () => {
  for (const route of ALL_EIGHT_ROUTES) {
    resetState();
    seedTx({ required_approvals: 1 });
    const { res } = await dispatchRoute(route.method, route.path, {
      headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` },
      body: route.body
    });
    assert.equal(res.statusCode, 200, `Expected 200 for ${route.method} ${route.path}, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);
    assert.equal(state.releaseCount, state.acquireCount);
  }
});

test('POST /approvals/action derives adminId strictly from req.user.id and maps typed errors safely', async () => {
  // Spoofed req.body.adminId cannot bypass self-approval check
  resetState();
  seedTx({ user_id: ACTIVE_ADMIN_1, required_approvals: 1 });
  let out = await dispatchRoute('POST', '/approvals/action', {
    headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` },
    body: { transactionId: TX_ID, action: 'APPROVED', adminId: ACTIVE_ADMIN_2 }
  });
  assert.equal(out.res.statusCode, 403);
  assert.equal(out.res.body.error, 'SELF_APPROVAL_FORBIDDEN');
  assert.equal(state.approvals.length, 0);

  // Disabled rejection maps to 409 with zero DB acquisition
  resetState();
  seedTx();
  out = await dispatchRoute('POST', '/approvals/action', {
    headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` },
    body: { transactionId: TX_ID, action: 'REJECTED' }
  });
  assert.equal(out.res.statusCode, 409);
  assert.equal(out.res.body.error, 'REJECTION_DISABLED_PENDING_UNLOCK_DESIGN');
  assert.equal(state.acquireCount, 0);

  // Unexpected DB error returns generic 500 without leaking raw message
  resetState();
  seedTx();
  state.injectErrors.approvalInsert = new Error('PG_INTERNAL_SECRET_STACK');
  out = await dispatchRoute('POST', '/approvals/action', {
    headers: { authorization: `Bearer ${VALID_TOKEN_PREFIX}active_admin_1` },
    body: { transactionId: TX_ID, action: 'APPROVED' }
  });
  assert.equal(out.res.statusCode, 500);
  assert.equal(out.res.body.error, 'Internal server error');
  assert.equal(JSON.stringify(out.res.body).includes('PG_INTERNAL_SECRET_STACK'), false);
  assert.equal(state.releaseCount, state.acquireCount);
});

// ── Tests: CryptoRiskEngine.recordAdminApproval ──────────────────────────────
test('recordAdminApproval validates inputs and disables REJECTED before acquiring a pool client', async () => {
  resetState();
  seedTx();

  const badInputs = [
    { transactionId: '', adminId: ACTIVE_ADMIN_1, action: 'APPROVED', code: 'INVALID_APPROVAL_INPUT', status: 400 },
    { transactionId: 'not-a-uuid', adminId: ACTIVE_ADMIN_1, action: 'APPROVED', code: 'INVALID_APPROVAL_INPUT', status: 400 },
    { transactionId: TX_ID, adminId: '', action: 'APPROVED', code: 'ADMIN_AUTHORIZATION_REQUIRED', status: 403 },
    { transactionId: TX_ID, adminId: 'not-a-uuid', action: 'APPROVED', code: 'ADMIN_AUTHORIZATION_REQUIRED', status: 403 },
    { transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'MAYBE', code: 'INVALID_APPROVAL_ACTION', status: 400 },
    { transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: null, code: 'INVALID_APPROVAL_ACTION', status: 400 },
    { transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED', reason: { bad: true }, code: 'INVALID_APPROVAL_INPUT', status: 400 },
    { transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'REJECTED', code: 'REJECTION_DISABLED_PENDING_UNLOCK_DESIGN', status: 409 },
    { transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: ' rejected ', code: 'REJECTION_DISABLED_PENDING_UNLOCK_DESIGN', status: 409 }
  ];

  for (const input of badInputs) {
    await assert.rejects(
      () => cryptoRiskEngine.recordAdminApproval(input),
      (err) => err.code === input.code && err.statusCode === input.status
    );
  }
  assert.equal(state.acquireCount, 0);
  assert.equal(state.releaseCount, 0);
  assert.equal(state.approvals.length, 0);
});

test('recordAdminApproval enforces in-transaction active full-admin actor check', async () => {
  const unauthorized = [MISSING_ADMIN, USER_ID, SUPPORT_ID, SUSPENDED_ADMIN, DISABLED_ADMIN, INACTIVE_ADMIN, NULL_STATUS_ADMIN];
  for (const actorId of unauthorized) {
    resetState();
    seedTx();
    await assert.rejects(
      () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: actorId, action: 'APPROVED' }),
      (err) => err.code === 'ADMIN_AUTHORIZATION_REQUIRED' && err.statusCode === 403
    );
    assert.equal(state.approvals.length, 0);
    assert.equal(state.rollbackCount, 1);
    assert.equal(state.acquireCount, 1);
    assert.equal(state.releaseCount, 1);
  }
});

test('recordAdminApproval enforces missing tx, withdrawal type, strict PENDING_APPROVAL state, required_approvals, and self-approval', async () => {
  // Missing tx -> 404
  resetState();
  await assert.rejects(
    () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
    (err) => err.code === 'TRANSACTION_NOT_FOUND' && err.statusCode === 404
  );
  assert.equal(state.rollbackCount, 1);
  assert.equal(state.releaseCount, state.acquireCount);

  // Non-withdrawal types -> 409
  for (const type of ['DEPOSIT', 'TRANSFER', 'SWAP']) {
    resetState();
    seedTx({ type });
    await assert.rejects(
      () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
      (err) => err.code === 'INVALID_TRANSACTION_TYPE' && err.statusCode === 409
    );
    assert.equal(state.approvals.length, 0);
    assert.equal(state.releaseCount, state.acquireCount);
  }

  // Invalid states -> 409 (never returns success: true)
  const badStates = [
    { status: 'APPROVED', approval_status: 'APPROVED' },
    { status: 'COMPLETED', approval_status: 'APPROVED' },
    { status: 'CANCELLED', approval_status: 'REJECTED' },
    { status: 'FAILED', approval_status: 'PENDING_APPROVAL' },
    { status: 'PROCESSING', approval_status: 'NOT_REQUIRED' },
    { status: 'PENDING', approval_status: 'NOT_REQUIRED' },
    { status: 'PENDING_APPROVAL', approval_status: 'APPROVED' },
    { status: 'PENDING_APPROVAL', approval_status: 'REJECTED' }
  ];
  for (const s of badStates) {
    resetState();
    seedTx(s);
    await assert.rejects(
      () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
      (err) => err.code === 'INVALID_APPROVAL_STATE' && err.statusCode === 409
    );
    assert.equal(state.approvals.length, 0);
    assert.equal(state.releaseCount, state.acquireCount);
  }

  // Invalid required_approvals -> 409
  for (const reqCount of [0, -1, null, '2']) {
    resetState();
    seedTx({ required_approvals: reqCount });
    await assert.rejects(
      () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
      (err) => err.code === 'INVALID_REQUIRED_APPROVALS' && err.statusCode === 409
    );
    assert.equal(state.releaseCount, state.acquireCount);
  }

  // Self-approval (different case + whitespace) -> 403
  resetState();
  seedTx({ user_id: ACTIVE_ADMIN_1.toLowerCase() });
  await assert.rejects(
    () => cryptoRiskEngine.recordAdminApproval({
      transactionId: TX_ID,
      adminId: ` ${ACTIVE_ADMIN_1.toUpperCase()} `,
      action: 'APPROVED'
    }),
    (err) => err.code === 'SELF_APPROVAL_FORBIDDEN' && err.statusCode === 403
  );
  assert.equal(state.approvals.length, 0);
  assert.equal(state.releaseCount, state.acquireCount);
});

test('recordAdminApproval blocks duplicate and conflicting votes and supports single & concurrent dual approval', async () => {
  // Duplicate APPROVED vote
  resetState();
  seedTx({ required_approvals: 2 });
  const first = await cryptoRiskEngine.recordAdminApproval({
    transactionId: TX_ID,
    adminId: ACTIVE_ADMIN_1,
    action: 'APPROVED',
    reason: 'first check',
    ipAddress: '127.0.0.1'
  });
  assert.equal(first.currentApprovals, 1);
  assert.equal(first.transaction.status, 'PENDING_APPROVAL');
  assert.equal(first.transaction.approval_status, 'PENDING_APPROVAL');

  await assert.rejects(
    () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
    (err) => err.code === 'DUPLICATE_APPROVAL_ACTION' && err.statusCode === 409
  );
  assert.equal(state.approvals.length, 1);

  // Pre-existing REJECTED vote by same admin also blocks subsequent APPROVED
  resetState();
  seedTx({ required_approvals: 2 });
  state.approvals.push({ id: 'vote_old', transaction_id: TX_ID, admin_id: ACTIVE_ADMIN_1, action: 'REJECTED' });
  await assert.rejects(
    () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
    (err) => err.code === 'DUPLICATE_APPROVAL_ACTION' && err.statusCode === 409
  );
  assert.equal(state.approvals.length, 1);

  // Single-admin (1/1) approval transitions to APPROVED / PROCESSING
  resetState();
  seedTx({ required_approvals: 1 });
  const single = await cryptoRiskEngine.recordAdminApproval({
    transactionId: TX_ID,
    adminId: ACTIVE_ADMIN_1,
    action: 'APPROVED'
  });
  assert.equal(single.currentApprovals, 1);
  assert.equal(single.transaction.approval_status, 'APPROVED');
  assert.equal(single.transaction.status, 'PROCESSING');
  assert.equal(state.releaseCount, state.acquireCount);

  // Assert lock ordering: profiles FOR SHARE runs before crypto_transactions FOR UPDATE
  const profileLockIdx = state.poolQueries.findIndex(
    (q) => q.sql.includes('FROM public.profiles WHERE id = $1') && q.sql.includes('FOR SHARE')
  );
  const txLockIdx = state.poolQueries.findIndex(
    (q) => q.sql.includes('FROM public.crypto_transactions WHERE id = $1') && q.sql.includes('FOR UPDATE')
  );
  assert.ok(profileLockIdx >= 0, 'Expected profiles FOR SHARE lock query');
  assert.ok(txLockIdx >= 0, 'Expected crypto_transactions FOR UPDATE lock query');
  assert.ok(profileLockIdx < txLockIdx, 'profiles must be locked before crypto_transactions');

  // BEGIN failure must NOT trigger ROLLBACK and must release client exactly once
  resetState();
  seedTx({ required_approvals: 1 });
  state.injectErrors.begin = new Error('BEGIN_FAILED_TX');
  await assert.rejects(
    () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
    (err) => err.message === 'BEGIN_FAILED_TX'
  );
  assert.equal(state.rollbackCount, 0);
  assert.equal(state.acquireCount, 1);
  assert.equal(state.releaseCount, 1);
  assert.equal(state.approvals.length, 0);

  // Concurrent dual-admin approval serializes cleanly to 2/2 APPROVED / PROCESSING
  resetState();
  seedTx({ required_approvals: 2 });
  const [resA, resB] = await Promise.all([
    cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
    cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_2, action: 'APPROVED' })
  ]);
  assert.deepEqual([resA.currentApprovals, resB.currentApprovals].sort(), [1, 2]);
  const finalTx = state.transactions.get(TX_ID);
  assert.equal(finalTx.approvals_count, 2);
  assert.equal(finalTx.approval_status, 'APPROVED');
  assert.equal(finalTx.status, 'PROCESSING');
  assert.equal(state.approvals.length, 2);
  assert.equal(state.releaseCount, state.acquireCount);

  // Rollback failure must not hide original error and must release client
  resetState();
  seedTx({ required_approvals: 1 });
  state.injectErrors.approvalInsert = new Error('ORIGINAL_INSERT_ERROR');
  state.injectErrors.rollback = new Error('ROLLBACK_SECONDARY_ERROR');
  await assert.rejects(
    () => cryptoRiskEngine.recordAdminApproval({ transactionId: TX_ID, adminId: ACTIVE_ADMIN_1, action: 'APPROVED' }),
    (err) => err.message === 'ORIGINAL_INSERT_ERROR'
  );
  assert.equal(state.rollbackCount, 1);
  assert.equal(state.releaseCount, state.acquireCount);
});

// ── Tests: CryptoRiskEngine.updateWalletState ────────────────────────────────
test('updateWalletState validates inputs/actor, logs accurate old/new status, and rolls back on audit failure', async () => {
  // Invalid inputs before connect
  resetState();
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState('bad-uuid', 'USDT', 'FROZEN', ACTIVE_ADMIN_1),
    (err) => err.code === 'INVALID_WALLET_STATE_INPUT' && err.statusCode === 400
  );
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState(USER_ID, '', 'FROZEN', ACTIVE_ADMIN_1),
    (err) => err.code === 'INVALID_WALLET_STATE_INPUT' && err.statusCode === 400
  );
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState(USER_ID, 'USDT', 'BOGUS', ACTIVE_ADMIN_1),
    (err) => err.code === 'INVALID_WALLET_STATE' && err.statusCode === 400
  );
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState(USER_ID, 'USDT', 'FROZEN', null),
    (err) => err.code === 'ADMIN_AUTHORIZATION_REQUIRED' && err.statusCode === 403
  );
  assert.equal(state.acquireCount, 0);

  // Unauthorized actor in transaction
  resetState();
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState(USER_ID, 'USDT', 'FROZEN', SUPPORT_ID),
    (err) => err.code === 'ADMIN_AUTHORIZATION_REQUIRED' && err.statusCode === 403
  );
  assert.equal(state.wallets.get(`${USER_ID}:USDT`).status, 'ACTIVE');
  assert.equal(state.auditLogs.length, 0);
  assert.equal(state.releaseCount, state.acquireCount);

  // Missing wallet -> 404
  resetState();
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState(USER_ID, 'BTC', 'FROZEN', ACTIVE_ADMIN_1),
    (err) => err.code === 'WALLET_NOT_FOUND' && err.statusCode === 404
  );
  assert.equal(state.releaseCount, state.acquireCount);

  // Successful transition records true old_status and new_status
  resetState();
  const updated = await cryptoRiskEngine.updateWalletState(USER_ID, 'USDT', 'FROZEN', ACTIVE_ADMIN_1, 'Risk hold', '127.0.0.1');
  assert.equal(updated.status, 'FROZEN');
  assert.equal(updated.version, 2);
  assert.equal(state.auditLogs.length, 1);
  assert.deepEqual(state.auditLogs[0].details, {
    old_status: 'ACTIVE',
    new_status: 'FROZEN',
    admin_id: ACTIVE_ADMIN_1,
    reason: 'Risk hold'
  });
  assert.equal(state.auditLogs[0].ip_address, '127.0.0.1');
  assert.equal(state.releaseCount, state.acquireCount);

  // Assert lock ordering: profiles FOR SHARE runs before crypto_wallets FOR UPDATE
  const walletProfileLockIdx = state.poolQueries.findIndex(
    (q) => q.sql.includes('FROM public.profiles WHERE id = $1') && q.sql.includes('FOR SHARE')
  );
  const walletLockIdx = state.poolQueries.findIndex(
    (q) => q.sql.includes('FROM public.crypto_wallets') && q.sql.includes('FOR UPDATE')
  );
  assert.ok(walletProfileLockIdx >= 0, 'Expected profiles FOR SHARE lock query');
  assert.ok(walletLockIdx >= 0, 'Expected crypto_wallets FOR UPDATE lock query');
  assert.ok(walletProfileLockIdx < walletLockIdx, 'profiles must be locked before crypto_wallets');

  // BEGIN failure must NOT trigger ROLLBACK and must release client exactly once
  resetState();
  state.injectErrors.begin = new Error('BEGIN_FAILED_WALLET');
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState(USER_ID, 'USDT', 'FROZEN', ACTIVE_ADMIN_1, 'Risk hold'),
    (err) => err.message === 'BEGIN_FAILED_WALLET'
  );
  assert.equal(state.rollbackCount, 0);
  assert.equal(state.acquireCount, 1);
  assert.equal(state.releaseCount, 1);
  assert.equal(state.wallets.get(`${USER_ID}:USDT`).status, 'ACTIVE');

  // Audit insert failure with working ROLLBACK restores wallet state
  resetState();
  state.injectErrors.auditInsert = new Error('AUDIT_WRITE_FAILED');
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState(USER_ID, 'USDT', 'FROZEN', ACTIVE_ADMIN_1, 'Risk hold'),
    (err) => err.message === 'AUDIT_WRITE_FAILED'
  );
  assert.equal(state.rollbackCount, 1);
  assert.equal(state.wallets.get(`${USER_ID}:USDT`).status, 'ACTIVE');
  assert.equal(state.auditLogs.length, 0);
  assert.equal(state.releaseCount, state.acquireCount);

  // Audit insert failure + failed ROLLBACK propagates original error without falsely restoring snapshot
  resetState();
  state.injectErrors.auditInsert = new Error('AUDIT_WRITE_FAILED');
  state.injectErrors.rollback = new Error('ROLLBACK_FAILED');
  await assert.rejects(
    () => cryptoRiskEngine.updateWalletState(USER_ID, 'USDT', 'FROZEN', ACTIVE_ADMIN_1, 'Risk hold'),
    (err) => err.message === 'AUDIT_WRITE_FAILED'
  );
  assert.equal(state.rollbackCount, 1);
  assert.equal(state.wallets.get(`${USER_ID}:USDT`).status, 'FROZEN');
  assert.equal(state.auditLogs.length, 0);
  assert.equal(state.releaseCount, state.acquireCount);
});
