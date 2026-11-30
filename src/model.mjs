// Author: TODO - your name | Student ID: TODO - your student ID

/** Distinguish a model's invalid output from a provider or network failure. */
export class ModelOutputError extends Error {}

/** Track attempted LLM calls and provider-reported tokens, including failed calls. */
export function emptyUsage() {
  return { apiCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, unreportedCalls: 0 };
}

/** Add usage without estimating tokens when the provider did not report them. */
export function addUsage(target, source) {
  for (const key of Object.keys(emptyUsage())) target[key] += source[key] || 0;
  return target;
}

/** Make one real Ollama call and retain usage even when content validation fails. */
export async function generateJson(config, { system, input, format, schema }, usage) {
  usage.apiCalls += 1;
  usage.unreportedCalls += 1;
  let response;
  try {
    response = await fetch(`${config.ollamaBaseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(config.timeoutMs),
      body: JSON.stringify({
        model: config.model,
        stream: false,
        think: config.think,
        format,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: JSON.stringify(input) },
        ],
        options: { temperature: 0.1, num_predict: config.maxOutputTokens, num_ctx: config.contextTokens },
      }),
    });
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error('Model request timed out. Increase LLM_TIMEOUT_MS or use a smaller model.');
    throw new Error('Cannot reach Ollama. Start Ollama and check OLLAMA_BASE_URL in .env.');
  }
  if (!response.ok) {
    throw new Error(`Ollama returned HTTP ${response.status}. Check that OLLAMA_MODEL is installed (ollama list).`);
  }
  const body = await response.json();
  const { prompt_eval_count: inputTokens, eval_count: outputTokens } = body;
  const reported = Number.isInteger(inputTokens) && inputTokens >= 0 &&
    Number.isInteger(outputTokens) && outputTokens >= 0;
  if (reported) {
    usage.inputTokens += inputTokens;
    usage.outputTokens += outputTokens;
    usage.totalTokens += inputTokens + outputTokens;
    usage.unreportedCalls -= 1;
  }
  if (body.done_reason === 'length') {
    if (reported && inputTokens + outputTokens >= config.contextTokens) {
      throw new ModelOutputError('Model output was truncated at the context limit. Increase LLM_CONTEXT_TOKENS or request a smaller output.');
    }
    throw new ModelOutputError('Model output was truncated. Increase LLM_MAX_OUTPUT_TOKENS.');
  }
  if (typeof body.message?.content !== 'string') throw new ModelOutputError('Ollama did not return message content.');
  let parsed;
  try {
    parsed = JSON.parse(body.message.content);
  } catch {
    throw new ModelOutputError('The model returned invalid JSON. Try a model that supports structured output.');
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.slice(0, 3).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new ModelOutputError(`The model response did not match the required structure: ${issues}`);
  }
  return result.data;
}
