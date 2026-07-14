/**
 * Read-only access to linuxmuster's server-side LINBO hardware inventory.
 *
 * LINBO stores one `*_hwinfo.gz` file per client in
 * /var/log/linuxmuster/linbo.  This service deliberately does not invoke a
 * shell command and never writes to either the inventory or devices.csv.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Readable } = require('stream');
const zlib = require('zlib');
const logger = require('../lib/logger');

const DEFAULT_HWINFO_DIR = '/var/log/linuxmuster/linbo';
const DEFAULT_DEVICES_CSV = '/etc/linuxmuster/sophomorix/default-school/devices.csv';
const DEFAULT_STALE_HOURS = 7 * 24;

// Real LINBO inventories are usually well below 1 MiB.  The limits leave
// ample headroom while protecting the API from unexpectedly large files and
// gzip bombs.
const MAX_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DEVICES_CSV_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

const INVENTORY_FILE_RE = /^([A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?)_hwinfo\.gz$/;
const SUMMARY_BLOCK_HEADER_RE = /^(\d+):\s+(\S+)\s+([^:]+):\s*(.*)$/gim;

function sizeError(code, filePath, limit) {
  const error = new Error(`Size limit exceeded for ${path.basename(filePath)} (${limit} bytes)`);
  error.code = code;
  error.limit = limit;
  return error;
}

/**
 * Read a regular file without following its final symlink and without ever
 * retaining more than `maxBytes` of file data in memory.
 */
async function readBoundedRegularFile(filePath, maxBytes) {
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const handle = await fsp.open(filePath, fs.constants.O_RDONLY | noFollow);

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      const error = new Error(`Not a regular file: ${path.basename(filePath)}`);
      error.code = 'NOT_REGULAR_FILE';
      throw error;
    }
    if (stat.size > maxBytes) {
      throw sizeError('COMPRESSED_FILE_TOO_LARGE', filePath, maxBytes);
    }

    const chunks = [];
    let total = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw sizeError('COMPRESSED_FILE_TOO_LARGE', filePath, maxBytes);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }

    return { data: Buffer.concat(chunks, total), stat };
  } finally {
    await handle.close();
  }
}

/** Decompress gzip data while enforcing a hard output limit. */
async function gunzipBounded(compressed, maxBytes = MAX_UNCOMPRESSED_BYTES) {
  const gunzip = zlib.createGunzip();
  const output = Readable.from([compressed]).pipe(gunzip);
  const chunks = [];
  let total = 0;

  try {
    for await (const chunk of output) {
      total += chunk.length;
      if (total > maxBytes) {
        output.destroy();
        const error = new Error(`Uncompressed hardware inventory exceeds ${maxBytes} bytes`);
        error.code = 'UNCOMPRESSED_FILE_TOO_LARGE';
        error.limit = maxBytes;
        throw error;
      }
      chunks.push(chunk);
    }
  } catch (error) {
    output.destroy();
    throw error;
  }

  return Buffer.concat(chunks, total);
}

/** Read and decompress one inventory file. */
async function readServerHardwareFile(filePath, options = {}) {
  const maxCompressedBytes = options.maxCompressedBytes ?? MAX_COMPRESSED_BYTES;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES;
  const { data, stat } = await readBoundedRegularFile(filePath, maxCompressedBytes);
  const uncompressed = await gunzipBounded(data, maxUncompressedBytes);
  return { text: uncompressed.toString('utf8'), stat };
}

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parse SMBIOS system information (type 0x01) from hwinfo debug output. */
function parseDmi(text) {
  const start = text.search(/^\s*type\s+0x01\b.*$/im);
  if (start === -1) return null;

  const remainder = text.slice(start);
  const nextType = remainder.slice(remainder.indexOf('\n') + 1).search(/^\s*type\s+0x[0-9a-f]+\b.*$/im);
  const block = nextType === -1
    ? remainder
    : remainder.slice(0, remainder.indexOf('\n') + 1 + nextType);

  const strings = new Map();
  for (const match of block.matchAll(/^\s*str([123]):\s*"([^"\r\n]*)"\s*$/gim)) {
    strings.set(Number(match[1]), match[2].trim());
  }

  const dmi = {
    vendor: strings.get(1) || null,
    product: strings.get(2) || null,
    version: strings.get(3) || null,
  };
  return dmi.vendor || dmi.product || dmi.version ? dmi : null;
}

function field(block, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`^\\s*${escaped}:\\s*(.*?)\\s*$`, 'im'));
  return match ? match[1] : null;
}

function parseBusId(value, bus) {
  if (!value) return null;
  const match = value.match(new RegExp(`^${bus}\\s+0x([0-9a-f]{1,4})(?:\\s+"([^"]*)")?`, 'i'));
  if (!match) return null;
  return {
    id: match[1].toUpperCase().padStart(4, '0'),
    name: match[2] || null,
  };
}

function parseDrivers(value) {
  if (!value) return [];
  const quoted = [...value.matchAll(/"([^"]+)"/g)].map(match => match[1]);
  if (quoted.length) return quoted;
  return value.split(',').map(item => item.trim()).filter(Boolean);
}

function buildHardwareIds(bus, vendor, device, subVendor, subDevice) {
  if (!vendor || !device) return [];

  if (bus === 'PCI') {
    const prefix = `PCI\\VEN_${vendor.id}&DEV_${device.id}`;
    const ids = [];
    if (subVendor && subDevice) {
      // Windows' SUBSYS value is SubDevice followed by SubVendor.
      ids.push(`${prefix}&SUBSYS_${subDevice.id}${subVendor.id}`);
    }
    ids.push(prefix);
    return ids;
  }

  return [`USB\\VID_${vendor.id}&PID_${device.id}`];
}

/** Parse the summarized PCI/USB blocks emitted at the end of hwinfo output. */
function parseHardwareDevices(text) {
  const headers = [...text.matchAll(SUMMARY_BLOCK_HEADER_RE)];
  const devices = [];

  for (let index = 0; index < headers.length; index += 1) {
    const match = headers[index];
    const bus = match[2].toUpperCase();
    if (bus !== 'PCI' && bus !== 'USB') continue;

    const blockEnd = headers[index + 1]?.index ?? text.length;
    const block = text.slice(match.index, blockEnd);
    const vendor = parseBusId(field(block, 'Vendor'), bus);
    const device = parseBusId(field(block, 'Device'), bus);
    const subVendor = bus === 'PCI' ? parseBusId(field(block, 'SubVendor'), bus) : null;
    const subDevice = bus === 'PCI' ? parseBusId(field(block, 'SubDevice'), bus) : null;

    // Debug sections can contain PCI-looking lines.  A valid summarized device
    // always carries matching bus-qualified Vendor and Device identifiers.
    if (!vendor || !device) continue;

    devices.push({
      index: Number(match[1]),
      bus,
      address: match[3].trim(),
      description: match[4].trim() || null,
      hardwareClass: field(block, 'Hardware Class'),
      model: unquote(field(block, 'Model') || '') || null,
      vendorId: vendor.id,
      vendorName: vendor.name,
      deviceId: device.id,
      deviceName: device.name,
      subVendorId: subVendor?.id || null,
      subVendorName: subVendor?.name || null,
      subDeviceId: subDevice?.id || null,
      subDeviceName: subDevice?.name || null,
      drivers: parseDrivers(field(block, 'Driver')),
      moduleAlias: unquote(field(block, 'Module Alias') || '') || null,
      hardwareIds: buildHardwareIds(bus, vendor, device, subVendor, subDevice),
    });
  }

  return devices;
}

function parseSemicolonLine(line) {
  const fields = [];
  let value = '';
  let quoted = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') {
        value += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === ';' && !quoted) {
      fields.push(value.trim());
      value = '';
    } else {
      value += char;
    }
  }
  fields.push(value.trim());
  return fields;
}

/**
 * Parse sophomorix devices.csv into a hostname-keyed Map.
 * Relevant columns: room;hostname;group;mac;ip.
 */
function parseDevicesCsv(text) {
  const devices = new Map();
  for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const fields = parseSemicolonLine(line);
    const hostname = fields[1]?.trim();
    if (!hostname) continue;
    devices.set(hostname.toLowerCase(), {
      room: fields[0] || null,
      hostname,
      group: fields[2] || null,
      mac: fields[3] ? fields[3].toLowerCase() : null,
      ip: fields[4] || null,
    });
  }
  return devices;
}

async function loadDevicesCsv(csvPath, maxBytes = MAX_DEVICES_CSV_BYTES) {
  if (!csvPath) return new Map();
  try {
    const { data } = await readBoundedRegularFile(path.resolve(csvPath), maxBytes);
    return parseDevicesCsv(data.toString('utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      logger.warn({ err: error, file: csvPath }, 'Could not read optional linuxmuster devices.csv');
    }
    return new Map();
  }
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function getConfiguration(options) {
  const requestedNow = options.now instanceof Date ? options.now.getTime() : Number(options.now);
  return {
    hwinfoDir: path.resolve(options.hwinfoDir || process.env.LINBO_HWINFO_DIR || DEFAULT_HWINFO_DIR),
    devicesCsv: options.devicesCsv === null
      ? null
      : (options.devicesCsv || process.env.LINBO_DEVICES_CSV || DEFAULT_DEVICES_CSV),
    staleHours: positiveNumber(
      options.staleHours ?? process.env.HWINFO_STALE_HOURS,
      DEFAULT_STALE_HOURS,
    ),
    maxCompressedBytes: options.maxCompressedBytes ?? MAX_COMPRESSED_BYTES,
    maxUncompressedBytes: options.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES,
    maxDevicesCsvBytes: options.maxDevicesCsvBytes ?? MAX_DEVICES_CSV_BYTES,
    includeDevices: options.includeDevices !== false,
    now: Number.isFinite(requestedNow) ? requestedNow : Date.now(),
  };
}

/**
 * List all readable server-side inventories. Corrupt/oversized individual
 * files are logged and skipped so one bad client cannot break the complete
 * inventory view.
 */
async function listServerHardware(options = {}) {
  const config = getConfiguration(options);
  let directoryEntries;
  try {
    directoryEntries = await fsp.readdir(config.hwinfoDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') {
      logger.warn({ err: error, dir: config.hwinfoDir }, 'Could not read LINBO server hardware inventory directory');
    }
    return [];
  }

  const hostMetadata = await loadDevicesCsv(config.devicesCsv, config.maxDevicesCsvBytes);
  const inventories = [];

  for (const entry of directoryEntries) {
    if (!entry.isFile()) continue;
    const match = entry.name.match(INVENTORY_FILE_RE);
    if (!match) continue;

    const hostname = match[1];
    const filePath = path.resolve(config.hwinfoDir, entry.name);
    if (path.dirname(filePath) !== config.hwinfoDir) continue;

    try {
      const { text, stat } = await readServerHardwareFile(filePath, config);
      const capturedAtMs = stat.mtime.getTime();
      const ageMs = Math.max(0, config.now - capturedAtMs);
      const metadata = hostMetadata.get(hostname.toLowerCase());

      const devices = parseHardwareDevices(text);
      inventories.push({
        hostname,
        room: metadata?.room || null,
        group: metadata?.group || null,
        mac: metadata?.mac || null,
        ip: metadata?.ip || null,
        capturedAt: stat.mtime.toISOString(),
        ageMs,
        ageHours: ageMs / (60 * 60 * 1000),
        stale: ageMs > config.staleHours * 60 * 60 * 1000,
        dmi: parseDmi(text),
        deviceCount: devices.length,
        ...(config.includeDevices ? { devices } : {}),
      });
    } catch (error) {
      logger.warn({ err: error, file: entry.name }, 'Skipping unreadable LINBO hardware inventory');
    }
  }

  return inventories.sort((left, right) => left.hostname.localeCompare(right.hostname, 'en'));
}

module.exports = {
  DEFAULT_HWINFO_DIR,
  DEFAULT_DEVICES_CSV,
  DEFAULT_STALE_HOURS,
  MAX_COMPRESSED_BYTES,
  MAX_UNCOMPRESSED_BYTES,
  MAX_DEVICES_CSV_BYTES,
  parseDmi,
  parseHardwareDevices,
  parseDevicesCsv,
  readServerHardwareFile,
  listServerHardware,
};
