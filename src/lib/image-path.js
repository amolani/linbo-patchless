const path = require('path');
const LINBO_DIR = process.env.LINBO_DIR || '/srv/linbo';
const IMAGES_DIR = path.join(LINBO_DIR, 'images');
// Driver integration targets a complete, bootable Windows base image. qdiff is
// only a delta companion and ISO entries are not Windows installations that
// LINBO mounts for driverpostsync processing.
const IMAGE_EXTS = ['.qcow2'];
module.exports = { IMAGES_DIR, IMAGE_EXTS };
