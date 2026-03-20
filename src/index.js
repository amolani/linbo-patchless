/**
 * LINBO Patchless — Standalone Driver Management for linuxmuster.net
 *
 * Lightweight Express API for managing patchless driver profiles.
 * Works on any linuxmuster server with linuxmuster-linbo7 installed.
 *
 * Features:
 * - HWInfo detection via SSH from LINBO clients
 * - Driver profile management (match.conf)
 * - Automatic .treiberpostsync generation
 * - Mini Web-UI for profile management
 */

const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PATCHLESS_PORT || 3001;

// Middleware
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));

// CORS for development
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Serve Mini Web-UI
app.use(express.static(path.join(__dirname, '..', 'ui')));

// API routes
app.use('/api/v1/drivers', require('./routes/drivers'));

// Health endpoint
app.get('/health', (req, res) => {
  const driversBase = process.env.DRIVERS_BASE || '/srv/linbo/drivers';
  const linboDir = process.env.LINBO_DIR || '/srv/linbo';
  res.json({
    status: 'healthy',
    service: 'linbo-patchless',
    drivers: {
      base: driversBase,
      exists: fs.existsSync(driversBase),
    },
    linbo: {
      dir: linboDir,
      exists: fs.existsSync(linboDir),
    },
  });
});

// Error handler
app.use((err, req, res, next) => {
  console.error('[Patchless]', err.message);
  res.status(err.status || 500).json({
    error: { code: err.code || 'INTERNAL_ERROR', message: err.message },
  });
});

app.listen(PORT, () => {
  console.log(`LINBO Patchless Driver Manager listening on :${PORT}`);
  console.log(`  UI:     http://localhost:${PORT}/`);
  console.log(`  API:    http://localhost:${PORT}/api/v1/drivers`);
  console.log(`  Health: http://localhost:${PORT}/health`);
});
