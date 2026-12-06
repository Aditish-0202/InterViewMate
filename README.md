# InterviewMate AI

A Next.js mock interview prototype for SCSE4041 Prompt Engineering. Choose a role and, for PGT Teacher, a subject. Answer a curated question to get rubric-based coaching and an AI follow-up.

Set `COHERE_API_KEY` on the server to select Cohere for feedback. This takes precedence over Gemini and Groq. The optional `COHERE_MODEL` defaults to `command-r7b-12-2024`. On a timeout, network failure, or temporary server error, InterviewMate can try one other Cohere model within a 55-second total budget. On Render, save the variable and deploy.

## Run locally

1. Install Node.js 22 or later and run `npm ci`.
2. Copy `.env.example` to `.env.local`. Set `GEMINI_API_KEY` to a key from [Google AI Studio](https://aistudio.google.com/apikey). The optional `GEMINI_MODEL` defaults to `gemini-flash-lite-latest`.
3. To enable the independent backup, create a key in the [Groq console](https://console.groq.com/keys) and set `GROQ_API_KEY`. The default `GROQ_MODEL` is `openai/gpt-oss-20b`. Any override must support [strict JSON schema](https://console.groq.com/docs/structured-outputs). Groq publishes its [free-plan limits](https://console.groq.com/docs/rate-limits).
4. Run `npm run dev` and open [localhost:3000](http://localhost:3000).

Both keys stay on the server. Visitors can practise without an account. With both keys configured, a failed Gemini request or a 15-second timeout sends the same practice answer and question to Groq. Explicit content blocks stop evaluation. Every successful result passes the same validation. Use practice answers without personal or confidential information. Google's [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing) lists the model's free tier and data-use terms.

## Deploy and get the Q11 link

On the existing Render service, open **Environment**, add `GROQ_API_KEY` alongside `GEMINI_API_KEY`, then choose **Save and deploy**. The [public prototype](https://interviewmate-ai-7vmf.onrender.com/) is the Q11 link.

For a new Vercel deployment:

1. Push this source to a Git repository you control. Exclude `.env.local`.
2. In a Vercel account with access to that repository, import it as a new **Next.js** project. Use the repository root as the app directory.
3. Under **Settings → Environment Variables**, set `GEMINI_API_KEY` for **Production**. Set `GROQ_API_KEY` to enable the independent backup. Deploy after saving the variables.
4. Open the generated production URL in a private window. Use **PGT Teacher → Physics**, submit an answer to the resistor question, and confirm that feedback appears. If deployment protection prompts for a login, make the production URL publicly accessible. Submit that production URL as the Q11 link.

## Viva and testing

- [Evaluation prompt](lib/evaluation-prompt.js) defines full and partial credit, separates trusted instructions from the answer, and requires placeholders for missing facts.
- [Question bank](lib/questions.js) contains the eight questions and their specific skill criteria.
- [Server evaluation](lib/feedback.js) calls the [Gemini GenerateContent API](https://ai.google.dev/api/generate-content), validates schema fields and score bounds, and computes the total in code.
- Run `npm test` for labelled provider fixtures and `npm run build` for the production build. Fixtures exercise validation and error handling. To check live model behaviour, submit an answer with a configured API key.
