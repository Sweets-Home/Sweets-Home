import { z } from 'zod';

export const uuid = z.uuid().transform((value) => value.toLowerCase());
export const hexDigest = z.string().regex(/^[a-f0-9]{64}$/);
