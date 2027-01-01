import type { AiReport } from '@/api/children';

// What the AI permission step tells the parent (docs/compliance.md C-05): who makes the AI
// content and what reaches them. A verbatim copy of the web app's
// (frontend/src/lib/aiProcessing.ts); change both together, and the policy version
// (backend/users/app/consents.py, "ai_processing") when the substance changes.

/** The AI companies that make Superpower's AI content: the services fall back from one to
 *  the next (backend/common/generation/llm.py). OpenAI also turns voice into text. */
export const AI_PROVIDERS = ['OpenAI', 'Anthropic'] as const;

/** What the services send them. */
export const AI_SENT = [
  'The name you gave your child, their age and pronouns',
  'The answers, scores and notes you enter in each circle',
  'Your voice recordings, only when you use voice input (to OpenAI, to turn them into text)',
] as const;

/** What they never get. */
export const AI_NOT_SENT = [
  'Your email address',
  'Your name or address',
  'Photos',
] as const;

/** The label on every piece of AI content (C-23). */
export const AI_NOTICE = 'Made by AI. It can be wrong.';

/** Why a parent reports AI content (C-22), as the report dialog offers them. */
export const AI_REPORT_REASONS: { value: AiReport['reason']; label: string }[] =
  [
    { value: 'inaccurate', label: "It's wrong or doesn't fit my child" },
    { value: 'harmful', label: 'It could harm my child' },
    { value: 'offensive', label: "It's offensive or inappropriate" },
    { value: 'other', label: 'Something else' },
  ];
