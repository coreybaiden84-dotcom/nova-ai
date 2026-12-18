import OpenAI from "openai";

// Streams a GPT reply. Calls onText(chunk) for each piece of text.
// apiKey: the user's own key if they connected one, otherwise the site's key.
export async function streamGPT({ model, system, messages, apiKey, onText, signal }) {
  const client = new OpenAI({ apiKey });

  const stream = await client.chat.completions.create(
    {
      model,
      stream: true,
      messages: [{ role: "system", content: system }, ...messages],
    },
    { signal }
  );

  for await (const chunk of stream) {
    const text = chunk.choices?.[0]?.delta?.content;
    if (text) onText(text);
  }
}
