const {
  ipv4ToInt,
  parseCidr,
  isIpInCidr,
  getAllowedClientCidrs,
  assertAllowedClientIp,
} = require('../../src/lib/network');

afterEach(() => {
  delete process.env.SSH_ALLOWED_CIDRS;
});

describe('IPv4 helpers', () => {
  test('accepts valid IPv4 addresses and rejects invalid octets', () => {
    expect(ipv4ToInt('10.0.0.14')).toBe(0x0a00000e);
    expect(() => ipv4ToInt('999.1.2.3')).toThrow(/Invalid IPv4/);
    expect(() => ipv4ToInt('host.example')).toThrow(/Invalid IPv4/);
  });

  test('parses CIDRs and tests membership', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual({ network: 0x0a000000, mask: 0xff000000 });
    expect(isIpInCidr('10.40.0.105', '10.0.0.0/8')).toBe(true);
    expect(isIpInCidr('192.168.1.5', '10.0.0.0/8')).toBe(false);
    expect(() => parseCidr('10.0.0.0/33')).toThrow(/Invalid IPv4 CIDR/);
  });
});

describe('LINBO client allow-list', () => {
  test('defaults to RFC1918 client networks', () => {
    expect(getAllowedClientCidrs()).toContain('10.0.0.0/8');
    expect(assertAllowedClientIp('10.0.150.2')).toBe('10.0.150.2');
    expect(() => assertAllowedClientIp('8.8.8.8')).toThrow(/outside SSH_ALLOWED_CIDRS/);
  });

  test('supports an explicit custom list', () => {
    process.env.SSH_ALLOWED_CIDRS = '100.64.0.0/10, 192.0.2.0/24';
    expect(assertAllowedClientIp('100.64.10.20')).toBe('100.64.10.20');
    expect(() => assertAllowedClientIp('10.0.0.1')).toThrow();
  });

  test('requires an explicit wildcard to allow every IPv4 address', () => {
    process.env.SSH_ALLOWED_CIDRS = '*';
    expect(assertAllowedClientIp('8.8.8.8')).toBe('8.8.8.8');
  });
});
