import { z } from 'zod';

const EnvSchema = z.object({
  VITE_GOOGLE_CLIENT_ID: z.string().default(''),
  VITE_API_URL: z.string().url().or(z.literal('')).optional(),
});

// Checked once at startup (main.tsx imports this file): a bad value fails at once. The app
// reads import.meta.env itself.
EnvSchema.parse(import.meta.env);
