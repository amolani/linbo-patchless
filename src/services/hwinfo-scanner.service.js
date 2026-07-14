/**
 * LINBO Patchless — HWInfo Scanner (standalone)
 * Reads cached HWInfo entries from a private server-side cache.
 */

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const logger = require('../lib/logger');

const HWINFO_DIR = process.env.HWINFO_DIR || '/var/lib/linbo-patchless/hwinfo';

async function getAllCachedHwinfo() {
  let files;
  try {
    files = await fs.readdir(HWINFO_DIR);
  } catch (e) {
    if (e.code !== 'ENOENT') logger.warn({ err: e, dir: HWINFO_DIR }, 'Failed to read hwinfo directory');
    return [];
  }

  const entries = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const data = JSON.parse(await fs.readFile(path.join(HWINFO_DIR, file), 'utf-8'));
      entries.push(data);
    } catch (e) {
      logger.warn({ file, err: e }, 'Skipping corrupted hwinfo cache file');
    }
  }
  return entries;
}

async function getCachedHwinfo(ip) {
  try {
    const data = await fs.readFile(path.join(HWINFO_DIR, `${ip}.json`), 'utf-8');
    return JSON.parse(data);
  } catch (e) {
    if (e.code !== 'ENOENT' && e.name !== 'SyntaxError') {
      logger.warn({ ip, err: e }, 'Unexpected error reading hwinfo cache');
    }
    return null;
  }
}

async function saveHwinfo(ip, data) {
  await fs.mkdir(HWINFO_DIR, { recursive: true, mode: 0o700 });
  await fs.chmod(HWINFO_DIR, 0o700);
  const target = path.join(HWINFO_DIR, `${ip}.json`);
  const tmp = `${target}.tmp.${crypto.randomUUID()}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(tmp, target);
    await fs.chmod(target, 0o600);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

module.exports = { getAllCachedHwinfo, getCachedHwinfo, saveHwinfo, HWINFO_DIR };
