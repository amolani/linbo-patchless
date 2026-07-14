const { createTestEnv } = require('./helpers/setup');

let env;

beforeEach(() => {
  env = createTestEnv();
  jest.resetModules();
});

afterEach(() => {
  jest.restoreAllMocks();
  env.cleanup();
});

describe('startup state reconciliation', () => {
  test('recovers deletions and extractions before regenerating hooks', async () => {
    const service = require('../src/services/drivers.service');
    const deletion = jest.spyOn(service, 'recoverInterruptedProfileDeletions')
      .mockResolvedValue({ restored: ['DeletedProfile'], cleaned: ['OldDelete'], failed: [] });
    const extraction = jest.spyOn(service, 'recoverInterruptedExtractions')
      .mockResolvedValue({ restored: ['ExtractedProfile'], cleaned: ['OldExtract'], failed: [] });
    const reconcile = jest.spyOn(service, 'reconcileAllPostsync')
      .mockResolvedValue({ regenerated: ['win11'], failed: [] });
    const { _testing } = require('../src/index');

    const result = await _testing.reconcileStartupState();

    expect(result).toEqual(expect.objectContaining({
      attempted: true,
      ready: true,
      failureCount: 0,
      recoveredCount: 2,
      cleanedCount: 2,
      regeneratedCount: 1,
    }));
    expect(deletion.mock.invocationCallOrder[0]).toBeLessThan(extraction.mock.invocationCallOrder[0]);
    expect(extraction.mock.invocationCallOrder[0]).toBeLessThan(reconcile.mock.invocationCallOrder[0]);
  });

  test('keeps readiness degraded when any persisted hook cannot be reconciled', async () => {
    const service = require('../src/services/drivers.service');
    jest.spyOn(service, 'recoverInterruptedProfileDeletions')
      .mockResolvedValue({ restored: [], cleaned: [], failed: [] });
    jest.spyOn(service, 'recoverInterruptedExtractions')
      .mockResolvedValue({ restored: [], cleaned: [], failed: [] });
    jest.spyOn(service, 'reconcileAllPostsync')
      .mockResolvedValue({ regenerated: [], failed: [{ image: 'win11', message: 'read only' }] });
    const { _testing } = require('../src/index');

    const result = await _testing.reconcileStartupState();

    expect(result.ready).toBe(false);
    expect(result.failureCount).toBe(1);
    expect(_testing.startupStatus.ready).toBe(false);
  });
});
