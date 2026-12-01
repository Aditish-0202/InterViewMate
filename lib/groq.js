export function requestGroq({ fetchModel, apiKey, model, system, user, schema, signal }) {
  return fetchModel('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    signal,
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      response_format: { type: 'json_schema', json_schema: { name: 'interview_feedback', strict: true, schema } },
      max_completion_tokens: 2500,
    }),
  });
}
