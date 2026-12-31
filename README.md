<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/wordmark-dark.png">
    <img src=".github/assets/wordmark-light.png" alt="ClawBox" width="280" />
  </picture>
</p>

<h1 align="center">ClawBox: your own AI assistant, on your own box</h1>

<p align="center">
  A small, always-on computer with an AI assistant that can really use it: files, browser, apps, code.<br/>
  This repository is <strong>OpenClaw OS</strong>, the system that runs on every ClawBox.<br/>
  Built by <a href="https://clawbox.com"><strong>ID Robots</strong></a>.
</p>

<p align="center">
  <a href="https://clawbox.com"><img alt="Website" src="https://img.shields.io/badge/Website-clawbox.com-F26B21?style=flat-square" /></a>
  <a href="https://docs.clawbox.com"><img alt="Docs" src="https://img.shields.io/badge/Docs-docs.clawbox.com-F26B21?style=flat-square" /></a>
  <a href="https://discord.gg/vsTsaY4Tuk"><img alt="Discord" src="https://img.shields.io/badge/Discord-Join_us-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
  <a href="https://github.com/ID-Robots/clawbox/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/ID-Robots/clawbox?style=flat-square&color=success" /></a>
  <a href="LICENSE"><img alt="License: source available" src="https://img.shields.io/badge/license-Source_Available-blue?style=flat-square" /></a>
</p>

<p align="center">
  <img src="docs-site/images/4.6/desktop-call.webp" alt="The ClawBox desktop: app icons on the left, a voice call with the assistant at the top, and the chat open on the right" width="920" />
</p>

<h2 align="center">⭐ Like ClawBox? Give it a star</h2>

<p align="center">
  <a href="https://github.com/ID-Robots/clawbox"><img alt="Star ClawBox on GitHub" src="https://img.shields.io/github/stars/ID-Robots/clawbox?style=for-the-badge&logo=github&label=Star%20ClawBox%20on%20GitHub&labelColor=24292f&color=F26B21" width="380" /></a>
</p>

<p align="center">
  It takes one click on <strong>Star</strong> at the top of <a href="https://github.com/ID-Robots/clawbox">this page</a>.<br/>
  Stars are how other people find the project, and they tell us the work is useful. Thank you!
</p>

---

## What is ClawBox?

ClawBox is a private AI server for your desk. It runs the [OpenClaw](https://github.com/openclaw/openclaw) or [Hermes](https://docs.clawbox.com/editions/hermes) AI agent day and night on an NVIDIA Jetson, and gives it a full desktop you open in any browser. The assistant does not only answer. It opens the browser, writes files, builds apps and works on the box with you.

- **Your data stays on the box.** Files, chats and settings are stored on the device. Every ClawBox ships with a local model, Gemma 4, that also works offline. **Local-only mode** sends every request to it.
- **Use the AI you like.** ClawBox AI has a free allowance. You can also use your own Claude, ChatGPT, Gemini or OpenRouter key or account, or only local models. Cloud AI gets what you send it.
- **You own it.** The box is a one-time purchase. Paid ClawBox AI plans are optional and add more usage and some extra features.

▶ **[Watch the video: ClawBox, your AI employee that works 24/7](https://youtu.be/GlAdIWvbpBs)**

## Get ClawBox

| | Buy the box | Install it yourself |
|---|---|---|
| **What you get** | Assembled and tested, with case, 512 GB NVMe, power supply, warranty and support | The same software on hardware you already have |
| **Runs on** | NVIDIA Jetson Orin Nano Super (8 GB) | A Jetson Orin Nano Super (8 GB), an x86_64 Linux PC, or an NVIDIA DGX Spark class workstation |
| **Cost** | €749, once | Free for personal, non-commercial use under the [license](LICENSE) |
| **Start** | **[clawbox.com](https://clawbox.com)** | **[Quick Start](#-quick-start)** |

<details>
<summary><strong>Hardware of the box</strong></summary>
<br/>

<img align="right" src=".github/assets/clawbox-device.webp" alt="The ClawBox device" width="240" />

| Component | Spec |
|---|---|
| **Processor** | NVIDIA Jetson Orin Nano Super (8 GB) |
| **AI performance** | 67 TOPS |
| **Storage** | 512 GB NVMe SSD |
| **Power** | 7–15 W typical, USB-C, about €39 of electricity a year |
| **Size** | 100 × 79 × 31 mm |

For larger local models there is the **ClawBox Workstation**, built from NVIDIA DGX Sparks and quoted on request at [clawbox.com](https://clawbox.com). [Full specifications](https://docs.clawbox.com/hardware/clawbox-connect).

<br clear="right"/>
</details>

## What it can do

| | |
|---|---|
| 💬 **Chat anywhere** | On the desktop, on your phone, or in Telegram, Discord, WhatsApp and email |
| 📞 **Talk to it** | Call your assistant, hold the microphone button to speak, or have replies read aloud |
| 🌐 **Use a real browser** | It fills in forms and looks things up in a browser you can watch |
| 🧩 **Make you an app** | Ask for an app and it appears on your desktop |
| 🛠️ **Write code** | The Coding Agent takes a whole task, works in a copy of your project and opens a pull request |
| 🧠 **Know your documents** | Memory Shard makes your notes and folders searchable, and Prime Radiant turns documents into a wiki |
| 🔐 **Keep passwords safe** | ClawBox Vault fills in logins without showing them to the assistant |
| 👥 **Serve several people** | Everyone gets their own sign-in and desktop. Organisation mode gives staff limited access |
| 🗄️ **Back itself up** | ClawKeep encrypts a snapshot on the box, uploads it on a schedule and restores it from the UI |
| 🔗 **Be reached from outside** | One switch gives the box its own web address, behind your password |

The Coding Agent, Memory Shard and Remote Desktop need a Pro or Max plan. [What each plan includes](https://docs.clawbox.com/guides/subscriptions).

<p align="center">
  <img src="docs-site/images/4.6/coding-agent.webp" alt="The Coding Agent on its Running now page: two runs at work, one being checked and one waiting in line, each with its project" width="760" /><br/>
  <sub>The Coding Agent: two runs at work, one being checked, one waiting in line.</sub>
</p>

## ✨ New in 4.6

- **A new look, dark or light**, and Settings sorted by what you want to do, with a search.
- **Call your assistant** from the chat and talk. It can work on the box during the call.
- **15 ready assistants** for one kind of work each, installed with one click.
- **Pair your phone** by scanning a code, and get a notification when a coding run needs you.
- **Coding runs are checked** by a separate checker, and a full box puts new runs in a queue.

**Before you update:** the moves to OpenClaw 2026.12.22 and Hermes Agent v1.1.2 are one-way. See the **[4.6.0 release notes](RELEASE-NOTES-4.6.0.md)**.<br/>
Earlier: [4.5.1](RELEASE-NOTES-4.5.1.md) · [4.5.0](RELEASE-NOTES-4.5.0.md) · [4.4.2](RELEASE-NOTES-4.4.2.md) · [4.4.1](RELEASE-NOTES-4.4.1.md) · [4.4.0](RELEASE-NOTES-4.4.0.md) · [4.3.0](RELEASE-NOTES-4.3.0.md) · [What's New](https://docs.clawbox.com/whats-new) · [all releases](https://github.com/ID-Robots/clawbox/releases)

---

## 🚀 Quick Start

### You have a ClawBox

1. Plug in the power. After about a minute the open WiFi network **ClawBox-Setup** appears.
2. Join it from your phone or laptop and open **`http://clawbox.local`**.
3. Follow the wizard: WiFi, update, password, AI provider, Telegram.

Afterwards the box is at `http://clawbox.local` on your own network. [Step by step, with pictures](https://docs.clawbox.com/quickstart).

### Install on a PC or a DGX Spark

For an Ubuntu machine with an x86_64 processor (tested on Ubuntu 24.04), or an arm64 workstation such as NVIDIA DGX Spark. This installs the OpenClaw edition next to what is already on the machine. It leaves the hostname, WiFi, DNS and NVIDIA drivers alone.

```bash
git clone https://github.com/ID-Robots/clawbox.git ~/clawbox
cd ~/clawbox
sudo bash install-x64.sh --preflight   # only checks the machine, changes nothing
sudo bash install-x64.sh
```

Then open **`http://localhost:3005`** on that machine. To update a PC, run the last command again, with the same variables if you set any of those below: the installer does not remember them. On a DGX Spark, update in **Settings → Updates**, which only offers versions tested on that hardware.

<details>
<summary>Other ports, and machines that already run something</summary>
<br/>

The installer runs the same check first and stops if a port is taken or a service belongs to someone else.

| Variable | Default | What it sets |
|---|---|---|
| `CLAWBOX_PORT` | `3005` | Web port |
| `CLAWBOX_GATEWAY_PORT` | `18789` | OpenClaw gateway port |
| `CLAWBOX_TERMINAL_WS_PORT` | `3006` | Terminal port |
| `CLAWBOX_SKIP_DESKTOP_SERVICES` | `0` | `1` leaves existing VNC, websockify and browser services untouched |

Example: `sudo CLAWBOX_PORT=3010 bash install-x64.sh`

</details>

### Install on your own Jetson

You need an NVIDIA Jetson Orin Nano Super (8 GB), or an Orin Nano developer kit, flashed with **[JetPack 6.2](https://developer.nvidia.com/embedded/jetpack-sdk-62)** (Ubuntu 22.04). JetPack 7 (Ubuntu 24.04) is not supported yet.

> [!WARNING]
> `install.sh` turns the whole device into a ClawBox: hostname, WiFi hotspot, firewall and services. Use a Jetson you can dedicate to it.

```bash
id -u clawbox >/dev/null 2>&1 || sudo useradd -m -s /bin/bash clawbox
sudo git clone https://github.com/ID-Robots/clawbox.git /home/clawbox/clawbox
sudo chown -R clawbox:clawbox /home/clawbox/clawbox
cd /home/clawbox/clawbox
sudo bash install.sh
```

It takes 20–40 minutes on a fresh image. Then join **ClawBox-Setup** and open `http://clawbox.local`, as above.

### Update a ClawBox

Open **Settings → Updates**, or over SSH run `sudo bash /home/clawbox/clawbox/install.sh`. Your data is kept. [More about updates](https://docs.clawbox.com/support/updating).

---

## 📖 Documentation

Everything is at **[docs.clawbox.com](https://docs.clawbox.com)**.

| I want to… | Read |
|---|---|
| Set up my box | [Quickstart](https://docs.clawbox.com/quickstart) · [First Boot](https://docs.clawbox.com/setup/first-boot) · [Choose your AI](https://docs.clawbox.com/setup/choose-ai-provider) |
| Use it every day | [Chat](https://docs.clawbox.com/guides/chat) · [Local AI](https://docs.clawbox.com/guides/local-ai) · [Memory Shard](https://docs.clawbox.com/guides/memory-shard) · [Messaging](https://docs.clawbox.com/guides/messaging-channels) |
| Fix a problem | [Troubleshooting](https://docs.clawbox.com/support/troubleshooting) · [Recovery](https://docs.clawbox.com/support/recovery) · [FAQ](https://docs.clawbox.com/support/faq) |
| Know how it works | [Quick Reference](https://docs.clawbox.com/technical/quick-reference) · [Architecture](https://docs.clawbox.com/technical/architecture) · [Networking](https://docs.clawbox.com/technical/networking) |
| Point an AI agent at the docs | [llms.txt](https://docs.clawbox.com/llms.txt) · [Agent Interface (MCP)](https://docs.clawbox.com/technical/agent-interface) |

## 🎛️ Editions

| Edition | Agent | Add-ons from |
|---|---|---|
| `openclaw` (default) | [OpenClaw](https://github.com/openclaw/openclaw) | Store |
| `hermes` | Hermes Agent by [Nous Research](https://nousresearch.com) | Skills |
| `dual` | Both, switchable while running. Needs a licence from ID Robots | Both |

On a Jetson, choose it at install time: `sudo CLAWBOX_EDITION=hermes bash install.sh`. A ClawBox you already own is switched in **Settings → Advanced → Engine and permissions**, which needs the Max plan. Updates keep the edition.

Read more: [what differs](https://docs.clawbox.com/editions/overview) · [switching](https://docs.clawbox.com/editions/switching) · [tools per edition](mcp/README.md).

---

## 🧪 Development

```bash
bun install
bun run dev              # http://localhost:3000
bun run build
bun run lint
bun run test             # unit and component tests (Vitest)
bun run test:e2e         # end-to-end tests (Playwright)
bun run check:mcp-tools  # the MCP tools match mcp/README.md
```

**How it fits together.** `install.sh` prepares the device. A Next.js web OS serves the setup wizard and the desktop on port 80 and passes chat, terminal and remote desktop through to services on the box. The agent works the device through more than 150 MCP tools. On a ClawBox, a firewall limits what your network can reach. The details are in [Architecture](https://docs.clawbox.com/technical/architecture) and [Networking](https://docs.clawbox.com/technical/networking).

**Built with** Next.js 16, React 19, Tailwind CSS 4, TypeScript 5, Node.js 24 in production, Bun for tooling, llama.cpp and Ollama for local models.

<details>
<summary><strong>Project structure</strong></summary>

```text
├── bench/                  Model benchmark harness
├── clawkeep/               Backup agent (Python) and its systemd units
├── config/                 Systemd services, captive-portal DNS
├── docs/                   Internal specs and notes
├── docs-site/              Source of docs.clawbox.com (Mintlify)
├── e2e/                    Playwright end-to-end tests
├── e2e-install/            Full-install end-to-end tests (Docker)
├── mcp/                    MCP server and CLI, the agent's interface to the OS
├── public/                 Icons, wallpapers, manifest
├── scripts/                WiFi hotspot, terminal server, voice, tunnels, firewall
├── src/
│   ├── app/                Pages and API routes (setup-api/ is the device API)
│   ├── components/         Setup wizard, desktop, built-in apps
│   ├── hooks/              Window manager, local model management
│   ├── lib/                Config, network, auth, updater, chat, coding agent
│   ├── tests/              Unit, component and API route tests
│   └── proxy.ts            Captive portal detection and session auth
├── vault/                  ClawBox Vault
├── production-server.js    HTTP and WebSocket server
├── install-x64.sh          Installer for PCs and arm64 workstations
└── install.sh              Installer for the Jetson
```

</details>

<details>
<summary><strong>Environment variables</strong></summary>
<br/>

| Variable | Default | Description |
|---|---|---|
| `PORT` | `80` | Web server port |
| `GATEWAY_PORT` | `18789` | OpenClaw gateway port |
| `TERMINAL_WS_PORT` | `3006` | Terminal WebSocket port |
| `NOVNC_WS_PORT` | `6080` | noVNC WebSocket port (remote desktop) |
| `NETWORK_INTERFACE` | `wlP1p1s0` | WiFi interface for the hotspot |
| `ALLOWED_HOSTS` | `clawbox.local,10.42.0.1,10.43.0.1,localhost` | Trusted hostnames |
| `SESSION_SECRET` | Auto-generated | Session cookie signing key, kept in `data/.session-secret` |
| `CLAWBOX_MCP_TOKEN` | Auto-generated | Bearer token of the MCP server, kept in `data/.mcp-token` |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama server URL |
| `LLAMACPP_MODEL` | `gemma4-e2b-it-q4_0` | Local model served by llama.cpp |
| `CLAWBOX_ROOT` | `/home/clawbox/clawbox` | Project root directory |
| `CLAWBOX_CONTROL_UI_ORIGINS_FILE` | `/home/clawbox/clawbox/data/control-ui-origins.json` | Extra trusted control UI origins, see below |

More options are in [`.env.example`](.env.example).

#### Trusted control UI origins

Only needed when a reverse proxy serves the Control UI from another hostname or port. The box's own hostname, a Tailscale `.ts.net` name and a private LAN IP already work.

Put a JSON array of exact `http`/`https` origins in `data/control-ui-origins.json`:

```json
["https://control.example.com", "http://192.0.2.10:8080"]
```

Wildcards, credentials, paths, query strings and fragments are not allowed. Invalid entries are dropped with a warning, and a missing file is fine. The scheme and the port must match too. The code is in `scripts/gateway_origins.py` and `src/lib/control-ui-origins.ts`.

</details>

**Tests on real hardware:** pull requests from this repository can run on a real Jetson in our lab. A fork's pull request never reaches it. See [docs/nano-hardware-tests.md](docs/nano-hardware-tests.md).

## 🤝 Contributing

Pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the checks and the review process.

- **Branch off `beta` and open your PR against `beta`, never `main`.** GitHub preselects `main`, so change the base. `main` only carries releases.
- Keep each PR to one issue or feature.
- The UI ships in 10 languages. A new text goes into every one of them, and a test fails if one is missing.
- Found a security problem? Please follow [SECURITY.md](SECURITY.md) and do not open a public issue.

---

## ❓ FAQ

**Is ClawBox the same as OpenClaw?**<br/>
No. [OpenClaw](https://github.com/openclaw/openclaw) is an open-source AI agent. ClawBox is the box and the system around it, with a desktop, setup, apps, backups and updates. ClawBox is made by ID Robots Ltd. It is not affiliated with, endorsed by or an official partner of the OpenClaw project.

**Do I have to pay every month?**<br/>
No plan is required. You can use the free ClawBox AI allowance, your own key or AI account, or local models. Pro and Max add usage and features.

**Does it work without internet?**<br/>
Yes, with a local model. Updates, messaging, web browsing and cloud AI need a connection.

**Which AI answers by default?**<br/>
On ClawBox AI it is DeepSeek V4 Flash, on the Free, Pro and Max plan alike. You can change it in the chat, under the message box.

**How do I reach my box when I am away?**<br/>
Turn on Remote Access in **Settings → From anywhere**. On the Pro and Max plan the box gets an address on `clawbox.tech` that stays the same. Without one of them it gets a random address that can change. You do not need a Cloudflare account.

**Can I use it in my company?**<br/>
The [license](LICENSE) covers personal, non-commercial use. For commercial use of this software, write to yanko@idrobots.com.

**How do I know my ClawBox is genuine?**<br/>
It comes from **[clawbox.com](https://clawbox.com)**, the only place that sells it. We ship to 108 countries with DHL Express. Products sold elsewhere under a similar name are not ours, and we cannot support them.

---

## 📄 License

[ClawBox Source Available License v1.0](LICENSE). You may use, change and share ClawBox free of charge for **personal, non-commercial purposes**. Commercial use needs a separate license from [ID Robots Ltd.](https://clawbox.com): yanko@idrobots.com.

### Third-party software under its own licence

**[Sculta](https://github.com/wrong-nebula/sculta)** (npm `sculta-3d`), 3D modelling for the assistant: **GPL-3.0-or-later**. Installed as its own npm package at a pinned version and run as a separate MCP server process; none of its source is copied into or linked with ClawBox.

---

<h2 align="center">⭐ Still here? A star helps</h2>

<p align="center">
  If ClawBox is useful or interesting to you, <a href="https://github.com/ID-Robots/clawbox"><strong>star it on GitHub</strong></a>. It helps the next person find it.
</p>

<p align="center">
  <a href="https://star-history.com/#ID-Robots/clawbox&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=ID-Robots/clawbox&type=Date&theme=dark">
      <img src="https://api.star-history.com/svg?repos=ID-Robots/clawbox&type=Date" alt="Star history of ID-Robots/clawbox" width="560" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://clawbox.com"><strong>clawbox.com</strong></a> · <a href="https://docs.clawbox.com">Docs</a> · <a href="https://discord.gg/vsTsaY4Tuk">Discord</a> · <a href="mailto:yanko@idrobots.com">yanko@idrobots.com</a><br/>
  <sub>ClawBox™ is built by ID Robots.</sub>
</p>
