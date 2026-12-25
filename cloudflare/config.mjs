const required = ['ADMIN_PASSWORD', 'SESSION_SECRET', 'DATABASE_URL'];
const optional = [
  'ADMIN_USERNAME','DATA_KEY','DATABASE_CA_CERT','GITHUB_TOKEN','NVIDIA_API_KEY','KOB_AI_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY','GEMINI_API_KEY','OPENROUTER_API_KEY','GROQ_API_KEY','XAI_API_KEY','DEEPSEEK_API_KEY','MISTRAL_API_KEY',
  'TOGETHER_API_KEY','FIREWORKS_API_KEY','CEREBRAS_API_KEY','SAMBANOVA_API_KEY','HUGGINGFACE_API_KEY','SILICONFLOW_API_KEY','MOONSHOT_API_KEY','ZAI_API_KEY','DASHSCOPE_API_KEY','PERPLEXITY_API_KEY','COHERE_API_KEY','DEEPINFRA_API_KEY','NOVITA_API_KEY','HYPERBOLIC_API_KEY','NEBIUS_API_KEY','AI_GATEWAY_API_KEY','OLLAMA_API_KEY','REPLICATE_API_KEY','FAL_API_KEY','FACEFUSION_API_KEY','RUNPOD_IMAGE_API_KEY','RUNPOD_IMAGE_BASE_URL','RUNPOD_IMAGE_MODEL','IMAGE_VAULT_URL','IMAGE_VAULT_TOKEN','EXTRA_ALLOWED_HOSTS'
];
export function containerEnvironment(bindings) {
  const missing = required.filter(name => !String(bindings[name] || '').trim());
  if (missing.length) throw new Error('Missing Cloudflare secrets: ' + missing.join(', '));
  if (String(bindings.ADMIN_PASSWORD).length > 256) throw new Error('ADMIN_PASSWORD must contain at most 256 characters');
  if (String(bindings.SESSION_SECRET).length < 32) throw new Error('SESSION_SECRET must contain at least 32 characters');
  const env = { CLOUDFLARE_CONTAINER:'1', NODE_ENV:'production', PORT:'3000', DATA_DIR:'/app/data', LOCAL_WORKSPACE_DIR:'/app/data/workspaces', STORAGE_DRIVER:'postgres', LOCAL_RUN_ENABLED:'0', ALLOW_PRIVATE_URLS:'0', JSON_BODY_LIMIT:'96mb', LOCAL_WORKSPACE_MAX_ZIP_MB:'64', PROJECT_VAULT_MAX_MB:'64' };
  for (const name of [...required,...optional]) if (typeof bindings[name] === 'string' && bindings[name].trim()) env[name] = bindings[name];
  return env;
}
export function forwardedHeaders(request) {
  const headers = new Headers(request.headers);
  const url = new URL(request.url);
  for (const name of ['host','forwarded','x-forwarded-host','x-forwarded-proto','x-forwarded-for','x-forwarded-port','x-real-ip']) headers.delete(name);
  headers.set('x-forwarded-host',url.host);
  headers.set('x-forwarded-proto','https');
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) headers.set('x-forwarded-for',ip);
  return headers;
}
