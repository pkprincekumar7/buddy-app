import { ApiError } from '@/api/errors';
import { httpErrorMessage } from '@/lib/apiError';

// The cases where the app differs from what a service said (lib/apiError.ts, a copy of the
// web's, whose own test covers the rest of its order).

describe('httpErrorMessage', () => {
  it("a body that was not the API's gets the fallback, not its status line", () => {
    expect(
      httpErrorMessage(new ApiError(502, '502 Bad Gateway'), { fallback: 'x' }),
    ).toBe('x');
    expect(httpErrorMessage(new ApiError(400, 'Bad thing'))).toBe('Bad thing');
  });

  it("no answer at all says so, not the platform's words", () => {
    expect(
      httpErrorMessage(new TypeError('Network request failed'), {
        fallback: 'x',
      }),
    ).toBe(
      "We couldn't reach Superpower. Check your connection and try again.",
    );
    expect(httpErrorMessage(new Error('Pick a smaller photo'))).toBe(
      'Pick a smaller photo',
    );
  });
});
