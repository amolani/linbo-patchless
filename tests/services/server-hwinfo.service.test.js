const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

jest.mock('../../src/lib/logger', () => ({
  warn: jest.fn(),
}));

const logger = require('../../src/lib/logger');
const {
  parseDmi,
  parseHardwareDevices,
  parseDevicesCsv,
  readServerHardwareFile,
  listServerHardware,
} = require('../../src/services/server-hwinfo.service');

const HWINFO = `
============ start debug info ============
  type 0x03 [0x0300]: 03 16 00 03
       str1: "Wrong chassis vendor"
       str2: "Wrong chassis product"
  type 0x01 [0x0100]: 01 1b 00 01
       str1: "QEMU"
       str2: "Standard PC (Q35 + ICH9, 2009)"
       str3: "pc-q35-9.0"
  type 0x04 [0x0400]: 04 2a 00 04
       str1: "CPU 0"

17: PCI 1f.2: 0106 SATA controller (AHCI 1.0)
  Hardware Class: storage
  Model: "Red Hat QEMU Virtual Machine"
  Vendor: pci 0x8086 "Intel Corporation"
  Device: pci 0x2922 "ICH9 SATA Controller"
  SubVendor: pci 0x1af4 "Red Hat, Inc."
  SubDevice: pci 0x1100 "QEMU Virtual Machine"
  Driver: "ahci"
  Module Alias: "pci:v00008086d00002922sv00001AF4sd00001100bc01sc06i01"

18: USB 00.0: 10503 USB Mouse
  Hardware Class: mouse
  Model: "Adomax QEMU USB Tablet"
  Vendor: usb 0x0627 "Adomax Technology Co., Ltd"
  Device: usb 0x0001 "QEMU USB Tablet"
  Driver: "usbhid", "hid-generic"
  Module Alias: "usb:v0627p0001d0000"

19: None 00.0: 10103 CPU
  Hardware Class: cpu
  Vendor: "GenuineIntel"
  Device: 0x0001
`;

describe('server hwinfo parser', () => {
  test('parses DMI system type 0x01 and ignores other SMBIOS types', () => {
    expect(parseDmi(HWINFO)).toEqual({
      vendor: 'QEMU',
      product: 'Standard PC (Q35 + ICH9, 2009)',
      version: 'pc-q35-9.0',
    });
    expect(parseDmi('type 0x03\n  str1: "Chassis"')).toBeNull();
  });

  test('parses summarized PCI and USB devices with Windows hardware IDs', () => {
    const devices = parseHardwareDevices(HWINFO);
    expect(devices).toHaveLength(2);
    expect(devices[0]).toEqual(expect.objectContaining({
      index: 17,
      bus: 'PCI',
      address: '1f.2',
      hardwareClass: 'storage',
      model: 'Red Hat QEMU Virtual Machine',
      vendorId: '8086',
      deviceId: '2922',
      subVendorId: '1AF4',
      subDeviceId: '1100',
      drivers: ['ahci'],
      hardwareIds: [
        'PCI\\VEN_8086&DEV_2922&SUBSYS_11001AF4',
        'PCI\\VEN_8086&DEV_2922',
      ],
    }));
    expect(devices[1]).toEqual(expect.objectContaining({
      bus: 'USB',
      vendorId: '0627',
      deviceId: '0001',
      drivers: ['usbhid', 'hid-generic'],
      hardwareIds: ['USB\\VID_0627&PID_0001'],
    }));
  });

  test('parses semicolon CSV metadata including quoted semicolons and BOM', () => {
    const metadata = parseDevicesCsv(
      '\uFEFF"room;west";Client-A;win11;AA:BB:CC:DD:EE:FF;10.0.0.42;;;;\n' +
      '# comment\n' +
      'server;newserver;nopxe;00:11:22:33:44:55;10.0.0.14;;;;\n',
    );
    expect(metadata.get('client-a')).toEqual({
      room: 'room;west',
      hostname: 'Client-A',
      group: 'win11',
      mac: 'aa:bb:cc:dd:ee:ff',
      ip: '10.0.0.42',
    });
    expect(metadata.get('newserver').room).toBe('server');
  });
});

describe('server hwinfo inventory listing', () => {
  let tmpRoot;
  let inventoryDir;
  let devicesCsv;
  let previousEnv;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'server-hwinfo-'));
    inventoryDir = path.join(tmpRoot, 'inventories');
    devicesCsv = path.join(tmpRoot, 'devices.csv');
    fs.mkdirSync(inventoryDir);
    previousEnv = {
      LINBO_HWINFO_DIR: process.env.LINBO_HWINFO_DIR,
      LINBO_DEVICES_CSV: process.env.LINBO_DEVICES_CSV,
      HWINFO_STALE_HOURS: process.env.HWINFO_STALE_HOURS,
    };
    logger.warn.mockClear();
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  function writeInventory(hostname, text = HWINFO) {
    const file = path.join(inventoryDir, `${hostname}_hwinfo.gz`);
    fs.writeFileSync(file, zlib.gzipSync(text));
    return file;
  }

  test('joins host metadata and reports capture age and staleness', async () => {
    const file = writeInventory('Client-A');
    const capturedAt = new Date('2026-07-10T10:00:00.000Z');
    fs.utimesSync(file, capturedAt, capturedAt);
    fs.writeFileSync(
      devicesCsv,
      'room-1;client-a;win11;AA:BB:CC:DD:EE:FF;10.0.0.42;;;;\n',
    );

    const inventories = await listServerHardware({
      hwinfoDir: inventoryDir,
      devicesCsv,
      staleHours: 24,
      now: new Date('2026-07-12T10:00:00.000Z'),
    });

    expect(inventories).toHaveLength(1);
    expect(inventories[0]).toEqual(expect.objectContaining({
      hostname: 'Client-A',
      room: 'room-1',
      group: 'win11',
      mac: 'aa:bb:cc:dd:ee:ff',
      ip: '10.0.0.42',
      capturedAt: capturedAt.toISOString(),
      ageMs: 48 * 60 * 60 * 1000,
      ageHours: 48,
      stale: true,
      dmi: {
        vendor: 'QEMU',
        product: 'Standard PC (Q35 + ICH9, 2009)',
        version: 'pc-q35-9.0',
      },
    }));
    expect(inventories[0].devices).toHaveLength(2);
  });

  test('uses environment overrides and returns hosts in stable order', async () => {
    writeInventory('zeta');
    writeInventory('Alpha');
    fs.writeFileSync(devicesCsv, 'room;Alpha;group;aa:bb;10.0.0.1\n');
    process.env.LINBO_HWINFO_DIR = inventoryDir;
    process.env.LINBO_DEVICES_CSV = devicesCsv;
    process.env.HWINFO_STALE_HOURS = '0';

    const inventories = await listServerHardware({ now: Date.now() + 1000 });
    expect(inventories.map(entry => entry.hostname)).toEqual(['Alpha', 'zeta']);
    expect(inventories.every(entry => entry.stale)).toBe(true);
  });

  test('skips corrupt files, symlinks and unrelated names without failing the list', async () => {
    const valid = writeInventory('valid');
    fs.writeFileSync(path.join(inventoryDir, 'broken_hwinfo.gz'), 'not gzip');
    fs.writeFileSync(path.join(inventoryDir, '../outside_hwinfo.gz'), zlib.gzipSync(HWINFO));
    fs.writeFileSync(path.join(inventoryDir, 'notes.txt'), 'ignored');
    fs.symlinkSync(valid, path.join(inventoryDir, 'linked_hwinfo.gz'));

    const inventories = await listServerHardware({
      hwinfoDir: inventoryDir,
      devicesCsv: null,
    });

    expect(inventories.map(entry => entry.hostname)).toEqual(['valid']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  test('returns an empty list for a missing inventory directory', async () => {
    await expect(listServerHardware({
      hwinfoDir: path.join(tmpRoot, 'missing'),
      devicesCsv: null,
    })).resolves.toEqual([]);
  });

  test('enforces compressed and uncompressed size limits', async () => {
    const file = writeInventory('limited', 'x'.repeat(4096));

    await expect(readServerHardwareFile(file, {
      maxCompressedBytes: 4,
    })).rejects.toMatchObject({ code: 'COMPRESSED_FILE_TOO_LARGE' });

    await expect(readServerHardwareFile(file, {
      maxUncompressedBytes: 32,
    })).rejects.toMatchObject({ code: 'UNCOMPRESSED_FILE_TOO_LARGE' });
  });

  test('does not follow a direct inventory symlink', async () => {
    const file = writeInventory('target');
    const symlink = path.join(tmpRoot, 'symlink_hwinfo.gz');
    fs.symlinkSync(file, symlink);
    await expect(readServerHardwareFile(symlink)).rejects.toMatchObject({ code: 'ELOOP' });
  });
});
