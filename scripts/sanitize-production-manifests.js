#!/usr/bin/env node

'use strict';

const fs = require('fs');
const path = require('path');

const [modulesDirArg, mode] = process.argv.slice(2);
if (!modulesDirArg || (mode && mode !== '--check')) {
  console.error('Usage: sanitize-production-manifests.js <node_modules> [--check]');
  process.exit(2);
}

const modulesDir = path.resolve(modulesDirArg);
const checkOnly = mode === '--check';
const removableFields = [
  'bin',
  'devDependencies',
  'directories',
  'files',
  'man',
  'scripts',
  'types',
  'typesVersions',
  'typings',
];
const changed = [];

function stripTypeConditions(value) {
  if (Array.isArray(value)) return value.map(stripTypeConditions);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'types' && !key.startsWith('types@'))
    .map(([key, nested]) => [key, stripTypeConditions(nested)]));
}

function sanitizeManifest(file) {
  const original = fs.readFileSync(file, 'utf8');
  const metadata = JSON.parse(original);

  for (const field of removableFields) delete metadata[field];
  if (metadata.exports) metadata.exports = stripTypeConditions(metadata.exports);

  const sanitized = `${JSON.stringify(metadata, null, 2)}\n`;
  if (sanitized === original) return;

  changed.push(path.relative(modulesDir, file));
  if (!checkOnly) fs.writeFileSync(file, sanitized, { mode: 0o644 });
}

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(entryPath);
    } else if (entry.isFile() && entry.name === 'package.json') {
      sanitizeManifest(entryPath);
    }
  }
}

if (!fs.existsSync(modulesDir)) {
  throw new Error(`node_modules directory not found: ${modulesDir}`);
}

walk(modulesDir);
if (checkOnly && changed.length > 0) {
  console.error(`Unsanitized production manifests:\n${changed.join('\n')}`);
  process.exit(1);
}

console.log(`${checkOnly ? 'Checked' : 'Sanitized'} production package manifests: ${changed.length}`);
