import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { Sparkles } from 'lucide-react-native';
import { children, type AiReport } from '@/api/children';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Pressable } from '@/components/ui/pressable';
import { AI_NOTICE, AI_REPORT_REASONS } from '@/lib/aiProcessing';
import { httpErrorMessage } from '@/lib/apiError';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { color } from '@/theme';

// The label on every piece of AI content (docs/compliance.md C-23), with a way to report it
// (C-22), as the web's (frontend/src/components/shared/AiNotice.tsx):
// `POST /children/{id}/ai-reports` sends where it was shown and why, never the text.

type Props = {
  childId: string;
  section: AiReport['section'];
  /** The growth area the content is about, if any. */
  areaId?: string | null;
  /** Which item in the section (an observation's id, a milestone's number). */
  item?: string | null;
  className?: string;
};

export default function AiNotice({
  childId,
  section,
  areaId,
  item,
  className,
}: Props) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<AiReport['reason'] | null>(null);
  const [sending, setSending] = useState(false);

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
          statusMessages: {
            429: "You've sent a lot of reports. Please try again later.",
          },
        }),
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <View
      testID="ai-notice"
      className={cn('flex-row flex-wrap items-center gap-1.5', className)}
    >
      <Sparkles size={12} color={color['muted-foreground']} />
      <Text className="text-xs text-muted-foreground">{AI_NOTICE}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Report AI content"
        onPress={() => setOpen(true)}
      >
        <Text className="text-xs font-medium text-primary">Report</Text>
      </Pressable>

      <Dialog
        open={open}
        onOpenChange={next => {
          if (!sending) setOpen(next);
        }}
      >
        <DialogContent
          hideClose
          accessibilityLabel="Report this content"
          className="max-w-sm rounded-2xl border border-edge-strong bg-surface-elevated p-6"
        >
          <View className="mb-4 gap-2">
            <Text
              accessibilityRole="header"
              className="text-lg font-bold text-foreground"
            >
              Report this content
            </Text>
            <Text className="text-sm text-muted-foreground">
              Tell us what's wrong. We see where it was shown, never your
              child's answers.
            </Text>
          </View>
          <View accessibilityRole="radiogroup" className="mb-5 gap-3">
            {AI_REPORT_REASONS.map(({ value, label }) => {
              const checked = reason === value;
              return (
                <Pressable
                  key={value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked }}
                  accessibilityLabel={label}
                  onPress={() => setReason(value)}
                  className="flex-row items-center gap-3"
                >
                  <View
                    className={cn(
                      'h-5 w-5 items-center justify-center rounded-full border border-edge-md',
                      checked && 'border-primary',
                    )}
                  >
                    {checked ? (
                      <View className="h-2.5 w-2.5 rounded-full bg-primary" />
                    ) : null}
                  </View>
                  <Text className="flex-1 text-sm text-foreground">
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <View className="gap-3">
            <Button
              variant="action"
              className="h-11 rounded-xl"
              disabled={!reason || sending}
              onPress={() => {
                void onSend();
              }}
            >
              {sending ? 'Sending…' : 'Send report'}
            </Button>
            <Button
              variant="outline"
              className="h-11 rounded-xl"
              disabled={sending}
              onPress={() => setOpen(false)}
            >
              Cancel
            </Button>
          </View>
        </DialogContent>
      </Dialog>
    </View>
  );
}
