// Stub — no Redis in standalone mode, use simple in-memory cache
const cache = new Map();
module.exports = {
  getClient: () => ({
    get: async (k) => cache.get(k) || null,
    set: async (k, v) => cache.set(k, v),
    del: async (k) => cache.delete(k),
    status: 'ready',
  }),
  get: async (k) => cache.get(k) || null,
  set: async (k, v) => cache.set(k, v),
  del: async (k) => cache.delete(k),
};
