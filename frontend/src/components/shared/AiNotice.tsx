import { useId, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { children, type AiReport } from '@/api/children';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { AI_NOTICE, AI_REPORT_REASONS } from '@/lib/aiProcessing';
import { httpErrorMessage } from '@/lib/apiError';
import { cn } from '@/lib/utils';

// The label on every piece of AI content (docs/compliance.md C-23), with a way to report it
// (C-22): `POST /children/{id}/ai-reports` sends where it was shown and why, never the text,
// and `python -m children.ai_reports` lists them for the weekly review
// (docs/compliance-runbooks.md, "AI output reports"). The mobile app's copy is
// frontend-app/src/components/shared/AiNotice.tsx.

type Props = {
  childId: string;
  section: AiReport['section'];
  /** The growth area the content is about, if any. */
  areaId?: string | null;
  /** Which item in the section (an observation's id, a milestone's number). */
  item?: string | null;
  className?: string;
};

export default function AiNotice({ childId, section, areaId, item, className }: Props) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<AiReport['reason'] | null>(null);
  const [sending, setSending] = useState(false);
  const name = useId();

  const onSend = async () => {
    if (!reason) return;
    setSending(true);
    try {
      await children.reportAi(childId, {
        section,
        reason,
        area_id: areaId ?? null,
        item: item ?? null,
      });
      toast.success('Thank you. We review every report.');
      setOpen(false);
      setReason(null);
    } catch (e) {
      console.error('AI report failed:', e);
      toast.error(
        httpErrorMessage(e instanceof Error ? e : undefined, {
          fallback: "Couldn't send the report. Please try again.",
          statusMessages: { 429: "You've sent a lot of reports. Please try again later." },
        }),
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className={cn('flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground', className)}
      data-testid="ai-notice"
    >
      <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{AI_NOTICE}</span>
      <button
        type="button"
        aria-label="Report AI content"
        onClick={() => setOpen(true)}
        className="font-medium text-primary underline-offset-2 hover:underline"
      >
        Report
      </button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!sending) setOpen(next);
        }}
      >
        <DialogContent
          className="max-w-sm rounded-2xl bg-surface-elevated border-edge-strong"
          // Escape closes this dialog only: the hand-rolled sheets it opens from (GrowthAreaSheet)
          // close on any Escape on the document, which Radix's own listener runs before.
          onEscapeKeyDown={(e) => e.stopPropagation()}
        >
          <DialogHeader>
            <DialogTitle>Report this content</DialogTitle>
            <DialogDescription>
              Tell us what's wrong. We see where it was shown, never your child's answers.
            </DialogDescription>
          </DialogHeader>
          <fieldset className="space-y-2">
            <legend className="sr-only">Reason</legend>
            {AI_REPORT_REASONS.map(({ value, label }) => (
              <label key={value} className="flex items-center gap-3 text-sm text-foreground">
                <input
                  type="radio"
                  name={name}
                  value={value}
                  checked={reason === value}
                  onChange={() => setReason(value)}
                />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
          <DialogFooter className="gap-2">
            <Button variant="outline" disabled={sending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="action"
              disabled={!reason || sending}
              onClick={() => {
                void onSend();
              }}
            >
              {sending ? 'Sending…' : 'Send report'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
