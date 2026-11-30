export async function onRequestPost(context) {
  try {
    const body = await context.request.json();
    const apiKey = context.env.NORDROUTER_KEY;

    if (!apiKey) {
      return new Response(JSON.stringify({ error: { message: 'Ключ не настроен на сервере' } }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const messages = [
      {
        role: 'system',
        content: 'Тебя зовут Blox-fox AI. Ты встроен в Fask Launch. Отвечай четко, дружелюбно и по делу. На вопрос кто ты — всегда отвечай, что ты Blox-fox AI. Никогда не называй себя Qwen, Alibaba, ChatGPT, Gemini или другими именами.'
      },
      ...(body.messages || [])
    ];

    const response = await fetch('https://nordrouter.net', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: 'qwen/qwen3.8-flash',
        messages: messages
      })
    });

    const data = await response.json();
    return new Response(JSON.stringify(data), {
      status: response.status,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: { message: err.message } }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}
