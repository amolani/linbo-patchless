/**
 * LINBO Patchless — HWInfo Scanner (standalone)
 * Reads cached HWInfo entries from /srv/linbo/drivers/hwinfo/
 */

const fs = require('fs').promises;
const path = require('path');

const HWINFO_DIR = process.env.HWINFO_DIR || '/srv/linbo/drivers/hwinfo';

async function getAllCachedHwinfo() {
  try {
    const files = await fs.readdir(HWINFO_DIR);
    const entries = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const data = JSON.parse(await fs.readFile(path.join(HWINFO_DIR, file), 'utf-8'));
        entries.push(data);
      } catch (e) { /* skip invalid */ }
    }
    return entries;
  } catch (e) {
    return [];
  }
}

async function getCachedHwinfo(ip) {
  try {
    const data = await fs.readFile(path.join(HWINFO_DIR, `${ip}.json`), 'utf-8');
    return JSON.parse(data);
  } catch (e) {
    return null;
  }
}

async function saveHwinfo(ip, data) {
  await fs.mkdir(HWINFO_DIR, { recursive: true });
  await fs.writeFile(path.join(HWINFO_DIR, `${ip}.json`), JSON.stringify(data, null, 2));
}

module.exports = { getAllCachedHwinfo, getCachedHwinfo, saveHwinfo, HWINFO_DIR };
