// Only these locally defined categories may leave this function. Provider messages
// can quote submitted content or credential details.
export async function geminiRejection(response) {
  const payload = await response.json().catch(() => null);
  const problem = payload?.error;
  const message = typeof problem?.message === 'string' ? problem.message : '';
  const reasons = Array.isArray(problem?.details) ? problem.details.map(d => d?.reason) : [];

  if (/reported as leaked|key.*(?:leaked|compromised)/i.test(message)) return 'blocked-key';
  if (response.status === 401 || reasons.includes('API_KEY_INVALID') ||
      /api key (?:not valid|is invalid|expired|has expired|was deleted)/i.test(message)) return 'invalid-key';
  if (reasons.includes('SERVICE_DISABLED') || /api has not been used|api.*is disabled/i.test(message)) return 'api-disabled';
  if (/billing|free tier.*(?:unavailable|not available)/i.test(message)) return 'account-access';
  if (/user location|location is not supported/i.test(message)) return 'region';
  if (response.status === 403) return 'permission';
  if (response.status === 404 || /(?:model.*(?:not found|not supported|unsupported|no longer available)|(?:not supported|unsupported).*model)/i.test(message)) return 'model';
  return 'request';
}

export const rejectionMessages = {
  'blocked-key': 'Google blocked the Gemini API key as exposed. The site owner needs to replace it in Render.',
  'invalid-key': 'Google rejected the Gemini API key. The site owner needs to update GEMINI_API_KEY in Render.',
  'api-disabled': 'The Gemini API is disabled for this project. The site owner needs to enable it in Google Cloud.',
  'account-access': 'Google denied this project access to the model under its current plan. The site owner can check the project in Google AI Studio.',
  region: 'Google does not accept Gemini requests from this service location. The site owner can configure the backup provider.',
  permission: 'Google denied this service access to Gemini. The site owner can check the key restrictions and project permissions.',
  model: 'The configured Gemini models are unavailable for this project. The site owner can update GEMINI_MODEL.',
  request: 'Google could not process the feedback request. The site owner can check the model request format.',
};
