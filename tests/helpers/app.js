/**
 * Test helper — creates a Supertest-wrapped app instance.
 */

const request = require('supertest');
const { createApp } = require('../../src/index');

function createTestApp() {
  const app = createApp();
  const agent = request(app);
  return { app, agent };
}

module.exports = { createTestApp };
