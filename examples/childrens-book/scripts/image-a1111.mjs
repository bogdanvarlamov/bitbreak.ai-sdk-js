// Command handler: draw the illustration with AUTOMATIC1111 or Forge (started with --api).
//   A1111_URL   default http://127.0.0.1:7860
//   A1111_STEPS default 25
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', async () => {
  try {
    const { inputs } = JSON.parse(raw);
    const prompt = Object.values(inputs)[0]?.text;
    if (!prompt) throw new Error('no illustration prompt in the inputs');
    const base = (process.env.A1111_URL || 'http://127.0.0.1:7860').replace(/\/$/, '');
    const res = await fetch(`${base}/sdapi/v1/txt2img`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: `${prompt}, children's book illustration`,
        negative_prompt: 'text, letters, watermark, scary, photorealistic',
        steps: Number(process.env.A1111_STEPS || 25),
        width: 768,
        height: 512,
      }),
    });
    if (!res.ok) throw new Error(`${base} returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = await res.json();
    if (!json.images?.[0]) throw new Error('the image server returned no image');
    process.stdout.write(JSON.stringify({ output_base64: json.images[0], contentType: 'image/png' }));
  } catch (e) {
    process.stderr.write(e.message);
    process.exit(1);
  }
});
