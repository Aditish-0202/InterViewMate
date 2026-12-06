import { logCohereError } from './cohere-error.js';
import { geminiRejection, rejectionMessages } from './gemini-rejection.js';
import { requestGroq } from './groq.js';
import { evaluationPrompt } from './evaluation-prompt.js';
import { questions } from './questions.js';
import { answerLimit, rubric } from './rubric.js';

const defaultModel = 'gemini-flash-lite-latest';
const fallbackModels = ['gemini-3.5-flash', 'gemini-3.1-flash-lite'];
const retryAfter = new Map();

function modelOrder(primary) {
  const models = [...new Set([primary, defaultModel, ...fallbackModels])];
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
  if (!geminiKey && !groqKey && !cohereKey) {
    return error('AI feedback is unavailable until the site owner configures the Gemini API key, Groq API key, or Cohere API key.', 503);
  }

  const system = evaluationPrompt + '\n\nTrusted question and criteria:\n' + JSON.stringify(question);
  const user = JSON.stringify({ candidateAnswer: answer });
  const model = env.GEMINI_MODEL?.trim() || defaultModel;
  const startedAt = performance.now();
  if (cohereKey) {
    const preferredModel = env.COHERE_MODEL?.trim() || 'command-r7b-12-2024';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(preferredModel)) {
      return error('The configured Cohere model ID is invalid.', 503);
    }
    const backupModel = preferredModel === 'command-r7b-12-2024' ? 'command-a-03-2025' : 'command-r7b-12-2024';
    const deadline = AbortSignal.timeout(55_000);
    for (const [index, cohereModel] of [preferredModel, backupModel].entries()) {
      const hasBackup = index === 0;
      const signal = hasBackup ? AbortSignal.any([deadline, AbortSignal.timeout(22_000)]) : deadline;
      try {
        const response = await fetchModel('https://api.cohere.com/v2/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cohereKey}` },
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
            return error('The connection to Cohere was blocked. Please try again in a moment.', 502);
          }
          if (response.status === 498) return error('Cohere rejected the API key. Check COHERE_API_KEY in Render.', 502);
          if (hasBackup && [500, 502, 503, 504].includes(response.status)) continue;
          return providerError('Cohere', response.status);
        }
        const result = await response.json();
        if (result?.finish_reason !== 'COMPLETE' || !Array.isArray(result.message?.content)) {
          return error('Cohere returned incomplete feedback. Please try again.', 502);
        }
        const text = result.message.content.filter(part => part?.type === 'text').map(part => part.text).join('');
        return success(parseFeedback(text), 'cohere', cohereModel, startedAt);
      } catch (failure) {
        const timedOut = signal.aborted || failure?.name === 'TimeoutError';
        if (timedOut) console.warn('Cohere feedback timeout', { model: cohereModel });
        if (hasBackup && !deadline.aborted && (timedOut || failure instanceof TypeError)) continue;
        return failedAttempt('Cohere', failure, signal);
      }
    }
  }
  const deadline = AbortSignal.timeout(feedbackTimeoutMs);
  if (geminiKey && /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(model)) {
    const models = modelOrder(model);
    // Give the independent provider a turn as soon as the first Google attempt fails.
    const attempts = groqKey ? models.slice(0, 1) : models;
    for (const [index, currentModel] of attempts.entries()) {
      const anotherGoogleModel = index + 1 < attempts.length;
      const signal = groqKey || anotherGoogleModel
        ? AbortSignal.any([deadline, AbortSignal.timeout(groqKey ? 15_000 : 20_000)])
        : deadline;
      try {
        const response = await fetchModel(
          `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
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
            if (reason === 'model') {
              retryAfter.set(currentModel, Date.now() + 120_000);
              if (anotherGoogleModel) continue;
            }
            if (groqKey) break;
            return error(rejectionMessages[reason], 502);
          }
          await response.body?.cancel();
          if (response.status >= 500) {
            retryAfter.set(currentModel, Date.now() + 120_000);
            if (anotherGoogleModel) continue;
          }
          if (groqKey) break;
          return providerError('Gemini', response.status);
        }
        const envelope = await response.json();
        if (envelope?.promptFeedback?.blockReason ||
            ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'].includes(envelope?.candidates?.[0]?.finishReason)) {
          return error('The AI provider could not evaluate this answer. Please revise it and try again.', 422);
        }
        const feedback = parseFeedback(geminiText(envelope));
        retryAfter.delete(currentModel);
        return success(feedback, 'gemini', currentModel, startedAt);
      } catch (failure) {
        if (signal.aborted) {
          retryAfter.set(currentModel, Date.now() + 120_000);
          if (!deadline.aborted && anotherGoogleModel) continue;
        }
        if (groqKey && !deadline.aborted) break;
        return failedAttempt('Gemini', failure, signal);
      }
    }
  } else if (!groqKey) {
    return error('The configured Gemini model ID is invalid. Contact the site owner.', 503);
  }

  const groqModel = env.GROQ_MODEL?.trim() || 'openai/gpt-oss-20b';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(groqModel)) {
    return error('The configured Groq model ID is invalid. Contact the site owner.', 503);
  }
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(35_000)]);
  try {
    const response = await requestGroq({ fetchModel, apiKey: groqKey, model: groqModel, system, user, schema: responseSchema, signal });
    if (!response.ok) {
      await response.body?.cancel();
      return providerError('Groq', response.status);
    }
    const choice = (await response.json())?.choices?.[0];
    if (choice?.finish_reason !== 'stop' || choice.message?.refusal) {
      return error('Groq returned incomplete or invalid feedback. Please revise your answer and try again.', 502);
    }
    return success(parseFeedback(choice.message.content), 'groq', groqModel, startedAt);
  } catch (failure) {
    return failedAttempt('Groq', failure, signal);
  }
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

function providerError(provider, status) {
  if (status === 429) return error(`${provider}’s rate limit was reached. Wait a moment and try again.`, 429);
  if ([400, 401, 403, 404].includes(status)) {
    return error(`${provider} rejected the request. The site owner can check the API key and model configuration.`, 502);
  }
  return error(`${provider} is temporarily unavailable. Try again in a moment.`, 502);
}

function failedAttempt(provider, failure, signal) {
  if (signal.aborted || failure?.name === 'TimeoutError') return error(`${provider} took too long to respond. Please try again.`, 504);
  if (failure instanceof TypeError) return error(`Could not reach ${provider}. Please try again.`, 502);
  return error(`${provider} returned incomplete or invalid feedback. Please try again.`, 502);
}
