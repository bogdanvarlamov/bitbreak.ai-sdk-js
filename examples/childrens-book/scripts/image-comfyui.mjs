// Command handler: draw the illustration with ComfyUI. Queues a basic text-to-image workflow
// through ComfyUI's /prompt API, waits for it in /history, and downloads the image.
//   COMFYUI_URL   default http://127.0.0.1:8188
//   COMFYUI_CKPT  checkpoint file name as ComfyUI lists it (required), e.g. sd_xl_base_1.0.safetensors
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', async () => {
  try {
    const { inputs } = JSON.parse(raw);
    const prompt = Object.values(inputs)[0]?.text;
    if (!prompt) throw new Error('no illustration prompt in the inputs');
    const ckpt = process.env.COMFYUI_CKPT;
    if (!ckpt) throw new Error('set COMFYUI_CKPT to the checkpoint file name');
    const base = (process.env.COMFYUI_URL || 'http://127.0.0.1:8188').replace(/\/$/, '');
    const workflow = {
      1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
      2: { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: `${prompt}, children's book illustration` } },
      3: {
        class_type: 'CLIPTextEncode',
        inputs: { clip: ['1', 1], text: 'text, letters, watermark, scary, photorealistic' },
      },
      4: { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 768, batch_size: 1 } },
      5: {
        class_type: 'KSampler',
        inputs: {
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['4', 0],
          seed: Math.floor(Math.random() * 1e9),
          steps: 25,
          cfg: 7,
          sampler_name: 'euler',
          scheduler: 'normal',
          denoise: 1,
        },
      },
      6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
      7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'bitbreak' } },
    };
    const q = await fetch(`${base}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: workflow }),
    });
    if (!q.ok) throw new Error(`${base}/prompt returned HTTP ${q.status}: ${(await q.text()).slice(0, 300)}`);
    const { prompt_id } = await q.json();
    for (let i = 0; i < 600; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const h = await (await fetch(`${base}/history/${prompt_id}`)).json();
      const images = h[prompt_id]?.outputs?.['7']?.images;
      if (images?.length) {
        const { filename, subfolder, type } = images[0];
        const img = await fetch(`${base}/view?${new URLSearchParams({ filename, subfolder, type })}`);
        process.stdout.write(
          JSON.stringify({
            output_base64: Buffer.from(await img.arrayBuffer()).toString('base64'),
            contentType: 'image/png',
          }),
        );
        return;
      }
      if (h[prompt_id]?.status?.status_str === 'error')
        throw new Error(`ComfyUI failed: ${JSON.stringify(h[prompt_id].status.messages).slice(0, 300)}`);
    }
    throw new Error('ComfyUI did not finish within 10 minutes');
  } catch (e) {
    process.stderr.write(e.message);
    process.exit(1);
  }
});
