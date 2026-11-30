# Known limitations and unverified capabilities

Stated plainly so nothing is mistaken for verified.

## Hardware & Acceleration

- **Verified with real inference on Linux x86-64 CPU (2 vCPU, 7.8 GiB RAM, no GPU):**
  - KittenTTS (`KittenML/kitten-tts-mini-0.8`, Apache-2.0) — TTS
  - MOSS-TTS-Nano (`OpenMOSS-Team/MOSS-TTS-Nano`, Apache-2.0) — 48 kHz zero-shot voice cloning
  - faster-whisper (`Systran/faster-whisper-base`, MIT) — transcription
  - WhisperX + wav2vec2 forced alignment — Dubbing video/audio alignment
  - AudioSeal — 16-bit neural provenance watermarking (surviving 24-bit/48 kHz WAV, FLAC, MP3, and finishing)
- **Not benchmarked on physical GPU/Apple Silicon hardware in this environment:**
  - Apple Silicon Metal (MPS) and MLX (`mlx-audio`, `mlx-whisper`, `parakeet-mlx`)
  - NVIDIA CUDA and AMD ROCm acceleration
  - Large GPU-oriented engines (VoxCPM2, CosyVoice 3 PyTorch, Dots-TTS, MOSS-TTS-v1.5, pyannote speaker diarisation)
  - These paths are covered by automated tests and upstream CI; Apple Silicon `arm64` desktop installers are built and smoke-tested on GitHub Actions `macos-15`.

## Hosted site (0.6.1)

- **Cloud voice cloning is verified with a mocked ElevenLabs API only.** The full
  record → consent → save → clone → generate → play → download → reopen workflow runs
  against the real Cloud handler and, on production, real Neon storage. Live
  ElevenLabs cloning and synthesis need an ElevenLabs API key with voice and
  text-to-speech permissions, entered under **Providers**; the build environment had
  none and cannot reach `api.elevenlabs.io`.
- **Spending limits use conservative estimates,** not provider invoices. Set limits in
  the provider account too.
- **Cloud storage is small by design:** 24 MiB of audio per account, 128 MiB per
  database, 75-second references and 1,500-character scripts per take.
- **Free Browser Mode is English only and does not clone voices.** Speech uses WebGPU
  only when the browser grants an adapter; otherwise WebAssembly (slower, about 9 s for
  a sentence on a 4-core CPU once the model is saved).
- **Native storage after first speech is 2.51 GB on macOS arm64** (measured in CI: app
  427 MB, Python runtime 1.999 GB, KittenTTS weights 82 MB). The Python runtime
  dominates; making heavy optional dependencies install on demand is the next
  reduction and was not done in this release.

## Distribution & Signing

- **Unsigned desktop installers:** Apple Developer ID (`ELECTRON_MACOS_CSC_LINK`,
  `APPLE_API_KEY*`) and Windows Authenticode / SignPath (`ELECTRON_WINDOWS_CSC_LINK` /
  `SIGNPATH_*`) credentials are not yet configured in repository secrets. Release
  installers published from `kierantrestain/Voice-suite` are clearly labelled
  unsigned/ad-hoc development builds. Unsigned macOS builds check for updates and direct
  users to the GitHub Releases page instead of invoking Squirrel.Mac.
- **Docker daemon absent in devbox VM:** `deploy/inference-backend/docker-compose.yml`
  validates cleanly with `docker compose config`, and `.github/workflows/docker.yml`
  builds and publishes `ghcr.io/kierantrestain/voice-suite` on `main` and release tags.

## Deployment & Connectivity

- **No always-on paid inference server provisioned:** `https://voice-suite.vercel.app` is
  live and protected by Vercel Authentication; users run the inference backend on their
  own CPU/GPU hardware via `deploy/inference-backend/backend.sh` or Docker Compose and
  connect it in **Settings → Sharing & Remote Access → Remote backend**.
- **Vercel preview origins** change per deployment; list each origin in
  `OMNIVOICE_ALLOWED_ORIGINS` (production alias `https://voice-suite.vercel.app` recommended).
- **Safari** may block `http://localhost` from an HTTPS site; use an HTTPS backend URL
  (built-in Caddy profile or Cloudflare Tunnel / Tailscale Funnel).

## Product & Inherited Scope

- **Watermark detector family label:** AudioSeal detection reports `source: "VoiceStudio"`
  because the 16-bit `"OM"` watermark payload is shared with upstream builds.
- **Commercial voice design on CPU:** `MOSS-TTS-Nano` and `KittenTTS` cover commercial CPU
  TTS and zero-shot cloning; commercial Voice Design (`voxcpm2`, Apache-2.0) requires heavier
  compute (GPU recommended). When Commercial Production Guard is enabled and the active
  engine does not support voice design, requests fail cleanly (HTTP 422) rather than
  falling back to non-commercial OmniVoice (CC-BY-NC).
- **Opt-in VoiceStudio Cloud / mobile apps:** Cloud account/sync features stay off by
  default; mobile apps (`mobile/ios/`, `mobile/android/`) are preserved upstream code
  excluded from Voice Suite desktop release gates.

## External dependencies (all optional, none paid)

Hugging Face (model downloads), PyPI / `download.pytorch.org` (engine sidecar installs),
GitHub (releases, star count, demo assets), Let's Encrypt (optional Caddy profile), Vercel
(static frontend hosting). Offline operation after model download is verified with
`HF_HUB_OFFLINE=1`.
