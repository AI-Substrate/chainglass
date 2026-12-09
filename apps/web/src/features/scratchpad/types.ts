/**
 * Scratchpad — shared contract types, validation schemas, and constants.
 *
 * Storage: `~/.chainglass/scratch/<workspace-slug>/`
 *   - `index.json` (0600): `{ version: 1, next: number, items: ScratchItemMeta[] }`
 *   - `sp-0001.md` / `sp-0002.html` (0600): content only
 *
 * Transported over HTTP (`/api/scratch/resolve`, `/api/workspaces/:slug/scratch`,
 * `/api/workspaces/:slug/scratch/:id`) and SSE (`scratchpad` channel).
 */

import { z } from 'zod';

export const SCRATCHPAD_SSE_CHANNEL = 'scratchpad';

export const SCRATCH_TITLE_MIN_LENGTH = 1;
export const SCRATCH_TITLE_MAX_LENGTH = 200;
export const SCRATCH_DESCRIPTION_MAX_LENGTH = 2000;
export const SCRATCH_CONTENT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

/** Strict workspace slug pattern (no slashes, dots, or path traversal). */
export const SCRATCH_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

/** Strict item id pattern per contract: `sp-` + 4+ digits. */
export const SCRATCH_ID_REGEX = /^sp-\d{4,}$/;

export const ScratchFormatSchema = z.enum(['md', 'html']);
export type ScratchFormat = z.infer<typeof ScratchFormatSchema>;

export interface ScratchItemMeta {
  id: string;
  title: string;
  description?: string;
  format: ScratchFormat;
  createdAt: string;
  updatedAt: string;
  path: string;
}

export const ScratchItemMetaSchema = z.object({
  id: z.string().regex(SCRATCH_ID_REGEX),
  title: z.string().min(SCRATCH_TITLE_MIN_LENGTH).max(SCRATCH_TITLE_MAX_LENGTH),
  description: z.string().max(SCRATCH_DESCRIPTION_MAX_LENGTH).optional(),
  format: ScratchFormatSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  path: z.string().min(1),
});

export type ScratchEventType = 'scratch-changed' | 'scratch-added' | 'scratch-deleted';

export interface ScratchBroadcastEvent {
  type: ScratchEventType;
  slug: string;
  id: string;
  mtime?: number;
}

const textEncoder = new TextEncoder();

const ContentStringSchema = z
  .string({ error: 'content must be a string' })
  .refine(
    (val) => textEncoder.encode(val).byteLength <= SCRATCH_CONTENT_MAX_BYTES,
    `content exceeds maximum size of ${SCRATCH_CONTENT_MAX_BYTES} bytes (5 MB)`
  );

export const CreateScratchItemInputSchema = z.object({
  title: z
    .string({ error: 'title must be a non-empty string' })
    .min(SCRATCH_TITLE_MIN_LENGTH, 'title must not be empty')
    .max(
      SCRATCH_TITLE_MAX_LENGTH,
      `title exceeds maximum length of ${SCRATCH_TITLE_MAX_LENGTH} characters`
    ),
  description: z
    .string({ error: 'description must be a string' })
    .max(
      SCRATCH_DESCRIPTION_MAX_LENGTH,
      `description exceeds maximum length of ${SCRATCH_DESCRIPTION_MAX_LENGTH} characters`
    )
    .optional(),
  format: ScratchFormatSchema,
  content: ContentStringSchema,
});

export type CreateScratchItemInput = z.infer<typeof CreateScratchItemInputSchema>;

export const PutScratchContentInputSchema = z
  .object({
    content: ContentStringSchema,
    expectedMtime: z.number().finite().nonnegative().optional(),
    force: z.boolean().optional(),
  })
  .refine(
    (data) => data.force === true || data.expectedMtime !== undefined,
    'expectedMtime is required unless force is true'
  );

export type PutScratchContentInput = z.infer<typeof PutScratchContentInputSchema>;

export const PatchScratchMetaInputSchema = z
  .object({
    title: z
      .string({ error: 'title must be a string' })
      .min(SCRATCH_TITLE_MIN_LENGTH, 'title must not be empty')
      .max(
        SCRATCH_TITLE_MAX_LENGTH,
        `title exceeds maximum length of ${SCRATCH_TITLE_MAX_LENGTH} characters`
      )
      .optional(),
    description: z
      .string({ error: 'description must be a string' })
      .max(
        SCRATCH_DESCRIPTION_MAX_LENGTH,
        `description exceeds maximum length of ${SCRATCH_DESCRIPTION_MAX_LENGTH} characters`
      )
      .nullable()
      .optional(),
  })
  .refine(
    (data) => data.title !== undefined || data.description !== undefined,
    'At least one of title or description must be provided'
  );

export type PatchScratchMetaInput = z.infer<typeof PatchScratchMetaInputSchema>;

export function isValidScratchSlug(slug: string): boolean {
  return SCRATCH_SLUG_REGEX.test(slug);
}

export function isValidScratchId(id: string): boolean {
  return SCRATCH_ID_REGEX.test(id);
}
