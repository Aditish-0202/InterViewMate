# InterviewMate AI

A Next.js mock interview prototype for SCSE4041 Prompt Engineering. Choose a role and, for PGT Teacher, a subject. Answer a curated question to get rubric-based coaching and an AI follow-up.

**Groq is the default feedback provider.** Set `GROQ_API_KEY` on the server (the optional `GROQ_MODEL` defaults to `openai/gpt-oss-20b`). If Groq fails, InterviewMate falls back to Gemini when `GEMINI_API_KEY` is also configured. Cohere is only used when neither Groq nor Gemini is configured. On Render, save the variables and deploy.

## Run locally

1. Install Node.js 22 or later and run `npm ci`.
2. Copy `.env.example` to `.env.local`. Create a key in the [Groq console](https://console.groq.com/keys) and set `GROQ_API_KEY`. The optional `GROQ_MODEL` defaults to `openai/gpt-oss-20b`. Any override must support [strict JSON schema](https://console.groq.com/docs/structured-outputs). Groq publishes its [free-plan limits](https://console.groq.com/docs/rate-limits).
3. Optional fallbacks: set `GEMINI_API_KEY` (from [Google AI Studio](https://aistudio.google.com/apikey)) and/or `COHERE_API_KEY`. These are tried only if Groq fails.
4. Run `npm run dev` and open [localhost:3000](http://localhost:3000).

API keys stay on the server. Visitors can practise without an account. Groq handles every request first; a failed Groq request falls through to Gemini and then Cohere when configured. Explicit content blocks stop evaluation. Every successful result passes the same validation. Use practice answers without personal or confidential information.

## Deploy and get the Q11 link

On the existing Render service, open **Environment**, set `GROQ_API_KEY` (required) and optionally `GEMINI_API_KEY`. Remove `COHERE_API_KEY` if Cohere is not being used, then choose **Save and deploy**. The [public prototype](https://interviewmate-ai-7vmf.onrender.com/) is the Q11 link.

For a new Vercel deployment:

1. Push this source to a Git repository you control. Exclude `.env.local`.
2. In a Vercel account with access to that repository, import it as a new **Next.js** project. Use the repository root as the app directory.
3. Under **Settings → Environment Variables**, set `GROQ_API_KEY` for **Production**. Optionally set `GEMINI_API_KEY` as a fallback. Deploy after saving the variables.
4. Open the generated production URL in a private window. Use **PGT Teacher → Physics**, submit an answer to the resistor question, and confirm that feedback appears. If deployment protection prompts for a login, make the production URL publicly accessible. Submit that production URL as the Q11 link.

## Viva and testing

- [Evaluation prompt](lib/evaluation-prompt.js) defines full and partial credit, separates trusted instructions from the answer, and requires placeholders for missing facts.
- [Question bank](lib/questions.js) contains the eight questions and their specific skill criteria.
- [Server evaluation](lib/feedback.js) calls the [Groq chat completions API](https://console.groq.com/docs/api-reference) first, with Gemini and Cohere as optional fallbacks, validates schema fields and score bounds, and computes the total in code.
- Run `npm test` for labelled provider fixtures and `npm run build` for the production build. Fixtures exercise validation and error handling. To check live model behaviour, submit an answer with a configured API key.
