#!/usr/bin/env node

'use strict';

const fs = require('fs');
const path = require('path');

const [modulesDirArg, outputFileArg] = process.argv.slice(2);
if (!modulesDirArg || !outputFileArg) {
  console.error('Usage: generate-third-party-notices.js <node_modules> <output-file>');
  process.exit(2);
}

const modulesDir = path.resolve(modulesDirArg);
const outputFile = path.resolve(outputFileArg);
const licensePattern = /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i;
const readmePattern = /^readme(?:\..*)?$/i;
const packages = new Map();

function extractReadmeLicense(contents) {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex(line => /^#{1,6}\s+licen[cs]e\s*$/i.test(line.trim()));
  if (start < 0) return '';

  const level = (lines[start].match(/^#+/) || [''])[0].length;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const heading = lines[index].match(/^(#{1,6})\s+/);
    if (heading && heading[1].length <= level) {
      end = index;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n').trim();
}

function normalizeLicense(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    const values = value
      .map(entry => (typeof entry === 'string' ? entry : entry?.type))
      .filter(Boolean);
    if (values.length) return values.join(' OR ');
  }
  return 'not declared in package.json';
}

function repositoryUrl(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.url === 'string') return value.url;
  return '';
}

function visitNodeModules(directory) {
  if (!fs.existsSync(directory)) return;

  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const entryPath = path.join(directory, entry.name);

    if (entry.name.startsWith('@')) {
      visitNodeModules(entryPath);
      continue;
    }

    const metadataPath = path.join(entryPath, 'package.json');
    if (!fs.existsSync(metadataPath)) continue;

    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    if (!metadata.name || !metadata.version) {
      throw new Error(`Invalid package metadata: ${metadataPath}`);
    }

    const key = `${metadata.name}@${metadata.version}`;
    if (!packages.has(key)) {
      const packageFiles = fs.readdirSync(entryPath, { withFileTypes: true });
      const licenseFiles = packageFiles
        .filter(file => file.isFile() && licensePattern.test(file.name))
        .map(file => ({
          name: file.name,
          contents: fs.readFileSync(path.join(entryPath, file.name), 'utf8').trim(),
        }))
        .filter(file => file.contents);

      if (licenseFiles.length === 0) {
        const readme = packageFiles.find(file => file.isFile() && readmePattern.test(file.name));
        if (readme) {
          const licenseSection = extractReadmeLicense(
            fs.readFileSync(path.join(entryPath, readme.name), 'utf8')
          );
          if (licenseSection) {
            licenseFiles.push({
              name: `${readme.name} (License section)`,
              contents: licenseSection,
            });
          }
        }
      }

      packages.set(key, {
        name: metadata.name,
        version: metadata.version,
        license: normalizeLicense(metadata.license || metadata.licenses),
        repository: repositoryUrl(metadata.repository),
        licenseFiles,
      });
    }

    visitNodeModules(path.join(entryPath, 'node_modules'));
  }
}

visitNodeModules(modulesDir);
if (packages.size === 0) {
  throw new Error(`No packages found below ${modulesDir}`);
}

const lines = [
  'LINBO Patchless - bundled third-party notices',
  '',
  'Generated from the exact production node_modules tree during package build.',
  'The declared identifier is informational; the included upstream license text controls.',
  '',
];

for (const pkg of [...packages.values()].sort((left, right) => (
  left.name.localeCompare(right.name) || left.version.localeCompare(right.version)
))) {
  lines.push('='.repeat(78));
  lines.push(`${pkg.name} ${pkg.version}`);
  lines.push(`Declared license: ${pkg.license}`);
  if (pkg.repository) lines.push(`Repository: ${pkg.repository}`);

  if (pkg.licenseFiles.length === 0) {
    lines.push('License file: none included by upstream; consult package metadata.');
  } else {
    for (const licenseFile of pkg.licenseFiles) {
      lines.push('');
      lines.push(`--- ${licenseFile.name} ---`);
      lines.push(licenseFile.contents);
    }
  }
  lines.push('');
}

fs.mkdirSync(path.dirname(outputFile), { recursive: true });
fs.writeFileSync(outputFile, `${lines.join('\n')}\n`, { mode: 0o644 });
console.log(`Recorded licenses for ${packages.size} production packages in ${outputFile}`);
