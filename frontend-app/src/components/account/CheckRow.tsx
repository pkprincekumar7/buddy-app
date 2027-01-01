import React from 'react';
import { Text, View } from 'react-native';
import { Check } from 'lucide-react-native';
import { Pressable } from '@/components/ui/pressable';
import { cn } from '@/lib/utils';
import { color } from '@/theme';

/** The web's `<label><input type="checkbox"> text</label>`: the whole row toggles, and a
 *  screen reader hears a checkbox named by the text (Maestro taps it by that text too). */
export default function CheckRow({
  checked,
  onChange,
  label,
  note,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  /** Muted text after the label (a consent's version). */
  note?: string;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled: !!disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={() => onChange(!checked)}
      className="flex-row items-start gap-3"
    >
      <View
        className={cn(
          'mt-0.5 h-5 w-5 items-center justify-center rounded border border-edge-md',
          checked && 'border-primary bg-primary',
        )}
      >
        {checked ? (
          <Check size={14} color={color['primary-foreground']} />
        ) : null}
      </View>
      <Text className="flex-1 text-sm text-foreground">
        {label}
        {note ? <Text className="text-muted-foreground"> {note}</Text> : null}
      </Text>
    </Pressable>
  );
}
