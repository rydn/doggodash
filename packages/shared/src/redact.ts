const MASK = "***";

// scheme://user:pass@  ->  scheme://***:***@   (also scheme://token@ -> scheme://***@). The user is
// masked too: a camera username is a credential, however short (admin).
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@:]*)(:[^\s/?#@]*)?@/gi;
// ?password=...  &pwd=...  etc.
const SECRET_QUERY = /([?&;](?:password|passwd|pwd|pass|secret|token|auth|key)=)[^&;\s#"']*/gi;

/**
 * Mask credentials in text before it is logged, shown or written to disk: URL userinfo,
 * password-like query parameters and every literal secret given (also in URL-encoded form).
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    variants.add(secret);
    variants.add(encodeURIComponent(secret));
  }
  // Literal secrets first (longest first, so a secret containing another is masked whole), then
  // the patterns: a raw unencoded password like p@ss would otherwise split the URL pattern.
  for (const secret of [...variants].sort((a, b) => b.length - a.length)) {
    out = out.replaceAll(secret, MASK);
  }
  out = out.replace(URL_USERINFO, (_m, scheme: string, _user: string, pass?: string) =>
    pass === undefined ? `${scheme}${MASK}@` : `${scheme}${MASK}:${MASK}@`,
  );
  out = out.replace(SECRET_QUERY, `$1${MASK}`);
  return out;
}
