/**
 * LINBO Plugin - SSH Service
 * Execute commands on hosts via SSH
 *
 * Key loading is LAZY: the SSH private key is loaded on first use,
 * not at module import time. This eliminates the race condition where
 * the API starts before setup.sh has provisioned the key file.
 */

const { Client, utils: sshUtils } = require('ssh2');
const crypto = require('crypto');
const fs = require('fs');
const logger = require('../lib/logger');
const { assertAllowedClientIp } = require('../lib/network');

/**
 * SSH key paths — resolved from environment or defaults.
 */
const DEFAULT_KEY_PATH = '/etc/linbo-patchless/client_key';
const SUPPORTED_HOST_KEY_ALGORITHMS = new Set([
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-256',
  'rsa-sha2-512',
]);

function getKeyCandidates() {
  // Explicit configuration is authoritative and fails closed. Silently using a
  // different private key hides provisioning mistakes and can broaden access.
  if (process.env.LINBO_CLIENT_SSH_KEY) return [process.env.LINBO_CLIENT_SSH_KEY];
  if (process.env.SSH_PRIVATE_KEY) return [process.env.SSH_PRIVATE_KEY];
  return [DEFAULT_KEY_PATH];
}

/**
 * Cached private key. Sentinel values:
 *   undefined = not yet attempted
 *   Buffer    = successfully loaded
 * If loading fails with no fallback, getPrivateKey() throws (never caches failure).
 */
let _cachedKey = undefined;

/**
 * Return an OpenSSH-style SHA256 fingerprint for a raw SSH host key buffer.
 */
function fingerprintHostKey(hostKey) {
  const keyBuffer = Buffer.isBuffer(hostKey) ? hostKey : Buffer.from(hostKey);
  return 'SHA256:' + crypto.createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '');
}

function normalizeFingerprint(value) {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const withoutPrefix = trimmed.replace(/^SHA256:/i, '').replace(/=+$/, '');
  return 'SHA256:' + withoutPrefix;
}

function isValidSha256Fingerprint(value) {
  return /^SHA256:[A-Za-z0-9+/]{43}$/.test(normalizeFingerprint(value));
}

function getFingerprintConfigurationStatus() {
  const globalFingerprint = process.env.SSH_HOST_FINGERPRINT?.trim();
  if (globalFingerprint) {
    return { configured: true, valid: isValidSha256Fingerprint(globalFingerprint) };
  }

  const rawMappings = process.env.SSH_HOST_FINGERPRINTS?.trim();
  if (!rawMappings) return { configured: false, valid: false };

  const entries = rawMappings.split(/[,\s]+/).filter(Boolean);
  const valid = entries.length > 0 && entries.every((entry) => {
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) return false;
    const host = entry.slice(0, eqIdx);
    const fingerprint = entry.slice(eqIdx + 1);
    return /^[A-Za-z0-9._:-]+$/.test(host) && isValidSha256Fingerprint(fingerprint);
  });
  return { configured: true, valid };
}

function getHostKeyAlgorithmStatus() {
  const value = process.env.SSH_HOST_KEY_ALGORITHM?.trim() || '';
  return {
    configured: Boolean(value),
    valid: SUPPORTED_HOST_KEY_ALGORITHMS.has(value),
    value,
  };
}

function timingSafeEqualString(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function sshError(message, statusCode, code, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

/**
 * Parse host key fingerprints from environment.
 *
 * Supported forms:
 *   SSH_HOST_FINGERPRINT=SHA256:...              # one fingerprint for all hosts
 *   SSH_HOST_FINGERPRINTS=10.0.0.1=SHA256:...,host=SHA256:...
 */
function getExpectedFingerprint(host) {
  if (process.env.SSH_HOST_FINGERPRINT) {
    return normalizeFingerprint(process.env.SSH_HOST_FINGERPRINT);
  }

  const configured = process.env.SSH_HOST_FINGERPRINTS || '';
  for (const entry of configured.split(/[,\s]+/)) {
    if (!entry) continue;
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) continue;
    const entryHost = entry.slice(0, eqIdx).trim();
    const fingerprint = entry.slice(eqIdx + 1).trim();
    if (entryHost === host) {
      return normalizeFingerprint(fingerprint);
    }
  }

  return '';
}

function isStrictHostKeyVerificationEnabled() {
  // A privileged, reusable client key must fail closed. Development setups can
  // opt out explicitly; production installation pins LINBO's shared host key.
  return process.env.SSH_STRICT_HOST_KEY !== 'false';
}

function getSshReadiness() {
  let keyLoaded = false;
  try {
    getPrivateKey();
    keyLoaded = true;
  } catch {
    // Reported as a boolean only; never expose key paths or material here.
  }

  const strictHostKey = isStrictHostKeyVerificationEnabled();
  const fingerprintStatus = getFingerprintConfigurationStatus();
  const algorithmStatus = getHostKeyAlgorithmStatus();

  return {
    ready: keyLoaded && (!strictHostKey || (fingerprintStatus.valid && algorithmStatus.valid)),
    keyLoaded,
    strictHostKey,
    fingerprintConfigured: fingerprintStatus.configured,
    fingerprintValid: fingerprintStatus.valid,
    algorithmPinned: algorithmStatus.configured,
    algorithmValid: algorithmStatus.valid,
  };
}

/**
 * Lazily load and cache the SSH private key.
 * Uses one explicit key path, or the project default when none is configured.
 * Caches the result after first successful load.
 *
 * @returns {Buffer} The SSH private key
 * @throws {Error} If no key can be loaded
 */
function getPrivateKey() {
  if (_cachedKey !== undefined) {
    return _cachedKey;
  }

  for (const keyPath of getKeyCandidates()) {
    try {
      const key = fs.readFileSync(keyPath);
      const parsedKey = sshUtils.parseKey(key);
      if (parsedKey instanceof Error
          || Array.isArray(parsedKey)
          || typeof parsedKey.isPrivateKey !== 'function'
          || !parsedKey.isPrivateKey()) {
        continue;
      }
      _cachedKey = key;
      logger.info({ path: keyPath }, 'SSH client key loaded');
      return _cachedKey;
    } catch {
      // Try the next supported location.
    }
  }

  // No key available
  throw new Error(
    `SSH private key not available. Configure LINBO_CLIENT_SSH_KEY or install a key at ${DEFAULT_KEY_PATH}`
  );
}

/**
 * Build SSH connection config for a given host.
 * Calls getPrivateKey() on each invocation (returns cached after first load).
 *
 * @param {string} host - Hostname or IP address
 * @param {object} options - Additional SSH connection options
 * @returns {object} Merged SSH config
 */
function getConfig(host, options = {}) {
  assertAllowedClientIp(host);
  const key = getPrivateKey();
  const strict = isStrictHostKeyVerificationEnabled();
  const algorithmStatus = getHostKeyAlgorithmStatus();
  if (strict && algorithmStatus.configured && !algorithmStatus.valid) {
    throw sshError('Invalid SSH host-key algorithm configuration', 500, 'SSH_CONFIGURATION_ERROR');
  }
  const {
    host: _ignoredHost,
    username: _ignoredUsername,
    privateKey: _ignoredPrivateKey,
    hostVerifier: _ignoredHostVerifier,
    ...safeOptions
  } = options;

  const config = {
    host,
    port: parseInt(process.env.LINBO_CLIENT_SSH_PORT, 10) || 2222,
    username: 'root',
    privateKey: key,
    readyTimeout: parseInt(process.env.SSH_TIMEOUT, 10) || 10000,
    keepaliveInterval: 5000,
    // Strict by default. The installer pins LINBO's shared initramfs host key.
    hostVerifier: (hostKey) => {
      const fingerprint = fingerprintHostKey(hostKey);
      if (!strict) {
        logger.debug({ host, fingerprint }, 'SSH host key accepted in non-strict mode');
        return true;
      }

      const expected = getExpectedFingerprint(host);
      if (!expected) {
        logger.error({ host, fingerprint }, 'SSH strict host key verification failed: no fingerprint configured');
        return false;
      }

      if (!timingSafeEqualString(fingerprint, expected)) {
        logger.error({ host, fingerprint, expected }, 'SSH strict host key verification failed: fingerprint mismatch');
        return false;
      }

      logger.debug({ host, fingerprint }, 'SSH strict host key verification succeeded');
      return true;
    },
    ...safeOptions,
  };

  // Pin the negotiated key algorithm when the installer supplied the
  // corresponding fingerprint. This avoids comparing an RSA key against an
  // Ed25519 fingerprint (or vice versa).
  if (strict && algorithmStatus.valid) {
    config.algorithms = {
      ...(safeOptions.algorithms || {}),
      serverHostKey: [algorithmStatus.value],
    };
  }

  return config;
}

/**
 * Execute command on remote host via SSH
 * @param {string} host - Hostname or IP address
 * @param {string} command - Command to execute
 * @param {object} options - SSH connection options
 * @returns {Promise<{stdout: string, stderr: string, code: number}>}
 */
async function executeCommand(host, command, options = {}) {
  const { commandTimeout = 0, ...sshOptions } = options;
  const config = getConfig(host, sshOptions);

  return new Promise((resolve, reject) => {
    const conn = new Client();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback(value);
    };

    if (Number(commandTimeout) > 0) {
      timer = setTimeout(() => {
        finish(reject, sshError('Command timeout', 504, 'SSH_TIMEOUT'));
        conn.end();
        if (typeof conn.destroy === 'function') conn.destroy();
      }, Number(commandTimeout));
      timer.unref?.();
    }

    conn.on('ready', () => {
      conn.exec(command, (err, stream) => {
        if (err) {
          conn.end();
          return finish(reject, sshError('SSH command execution failed', 502, 'SSH_EXEC_FAILED', err));
        }

        stream.on('close', (code) => {
          conn.end();
          finish(resolve, { stdout, stderr, code });
        });

        stream.on('data', (data) => {
          stdout += data.toString();
        });

        stream.stderr.on('data', (data) => {
          stderr += data.toString();
        });
      });
    });

    conn.on('error', (err) => {
      logger.error({ host, port: config.port, err }, 'SSH connection failed');
      finish(reject, sshError('SSH connection failed', 502, 'SSH_CONNECTION_FAILED', err));
    });

    conn.connect(config);
  });
}

/**
 * Execute multiple commands sequentially
 * @param {string} host - Hostname or IP address
 * @param {string[]} commands - Array of commands
 * @param {object} options - SSH connection options
 */
async function executeCommands(host, commands, options = {}) {
  const results = [];

  for (const command of commands) {
    try {
      const result = await executeCommand(host, command, options);
      results.push({
        command,
        success: result.code === 0,
        ...result,
      });

      // Stop on failure unless continueOnError is set
      if (result.code !== 0 && !options.continueOnError) {
        break;
      }
    } catch (error) {
      results.push({
        command,
        success: false,
        error: error.message,
        code: -1,
      });

      if (!options.continueOnError) {
        break;
      }
    }
  }

  return results;
}

/**
 * Execute command with timeout
 * @param {string} host - Hostname or IP address
 * @param {string} command - Command to execute
 * @param {number} timeout - Timeout in milliseconds
 * @param {object} options - SSH connection options
 */
async function executeWithTimeout(host, command, timeout = 30000, options = {}) {
  return executeCommand(host, command, { ...options, commandTimeout: timeout });
}

/**
 * Test SSH connectivity to host
 * @param {string} host - Hostname or IP address
 * @param {object} options - SSH connection options
 */
async function testConnection(host, options = {}) {
  try {
    const result = await executeWithTimeout(host, 'echo "connected"', 5000, options);
    return {
      success: true,
      connected: result.stdout.trim() === 'connected',
    };
  } catch (error) {
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * Execute LINBO command on host
 * @param {string} host - Hostname or IP address
 * @param {string} linboCommand - LINBO command (sync, start, reboot, shutdown)
 * @param {object} params - Command parameters
 */
async function executeLinboCommand(host, linboCommand, params = {}) {
  let command;

  const safeArgument = (value, label) => {
    const text = String(value || '');
    if (!/^[a-zA-Z0-9._-]+$/.test(text)) {
      const err = new Error(`Invalid ${label}`);
      err.statusCode = 400;
      throw err;
    }
    return text;
  };

  switch (linboCommand) {
    case 'sync':
      command = params.forceNew
        ? 'linbo_cmd synconly -f'
        : 'linbo_cmd synconly';
      if (params.osName) {
        command += ` ${safeArgument(params.osName, 'OS name')}`;
      }
      break;

    case 'start':
      command = `linbo_cmd start ${safeArgument(params.osName, 'OS name')}`;
      break;

    case 'reboot':
      command = 'linbo_cmd reboot';
      break;

    case 'shutdown':
      command = 'linbo_cmd shutdown';
      break;

    case 'halt':
      command = 'linbo_cmd halt';
      break;

    case 'initcache':
      command = params.downloadType
        ? `linbo_cmd initcache ${safeArgument(params.downloadType, 'download type')}`
        : 'linbo_cmd initcache';
      break;

    case 'partition':
      command = 'linbo_cmd partition';
      break;

    case 'format':
      command = params.partition
        ? `linbo_cmd format ${safeArgument(params.partition, 'partition')}`
        : 'linbo_cmd format';
      break;

    default:
      throw new Error(`Unknown LINBO command: ${linboCommand}`);
  }

  return executeCommand(host, command, params.sshOptions);
}

/**
 * Get LINBO status from host
 * @param {string} host - Hostname or IP address
 * @param {object} options - SSH connection options
 */
async function getLinboStatus(host, options = {}) {
  try {
    const [osInfo, cacheInfo, diskInfo] = await Promise.all([
      executeCommand(host, 'linbo_cmd listimages', options),
      executeCommand(host, 'df -h /cache', options),
      executeCommand(host, 'lsblk -J', options),
    ]);

    return {
      success: true,
      images: osInfo.stdout.trim().split('\n').filter(Boolean),
      cache: cacheInfo.stdout,
      disks: diskInfo.stdout ? JSON.parse(diskInfo.stdout) : null,
    };
  } catch (error) {
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * Stream command output (for long-running commands)
 * @param {string} host - Hostname or IP address
 * @param {string} command - Command to execute
 * @param {function} onData - Callback for stdout data
 * @param {function} onError - Callback for stderr data
 * @param {object} options - SSH connection options
 */
function streamCommand(host, command, onData, onError, options = {}) {
  const config = getConfig(host, options);

  const conn = new Client();

  return new Promise((resolve, reject) => {
    conn.on('ready', () => {
      conn.exec(command, (err, stream) => {
        if (err) {
          conn.end();
          return reject(err);
        }

        stream.on('close', (code) => {
          conn.end();
          resolve({ code });
        });

        stream.on('data', (data) => {
          if (onData) onData(data.toString());
        });

        stream.stderr.on('data', (data) => {
          if (onError) onError(data.toString());
        });
      });
    });

    conn.on('error', (err) => {
      logger.error({ host, port: config.port, err }, 'SSH connection failed');
      reject(err);
    });
    conn.connect(config);
  });
}

module.exports = {
  executeCommand,
  executeCommands,
  executeWithTimeout,
  testConnection,
  executeLinboCommand,
  getLinboStatus,
  streamCommand,
  getSshReadiness,

  // Testing namespace — exposed for unit tests only
  _testing: {
    getPrivateKey,
    getConfig,
    getExpectedFingerprint,
    isValidSha256Fingerprint,
    getFingerprintConfigurationStatus,
    getHostKeyAlgorithmStatus,
    isStrictHostKeyVerificationEnabled,
    _resetCache: () => { _cachedKey = undefined; },
  },
};
