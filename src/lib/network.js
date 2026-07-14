/**
 * IPv4 validation and CIDR allow-list helpers for LINBO client access.
 *
 * Driver scans use a privileged SSH key. Restricting destinations prevents
 * the API from becoming a generic SSH probe for arbitrary addresses.
 */

const net = require('net');

const DEFAULT_CLIENT_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
];

function ipv4ToInt(ip) {
  if (net.isIP(ip) !== 4) {
    const err = new Error(`Invalid IPv4 address: ${ip}`);
    err.statusCode = 400;
    err.code = 'INVALID_IP';
    throw err;
  }

  return ip.split('.').reduce((value, octet) => (
    ((value << 8) | Number(octet)) >>> 0
  ), 0);
}

function parseCidr(cidr) {
  const [address, prefixText] = String(cidr).trim().split('/');
  const prefix = Number(prefixText);
  if (!address || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`Invalid IPv4 CIDR: ${cidr}`);
  }

  const addressInt = ipv4ToInt(address);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network: addressInt & mask, mask };
}

function isIpInCidr(ip, cidr) {
  const ipInt = ipv4ToInt(ip);
  const { network, mask } = parseCidr(cidr);
  return (ipInt & mask) === network;
}

function getAllowedClientCidrs() {
  const configured = process.env.SSH_ALLOWED_CIDRS;
  if (configured === undefined || configured.trim() === '') {
    return DEFAULT_CLIENT_CIDRS;
  }
  if (configured.trim() === '*') return ['*'];

  const cidrs = configured.split(/[\s,]+/).filter(Boolean);
  // Validate configuration eagerly so a typo fails closed.
  for (const cidr of cidrs) parseCidr(cidr);
  return cidrs;
}

function assertAllowedClientIp(ip) {
  ipv4ToInt(ip);
  const allowedCidrs = getAllowedClientCidrs();
  if (allowedCidrs.includes('*') || allowedCidrs.some(cidr => isIpInCidr(ip, cidr))) {
    return ip;
  }

  const err = new Error(`SSH target is outside SSH_ALLOWED_CIDRS: ${ip}`);
  err.statusCode = 403;
  err.code = 'SSH_TARGET_NOT_ALLOWED';
  throw err;
}

module.exports = {
  DEFAULT_CLIENT_CIDRS,
  ipv4ToInt,
  parseCidr,
  isIpInCidr,
  getAllowedClientCidrs,
  assertAllowedClientIp,
};
