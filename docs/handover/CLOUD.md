# Voice Suite Cloud and Free Browser

The hosted Voice Suite site offers Cloud Mode, Free Browser Mode and a desktop connection. Cloud stores profiles, projects and audio in the project's private Neon Postgres database and calls the provider the user selects. Free Browser runs ONNX audio models on the user's device. The desktop connection keeps inference on the paired computer or on a shared Voice Suite server.

## Cloud deployment

Use the Neon integration connected to the existing `voice-suite` Vercel project. Set these values in the **server** environment for the intended deployment. The first Cloud request creates the two Voice Suite tables. Preview data is scoped by Git branch. Use separate signing secrets and database branches for production and previews. Combined audio storage in the two tables is capped at 128 MiB per database and 24 MiB per account. Cloud stays unavailable until the operator enables it. Free Browser and the desktop connection do not require any provider credentials.

| Variable | Purpose |
| --- | --- |
| `VOICE_SUITE_CLOUD_ENABLED` | Set to `1` when storage and the signing secret are ready. |
| `VOICE_SUITE_CLOUD_SECRET` | An independently generated secret with at least 256 bits of entropy. It signs sessions and derives the key that encrypts saved provider keys, so rotating it signs everyone out and makes saved provider keys unreadable (people reconnect them). Keep it in the deployment's secret store. |
| `DATABASE_URL` | The server-only Neon connection string injected by the integration. `POSTGRES_URL` also works. |
| `VOICE_SUITE_CLOUD_SIGNUP_CODE` | Optional. Lets people create their own account with this access code (at least 8 characters). Share it only with authorised users. |
| `VOICE_SUITE_CLOUD_SIGNUP` | Optional. `open` allows sign-up without a code. Not recommended on a public site: anyone can then use the 100 account slots and the shared 128 MiB. Without this or a code, accounts come only from invitations. |
| `VOICE_SUITE_CLOUD_BUDGET` | Optional. JSON with a positive `monthly` amount in USD and cost ceilings for operator-paid operations, and stricter per-request estimates for people's own keys. |
| `ELEVENLABS_API_KEY` | Optional operator key with voice creation, deletion and speech permissions, for invited accounts only. |
| `OPENAI_API_KEY` | Optional operator key for preset speech and transcription, for invited accounts only. |
| `GROQ_API_KEY` | Optional operator key for Whisper transcription, for invited accounts only. |

### Accounts

People sign in with a username and password (scrypt-hashed; at most ten password checks per account every 15 minutes, counted before checking, including password changes and account deletion) or with a one-time invitation. An invitation never opens an account someone created for themselves. Changing the password or deleting the account ends every earlier session. Self-service accounts can be created with the access code. Each account can set or change its password, and **Account → Delete account** revokes its ElevenLabs voices with the key that created each one (stopping if ElevenLabs refuses, so nothing is reported deleted while a voice remains), then deletes its recordings, takes, projects and keys. Sessions are eight-hour, host-only, Secure, HttpOnly cookies. Browser requests never receive provider or database credentials.

### Provider keys

Under **Providers**, a person connects their own ElevenLabs, OpenAI or Groq API key. Voice Suite checks it with a read-only `GET /models` request, stores it encrypted with AES-256-GCM (bound to the account and provider), shows only its last four characters, and never returns it to the browser. **Test connection** re-checks a saved key. **Disconnect** deletes the key and revokes the ElevenLabs voices that key created. A voice cloned with one ElevenLabs account must be cloned again after switching to another.

Requests made with a person's own key count against their own monthly limit (default $5, adjustable from $0.50 to $1,000). Voice Suite reserves a conservative estimate before each request and refuses the request when the limit would be exceeded: ElevenLabs $0.30 per 1,000 characters and $0.01 per clone, OpenAI speech $0.03 per 1,000 characters, OpenAI transcription $0.006 per minute, Groq transcription $0.002 per minute (10-second minimum). These estimates exist only to stop runaway spending; the provider's bill is authoritative, so also set limits in the provider account.

Operator keys serve invited accounts only and use the deployment-wide monthly budget. Set `clone`, `elevenlabsSpeechPer1000`, `openaiSpeechPer1000`, `openaiTranscribePerMinute` and `groqTranscribePerMinute` from your contract. A missing rate disables that operator operation. Voice Suite counts failed provider attempts because a timeout can occur after the vendor accepted a request. Allowances reset each UTC calendar month. [ElevenLabs API plans](https://elevenlabs.io/pricing/api) · [OpenAI API pricing](https://openai.com/api/pricing/) · [Groq speech pricing](https://console.groq.com/docs/speech-to-text)

### Invitations

Use stable, distinct invitation account IDs. On a trusted operator machine with the Cloud signing secret loaded from the secret store, run:

```sh
node scripts/cloud-invite.mjs existing-or-new-account-id
```

Give the person their own one-time invitation over a private channel. It expires after ten minutes. Issue another invitation with the same account ID to restore access to that person's existing workspace; they can then set a password under **Account**.

### Cloning workflow

A person records or uploads their own voice (3 to 74 seconds are accepted; ElevenLabs recommends at least 30 seconds of clean speech), confirms ownership before the recording is stored, and separately approves sending audio or text to the selected provider. ElevenLabs Instant Voice Cloning uses the saved recording and must return a usable voice before synthesis. A request for provider verification blocks synthesis. Generated takes belong to the selected project, play in the page and download as MP3 files carrying a synthetic-audio ID3 tag. Deleting a profile revokes its ElevenLabs voice as well as deleting the stored reference. [ElevenLabs voice-clone API](https://elevenlabs.io/docs/api-reference/voices/ivc/create)

### Provider and subscription availability

- ElevenLabs supports API keys and API usage through its eligible plans. Verify Instant Voice Cloning, commercial-use rights and credit limits on the account that will own the server key. [ElevenLabs API pricing and features](https://elevenlabs.io/pricing/api)
- OpenAI speech and transcription use the API project's credentials. Custom voices from recordings require eligible API access and a separate recorded consent flow. The app uses built-in voices for OpenAI. Eligible Sign in with ChatGPT integrations can consume Work or Codex allowances under plan rules. That entitlement does not establish access to these Audio API routes. [OpenAI custom voices](https://developers.openai.com/api/docs/guides/custom-voices) · [Using a ChatGPT plan in other apps](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)
- Groq uses a GroqCloud API key and the account's documented free or paid API quota for Whisper. [Groq speech documentation](https://console.groq.com/docs/speech-to-text)
- Claude supports specific Agent SDK workflows with eligible subscriptions. Those are unrelated to the speech, transcription and cloning endpoints in this release. [Claude Agent SDK entitlements](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)

## Free Browser Mode

The first speech action loads Kokoro 82M Q8 (92.4 MB of weights). The first transcription loads Whisper Tiny English Q8 (40.9 MB of weights). Weights download from Hugging Face with a progress bar and a Cancel button; the ONNX runtime (21.6 MB) ships with the site. The browser keeps the weights in Cache Storage, shows how much is saved, and **Remove downloaded models** deletes them. Speech prefers WebGPU with a WebAssembly fallback. Transcription uses WebAssembly. Microphone audio, transcripts and prompts stay in the browser. Browser mode offers English speech, transcription and tagged WAV export. It does not clone voices: use Cloud or the desktop application for cloning. [Kokoro ONNX model](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) · [Whisper Tiny English model](https://huggingface.co/Xenova/whisper-tiny.en)

## Hosted desktop connections

Open Voice Suite and finish installing the speech model. In the hosted app, choose **Desktop app**, connect to **This computer**, grant the browser local-network access if asked, and approve the request in Voice Suite. The app binds its discovery listener to loopback. Only the production site can request a session. The resulting credential can generate or transcribe and read studio audio for an hour. Desktop configuration and filesystem operations stay behind their existing native permissions. Disconnecting revokes the session.

For a shared server, configure HTTPS, the server's operator key and an exact allowed origin. From a trusted operator session, use its master key as an Authorization bearer header for `POST /api/auth/studio/invite`. Deliver the HTTPS base URL followed by `#` and the returned one-time code as an invitation. Users paste that invitation into the hosted app's **Shared production server** panel. If the deployment sets `VITE_VOICE_SUITE_BACKEND_URL` to a trusted HTTPS service, a user can enter the code by itself. The operator key stays server-side. A shared server provides one shared workspace to its invitees. Use Cloud Mode for isolated accounts.
