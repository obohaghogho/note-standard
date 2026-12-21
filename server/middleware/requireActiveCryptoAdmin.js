'use strict';

const supabase = require('../config/supabase');
const logger = require('../utils/logger');

const AUTH_TIMEOUT_MS = 8000;
const PROFILE_TIMEOUT_MS = 8000;
const BEARER_HEADER_REGEX = /^Bearer ([^\s]+)$/i;

function isServiceUnavailableError(err) {
  if (!err) return false;
  const status = err.status ?? err.statusCode;
  if ([0, 500, 502, 503, 504].includes(status)) return true;
  if (err.name === 'AuthRetryableFetchError') return true;
  const code = String(err.code || '').toUpperCase();
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('service unavailable') ||
    msg.includes('temporarily unavailable')
  );
}

function isProfileNotFoundError(err) {
  if (!err) return false;
  if (err.code === 'PGRST116') return true;
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('0 rows') || msg.includes('json object requested, multiple (or no) rows returned');
}

function extractBearerToken(req) {
  const authHeader = req?.headers?.authorization;
  if (typeof authHeader !== 'string') return null;
  const match = BEARER_HEADER_REGEX.exec(authHeader);
  if (!match) return null;
  const token = match[1];
  const lowered = token.toLowerCase();
  if (lowered === 'null' || lowered === 'undefined' || token.length < 10) {
    return null;
  }
  return token;
}

async function withTimeout(promise, label, timeoutMs) {
  let timeoutId = null;
  const target = Promise.resolve(promise);
  // Prevent unhandledRejection if the underlying promise rejects after timeout wins.
  target.catch(() => {});
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        const timeoutErr = new Error(`${label} timed out`);
        timeoutErr.status = 503;
        timeoutErr.code = 'ETIMEDOUT';
        reject(timeoutErr);
      }, timeoutMs);
    });
    return await Promise.race([target, timeoutPromise]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

/**
 * Isolated authorization middleware for /api/admin/crypto/* routes only.
 * Does not modify shared auth.js / authMiddleware.js behavior.
 */
async function requireActiveCryptoAdmin(req, res, next) {
  try {
    // Intentionally ignores req.query, req.body, and cookies.
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    let authResult;
    try {
      authResult = await withTimeout(supabase.auth.getUser(token), 'Auth verification', AUTH_TIMEOUT_MS);
    } catch (authErr) {
      logger.warn(`[requireActiveCryptoAdmin] Auth verification error: ${authErr.message}`);
      if (isServiceUnavailableError(authErr)) {
        return res.status(503).json({ success: false, error: 'Authentication service temporarily unavailable' });
      }
      return res.status(500).json({ success: false, error: 'Authentication service failure' });
    }

    const authError = authResult?.error;
    const user = authResult?.data?.user;

    if (authError) {
      logger.warn(`[requireActiveCryptoAdmin] Auth rejected: status=${authError.status ?? 'n/a'}`);
      if (isServiceUnavailableError(authError)) {
        return res.status(503).json({ success: false, error: 'Authentication service temporarily unavailable' });
      }
      return res.status(401).json({ success: false, error: 'Invalid or expired authentication token' });
    }

    if (!user || typeof user.id !== 'string' || user.id.trim().length === 0) {
      return res.status(401).json({ success: false, error: 'Invalid or expired authentication token' });
    }

    // Fresh profile lookup on every request (no caching), bounded by 8s timeout.
    let profileRes;
    try {
      profileRes = await withTimeout(
        supabase
          .from('profiles')
          .select('id, role, status')
          .eq('id', user.id)
          .single(),
        'Profile lookup',
        PROFILE_TIMEOUT_MS
      );
    } catch (profileErr) {
      logger.error(`[requireActiveCryptoAdmin] Profile lookup error: ${profileErr.message}`);
      if (isServiceUnavailableError(profileErr)) {
        return res.status(503).json({ success: false, error: 'Authentication service temporarily unavailable' });
      }
      return res.status(500).json({ success: false, error: 'Authentication service failure' });
    }

    if (profileRes?.error) {
      if (isProfileNotFoundError(profileRes.error)) {
        return res.status(403).json({ success: false, error: 'Administrator access required' });
      }
      logger.error(`[requireActiveCryptoAdmin] Profile lookup error: code=${profileRes.error.code ?? 'n/a'}`);
      if (isServiceUnavailableError(profileRes.error)) {
        return res.status(503).json({ success: false, error: 'Authentication service temporarily unavailable' });
      }
      return res.status(500).json({ success: false, error: 'Authentication service failure' });
    }

    const profile = profileRes?.data;
    if (
      !profile ||
      typeof profile.role !== 'string' ||
      profile.role !== 'admin' ||
      typeof profile.status !== 'string' ||
      profile.status !== 'active'
    ) {
      return res.status(403).json({ success: false, error: 'Administrator access required' });
    }

    req.user = user;
    req.userProfile = profile;
    return next();
  } catch (err) {
    logger.error(`[requireActiveCryptoAdmin] Unexpected error: ${err.message}`);
    if (isServiceUnavailableError(err)) {
      return res.status(503).json({ success: false, error: 'Authentication service temporarily unavailable' });
    }
    return res.status(500).json({ success: false, error: 'Authentication service failure' });
  }
}

module.exports = requireActiveCryptoAdmin;
