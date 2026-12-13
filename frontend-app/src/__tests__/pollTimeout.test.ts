import { DEFAULT_POLL_TIMEOUT_MS, pollTimeoutMs } from '@/lib/env';

// REL-01: a generation is given up after 5 minutes. Only the Maestro test build (E2E=1) may
// set POLL_TIMEOUT_MS shorter, so its device flow sees the deadline pass in seconds.

describe('pollTimeoutMs', () => {
  it('is 5 minutes in every build but the test build', () => {
    expect(DEFAULT_POLL_TIMEOUT_MS).toBe(300_000);
    expect(pollTimeoutMs(undefined, undefined)).toBe(300_000);
    expect(pollTimeoutMs(undefined, '20000')).toBe(300_000);
    expect(pollTimeoutMs('0', '20000')).toBe(300_000);
  });

  it("is the test build's setting there", () => {
    expect(pollTimeoutMs('1', '20000')).toBe(20_000);
  });

  it('ignores a setting that is not a positive number', () => {
    expect(pollTimeoutMs('1', undefined)).toBe(300_000);
    expect(pollTimeoutMs('1', 'soon')).toBe(300_000);
    expect(pollTimeoutMs('1', '0')).toBe(300_000);
    expect(pollTimeoutMs('1', '-5')).toBe(300_000);
  });
});
