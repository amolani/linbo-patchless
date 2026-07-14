/**
 * LINBO Plugin - Driver Shell Escaping & Validation Utilities
 * Shell pattern character escaping and match.conf value safety checks.
 */

/**
 * Characters that are dangerous in shell contexts.
 * These must never appear in match.conf vendor/product values.
 */
const SHELL_DANGEROUS = /[`$'";&|<>{}\n\r\x00]/;

/**
 * Allowed characters for match.conf vendor/product values.
 * Covers all known DMI hardware vendor/product strings:
 * letters, digits, spaces, dots, commas, parens, hyphens, underscores, slashes, plus, hash.
 */
const MATCH_VALUE_SAFE = /^[a-zA-Z0-9 .,()/_+#-]*$/;

/**
 * Escape shell pattern characters for exact match in case statement.
 * Escapes: \ * ? [ ]
 * @param {string} str
 * @returns {string}
 */
function shellEscapeExact(str) {
  return str.replace(/([\\*?\[\]])/g, '\\$1');
}

/**
 * Escape shell pattern characters for contains match (inner text only).
 * The * wildcards are added around, inner text is escaped.
 * @param {string} str
 * @returns {string}
 */
function shellEscapeContains(str) {
  return '*' + shellEscapeExact(str) + '*';
}

/**
 * Validate a match.conf value (vendor or product) for shell safety.
 * Returns null if safe, or an error message string if dangerous.
 * @param {string} value
 * @returns {string|null} Error message or null if safe
 */
function validateMatchValue(value) {
  if (!value || typeof value !== 'string') return null; // empty is allowed
  if (value === '*') return null; // explicit whole-field wildcard only
  if (SHELL_DANGEROUS.test(value)) {
    return `Value contains dangerous characters: "${value.replace(/[\n\r]/g, '\\n')}"`;
  }
  if (!MATCH_VALUE_SAFE.test(value)) {
    return `Value contains disallowed characters: "${value}"`;
  }
  return null;
}

module.exports = {
  shellEscapeExact,
  shellEscapeContains,
  validateMatchValue,
  SHELL_DANGEROUS,
  MATCH_VALUE_SAFE,
};
