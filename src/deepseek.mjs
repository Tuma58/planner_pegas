// Connection probe only. No business data or conversation history is sent.
export async function probeDeepSeek(key, request = fetch) {
  try {
    const response = await request('https://api.deepseek.com/models', {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    });
    if (response.status === 401 || response.status === 403) return { error: 'DeepSeek отклонил ключ или доступ к списку моделей.' };
    if (response.status === 429) return { error: 'DeepSeek ограничил частоту запросов. Повторите проверку позже.' };
    if (response.ok) {
      const models = await response.json();
      if (Array.isArray(models.data) && models.data.some(model => typeof model?.id === 'string' && model.id)) return { ok: true };
    }
  } catch { /* Transport and provider responses may contain sensitive details. */ }
  return { error: 'Не удалось подтвердить соединение с DeepSeek. Повторите проверку позже.' };
}
