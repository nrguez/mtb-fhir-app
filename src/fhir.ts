const FHIR_CACHE_TTL = 60_000;

const fhirCache = new Map<string, { expiresAt: number; value: unknown }>();

export function getFhirCacheValue<T>(key: string): T | undefined {
  const cached = fhirCache.get(key);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    fhirCache.delete(key);
    return undefined;
  }
  return cached.value as T;
}

export function setFhirCacheValue<T>(key: string, value: T): void {
  fhirCache.set(key, {
    expiresAt: Date.now() + FHIR_CACHE_TTL,
    value,
  });
}

export function invalidateFhirCache(key: string): void {
  fhirCache.delete(key);
}

export function getProxyPageUrl(
  linkUrl: string,
  currentUrl: string,
  resourceType: string,
): string {
  const link = new URL(linkUrl, new URL(currentUrl, window.location.origin));
  if (
    link.origin === window.location.origin &&
    link.pathname.startsWith("/fhir/")
  ) {
    return `${link.pathname}${link.search}`;
  }

  const resourcePath = `/${resourceType}`;
  const resourceIndex = link.pathname.lastIndexOf(resourcePath);
  if (resourceIndex < 0) {
    throw new Error(`The FHIR server returned an invalid ${resourceType} page link.`);
  }
  return `/fhir${link.pathname.slice(resourceIndex)}${link.search}`;
}

/** Words that mark a Condition as a cancer diagnosis (matched on its label). */
export const CANCER_TERMS = /\b(lymphoma|leukemia|carcinoma|malignant|neoplasm|cancer)\b/i;
