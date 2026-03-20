const path = require('path');
const LINBO_DIR = process.env.LINBO_DIR || '/srv/linbo';
const IMAGES_DIR = path.join(LINBO_DIR, 'images');
const IMAGE_EXTS = ['.qcow2', '.cloop', '.rsync'];
module.exports = { IMAGES_DIR, IMAGE_EXTS };
