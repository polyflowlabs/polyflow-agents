/** The shape of `reference.mjs`, for the scripts that read it. */
export const GUIDE: { example: Record<string, string>; layout: Record<string, string>; [key: string]: unknown }
export const REFERENCE: Record<string, { summary: string; example: string; props?: Record<string, string>; inherited?: string[]; omit?: string[]; notes?: string }>
export const UNDOCUMENTED: Record<string, string>
