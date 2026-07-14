const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createTestEnv } = require('../helpers/setup');

let env, app, agent;

beforeEach(() => {
  env = createTestEnv();

  // Clear module cache so createApp picks up new env
  jest.resetModules();

  const { createTestApp } = require('../helpers/app');
  const testApp = createTestApp();
  app = testApp.app;
  agent = testApp.agent;
});

afterEach(() => {
  env.cleanup();
});

// Keep API request construction readable while ensuring no credentials are
// attached implicitly by the test suite.
const apiRequest = request => request;

describe('Unauthenticated API access', () => {
  test('GET /health without credentials returns 200', async () => {
    const res = await agent.get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(res.body.checks).not.toHaveProperty('apiKey');
  });

  test('GET /health returns version and uptime', async () => {
    const res = await agent.get('/health');
    expect(res.body.version).toBeDefined();
    expect(res.body.uptime).toBeDefined();
    expect(res.body.timestamp).toBeDefined();
  });

  test('serves the credential-free Windows SYSTEM-task setup helper', async () => {
    const res = await agent.get('/downloads/Install-LinboPatchlessTask.ps1');
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('Install-LinboPatchlessTask.ps1');
    expect(Buffer.from(res.body).toString('utf8'))
      .toContain("Register-ScheduledTask -TaskName $TaskName");
  });

  test('GET /health checks every valid qcow2 image directory for write access', async () => {
    const imageDir = path.join(env.imagesDir, 'win-health');
    fs.mkdirSync(imageDir);
    fs.writeFileSync(path.join(imageDir, 'win-health.qcow2'), '');
    const accessSync = jest.spyOn(fs, 'accessSync').mockImplementation((target, mode) => {
      if (target === imageDir && (mode & fs.constants.W_OK)) {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return undefined;
    });

    try {
      const res = await agent.get('/health');
      expect(res.status).toBe(503);
      expect(res.body.checks.imageDirectoriesWritable).toBe(false);
      expect(res.body.linbo.imageDirectories).toEqual(expect.objectContaining({
        checked: 1,
        writable: 0,
        allWritable: false,
        unwritable: ['win-health'],
      }));
    } finally {
      accessSync.mockRestore();
    }
  });

  test('GET /health/live is a dependency-independent liveness check', async () => {
    process.env.SSH_STRICT_HOST_KEY = 'true';
    delete process.env.SSH_HOST_FINGERPRINT;
    const res = await agent.get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('alive');
  });

  test('GET /health reports degraded when strict SSH has no fingerprint', async () => {
    process.env.SSH_STRICT_HOST_KEY = 'true';
    delete process.env.SSH_HOST_FINGERPRINT;
    delete process.env.SSH_HOST_FINGERPRINTS;
    const res = await agent.get('/health');
    expect(res.status).toBe(503);
    expect(res.body.ready).toBe(false);
    expect(res.body.ssh).toEqual(expect.objectContaining({
      strictHostKey: true,
      fingerprintConfigured: false,
      ready: false,
    }));
  });

  test('GET /api/v1/drivers/profiles works without credentials', async () => {
    const res = await agent.get('/api/v1/drivers/profiles');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  test('unknown API route returns structured 404 without credentials', async () => {
    const res = await agent.get('/api/v1/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('Local API security boundary', () => {
  function rebuildApp() {
    jest.resetModules();
    const { createTestApp } = require('../helpers/app');
    const testApp = createTestApp();
    app = testApp.app;
    agent = testApp.agent;
  }

  test('accepts loopback binds and rejects remote binds unless explicitly acknowledged', () => {
    const { _testing } = require('../../src/index');

    expect(_testing.validateBindHost('127.0.0.1')).toBe('127.0.0.1');
    expect(_testing.validateBindHost('127.42.0.1')).toBe('127.42.0.1');
    expect(_testing.validateBindHost('[::1]')).toBe('::1');
    expect(_testing.validateBindHost('localhost')).toBe('localhost');
    expect(() => _testing.validateBindHost('0.0.0.0')).toThrow(/Refusing non-loopback/);
    expect(() => _testing.validateBindHost('10.0.0.14', 'false')).toThrow(/Refusing non-loopback/);
    expect(_testing.validateBindHost('0.0.0.0', ' TRUE ')).toBe('0.0.0.0');
  });

  test('rejects an unconfigured Host header before serving the API', async () => {
    const res = await agent
      .get('/api/v1/drivers/profiles')
      .set('Host', 'attacker.example');

    expect(res.status).toBe(421);
    expect(res.body.error.code).toBe('HOST_NOT_ALLOWED');
  });

  test('does not use TRUST_PROXY or forwarded headers as Host trust', async () => {
    process.env.TRUST_PROXY = '1';
    rebuildApp();

    const res = await agent
      .get('/api/v1/drivers/profiles')
      .set('Host', 'attacker.example')
      .set('X-Forwarded-Host', 'localhost:3001');

    expect(res.status).toBe(421);
    expect(res.body.error.code).toBe('HOST_NOT_ALLOWED');
  });

  test('rejects cross-origin and cross-site browser requests', async () => {
    const crossOrigin = await agent
      .post('/api/v1/drivers/create-profile-from-inventory')
      .set('Host', 'localhost:3001')
      .set('Origin', 'https://attacker.example')
      .send({ hostname: 'client01' });
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.body.error.code).toBe('CROSS_ORIGIN_REQUEST');

    const crossSite = await agent
      .get('/api/v1/drivers/profiles')
      .set('Host', 'localhost:3001')
      .set('Sec-Fetch-Site', 'cross-site');
    expect(crossSite.status).toBe(403);
    expect(crossSite.body.error.code).toBe('CROSS_SITE_REQUEST');
  });

  test('allows a same-origin request through an explicitly configured reverse-proxy host', async () => {
    process.env.PATCHLESS_ALLOWED_HOSTS = 'drivers.example.internal';
    rebuildApp();

    const res = await agent
      .post('/api/v1/drivers/create-profile-from-inventory')
      .set('Host', 'drivers.example.internal')
      .set('Origin', 'https://drivers.example.internal')
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_HOSTNAME');
  });

  test('uses CORS_ORIGIN as an explicit public origin and Host allowlist', async () => {
    process.env.CORS_ORIGIN = 'https://drivers.example.internal';
    rebuildApp();

    const res = await agent
      .get('/api/v1/drivers/profiles')
      .set('Host', 'drivers.example.internal')
      .set('Origin', 'https://drivers.example.internal');

    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('https://drivers.example.internal');
  });

  test('does not parse HTML form bodies on JSON API routes', async () => {
    const res = await agent
      .post('/api/v1/drivers/create-profile-from-inventory')
      .set('Host', 'localhost:3001')
      .type('form')
      .send({ hostname: 'client01' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_HOSTNAME');
  });
});

describe('Security Headers', () => {
  test('request log serializer never includes sensitive headers', () => {
    const { _testing } = require('../../src/index');
    const serialized = _testing.serializeRequestForLog({
      id: 'request-1',
      method: 'GET',
      url: '/api/v1/drivers/profiles',
      remoteAddress: '10.0.0.1',
      headers: {
        authorization: 'Bearer secret',
        cookie: 'session=secret',
      },
    });
    expect(serialized).toEqual(expect.objectContaining({
      id: 'request-1',
      method: 'GET',
      url: '/api/v1/drivers/profiles',
    }));
    expect(JSON.stringify(serialized)).not.toContain('Bearer secret');
    expect(JSON.stringify(serialized)).not.toContain('session=secret');
    expect(serialized).not.toHaveProperty('headers');
  });

  test('response includes security headers', async () => {
    const res = await agent.get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
  });

  test('rejects unsafe incoming request IDs before copying them to a response header', async () => {
    const unsafe = 'contains spaces';
    const res = await agent.get('/health/live').set('X-Request-ID', unsafe);
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).not.toBe(unsafe);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/i);
  });

  test('UI CSP uses hashes and forbids inline script/style attributes', async () => {
    const res = await agent.get('/');
    const csp = res.headers['content-security-policy'];
    expect(csp).toContain("script-src 'self' 'sha256-");
    expect(csp).toContain("script-src-attr 'none'");
    expect(csp).toContain("style-src-attr 'none'");
    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain('upgrade-insecure-requests');
  });
});

describe('Profile CRUD', () => {
  test('GET /profiles returns empty array initially', async () => {
    const res = await apiRequest(agent.get('/api/v1/drivers/profiles'));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  test('GET /profiles/:name returns 404 for non-existent profile', async () => {
    const res = await apiRequest(agent.get('/api/v1/drivers/profiles/nonexistent'));
    expect(res.status).toBe(404);
  });

  test('GET /profiles/:name returns 400 for invalid name with special chars', async () => {
    // '..' gets normalized by Express URL parsing, so use a name that
    // passes URL normalization but fails sanitizeName validation
    const res = await apiRequest(agent.get('/api/v1/drivers/profiles/.hidden-profile'));
    expect(res.status).toBe(400);
  });

  test('DELETE /profiles/:name returns 404 for non-existent', async () => {
    const res = await apiRequest(agent.delete('/api/v1/drivers/profiles/nonexistent'));
    expect(res.status).toBe(404);
  });

  test('full lifecycle: create profile manually, list, get, delete', async () => {
    // Create a profile directory with match.conf manually
    const profileDir = path.join(env.driversBase, 'TestProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'),
      '[match]\nvendor = Dell Inc.\nproduct = Latitude 5520\n');

    // List should show it
    let res = await apiRequest(agent.get('/api/v1/drivers/profiles'));
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBe(1);
    expect(res.body.data[0].name || res.body.data[0].folder).toBe('TestProfile');

    // Get details
    res = await apiRequest(agent.get('/api/v1/drivers/profiles/TestProfile'));
    expect(res.status).toBe(200);
    expect(res.body.data.vendor).toBe('Dell Inc.');

    // Delete
    res = await apiRequest(agent.delete('/api/v1/drivers/profiles/TestProfile'));
    expect(res.status).toBe(200);

    // Should be gone
    res = await apiRequest(agent.get('/api/v1/drivers/profiles'));
    expect(res.body.data).toEqual([]);
  });
});

describe('Path traversal protection', () => {
  test('rejects .. in profile name', async () => {
    const res = await apiRequest(agent.get('/api/v1/drivers/profiles/..%2F..%2Fetc'));
    expect(res.status).toBe(400);
  });

  test('rejects absolute path in profile name', async () => {
    const res = await apiRequest(agent.get('/api/v1/drivers/profiles/%2Fetc%2Fpasswd'));
    expect(res.status).toBe(400);
  });
});

describe('Input validation', () => {
  test('POST /create-profile rejects invalid IP', async () => {
    const res = await apiRequest(agent.post('/api/v1/drivers/create-profile'))
      .send({ hostIp: 'not-an-ip' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_IP');
  });

  test('POST /create-profile rejects a public SSH target before connecting', async () => {
    const res = await apiRequest(agent.post('/api/v1/drivers/create-profile'))
      .send({ hostIp: '203.0.113.10' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SSH_TARGET_NOT_ALLOWED');
  });

  test('PUT /profiles/:name/match-conf rejects empty content', async () => {
    // Create profile first
    const profileDir = path.join(env.driversBase, 'ValidProfile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    const res = await apiRequest(agent.put('/api/v1/drivers/profiles/ValidProfile/match-conf'))
      .send({ content: '' });
    expect(res.status).toBe(400);
  });

  test('PUT /profiles/:name/image rejects invalid image name', async () => {
    const res = await apiRequest(agent.put('/api/v1/drivers/profiles/SomeProfile/image'))
      .send({ image: '../../../etc/passwd' });
    expect(res.status).toBe(400);
  });

  test('PUT /profiles/:name/image rejects dotted image basenames', async () => {
    const res = await apiRequest(agent.put('/api/v1/drivers/profiles/SomeProfile/image'))
      .send({ image: 'win.11' });
    expect(res.status).toBe(400);
  });

  test('DELETE /profiles/:name/files rejects missing path', async () => {
    const res = await apiRequest(agent.delete('/api/v1/drivers/profiles/SomeProfile/files'))
      .send({});
    expect(res.status).toBe(400);
  });
});

describe('File operations', () => {
  test('upload and list files in profile', async () => {
    // Create profile
    const profileDir = path.join(env.driversBase, 'UploadTest');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    // Upload a file
    const res = await apiRequest(agent.post('/api/v1/drivers/profiles/UploadTest/upload'))
      .attach('file', Buffer.from('driver data'), 'test-driver.inf');
    expect(res.status).toBe(201);

    // List files
    const listRes = await apiRequest(agent.get('/api/v1/drivers/profiles/UploadTest/files'));
    expect(listRes.status).toBe(200);
    const files = listRes.body.data;
    const fileNames = files.map(f => f.name || f.path);
    expect(fileNames).toContain('test-driver.inf');
  });

  test('preserves expanded-archive limit details in the API response', async () => {
    const driversService = require('../../src/services/drivers.service');
    const details = {
      actualBytes: 9 * 1024 * 1024 * 1024,
      maxBytes: 8 * 1024 * 1024 * 1024,
    };
    const failure = Object.assign(new Error('Archive expands beyond the configured limit'), {
      statusCode: 413,
      code: 'ARCHIVE_EXTRACTED_TOO_LARGE',
      details,
    });
    const extractSpy = jest.spyOn(driversService, 'extractArchive').mockRejectedValue(failure);

    try {
      const res = await apiRequest(agent.post('/api/v1/drivers/profiles/AnyProfile/extract'))
        .attach('file', Buffer.from('archive fixture'), 'drivers.exe');
      expect(res.status).toBe(413);
      expect(res.body.error).toEqual({
        code: 'ARCHIVE_EXTRACTED_TOO_LARGE',
        message: failure.message,
        details,
      });
    } finally {
      extractSpy.mockRestore();
    }
  });

  test('returns a distinct archive timeout instead of an SSH timeout', async () => {
    const driversService = require('../../src/services/drivers.service');
    const failure = Object.assign(new Error('Inno Setup extraction timed out'), { statusCode: 504 });
    const extractSpy = jest.spyOn(driversService, 'extractArchive').mockRejectedValue(failure);

    try {
      const res = await apiRequest(agent.post('/api/v1/drivers/profiles/AnyProfile/extract'))
        .attach('file', Buffer.from('archive fixture'), 'drivers.exe');
      expect(res.status).toBe(504);
      expect(res.body.error).toEqual({
        code: 'ARCHIVE_TIMEOUT',
        message: failure.message,
      });
    } finally {
      extractSpy.mockRestore();
    }
  });

  test('returns the current server-side archive processing stage without caching', async () => {
    const driversService = require('../../src/services/drivers.service');
    const statusSpy = jest.spyOn(driversService, 'getExtractionStatus').mockReturnValue({
      active: true,
      stage: 'extracting',
      startedAt: '2026-07-14T19:00:00.000Z',
      updatedAt: '2026-07-14T19:01:00.000Z',
      details: { entryCount: 1512, totalUncompressed: 4545491195 },
    });

    try {
      const res = await apiRequest(agent.get('/api/v1/drivers/profiles/AnyProfile/extraction-status'));
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.data).toEqual(expect.objectContaining({
        active: true,
        stage: 'extracting',
        details: { entryCount: 1512, totalUncompressed: 4545491195 },
      }));
    } finally {
      statusSpy.mockRestore();
    }
  });
});

describe('Match.conf operations', () => {
  test('get and update match.conf', async () => {
    // Create profile
    const profileDir = path.join(env.driversBase, 'ConfTest');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'),
      '[match]\nvendor = Original\nproduct = Model\n');

    // Get
    let res = await apiRequest(agent.get('/api/v1/drivers/profiles/ConfTest/match-conf'));
    expect(res.status).toBe(200);
    expect(res.body.data.vendor).toBe('Original');

    // Update
    const newContent = '[match]\nvendor = Updated Corp\nproduct = NewModel\n';
    res = await apiRequest(agent.put('/api/v1/drivers/profiles/ConfTest/match-conf'))
      .send({ content: newContent });
    expect(res.status).toBe(200);

    // Verify update
    res = await apiRequest(agent.get('/api/v1/drivers/profiles/ConfTest/match-conf'));
    expect(res.body.data.vendor).toBe('Updated Corp');
  });
});

describe('Image assignment', () => {
  test('assign and remove image', async () => {
    // Create profile and image dir
    const profileDir = path.join(env.driversBase, 'ImageTest');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'match.conf'), '[match]\nvendor=Test\n');

    // Create a fake image directory with qcow2
    fs.mkdirSync(path.join(env.linboDir, 'images', 'win10-test'), { recursive: true });
    fs.writeFileSync(path.join(env.linboDir, 'images', 'win10-test', 'win10-test.qcow2'), '');

    // Assign image
    let res = await apiRequest(agent.put('/api/v1/drivers/profiles/ImageTest/image'))
      .send({ image: 'win10-test' });
    expect(res.status).toBe(200);

    // Remove image
    res = await apiRequest(agent.delete('/api/v1/drivers/profiles/ImageTest/image'));
    expect(res.status).toBe(200);
  });
});

describe('HWInfo routes', () => {
  function writeServerInventory(hostname = 'client-01') {
    const content = [
      'type 0x01 [0x0100]: 01 1b 00 01',
      '  str1: "Dell Inc."',
      '  str2: "Latitude 5520"',
      '  str3: "1.0"',
      '',
      '17: PCI 00.0: network controller',
      '  Hardware Class: network',
      '  Vendor: pci 0x8086 "Intel Corporation"',
      '  Device: pci 0x15f3 "Ethernet Controller"',
      '',
    ].join('\n');
    fs.writeFileSync(
      path.join(env.serverHwinfoDir, `${hostname}_hwinfo.gz`),
      zlib.gzipSync(content),
    );
    fs.writeFileSync(
      env.devicesCsv,
      `room-1;${hostname};win11;aa:bb:cc:dd:ee:ff;10.0.0.50;;;;\n`,
    );
  }

  test('GET /hwinfo/all returns empty array with no cached data', async () => {
    const res = await apiRequest(agent.get('/api/v1/drivers/hwinfo/all'));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  test('GET /hwinfo/:ip rejects invalid IP', async () => {
    const res = await apiRequest(agent.get('/api/v1/drivers/hwinfo/not-an-ip'));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('GET /hwinfo/:ip returns cached data if available', async () => {
    // Write a fake hwinfo cache file into the HWINFO_DIR set by createTestEnv
    const hwinfoDir = process.env.HWINFO_DIR;
    fs.writeFileSync(path.join(hwinfoDir, '10.0.0.50.json'),
      JSON.stringify({ ip: '10.0.0.50', vendor: 'Dell', product: 'Test', serial: 'secret' }));

    const res = await apiRequest(agent.get('/api/v1/drivers/hwinfo/10.0.0.50'));
    expect(res.status).toBe(200);
    expect(res.body.data.vendor).toBe('Dell');
    expect(res.body.data.cached).toBe(true);
    expect(res.body.data).not.toHaveProperty('serial');
  });

  test('GET /hwinfo/server uses uploaded LINBO inventory and hides MAC addresses', async () => {
    writeServerInventory();

    const res = await apiRequest(agent.get('/api/v1/drivers/hwinfo/server'));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toEqual(expect.objectContaining({
      hostname: 'client-01',
      room: 'room-1',
      group: 'win11',
      ip: '10.0.0.50',
      deviceCount: 1,
      dmi: expect.objectContaining({ vendor: 'Dell Inc.', product: 'Latitude 5520' }),
    }));
    expect(res.body.data[0]).not.toHaveProperty('mac');
    expect(res.body.data[0]).not.toHaveProperty('devices');

    const details = await apiRequest(agent.get('/api/v1/drivers/hwinfo/server?details=true'));
    expect(details.status).toBe(200);
    expect(details.body.data[0].devices).toHaveLength(1);
    expect(details.body.data[0]).not.toHaveProperty('mac');
  });

  test('POST /create-profile-from-inventory creates a DMI profile without live SSH', async () => {
    writeServerInventory('client-02');

    const res = await apiRequest(agent.post('/api/v1/drivers/create-profile-from-inventory'))
      .send({ hostname: 'client-02' });
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual(expect.objectContaining({
      created: true,
      folder: 'Dell_Inc._Latitude_5520',
      vendor: 'Dell Inc.',
      product: 'Latitude 5520',
      inventory: expect.objectContaining({ hostname: 'client-02' }),
    }));
    expect(fs.readFileSync(
      path.join(env.driversBase, 'Dell_Inc._Latitude_5520', 'match.conf'),
      'utf8',
    )).toContain('product = Latitude 5520');
  });
});

describe('Available images', () => {
  test('GET /available-images returns images', async () => {
    // Create image dirs
    const imgDir = path.join(env.linboDir, 'images', 'win11-pc');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'win11-pc.qcow2'), '');

    const res = await apiRequest(agent.get('/api/v1/drivers/available-images'));
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThanOrEqual(1);
    expect(res.body.data.some(i => i.name === 'win11-pc')).toBe(true);
  });
});
