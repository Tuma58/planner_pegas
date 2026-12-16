// Это признаки для запрета, а не подтверждение личности клиента.
// Обычный Chrome и встроенный браузер могут отправлять одинаковые заголовки.
const clients = [
  ['openai', /\b(?:Codex|ChatGPT|ChatGPT-User|ChatGPTAgent|ChatGPTAtlas|OpenAI|OAI-SearchBot|GPTBot)\b/i],
  ['perplexity', /\b(?:Perplexity|PerplexityBot|Perplexity-User|Comet)\b/i],
  ['anthropic', /\b(?:Claude|ClaudeBot|Claude-User|Claude-Web|Anthropic)\b/i]
];

export const loginWarning = 'Вход через встроенный браузер ИИ-агента запрещён. Для работы агента используйте персональный API-токен. Не передавайте агенту логин и пароль.';

export function agentClient(headers) {
  // Учитываем также Signature-Agent облачного браузера ChatGPT.
  if (/^"?https:\/\/chatgpt\.com\/?"?$/i.test(headers['signature-agent'] || '')) return 'openai';
  for (const name of ['user-agent','sec-ch-ua','x-requested-with']) {
    const value = headers[name] || '';
    for (const [family, pattern] of clients) if (pattern.test(value)) return family;
  }
  return null;
}
