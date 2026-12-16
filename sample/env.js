'use strict';

const fs = require('fs');

/** Parse one KEY=VALUE line from a simple .env file. */
function parseEnvLine(raw) {
  let line = String(raw).trim();
  if (!line || line.startsWith('#')) return null;
  if (line.startsWith('export ')) line = line.slice(7).trim();
  const eq = line.indexOf('=');
  if (eq === -1) return null;
  const key = line.slice(0, eq).trim();
  if (!key) return null;
  let value = line.slice(eq + 1).trim();
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.endsWith(quote)) {
    value = value.slice(1, -1);
  } else {
    // Allow an inline comment after whitespace: KEY=value  # comment
    const hash = value.indexOf(' #');
    if (hash !== -1) value = value.slice(0, hash).trim();
  }
  return { key, value };
}

/** Load a .env file into process.env without overriding already-set variables. */
function loadEnv(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }
  for (const raw of content.split(/\r?\n/)) {
    const entry = parseEnvLine(raw);
    if (!entry) continue;
    if (process.env[entry.key] === undefined) process.env[entry.key] = entry.value;
  }
  return true;
}

module.exports = { loadEnv, parseEnvLine };
