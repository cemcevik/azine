// How an App's address is said where its URL goes: an App only the
// Project's other Apps reach has no URL to print or open.

/** An App's address where its URL goes: its URL, or for an App with none how the Project's other Apps reach it; `none` for an App with no address. */
export function addressWords(app: { url: string | null; internalUrl: string | null }, none: string): string {
  return app.url ?? internalWords(app) ?? none;
}

/** `only your other apps · http://api` for an App with no public address that the other Apps reach; null for any other. */
export function internalWords(app: { url: string | null; internalUrl: string | null }): string | null {
  return app.url === null && app.internalUrl !== null ? `only your other apps · ${app.internalUrl}` : null;
}
