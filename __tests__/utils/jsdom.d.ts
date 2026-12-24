/**
 * As much of jsdom as the tests use. The package ships no types of its own,
 * and the one test that opens a page in it reads the page through `window`.
 */
declare module 'jsdom' {
  export class VirtualConsole {
    on(event: string, handler: (...args: unknown[]) => void): this
  }

  export class JSDOM {
    constructor(html?: string, options?: Record<string, unknown>)
    // The page's own globals: whatever the scripts under test put there.
    readonly window: any
  }
}
