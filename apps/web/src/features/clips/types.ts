/**
 * Clips — shared contract types and validation constants.
 *
 * Stored server-side under `<workspaceRoot>/.chainglass/data/clips.json`.
 * Transported over HTTP (`/api/clips`, `/api/clips/:id`) and SSE (`clips` channel).
 */

import { z } from 'zod';

export const CLIP_TEXT_MIN_LENGTH = 1;
export const CLIP_TEXT_MAX_LENGTH = 1_000_000;
export const CLIP_SOURCE_MAX_LENGTH = 120;

export const CLIPS_SSE_CHANNEL = 'clips';

export interface Clip {
  id: string;
  text: string;
  createdAt: string;
  source?: string;
}

export const ClipSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(CLIP_TEXT_MIN_LENGTH).max(CLIP_TEXT_MAX_LENGTH),
  createdAt: z.string().datetime(),
  source: z.string().min(1).max(CLIP_SOURCE_MAX_LENGTH).optional(),
});

export const CreateClipInputSchema = z.object({
  text: z
    .string({ error: 'text must be a non-empty string' })
    .min(CLIP_TEXT_MIN_LENGTH, 'text must not be empty')
    .max(
      CLIP_TEXT_MAX_LENGTH,
      `text exceeds maximum length of ${CLIP_TEXT_MAX_LENGTH.toLocaleString('en-US')} characters`
    ),
  source: z
    .string({ error: 'source must be a string' })
    .min(1, 'source must not be empty')
    .max(
      CLIP_SOURCE_MAX_LENGTH,
      `source exceeds maximum length of ${CLIP_SOURCE_MAX_LENGTH} characters`
    )
    .optional(),
});

export type CreateClipInput = z.infer<typeof CreateClipInputSchema>;
