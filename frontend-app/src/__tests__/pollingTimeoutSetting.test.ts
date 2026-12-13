import { runJob } from '@/api/polling';

// REL-01: with no timeout given, runJob gives up at the build's setting (src/lib/env.ts):
// here a 20 ms one, as the Maestro test build has 20 s.
jest.mock('@/lib/env', () => ({ env: { POLL_TIMEOUT_MS: 20 } }));

it("gives up at the build's poll timeout when none is given", async () => {
  const poll = jest.fn(async () => ({ status: 'processing' }));
  await expect(
    runJob(async () => ({ job_id: 'j1' }), poll, {
      intervalMs: 5,
      maxIntervalMs: 5,
    }),
  ).rejects.toThrow('taking too long');
  // It polled while it waited, then stopped.
  expect(poll.mock.calls.length).toBeGreaterThan(0);
  expect(poll.mock.calls.length).toBeLessThan(10);
});
