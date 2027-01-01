import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { passkeyPromptDone, passkeyPromptWanted } from '@/lib/passkeyPrompt';
import { authUrl } from '@/lib/signIn';

/**
 * "Sign in faster with a passkey": once on this device, after the first-run step
 * (lib/passkeyPrompt.ts). "Add a passkey" is a page visit to the edge's `GET /auth/passkey`,
 * as in Account settings; either button puts the prompt away for good here.
 */
export default function PasskeyPrompt() {
  const [shown, setShown] = useState(passkeyPromptWanted);
  if (!shown) return null;

  return (
    <section aria-labelledby="passkey-prompt-title" className="pt-6">
      <div className="mx-auto max-w-6xl px-4">
        <div className="flex flex-col gap-4 rounded-2xl bg-card px-6 py-5 border-edge sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10">
              <KeyRound aria-hidden className="h-5 w-5 text-primary" />
            </div>
            <div className="text-left">
              <h2 id="passkey-prompt-title" className="text-sm font-semibold text-foreground">
                Sign in faster with a passkey
              </h2>
              <p className="text-sm text-muted-foreground">
                Use your fingerprint, face or screen lock instead of your password. You can also add
                one later in Account settings.
              </p>
            </div>
          </div>
          <div className="flex shrink-0 gap-3">
            <Button
              variant="outline"
              onClick={() => {
                passkeyPromptDone();
                setShown(false);
              }}
            >
              Not now
            </Button>
            <Button asChild variant="action">
              {/* A page visit, not a fetch: the edge redirects to managed login. */}
              <a href={authUrl('passkey')} onClick={passkeyPromptDone}>
                Add a passkey
              </a>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
