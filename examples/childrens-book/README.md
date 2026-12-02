# A children's book made by machines on your LAN

Four machines on one local network share a private bitbreak group. Each one does what its hardware is good at:

| Machine | Role | Worker type | What it runs |
|---|---|---|---|
| Your laptop | `requester` | `assemble` | Posts the work, assembles the book, keeps every result. |
| Any machine with internet | `story` | `story` | Writes the story with OpenAI. |
| A machine running a local LLM | `prompts` | `illustration-prompt` | Turns each page into a prompt for the image model. |
| The machine with the GPU | `images` | `image` | Draws each illustration with ComfyUI, AUTOMATIC1111/Forge or the OpenAI Images API. |

Each machine claims the tasks whose type it advertises, so nothing is assigned by hand. Two machines can also advertise the same type (see [Sharing a step](#sharing-a-step)).

```mermaid
flowchart LR
    S["story"] -->|"requester reads the pages"| P["one prompt per page"]
    P -->|"needs"| I["one image per prompt"]
    I -->|"needs all images"| A["assemble book.html"]
```

This guide shows:

- **A private group on a LAN.** A swarm key keeps other machines out, a group password encrypts the data, and admin write access means only granted machines can write.
- **Work that depends on a result.** The page count comes from the story, so the requester posts the page plan only after reading it.
- **Binary results.** Images go through IPFS blocks and are embedded in the finished HTML book.
- **Handlers that aren't models.** The image and assembly steps run scripts through the `command` handler.

## What you need

- Node.js 20 or later on every machine, with `npm install -g @bitbreak/daemon`, and this folder copied to each machine.
- An OpenAI API key on the story machine.
- An OpenAI-compatible local LLM on the prompts machine, for example Ollama, LM Studio or llama.cpp (see the [haiku guide](../haiku/README.md#other-model-servers)).
- An image generator on the GPU machine. Start with `IMAGE_BACKEND=placeholder` to test the whole flow without one.

## Try it on one machine first

Run all four roles on one machine, with canned answers and placeholder images. Open four terminals in this folder:

```bash
# terminal 1: the requester (also the admin)
BITBREAK_MOCK=1 ROLE=requester BITBREAK_DATA_DIR=./data-requester BITBREAK_NETWORK=private BITBREAK_WRITE_ACCESS=open \
  BITBREAK_TCP_PORT=4001 BITBREAK_WS_PORT=4002 bitbreak daemon --config book.config.mjs

# terminals 2-4: the workers (ports must differ on one machine)
BITBREAK_MOCK=1 ROLE=story   BITBREAK_DATA_DIR=./data-story   BITBREAK_NETWORK=private BITBREAK_WRITE_ACCESS=open BITBREAK_TCP_PORT=4011 BITBREAK_WS_PORT=4012 BITBREAK_CONTROL_PORT=4111 BITBREAK_BOOTSTRAP=/ip4/127.0.0.1/tcp/4001 bitbreak daemon --config book.config.mjs
BITBREAK_MOCK=1 ROLE=prompts BITBREAK_DATA_DIR=./data-prompts BITBREAK_NETWORK=private BITBREAK_WRITE_ACCESS=open BITBREAK_TCP_PORT=4021 BITBREAK_WS_PORT=4022 BITBREAK_CONTROL_PORT=4121 BITBREAK_BOOTSTRAP=/ip4/127.0.0.1/tcp/4001 bitbreak daemon --config book.config.mjs
BITBREAK_MOCK=1 ROLE=images  BITBREAK_DATA_DIR=./data-images  BITBREAK_NETWORK=private BITBREAK_WRITE_ACCESS=open BITBREAK_TCP_PORT=4031 BITBREAK_WS_PORT=4032 BITBREAK_CONTROL_PORT=4131 BITBREAK_BOOTSTRAP=/ip4/127.0.0.1/tcp/4001 bitbreak daemon --config book.config.mjs

# terminal 5: make the book
node make-book.mjs --data-dir ./data-requester --idea "a fox who wants to touch the moon"
```

`make-book.mjs` prints its progress and writes `book-<id>.html`. Open it in a browser.

On PowerShell, set each variable with `$env:NAME="value"` before the command, or put them in a small `.ps1` script per terminal.

## Run it across your LAN

### 1. Make the group's secrets (once, on the requester)

```bash
bitbreak gen-swarm-key            # 64 hex characters: the swarm key
bitbreak gen-swarm-key            # run again and use it as the group password
bitbreak identity --data-dir ./data-requester
```

The last command creates the requester's identity and prints its `writeIdentity`. Every machine uses that value as `BITBREAK_ADMINS`, which makes the requester the group's admin.

Give the swarm key and the password to each machine through a channel you trust. Anyone who has both can join the group and read everything in it.

### 2. Settings shared by every machine

Put these in each machine's environment, for example in a `.env` file you load before starting:

```dotenv
BITBREAK_GROUP=kids-books
BITBREAK_NETWORK=private
BITBREAK_SWARM_KEY=<swarm key>
BITBREAK_ENCRYPTION_PASSWORD=<group password>
BITBREAK_WRITE_ACCESS=admin
BITBREAK_ADMINS=<the requester's writeIdentity>
BITBREAK_MDNS=1
```

`BITBREAK_MDNS=1` lets the machines find each other on the LAN by themselves. If your network blocks multicast (some Wi-Fi routers and most VPNs do), also set `BITBREAK_BOOTSTRAP=/ip4/<requester's LAN IP>/tcp/4001` on the other machines.

### 3. Start each machine

| Machine | Extra settings | Command |
|---|---|---|
| Requester | `ROLE=requester BITBREAK_DATA_DIR=./data-requester` | `bitbreak daemon --config book.config.mjs` |
| Story | `ROLE=story OPENAI_API_KEY=sk-...` | same |
| Prompts | `ROLE=prompts OPENAI_BASE_URL=http://localhost:11434/v1 OPENAI_MODEL=llama3.1` (your local server) | same |
| Images | `ROLE=images IMAGE_BACKEND=comfyui COMFYUI_CKPT=sd_xl_base_1.0.safetensors` (see the table below) | same |

Each worker prints `this node can read the group but not write to it` and its write identity. That is expected until the next step.

### 4. Grant the workers (on the requester)

```bash
bitbreak grant <story write identity> <prompts write identity> <images write identity> --data-dir ./data-requester
```

Each worker then logs `write access granted`. By default a worker only takes tasks posted by the group's admins, so the workers do work for the requester and for no one else.

### 5. Make the book

```bash
node make-book.mjs --data-dir ./data-requester --idea "a fox who wants to touch the moon" --style "soft watercolor"
```

## Image generators

| Backend | `IMAGE_BACKEND` | Settings | Status |
|---|---|---|---|
| Placeholder | `placeholder` | none | Tested. Draws a colored card with the prompt text. |
| ComfyUI | `comfyui` | `COMFYUI_URL` (default `http://127.0.0.1:8188`), `COMFYUI_CKPT` | Written against ComfyUI's `/prompt` API. Not yet run end to end. |
| AUTOMATIC1111 / Forge | `a1111` | `A1111_URL` (default `http://127.0.0.1:7860`). Start the UI with `--api`. | Written against `/sdapi/v1/txt2img`. Not yet run end to end. |
| OpenAI Images | `openai` | `OPENAI_API_KEY`, `OPENAI_IMAGE_MODEL` (default `gpt-image-1`) | Not yet run end to end. No GPU needed. |

Each backend is a short script in [`scripts/`](scripts). A script reads the task as JSON on stdin and prints `{ "output_base64": "...", "contentType": "image/png" }`. To use another generator, copy one of them.

## How it works

**The story comes first.** [`make-book.mjs`](make-book.mjs) posts one `story` task and waits for it to be accepted. The task asks for JSON (`delivery.expect.json`), so a malformed answer is rejected and written again.

**Then the page plan.** Once the story is in, the script knows how many pages there are, and it posts a plan with three waves:

1. One `illustration-prompt` task per page, with the page text in its payload.
2. One `image` task per page that `needs` its prompt. The images machine receives the accepted prompt as its input.
3. One `assemble` task that `needs` every image. The requester's assembly script embeds them in `book.html`.

Waiting for the story and then posting the plan is ordinary code on the requester. If you stop the script, run it again with the same `--id`: it finds the story and the plan already in the log and carries on from there.

**Results stay with the requester.** When the requester accepts a result, it pins its own copy. The finished book and every image stay available after the other machines shut down.

## Sharing a step

Two machines can advertise the same type. For example, edit `book.config.mjs` so the `story` role also registers an `illustration-prompt` worker that uses OpenAI. Then whichever machine claims a prompt task first does it. That is useful when the local LLM machine is slow or offline.

## Windows firewall

Windows blocks incoming connections by default. On each Windows machine, allow the libp2p ports on private networks only (admin PowerShell):

```powershell
New-NetFirewallRule -DisplayName "bitbreak libp2p" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 4001,4002 -Profile Private
```

Make sure the Wi-Fi or Ethernet connection is set to **Private**, not Public, in Windows settings. mDNS also needs UDP 5353 inbound, which Windows usually allows on private networks.

The control API (port 4011) only listens on `127.0.0.1` and needs no firewall rule.
