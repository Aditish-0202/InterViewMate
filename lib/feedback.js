import { logCohereError } from './cohere-error.js';
import { geminiRejection, rejectionMessages } from './gemini-rejection.js';
import { requestGroq } from './groq.js';
import { evaluationPrompt } from './evaluation-prompt.js';
import { questions } from './questions.js';
import { answerLimit, rubric } from './rubric.js';

// Groq is the default provider. Gemini and Cohere are optional fallbacks.
const defaultGeminiModel = 'gemini-flash-lite-latest';
const geminiFallbackModels = ['gemini-3.5-flash', 'gemini-3.1-flash-lite'];
const retryAfter = new Map();

function modelOrder(primary) {
  const models = [...new Set([primary, defaultGeminiModel, ...geminiFallbackModels])];
  const now = Date.now();
  const available = models.filter(model => (retryAfter.get(model) ?? 0) <= now);
  const cooling = models.filter(model => !available.includes(model));
  return [...available, ...cooling];
}
// Allow queued model requests to finish, including receipt of the response body.
const feedbackTimeoutMs = 75_000;
const criteria = Object.entries(rubric);
const feedbackLimits = { strength: 500, improvement: 500, rewrite: 1500, followUp: 500 };

function objectSchema(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

const responseSchema = objectSchema({
  scores: objectSchema(Object.fromEntries(criteria.map(([key, { max }]) => [
    key, objectSchema({ score: { type: 'integer', minimum: 0, maximum: max }, reason: { type: 'string' } }),
  ]))),
  ...Object.fromEntries(Object.keys(feedbackLimits).map(key => [key, { type: 'string' }])),
});

function isText(value, limit) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
}

function geminiText(envelope) {
  const candidate = envelope?.candidates?.[0];
  if (candidate?.finishReason !== 'STOP' || !Array.isArray(candidate.content?.parts)) {
    throw new Error('Missing or incomplete candidate');
  }
  return candidate.content.parts.filter(part => !part?.thought).map(part => part?.text ?? '').join('');
}

function parseFeedback(text) {
  const output = JSON.parse(text);
  const scores = {};
  let total = 0;
  for (const [key, { max }] of criteria) {
    const entry = output?.scores?.[key];
    if (!Number.isInteger(entry?.score) || entry.score < 0 || entry.score > max || !isText(entry.reason, 400)) {
      throw new Error('Invalid criterion score');
    }
    scores[key] = { score: entry.score, reason: entry.reason.trim() };
    total += entry.score;
  }
  const feedback = { scores, total };
  for (const [key, limit] of Object.entries(feedbackLimits)) {
    if (!isText(output[key], limit)) throw new Error('Invalid feedback field');
    feedback[key] = output[key].trim();
  }
  return feedback;
}

function error(message, status) {
  return Response.json({ error: message }, { status });
}

function failure(status, message) {
  return { ok: false, status, message };
}

function providerFailure(provider, status) {
  if (status === 429) return failure(429, `${provider}’s rate limit was reached. Wait a moment and try again.`);
  if ([400, 401, 403, 404].includes(status)) {
    return failure(502, `${provider} rejected the request. The site owner can check the API key and model configuration.`);
  }
  return failure(502, `${provider} is temporarily unavailable. Try again in a moment.`);
}

function attemptFailure(provider, cause, signal) {
  if (signal.aborted || cause?.name === 'TimeoutError') {
    return failure(504, `${provider} took too long to respond. Please try again.`);
  }
  if (cause instanceof TypeError) return failure(502, `Could not reach ${provider}. Please try again.`);
  return failure(502, `${provider} returned incomplete or invalid feedback. Please try again.`);
}

async function tryGroq({ fetchModel, apiKey, model, system, user, deadline }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(model)) {
    return failure(503, 'The configured Groq model ID is invalid. Contact the site owner.');
  }
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(35_000)]);
  try {
    const response = await requestGroq({
      fetchModel, apiKey, model, system, user, schema: responseSchema, signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return providerFailure('Groq', response.status);
    }
    const choice = (await response.json())?.choices?.[0];
    if (choice?.finish_reason !== 'stop' || choice.message?.refusal) {
      return failure(502, 'Groq returned incomplete or invalid feedback. Please revise your answer and try again.');
    }
    return { ok: true, feedback: parseFeedback(choice.message.content), provider: 'groq', model };
  } catch (cause) {
    return attemptFailure('Groq', cause, signal);
  }
}

async function tryGemini({ fetchModel, apiKey, model, system, user, deadline }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(model)) {
    return failure(503, 'The configured Gemini model ID is invalid. Contact the site owner.');
  }
  let lastFailure = null;
  const models = modelOrder(model);
  for (const currentModel of models) {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(20_000)]);
    try {
      const response = await fetchModel(
        `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: {
              responseMimeType: 'application/json', responseJsonSchema: responseSchema, maxOutputTokens: 2500,
              ...(currentModel === 'gemini-3.5-flash' && { thinkingConfig: { thinkingLevel: 'minimal' } }),
            },
          }),
        },
      );
      if (!response.ok) {
        if ([400, 401, 403, 404].includes(response.status)) {
          const reason = await geminiRejection(response);
          console.warn('Gemini feedback rejection', { model: currentModel, status: response.status, reason });
          if (reason === 'model' && models.length > 1) {
            retryAfter.set(currentModel, Date.now() + 120_000);
            lastFailure = failure(502, rejectionMessages[reason]);
            continue;
          }
          return failure(502, rejectionMessages[reason]);
        }
        await response.body?.cancel();
        lastFailure = providerFailure('Gemini', response.status);
        if (response.status >= 500) {
          retryAfter.set(currentModel, Date.now() + 120_000);
          continue;
        }
        return lastFailure;
      }
      const envelope = await response.json();
      if (envelope?.promptFeedback?.blockReason ||
          ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'].includes(envelope?.candidates?.[0]?.finishReason)) {
        return { ...failure(422, 'The AI provider could not evaluate this answer. Please revise it and try again.'), hard: true };
      }
      const feedback = parseFeedback(geminiText(envelope));
      retryAfter.delete(currentModel);
      return { ok: true, feedback, provider: 'gemini', model: currentModel };
    } catch (cause) {
      if (signal.aborted) retryAfter.set(currentModel, Date.now() + 120_000);
      lastFailure = attemptFailure('Gemini', cause, signal);
      if (deadline.aborted) break;
    }
  }
  return lastFailure ?? failure(502, 'Gemini is temporarily unavailable. Try again in a moment.');
}

async function tryCohere({ fetchModel, apiKey, preferredModel, system, user, deadline }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(preferredModel)) {
    return failure(503, 'The configured Cohere model ID is invalid.');
  }
  const backupModel = preferredModel === 'command-r7b-12-2024' ? 'command-a-03-2025' : 'command-r7b-12-2024';
  let lastFailure = null;
  for (const [index, cohereModel] of [preferredModel, backupModel].entries()) {
    const hasBackup = index === 0;
    const signal = hasBackup ? AbortSignal.any([deadline, AbortSignal.timeout(22_000)]) : deadline;
    try {
      const response = await fetchModel('https://api.cohere.com/v2/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        signal,
        body: JSON.stringify({
          model: cohereModel,
          messages: [
            { role: 'system', content: system + '\nRequired JSON schema: ' + JSON.stringify(responseSchema) },
            { role: 'user', content: user },
          ],
          response_format: { type: 'json_object' },
          max_tokens: 1200,
        }),
      });
      if (!response.ok) {
        const { html } = await logCohereError(response);
        if (html && response.status === 403) {
          return failure(502, 'The connection to Cohere was blocked. Please try again in a moment.');
        }
        if (response.status === 498) return failure(502, 'Cohere rejected the API key. Check COHERE_API_KEY in Render.');
        if (hasBackup && [500, 502, 503, 504].includes(response.status)) {
          lastFailure = providerFailure('Cohere', response.status);
          continue;
        }
        return providerFailure('Cohere', response.status);
      }
      const result = await response.json();
      if (result?.finish_reason !== 'COMPLETE' || !Array.isArray(result.message?.content)) {
        return failure(502, 'Cohere returned incomplete feedback. Please try again.');
      }
      const text = result.message.content.filter(part => part?.type === 'text').map(part => part.text).join('');
      return { ok: true, feedback: parseFeedback(text), provider: 'cohere', model: cohereModel };
    } catch (cause) {
      const timedOut = signal.aborted || cause?.name === 'TimeoutError';
      if (timedOut) console.warn('Cohere feedback timeout', { model: cohereModel });
      lastFailure = attemptFailure('Cohere', cause, signal);
      if (hasBackup && !deadline.aborted && (timedOut || cause instanceof TypeError)) continue;
      return lastFailure;
    }
  }
  return lastFailure ?? failure(502, 'Cohere is temporarily unavailable. Try again in a moment.');
}

export async function evaluateAnswer(request, { env, fetchModel = fetch }) {
  let input;
  try {
    const body = await request.text();
    if (body.length > answerLimit * 6 + 256) return error('The submission is too long.', 413);
    input = JSON.parse(body);
  } catch {
    return error('The submission could not be read. Please try again.', 400);
  }

  const question = questions.find(entry => entry.id === input?.questionId);
  if (!question) return error('Choose a valid interview question and try again.', 400);

  const answer = typeof input.answer === 'string' ? input.answer.trim() : '';
  if (!answer) return error('Write an answer before getting feedback.', 400);
  if (input.answer.length > answerLimit) return error('Keep your answer within 3,000 characters.', 400);

  const geminiKey = configuredKey(env.GEMINI_API_KEY, 'your_gemini_api_key_here');
  const groqKey = configuredKey(env.GROQ_API_KEY, 'your_groq_api_key_here');
  const cohereKey = configuredKey(env.COHERE_API_KEY, 'your_cohere_api_key_here');
  if (!groqKey && !geminiKey && !cohereKey) {
    return error('AI feedback is unavailable until the site owner configures the Groq API key (or a Gemini/Cohere fallback).', 503);
  }

  const system = evaluationPrompt + '\n\nTrusted question and criteria:\n' + JSON.stringify(question);
  const user = JSON.stringify({ candidateAnswer: answer });
  const startedAt = performance.now();
  const deadline = AbortSignal.timeout(feedbackTimeoutMs);

  const providers = [];
  if (groqKey) {
    providers.push(() => tryGroq({
      fetchModel, apiKey: groqKey, model: env.GROQ_MODEL?.trim() || 'openai/gpt-oss-20b',
      system, user, deadline,
    }));
  }
  if (geminiKey) {
    providers.push(() => tryGemini({
      fetchModel, apiKey: geminiKey, model: env.GEMINI_MODEL?.trim() || defaultGeminiModel,
      system, user, deadline,
    }));
  }
  // Cohere is only a last resort when no preferred provider is configured.
  // Otherwise a blocked Cohere endpoint can turn a temporary Groq/Gemini
  // failure into a confusing "Cohere was blocked" error for the user.
  if (cohereKey && !groqKey && !geminiKey) {
    providers.push(() => tryCohere({
      fetchModel, apiKey: cohereKey, preferredModel: env.COHERE_MODEL?.trim() || 'command-r7b-12-2024',
      system, user, deadline,
    }));
  }

  let lastFailure = null;
  let rateLimited = false;
  for (const runProvider of providers) {
    const result = await runProvider();
    if (result.ok) return success(result.feedback, result.provider, result.model, startedAt);
    if (result.hard) return error(result.message, result.status);
    if (result.status === 429) rateLimited = true;
    lastFailure = result;
    if (deadline.aborted) break;
  }

  if (rateLimited) {
    return error('The AI provider’s rate limit was reached. Wait a moment and try again.', 429);
  }
  return error(
    lastFailure?.message ?? 'AI feedback is temporarily unavailable. Please try again in a moment.',
    lastFailure?.status ?? 502,
  );
}

function configuredKey(value, placeholder) {
  const key = value?.trim();
  return key === placeholder ? undefined : key;
}

function success(feedback, provider, model, startedAt) {
  const duration = Math.round(performance.now() - startedAt);
  return Response.json(feedback, {
    headers: { 'Server-Timing': `${provider};dur=${duration};desc="${model}"` },
  });
}
