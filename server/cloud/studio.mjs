import { randomUUID } from 'node:crypto';
import {
  accountAssets,
  assetPath,
  MAX_ACCOUNT_AUDIO,
  MAX_STORED_AUDIO,
  account,
  currentMonth,
  DEFAULT_OWN_CAP,
  privatePostgresStore,
  reserve,
  reserveOwn,
  StudioError,
  update,
} from './store.mjs';
import { cloudConfig, pcmRecording, PROVIDERS, providers } from './providers.mjs';
import { newSessionId, readInvite, sessionClaims, sessionCookie } from './session.mjs';
import { checkPassword, hashPassword, openKey, sameSecret, sealKey } from './secrets.mjs';

const ID = /^[a-f0-9-]{36}$/;
const OPENAI_VOICES = new Set(['alloy', 'coral', 'nova', 'onyx', 'sage', 'shimmer']);

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body, status = 200, more = {}) =>
  Response.json(body, { status, headers: { ...headers, ...more } });
const empty = (more = {}) => new Response(null, { status: 204, headers: { ...headers, ...more } });

async function input(request, maxBytes = 8192) {
  const text = await request.text();
  if (Buffer.byteLength(text) > maxBytes) throw new StudioError(413, 'cloud.tooLarge');
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new StudioError(400, 'cloud.invalidInput');
  }
}

function label(value, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength)
    throw new StudioError(400, 'cloud.invalidInput');
  return value.trim();
}

function owned(list, id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new StudioError(404, 'cloud.missing');
  const item = list.find((item) => item.id === id);
  if (!item) throw new StudioError(404, 'cloud.missing');
  return item;
}

const USERNAME = /^[a-z0-9][a-z0-9-]{2,31}$/;
// Invited account IDs may be 2–48 characters; they can sign in with a password once set.
const ACCOUNT = /^[a-z0-9][a-z0-9-]{1,47}$/;
const LOCK_AFTER = 10;
const LOCK_SECONDS = 15 * 60;

/** `ready` only when the voice belongs to the provider account currently connected. */
function describeProfile(profile, elevenlabs) {
  const owner = profile.voiceKey ?? 'operator';
  return {
    id: profile.id,
    name: profile.name,
    consentedAt: profile.consentedAt,
    clone: profile.verificationRequired
      ? 'verification'
      : profile.voice && owner === elevenlabs
        ? 'ready'
        : profile.pending
          ? 'pending'
          : 'none',
  };
}

function password(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 200)
    throw new StudioError(400, 'cloud.weakPassword');
  return value;
}

function assertCapacity(list, max) {
  if (list.length >= max) throw new StudioError(409, 'cloud.storageLimit');
}

async function audioFromForm(form) {
  const file = form.get('audio');
  if (!(file instanceof File) || file.size > 4_000_000)
    throw new StudioError(400, 'cloud.invalidRecording');
  return pcmRecording(await file.arrayBuffer());
}

async function formData(request) {
  try {
    return await request.formData();
  } catch {
    throw new StudioError(400, 'cloud.invalidInput');
  }
}

function respondAudio(request, file, type, filename, download) {
  const audioHeaders = {
    ...headers,
    'Content-Type': type,
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
    'Accept-Ranges': 'bytes',
  };
  const range = request.headers.get('range');
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = match?.[1] ? Number(match[1]) : Math.max(0, file.length - Number(match?.[2]));
    const end =
      match?.[1] && match[2] ? Math.min(Number(match[2]), file.length - 1) : file.length - 1;
    if (!match || (!match[1] && !match[2]) || start >= file.length || end < start)
      return new Response(null, {
        status: 416,
        headers: { ...audioHeaders, 'Content-Range': `bytes */${file.length}` },
      });
    const part = file.subarray(start, end + 1);
    return new Response(part, {
      status: 206,
      headers: {
        ...audioHeaders,
        'Content-Range': `bytes ${start}-${end}/${file.length}`,
        'Content-Length': String(part.length),
      },
    });
  }
  return new Response(file, {
    headers: { ...audioHeaders, 'Content-Length': String(file.length) },
  });
}

export function createCloudStudio({ env = process.env, store, fetchImpl = fetch } = {}) {
  const config = cloudConfig(env);
  const provider = providers(fetchImpl);
  const storage = () => (store ??= privatePostgresStore(env));

  /** The key a request uses: the person's own key first, then the operator's for invitees. */
  function credential(actor, user, name, required = true) {
    const sealed = user.keys?.[name];
    if (sealed) {
      const key = openKey(config.secret, actor, name, sealed);
      if (key) return { key, own: true, owner: sealed.fingerprint };
    } else if (!user.selfService && config.keys[name]) {
      const allowed =
        name === 'elevenlabs'
          ? config.capabilities.clone || config.capabilities.speech.includes(name)
          : config.capabilities.speech.includes(name) ||
            config.capabilities.transcription.includes(name);
      if (allowed) return { key: config.keys[name], own: false, owner: 'operator' };
    }
    if (required) throw new StudioError(503, 'cloud.providerUnavailable');
    return null;
  }

  function charge(state, actor, cred, action, rate, units = 1) {
    const rates = cred.own ? config.ownRates : config.rates;
    if (!rates[rate]) throw new StudioError(503, 'cloud.providerUnavailable');
    const cost = Math.ceil(rates[rate] * units);
    if (cred.own) reserveOwn(state, actor, action, cost);
    else reserve(state, actor, action, cost, config.monthly);
  }

  function capabilities(actor, user) {
    const can = (name, operatorOffers) =>
      Boolean(user.keys?.[name]) || (!user.selfService && operatorOffers);
    return {
      clone: can('elevenlabs', config.capabilities.clone),
      speech: ['elevenlabs', 'openai'].filter((name) =>
        can(name, config.capabilities.speech.includes(name)),
      ),
      transcription: ['openai', 'groq'].filter((name) =>
        can(name, config.capabilities.transcription.includes(name)),
      ),
    };
  }

  /** The ElevenLabs key that owns a voice: the operator's, or the person's own key that created it. */
  function voiceOwnerKey(actor, user, owner = 'operator') {
    if (owner === 'operator') return config.keys.elevenlabs || null;
    const sealed = user.keys?.elevenlabs;
    return sealed?.fingerprint === owner ? openKey(config.secret, actor, 'elevenlabs', sealed) : null;
  }

  /**
   * Revoke each profile's ElevenLabs voice with the key that created it. A voice
   * whose key no longer exists anywhere cannot be reached and is skipped; a
   * provider failure stops the caller so nothing is reported as removed while
   * it still exists.
   */
  async function revokeVoices(actor, user, profiles) {
    for (const profile of profiles) {
      if (!profile.voice) continue;
      const key = voiceOwnerKey(actor, user, profile.voiceKey);
      if (key) await provider.revoke(key, profile.voice);
    }
  }

  /** Count a password attempt atomically before checking it; refuse once the window is used up. */
  async function passwordAttempt(name) {
    // Unknown names and accounts without a password never cause a write.
    const { state: current } = await storage().workspace();
    if (!Object.hasOwn(current.accounts, name) || !current.accounts[name].login) return;
    await update(storage(), (state) => {
      const record = Object.hasOwn(state.accounts, name) ? state.accounts[name].login : null;
      if (!record) return;
      const now = Math.floor(Date.now() / 1000);
      if ((record.lockedUntil ?? 0) > now) throw new StudioError(429, 'cloud.locked');
      record.failures = (record.failures ?? 0) + 1;
      if (record.failures > LOCK_AFTER) {
        record.failures = 0;
        record.lockedUntil = now + LOCK_SECONDS;
        throw new StudioError(429, 'cloud.locked');
      }
    });
  }

  function passwordAccepted(state, name) {
    const record = state.accounts[name]?.login;
    if (record) {
      delete record.failures;
      delete record.lockedUntil;
    }
  }

  async function handle(request) {
    const url = new URL(request.url);
    const method = request.method;
    const action = url.searchParams.get('action') ?? 'status';
    if (method === 'GET' && action === 'status') {
      return json({
        configured: config.ready,
        authenticated: config.ready && Boolean(sessionClaims(request, config.secret)),
        signup: config.ready ? config.signup : 'closed',
      });
    }
    if (!config.ready) throw new StudioError(503, 'cloud.unavailable');
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method))
      throw new StudioError(405, 'cloud.invalidInput');
    // Cookie authentication is host-only. Mutations must also come from this site's origin.
    if (method !== 'GET' && request.headers.get('origin') !== url.origin)
      throw new StudioError(403, 'cloud.session');

    if (method === 'POST' && action === 'signin') {
      const body = await input(request, 1024);
      const invite = readInvite(
        config.secret,
        typeof body.code === 'string' ? body.code.trim() : '',
      );
      if (!invite) throw new StudioError(401, 'cloud.invite');
      const sid = await update(storage(), (state) => {
        const now = Date.now() / 1000;
        for (const nonce of Object.keys(state.redeemed))
          if (state.redeemed[nonce] <= now) delete state.redeemed[nonce];
        if (Object.hasOwn(state.redeemed, invite.nonce)) throw new StudioError(401, 'cloud.invite');
        if (!Object.hasOwn(state.accounts, invite.sub)) {
          assertCapacity(Object.keys(state.accounts), 100);
          state.accounts[invite.sub] = { profiles: [], projects: [], takes: [], usage: {} };
        }
        const user = state.accounts[invite.sub];
        // An invitation never opens an account someone created for themselves.
        if (user.selfService) throw new StudioError(409, 'cloud.nameTaken');
        user.sid ??= newSessionId();
        state.redeemed[invite.nonce] = invite.exp;
        return user.sid;
      });
      return empty({ 'Set-Cookie': sessionCookie(config.secret, invite.sub, sid) });
    }

    if (method === 'POST' && action === 'signup') {
      if (config.signup === 'closed') throw new StudioError(403, 'cloud.signupClosed');
      const body = await input(request, 2048);
      if (
        config.signup === 'code' &&
        !sameSecret(config.secret, String(body.code ?? '').trim(), config.signupCode)
      )
        throw new StudioError(403, 'cloud.accessCode');
      const name = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
      if (!USERNAME.test(name)) throw new StudioError(400, 'cloud.username');
      const login = await hashPassword(password(body.password));
      const sid = newSessionId();
      await update(storage(), (state) => {
        if (Object.hasOwn(state.accounts, name)) throw new StudioError(409, 'cloud.nameTaken');
        assertCapacity(Object.keys(state.accounts), 100);
        state.accounts[name] = {
          profiles: [],
          projects: [],
          takes: [],
          usage: {},
          keys: {},
          selfService: true,
          cap: DEFAULT_OWN_CAP,
          ownReserved: 0,
          login,
          sid,
        };
      });
      return empty({ 'Set-Cookie': sessionCookie(config.secret, name, sid) });
    }

    if (method === 'POST' && action === 'login') {
      const body = await input(request, 2048);
      const name = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
      const given = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
      const known = ACCOUNT.test(name);
      if (known) await passwordAttempt(name);
      const { state } = await storage().workspace();
      const user = known && Object.hasOwn(state.accounts, name) ? state.accounts[name] : null;
      if (!(await checkPassword(given, user?.login))) throw new StudioError(401, 'cloud.login');
      const sid = await update(storage(), (next) => {
        passwordAccepted(next, name);
        return (next.accounts[name].sid ??= newSessionId());
      });
      return empty({ 'Set-Cookie': sessionCookie(config.secret, name, sid) });
    }

    if (method === 'POST' && action === 'signout') {
      return empty({ 'Set-Cookie': sessionCookie(config.secret, null) });
    }

    const session = sessionClaims(request, config.secret);
    if (!session) throw new StudioError(401, 'cloud.session');
    const actor = session.sub;
    const sid = session.sid ?? null;
    const db = storage();
    const read = async () => account((await db.workspace()).state, actor, sid);
    const change = (mutate, audio) =>
      update(db, (state) => mutate(account(state, actor, sid), state), audio);
    const elevenOwner = (user) => credential(actor, user, 'elevenlabs', false)?.owner ?? null;

    if (method === 'GET' && action === 'workspace') {
      const { state } = await db.workspace();
      const user = account(state, actor, sid);
      const month = currentMonth(state);
      const owner = elevenOwner(user);
      return json({
        account: { name: actor, password: Boolean(user.login), selfService: Boolean(user.selfService) },
        profiles: user.profiles.map((profile) => describeProfile(profile, owner)),
        projects: user.projects,
        takes: user.takes,
        providers: capabilities(actor, user),
        keys: Object.fromEntries(
          PROVIDERS.map((name) => {
            const sealed = user.keys?.[name];
            return [
              name,
              sealed
                ? { hint: sealed.hint, checkedAt: sealed.checkedAt }
                : { operator: Boolean(!user.selfService && credential(actor, user, name, false)) },
            ];
          }),
        ),
        own: { limit: user.cap ?? DEFAULT_OWN_CAP, reserved: user.ownReserved ?? 0 },
        budget: { month, limit: config.monthly ?? 0, reserved: state.reserved, usage: user.usage },
      });
    }

    if (method === 'PUT' && action === 'key') {
      const body = await input(request, 2048);
      const name = body.provider;
      if (!PROVIDERS.includes(name)) throw new StudioError(400, 'cloud.invalidInput');
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      if (!/^[\x21-\x7e]{16,256}$/.test(key)) throw new StudioError(400, 'cloud.keyRejected');
      // Bounded so an account cannot use Voice Suite to test other people's keys.
      await change((user) => {
        const now = Math.floor(Date.now() / 1000);
        const checks =
          user.keyChecks?.since > now - LOCK_SECONDS ? user.keyChecks : { since: now, count: 0 };
        if (checks.count >= 5) throw new StudioError(429, 'cloud.locked');
        checks.count++;
        user.keyChecks = checks;
      });
      await provider.verify(name, key);
      const sealed = sealKey(config.secret, actor, name, key);
      await change((user) => {
        user.keys ??= {};
        user.keys[name] = sealed;
      });
      return json({ provider: name, hint: sealed.hint, checkedAt: sealed.checkedAt });
    }

    if (method === 'POST' && action === 'key-test') {
      const body = await input(request);
      if (!PROVIDERS.includes(body.provider)) throw new StudioError(400, 'cloud.invalidInput');
      const user = await read();
      const cred = credential(actor, user, body.provider);
      await provider.verify(body.provider, cred.key);
      if (cred.own)
        await change((user) => {
          if (user.keys?.[body.provider]) user.keys[body.provider].checkedAt = new Date().toISOString();
        });
      return empty();
    }

    if (method === 'DELETE' && action === 'key') {
      const name = url.searchParams.get('provider');
      if (!PROVIDERS.includes(name)) throw new StudioError(400, 'cloud.invalidInput');
      const user = await read();
      const owner = user.keys?.[name]?.fingerprint;
      // Remove the voices this key created in the person's ElevenLabs account first.
      if (name === 'elevenlabs' && owner)
        await revokeVoices(
          actor,
          user,
          user.profiles.filter((profile) => profile.voiceKey === owner),
        );
      await change((user) => {
        if (user.keys) delete user.keys[name];
        if (name === 'elevenlabs' && owner)
          for (const profile of user.profiles)
            if (profile.voiceKey === owner) {
              delete profile.voice;
              delete profile.voiceKey;
              delete profile.verificationRequired;
            }
      });
      return empty();
    }

    if (method === 'PUT' && action === 'limit') {
      const body = await input(request);
      const dollars = Number(body.monthly);
      if (!Number.isFinite(dollars) || dollars < 0.5 || dollars > 1000)
        throw new StudioError(400, 'cloud.invalidInput');
      await change((user) => {
        user.cap = Math.round(dollars * 1_000_000);
      });
      return empty();
    }

    if (method === 'PUT' && action === 'password') {
      const body = await input(request, 2048);
      const next = await hashPassword(password(body.password));
      let user = await read();
      if (user.login) {
        await passwordAttempt(actor);
        user = await read();
        if (!(await checkPassword(String(body.current ?? '').slice(0, 200), user.login)))
          throw new StudioError(401, 'cloud.login');
      }
      // A new password ends every other session; this browser gets a fresh one.
      const fresh = newSessionId();
      await change((user) => {
        user.login = next;
        user.sid = fresh;
      });
      return empty({ 'Set-Cookie': sessionCookie(config.secret, actor, fresh) });
    }

    if (method === 'DELETE' && action === 'account') {
      const body = await input(request, 2048);
      let user = await read();
      if (body.confirm !== actor) throw new StudioError(400, 'cloud.invalidInput');
      if (user.login) {
        await passwordAttempt(actor);
        user = await read();
        if (!(await checkPassword(String(body.password ?? '').slice(0, 200), user.login)))
          throw new StudioError(401, 'cloud.login');
      }
      // Any revoke failure stops here, so the account is never deleted while its voices remain.
      await revokeVoices(actor, user, user.profiles);
      await update(db, (state) => {
        account(state, actor, sid);
        delete state.accounts[actor];
      });
      await db.deleteAudio(accountAssets(actor));
      return empty({ 'Set-Cookie': sessionCookie(config.secret, null) });
    }

    if (method === 'POST' && action === 'profile') {
      const form = await formData(request);
      const name = label(form.get('name'), 80);
      if (form.get('consent') !== 'own-voice') throw new StudioError(400, 'cloud.consent');
      const { bytes, seconds } = await audioFromForm(form);
      if (seconds < 3) throw new StudioError(400, 'cloud.invalidRecording');
      const profile = { id: randomUUID(), name, consentedAt: new Date().toISOString() };
      const path = assetPath(actor, profile.id + '.wav');
      await change(
        (user) => {
          assertCapacity(user.profiles, 12);
          user.profiles.unshift(profile);
        },
        { path, bytes },
      );
      return json(describeProfile(profile, null), 201);
    }

    if (method === 'POST' && action === 'project') {
      const body = await input(request);
      const name = label(body.name, 80);
      const project = { id: randomUUID(), name };
      await change((user) => {
        assertCapacity(user.projects, 40);
        user.projects.unshift(project);
      });
      return json(project, 201);
    }

    if (method === 'POST' && action === 'clone') {
      const body = await input(request);
      if (body.confirm !== true) throw new StudioError(400, 'cloud.consent');
      const cred = credential(actor, await read(), 'elevenlabs');
      const profile = await change((user, state) => {
        const item = owned(user.profiles, body.id);
        if (item.deleting || item.pending) throw new StudioError(409, 'cloud.busy');
        if (!item.voice || (item.voiceKey ?? 'operator') !== cred.owner) {
          charge(state, actor, cred, 'elevenlabs:clone', 'clone');
          item.pending = true;
        }
        return item;
      });
      if (!profile.pending) return json(describeProfile(profile, cred.owner));
      let voice;
      try {
        const recording = await db.getAudio(assetPath(actor, profile.id + '.wav'));
        if (!recording) throw new StudioError(404, 'cloud.missing');
        // A voice made with another ElevenLabs account is revoked there before it is replaced.
        if (profile.voice) {
          const previous = voiceOwnerKey(actor, await read(), profile.voiceKey);
          if (previous) await provider.revoke(previous, profile.voice);
        }
        voice = await provider.clone(cred.key, profile.name, recording);
      } catch (error) {
        await change((user) => {
          delete owned(user.profiles, profile.id).pending;
        });
        throw error;
      }
      try {
        return json(
          await change((user) => {
            const item = owned(user.profiles, profile.id);
            item.voice = voice.id;
            item.voiceKey = cred.owner;
            item.verificationRequired = voice.verificationRequired;
            delete item.pending;
            return describeProfile(item, cred.owner);
          }),
        );
      } catch (error) {
        // The provider created a voice but the workspace could not attach it.
        // Revoke that orphan before allowing another paid attempt for this profile.
        await provider.revoke(cred.key, voice.id);
        await change((user) => {
          delete owned(user.profiles, profile.id).pending;
        });
        throw error;
      }
    }

    if (method === 'DELETE' && action === 'profile') {
      const id = url.searchParams.get('id');
      const item = await change((user) => {
        const profile = owned(user.profiles, id);
        if (profile.pending) throw new StudioError(409, 'cloud.busy');
        profile.deleting = true;
        return profile;
      });
      if (item.voice) {
        try {
          await revokeVoices(actor, await read(), [item]);
        } catch (error) {
          await change((user) => {
            delete owned(user.profiles, id).deleting;
          });
          throw error;
        }
      }
      await change(
        (user) => {
          user.profiles = user.profiles.filter((profile) => profile.id !== id);
        },
        { path: assetPath(actor, item.id + '.wav') },
      );
      return empty();
    }

    if (method === 'POST' && action === 'speech') {
      const body = await input(request, 16_384);
      if (!['elevenlabs', 'openai'].includes(body.provider))
        throw new StudioError(400, 'cloud.invalidInput');
      if (body.confirm !== true) throw new StudioError(400, 'cloud.consent');
      const script = label(body.text, 1500);
      const cred = credential(actor, await read(), body.provider);
      // Refuse before paying the provider when the result could not be stored.
      if (db.audioBytes) {
        const used = await db.audioBytes(accountAssets(actor));
        const room = 2 * 1024 * 1024;
        if (used.account + room > MAX_ACCOUNT_AUDIO || used.total + room > MAX_STORED_AUDIO)
          throw new StudioError(409, 'cloud.storageLimit');
      }
      const take = {
        id: randomUUID(),
        provider: body.provider,
        createdAt: new Date().toISOString(),
        projectId: null,
        profileId: null,
        synthetic: true,
        chars: script.length,
      };
      const voiceId = await change((user, state) => {
        assertCapacity(user.takes, 120);
        if (body.projectId) take.projectId = owned(user.projects, body.projectId).id;
        let voice = OPENAI_VOICES.has(body.voice) ? body.voice : 'alloy';
        if (body.provider === 'elevenlabs') {
          const profile = owned(user.profiles, body.profileId);
          if (
            !profile.voice ||
            profile.deleting ||
            profile.verificationRequired ||
            (profile.voiceKey ?? 'operator') !== cred.owner
          )
            throw new StudioError(409, 'cloud.voiceRequired');
          voice = profile.voice;
          take.profileId = profile.id;
          take.voiceName = profile.name;
        }
        charge(
          state,
          actor,
          cred,
          body.provider + ':speech',
          body.provider + 'Speech',
          Buffer.byteLength(script) / 1000,
        );
        return voice;
      });
      const audio = await provider.speech(cred.key, take.provider, script, voiceId);
      const path = assetPath(actor, take.id + '.mp3');
      await change(
        (user) => {
          assertCapacity(user.takes, 120);
          if (take.profileId && owned(user.profiles, take.profileId).deleting)
            throw new StudioError(409, 'cloud.voiceRequired');
          user.takes.unshift(take);
        },
        { path, bytes: audio },
      );
      return json(take, 201);
    }

    if (method === 'POST' && action === 'transcribe') {
      const form = await formData(request);
      const engine = form.get('provider');
      if (!['openai', 'groq'].includes(engine)) throw new StudioError(400, 'cloud.invalidInput');
      if (form.get('confirm') !== 'true') throw new StudioError(400, 'cloud.consent');
      const cred = credential(actor, await read(), engine);
      const { bytes, seconds } = await audioFromForm(form);
      await change((_user, state) => {
        charge(
          state,
          actor,
          cred,
          engine + ':transcribe',
          engine + 'Transcribe',
          Math.max(engine === 'groq' ? 10 : 1, Math.ceil(seconds)) / 60,
        );
      });
      return json({ text: await provider.transcribe(cred.key, engine, bytes) });
    }

    if (method === 'GET' && action === 'audio') {
      const user = await read();
      const kind = url.searchParams.get('kind');
      const reference = kind === 'reference';
      const item = owned(reference ? user.profiles : user.takes, url.searchParams.get('id'));
      if (item.deleting) throw new StudioError(404, 'cloud.missing');
      const suffix = reference ? '.wav' : '.mp3';
      const file = await db.getAudio(assetPath(actor, item.id + suffix));
      if (!file) throw new StudioError(404, 'cloud.missing');
      const download = url.searchParams.get('download') === '1';
      return respondAudio(
        request,
        file,
        reference ? 'audio/wav' : 'audio/mpeg',
        `voice-suite-${item.id}${suffix}`,
        download,
      );
    }

    if (method === 'DELETE' && action === 'audio') {
      const user = await read();
      const take = owned(user.takes, url.searchParams.get('id'));
      await change(
        (user) => {
          user.takes = user.takes.filter((item) => item.id !== take.id);
        },
        { path: assetPath(actor, take.id + '.mp3') },
      );
      return empty();
    }

    throw new StudioError(404, 'cloud.missing');
  }

  return async (request) => {
    try {
      return await handle(request);
    } catch (error) {
      if (error instanceof StudioError) return json({ error: error.code }, error.status);
      // Never log request bodies, tokens, storage URLs, or provider errors.
      console.warn('[Voice Suite Cloud]', error?.name ?? 'Unknown error');
      return json({ error: 'cloud.unavailable' }, 503);
    }
  };
}
