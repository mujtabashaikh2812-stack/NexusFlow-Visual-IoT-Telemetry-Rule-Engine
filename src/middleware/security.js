'use strict';

/**
 * NexusFlow Security Hardening, OWASP Headers & Input Sanitization Middleware
 * Enforces defense-in-depth protections across the telemetry and rule engine API:
 *  - OWASP-compliant HTTP response security headers (CSP, NoSniff, Frame-Options, etc.)
 *  - Prototype pollution detection & rejection across nested payloads, queries, and params
 *  - Domain-safe XSS/script neutralization preserving mathematical rule operators ('>', '<')
 *  - Deep JSON recursion guard preventing stack-exhaustion DoS payloads
 */

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const securityMetrics = {
  totalRequestsInspected: 0,
  blockedPrototypePollution: 0,
  blockedExcessiveDepth: 0,
  sanitizedStringsCount: 0,
};

/**
 * Inspects an object tree for dangerous prototype-pollution property keys or excessive depth.
 * Uses Object.getOwnPropertyNames to detect explicit own '__proto__' keys parsed from JSON.
 *
 * @param {*} value - Input value to inspect
 * @param {number} [maxDepth=20] - Maximum allowed nesting depth
 * @param {number} [currentDepth=0]
 * @returns {{ safe: boolean, violation?: string, key?: string }}
 */
function inspectPayloadSafety(value, maxDepth = 20, currentDepth = 0) {
  if (currentDepth > maxDepth) {
    return { safe: false, violation: 'MAX_DEPTH_EXCEEDED' };
  }

  if (value === null || typeof value !== 'object') {
    return { safe: true };
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const check = inspectPayloadSafety(value[i], maxDepth, currentDepth + 1);
      if (!check.safe) return check;
    }
    return { safe: true };
  }

  const ownKeys = Object.getOwnPropertyNames(value);
  for (const key of ownKeys) {
    if (DANGEROUS_KEYS.has(key)) {
      return { safe: false, violation: 'PROTOTYPE_POLLUTION', key };
    }
    const check = inspectPayloadSafety(value[key], maxDepth, currentDepth + 1);
    if (!check.safe) return check;
  }

  return { safe: true };
}

/**
 * Sanitizes string values against script injection and null-byte attacks while
 * preserving legitimate rule comparison operators ('>', '<', '>=', '<=').
 *
 * @param {string} str
 * @returns {{ value: string, modified: boolean }}
 */
function sanitizeString(str) {
  let cleaned = str;
  // Strip null bytes
  cleaned = cleaned.replace(/\0/g, '');
  // Strip <script>...</script> blocks and standalone script tags
  cleaned = cleaned.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  cleaned = cleaned.replace(/<\/?script[^>]*>/gi, '');
  // Neutralize javascript: URI schemes and inline HTML event handlers (e.g., onerror=, onload=)
  cleaned = cleaned.replace(/javascript\s*:/gi, 'blocked:');
  cleaned = cleaned.replace(/\bon[a-z]+\s*=/gi, 'data-blocked-handler=');

  return {
    value: cleaned,
    modified: cleaned !== str,
  };
}

/**
 * Recursively sanitizes all strings inside objects/arrays in-place or cloned safely.
 * @param {*} value
 * @returns {*} Sanitized clone
 */
function sanitizeValue(value) {
  if (typeof value === 'string') {
    const res = sanitizeString(value);
    if (res.modified) {
      securityMetrics.sanitizedStringsCount += 1;
    }
    return res.value;
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }

  const safeObj = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    safeObj[key] = sanitizeValue(value[key]);
  }
  return safeObj;
}

/**
 * Express middleware applying OWASP HTTP security headers.
 * @param {Object} [options]
 * @param {boolean} [options.forceHsts=false] - Force Strict-Transport-Security even over plain HTTP
 */
function securityHeadersMiddleware(options = {}) {
  const forceHsts = Boolean(options.forceHsts);

  return (req, res, next) => {
    res.removeHeader('X-Powered-By');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"
    );
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');

    if (req.secure || forceHsts) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    next();
  };
}

/**
 * Express middleware guarding req.body, req.query, and req.params against
 * prototype pollution, deep JSON DoS payloads, and XSS vectors.
 *
 * @param {Object} [options]
 * @param {number} [options.maxDepth=20] - Maximum nested JSON depth allowed
 */
function inputSanitizationMiddleware(options = {}) {
  const maxDepth = options.maxDepth || 20;

  return (req, res, next) => {
    securityMetrics.totalRequestsInspected += 1;

    const targets = [
      { name: 'body', data: req.body },
      { name: 'query', data: req.query },
      { name: 'params', data: req.params },
    ];

    for (const target of targets) {
      if (!target.data || typeof target.data !== 'object') continue;

      const check = inspectPayloadSafety(target.data, maxDepth);
      if (!check.safe) {
        if (check.violation === 'PROTOTYPE_POLLUTION') {
          securityMetrics.blockedPrototypePollution += 1;
          return res.status(400).json({
            error: 'SECURITY_VIOLATION',
            code: 'PROTOTYPE_POLLUTION_DETECTED',
            message: `Forbidden key "${check.key}" rejected in request ${target.name}`,
          });
        }

        if (check.violation === 'MAX_DEPTH_EXCEEDED') {
          securityMetrics.blockedExcessiveDepth += 1;
          return res.status(400).json({
            error: 'SECURITY_VIOLATION',
            code: 'MAX_JSON_DEPTH_EXCEEDED',
            message: `Request ${target.name} exceeds maximum nesting depth of ${maxDepth}`,
          });
        }
      }
    }

    if (req.body && typeof req.body === 'object') {
      req.body = sanitizeValue(req.body);
    }
    if (req.query && typeof req.query === 'object') {
      req.query = sanitizeValue(req.query);
    }

    return next();
  };
}

function getSecurityStats() {
  return {
    ...securityMetrics,
    policies: {
      owaspHeadersEnabled: true,
      prototypePollutionGuard: true,
      xssScriptSanitization: true,
      maxJsonDepth: 20,
    },
  };
}

function resetSecurityStats() {
  securityMetrics.totalRequestsInspected = 0;
  securityMetrics.blockedPrototypePollution = 0;
  securityMetrics.blockedExcessiveDepth = 0;
  securityMetrics.sanitizedStringsCount = 0;
}

module.exports = {
  DANGEROUS_KEYS,
  inspectPayloadSafety,
  sanitizeString,
  sanitizeValue,
  securityHeadersMiddleware,
  inputSanitizationMiddleware,
  getSecurityStats,
  resetSecurityStats,
};
