// Command handler: draw the illustration with the OpenAI Images API.
//   OPENAI_API_KEY      required
//   OPENAI_IMAGE_MODEL  default gpt-image-1
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', async () => {
  try {
    const { inputs } = JSON.parse(raw);
    const prompt = Object.values(inputs)[0]?.text;
    if (!prompt) throw new Error('no illustration prompt in the inputs');
    if (!process.env.OPENAI_API_KEY) throw new Error('set OPENAI_API_KEY');
    const res = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1',
        prompt: `${prompt}. Children's book illustration, no text.`,
        size: '1536x1024',
        n: 1,
      }),
    });
    if (!res.ok) throw new Error(`OpenAI Images returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = await res.json();
    const b64 = json.data?.[0]?.b64_json;
    if (!b64) throw new Error('no image in the response');
    process.stdout.write(JSON.stringify({ output_base64: b64, contentType: 'image/png' }));
  } catch (e) {
    process.stderr.write(e.message);
    process.exit(1);
  }
});
