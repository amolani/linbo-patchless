/**
 * Test helper — creates a Supertest-wrapped app instance.
 */

const request = require('supertest');
const { createApp } = require('../../src/index');
const { TEST_API_KEY } = require('./setup');

function createTestApp() {
  const app = createApp();
  const agent = request(app);
  return { app, agent };
}

/**
 * Helper to make authenticated requests.
 */
function authGet(agent, url) {
  return agent.get(url).set('X-API-Key', TEST_API_KEY);
}
function authPost(agent, url) {
  return agent.post(url).set('X-API-Key', TEST_API_KEY);
}
function authPut(agent, url) {
  return agent.put(url).set('X-API-Key', TEST_API_KEY);
}
function authDelete(agent, url) {
  return agent.delete(url).set('X-API-Key', TEST_API_KEY);
}

module.exports = { createTestApp, authGet, authPost, authPut, authDelete, TEST_API_KEY };
