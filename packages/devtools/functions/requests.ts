/** Build an Error from a failed API response, preferring the reason the server gave. */
export async function responseError(res: Response, fallback: string): Promise<Error> {
  const body = await res.json().catch(() => null) as { error?: unknown } | null
  return new Error(typeof body?.error === 'string' ? body.error : `${fallback} (HTTP ${res.status})`)
}
