import { useState } from 'react';
import { toast } from 'sonner';
import { account } from '@/api/account';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { httpErrorMessage } from '@/lib/apiError';

// "Your data": a copy of everything (`GET /users/me/export`, docs/cognito-auth-plan.md 4.6),
// and withdrawing consent to the children's data (`DELETE /users/me/consents/child_data`,
// 4.8), which deletes every child and brings back the first-run step. On the first-run step
// (`onWithdrawn` not given) only the copy: there's no consent to withdraw yet.

/** Save `blob` as a file, through a link the browser downloads. */
function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // After the click has been handled: revoking at once can cancel the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function DataSection({ onWithdrawn }: { onWithdrawn?: () => Promise<void> }) {
  const [exporting, setExporting] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);

  const onExport = async () => {
    setExporting(true);
    try {
      const blob = await account.export();
      download(blob, `superpower-export-${new Date().toISOString().slice(0, 10)}.json`);
      toast.success('Your data is downloading.');
    } catch (e) {
      console.error('Export failed:', e);
      toast.error(
        httpErrorMessage(e instanceof Error ? e : undefined, {
          fallback: "Couldn't make the copy. Please try again.",
          codeMessages: {
            export_unavailable: "Couldn't make the copy just now. Please try again in a minute.",
          },
          statusMessages: { 429: 'You can download a copy 3 times an hour. Try again later.' },
        }),
      );
    } finally {
      setExporting(false);
    }
  };

  const onWithdraw = async () => {
    setWithdrawing(true);
    try {
      await account.withdrawChildData();
      toast.success("Consent withdrawn. Your children's data is being deleted.");
      await onWithdrawn?.();
    } catch (e) {
      console.error('Withdrawal failed:', e);
      toast.error(
        httpErrorMessage(e instanceof Error ? e : undefined, {
          fallback: "Couldn't withdraw consent. Please try again.",
        }),
      );
    } finally {
      setWithdrawing(false);
    }
  };

  return (
    <section className="space-y-3 rounded-2xl bg-card p-6 border-edge">
      <h2 className="text-lg font-semibold text-foreground">Your data</h2>
      <p className="text-sm text-muted-foreground">
        Download a copy of everything Superpower holds about you and your children, as one JSON
        file.
      </p>
      <Button variant="outline" disabled={exporting} onClick={() => void onExport()}>
        {exporting ? 'Preparing…' : 'Download my data'}
      </Button>
      {onWithdrawn && (
        <>
          <p className="pt-3 text-sm text-muted-foreground">
            Withdrawing consent to the processing of your children&apos;s data deletes every child
            and all their data. Your account stays; to add a child again you&apos;ll be asked to
            consent again.
          </p>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="outline" disabled={withdrawing}>
                {withdrawing ? 'Withdrawing…' : "Withdraw consent for my children's data"}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Withdraw consent?</AlertDialogTitle>
                <AlertDialogDescription>
                  Every child and all their answers, plans and progress are deleted. It can&apos;t
                  be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={() => void onWithdraw()}>
                  Withdraw consent
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </section>
  );
}
