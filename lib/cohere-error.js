export async function logCohereError(response) {
  const json = response.headers.get('content-type')?.includes('json');
  const html = response.headers.get('content-type')?.includes('text/html');
  const payload = json ? await response.json().catch(() => null) : null;
  if (!json) await response.body?.cancel().catch(() => {});
  const message = typeof payload?.message === 'string' ? payload.message : '';
  const requestId = response.headers.get('x-request-id') ?? response.headers.get('x-cohere-request-id');
  const edgeId = response.headers.get('cf-ray');
  console.warn('Cohere feedback error ' + JSON.stringify({
    status: response.status,
    format: json ? 'json' : html ? 'html' : 'other',
    category: category(response.status, message, html),
    challenged: response.headers.get('cf-mitigated') === 'challenge',
    requestId: /^[a-fA-F0-9-]{16,64}$/.test(requestId ?? '') ? requestId : undefined,
    edgeId: /^[a-fA-F0-9]{16}-[A-Z]{3}$/.test(edgeId ?? '') ? edgeId : undefined,
  }));
}

function category(status, message, html) {
  if (html) return 'html-response';
  if (status === 429 || /rate limit|too many requests/i.test(message)) return 'rate-limit';
  if (status === 401 || status === 498 || /invalid (?:api key|token)/i.test(message)) return 'credential';
  if (/quota|monthly|trial limit/i.test(message)) return 'quota';
  if (/country|region|user location/i.test(message)) return 'region';
  if (/model.{0,80}(?:not found|does not exist|unavailable|unsupported)/i.test(message)) return 'model';
  if (/json|schema|response.format/i.test(message)) return 'output-format';
  if (/context length|too many tokens|max.tokens/i.test(message)) return 'token-limit';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status === 400 || status === 422) return 'invalid-request';
  if (status >= 500) return 'upstream-error';
  return 'unknown';
}
