import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCloudStudio } from '../../server/cloud/studio.mjs';
import { createInvite } from '../../server/cloud/session.mjs';
import { newWorkspace } from '../../server/cloud/store.mjs';

const origin = 'https://studio.example';
const secret = 'test-secret-'.repeat(4);

function memoryStore() {
  let state = newWorkspace();
  let version = 0;
  const media = new Map();
  return {
    async workspace() {
      return { state: structuredClone(state), revision: version };
    },
    async replaceWorkspace(next, revision, audio) {
      if (revision !== version) return false;
      state = structuredClone(next);
      version++;
      if (audio?.bytes) media.set(audio.path, Buffer.from(audio.bytes));
      if (audio && !audio.bytes) media.delete(audio.path);
      return true;
    },
    async getAudio(path) {
      return media.get(path) ?? null;
    },
    async deleteAudio(prefix) {
      for (const path of [...media.keys()]) if (path.startsWith(prefix)) media.delete(path);
    },
    media,
    raw: () => state,
  };
}

function voice() {
  const bytes = Buffer.alloc(44 + 4 * 24_000 * 2);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24);
  bytes.writeUInt32LE(48_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return new Blob([bytes], { type: 'audio/wav' });
}

test('Cloud keeps recordings private and atomically caps consented provider work', async () => {
  const calls = [];
  const env = {
    VOICE_SUITE_CLOUD_ENABLED: '1',
    VOICE_SUITE_CLOUD_SECRET: secret,
    DATABASE_URL: 'postgresql://fixture.invalid/voice-suite',
    ELEVENLABS_API_KEY: 'server-only-key',
    OPENAI_API_KEY: 'server-only-openai-key',
    GROQ_API_KEY: 'server-only-groq-key',
    VOICE_SUITE_CLOUD_BUDGET: JSON.stringify({
      monthly: 0.25,
      clone: 0.01,
      elevenlabsSpeechPer1000: 0.2,
      openaiSpeechPer1000: 0.2,
      openaiTranscribePerMinute: 0.01,
      groqTranscribePerMinute: 0.01,
    }),
  };
  const store = memoryStore();
  const studio = createCloudStudio({
    env,
    store,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/voices/add')) {
        assert.equal(init.headers['xi-api-key'], 'server-only-key');
        assert.ok(init.body.get('files') instanceof File);
        return Response.json({ voice_id: 'fixture-voice', requires_verification: false });
      }
      if (url.endsWith('/audio/transcriptions')) {
        assert.equal(init.body.get('model'), 'whisper-large-v3-turbo');
        return Response.json({ text: 'The fixture was transcribed.' });
      }
      if (url.includes('/text-to-speech/') || url.endsWith('/audio/speech')) {
        return new Response(Buffer.concat([Buffer.from([0xff, 0xfb]), Buffer.alloc(200)]));
      }
      if (url.endsWith('/voices/fixture-voice') && init.method === 'DELETE')
        return new Response(null, { status: 204 });
      throw new Error('Unexpected provider call');
    },
  });
  const send = (action, { cookie, method = 'GET', body, params = '', from = origin, range } = {}) =>
    studio(
      new Request(`${origin}/api/cloud?action=${action}${params}`, {
        method,
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(range ? { Range: range } : {}),
          ...(method !== 'GET' ? { Origin: from } : {}),
          ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
      }),
    );
  const signin = async (actor) => {
    const code = createInvite(secret, actor);
    const signed = await send('signin', { method: 'POST', body: { code } });
    assert.equal(signed.status, 204);
    assert.match(signed.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
    assert.equal((await send('signin', { method: 'POST', body: { code } })).status, 401);
    return signed.headers.get('set-cookie').split(';')[0];
  };
  const cookie = await signin('first-user');
  const outsider = await signin('other-user');
  assert.equal((await send('workspace')).status, 401);
  assert.equal(
    (
      await send('project', {
        cookie,
        method: 'POST',
        body: { name: 'csrf' },
        from: 'https://other.example',
      })
    ).status,
    403,
  );
  const form = new FormData();
  form.set('name', 'Synthetic QA voice');
  form.set('audio', voice(), 'test.wav');
  assert.equal((await send('profile', { cookie, method: 'POST', body: form })).status, 400);
  form.set('consent', 'own-voice');
  const saved = await send('profile', { cookie, method: 'POST', body: form });
  assert.equal(saved.status, 201);
  const profile = await saved.json();
  const again = createCloudStudio({
    env,
    store,
    fetchImpl: () => {
      throw new Error();
    },
  });
  assert.equal(
    (
      await again(
        new Request(origin + '/api/cloud?action=workspace', { headers: { Cookie: cookie } }),
      )
    ).status,
    200,
  );
  assert.equal(
    (await send('audio', { cookie: outsider, params: `&kind=reference&id=${profile.id}` })).status,
    404,
  );
  const prefix = await send('audio', {
    cookie,
    params: `&kind=reference&id=${profile.id}`,
    range: 'bytes=0-3',
  });
  assert.equal(prefix.status, 206);
  assert.match(prefix.headers.get('content-range'), /^bytes 0-3\//);
  assert.equal(await prefix.text(), 'RIFF');
  assert.equal(calls.length, 0);
  const project = await (
    await send('project', { cookie, method: 'POST', body: { name: 'QA project' } })
  ).json();
  const cloned = await send('clone', {
    cookie,
    method: 'POST',
    body: { id: profile.id, confirm: true },
  });
  assert.equal((await cloned.json()).clone, 'ready');
  const transcript = async () => {
    const form = new FormData();
    form.set('provider', 'groq');
    form.set('confirm', 'true');
    form.set('audio', voice(), 'test.wav');
    return send('transcribe', { cookie, method: 'POST', body: form });
  };
  assert.equal((await (await transcript()).json()).text, 'The fixture was transcribed.');
  const speech = {
    provider: 'elevenlabs',
    text: 'x'.repeat(950),
    profileId: profile.id,
    projectId: project.id,
    confirm: true,
  };
  const generated = await Promise.all([
    send('speech', { cookie, method: 'POST', body: speech }),
    send('speech', { cookie, method: 'POST', body: speech }),
  ]);
  assert.deepEqual(generated.map((result) => result.status).sort(), [201, 402]);
  const take = await generated.find((result) => result.status === 201).json();
  assert.equal(take.projectId, project.id);
  const exportFile = await send('audio', { cookie, params: `&id=${take.id}&download=1` });
  assert.match(exportFile.headers.get('content-disposition'), /^attachment/);
  assert.match(Buffer.from(await exportFile.arrayBuffer()).toString('latin1'), /Synthetic speech/);
  const openai = await send('speech', {
    cookie,
    method: 'POST',
    body: { text: 'Short preset take.', provider: 'openai', confirm: true },
  });
  assert.equal(openai.status, 201);
  assert.equal(
    (await send('profile', { cookie, method: 'DELETE', params: `&id=${profile.id}` })).status,
    204,
  );
  const response = await send('workspace', { cookie });
  const workspace = await response.text();
  assert.match(workspace, /"profiles":\[\]/);
  assert.doesNotMatch(workspace, /server-only|fixture-voice/);
  assert.equal(calls.length, 5);
});

test('provider keys never enable Cloud without explicit deployment configuration', async () => {
  const studio = createCloudStudio({ env: { ELEVENLABS_API_KEY: 'unused' }, store: memoryStore() });
  const response = await studio(new Request(origin + '/api/cloud'));
  assert.deepEqual(await response.json(), {
    configured: false,
    authenticated: false,
    signup: 'closed',
  });
  const src = await readFile(new URL('../../vercel.json', import.meta.url), 'utf8');
  assert.ok(JSON.parse(src).functions['api/cloud.mjs']);
});

function client(studio) {
  return (action, { cookie, method = 'GET', body, params = '', from = origin } = {}) =>
    studio(
      new Request(`${origin}/api/cloud?action=${action}${params}`, {
        method,
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(method !== 'GET' ? { Origin: from } : {}),
          ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
      }),
    );
}

test('self-service accounts clone with their own encrypted ElevenLabs key under their own limit', async () => {
  const calls = [];
  const env = {
    VOICE_SUITE_CLOUD_ENABLED: '1',
    VOICE_SUITE_CLOUD_SECRET: secret,
    DATABASE_URL: 'postgresql://fixture.invalid/voice-suite',
    VOICE_SUITE_CLOUD_SIGNUP_CODE: 'studio-access-42',
    // Operator keys exist but self-service accounts must never spend them.
    ELEVENLABS_API_KEY: 'operator-elevenlabs-key',
    VOICE_SUITE_CLOUD_BUDGET: JSON.stringify({ monthly: 10, clone: 0.01, elevenlabsSpeechPer1000: 0.3 }),
  };
  const ownKey = 'sk_own_elevenlabs_key_1234567890abcd';
  const store = memoryStore();
  const studio = createCloudStudio({
    env,
    store,
    fetchImpl: async (url, init) => {
      const key = init.headers['xi-api-key'] ?? init.headers.Authorization;
      calls.push({ url, key, method: init.method ?? 'GET' });
      assert.notEqual(key, 'operator-elevenlabs-key');
      if (url.endsWith('/models'))
        return key === ownKey ? Response.json([]) : new Response(null, { status: 401 });
      if (url.endsWith('/voices/add')) return Response.json({ voice_id: 'own-voice-1' });
      if (url.includes('/text-to-speech/own-voice-1'))
        return new Response(Buffer.concat([Buffer.from([0xff, 0xfb]), Buffer.alloc(300)]));
      if (url.endsWith('/voices/own-voice-1') && init.method === 'DELETE')
        return new Response(null, { status: 200 });
      throw new Error('Unexpected provider call ' + url);
    },
  });
  const send = client(studio);
  assert.equal((await (await send('status')).json()).signup, 'code');
  const account = { username: 'Narrator-One', password: 'correct horse battery', code: 'wrong-code' };
  assert.equal((await send('signup', { method: 'POST', body: account })).status, 403);
  account.code = 'studio-access-42';
  assert.equal(
    (await send('signup', { method: 'POST', body: { ...account, password: 'short' } })).status,
    400,
  );
  const created = await send('signup', { method: 'POST', body: account });
  assert.equal(created.status, 204);
  assert.equal((await send('signup', { method: 'POST', body: account })).status, 409);
  assert.equal(
    (
      await send('login', {
        method: 'POST',
        body: { username: 'narrator-one', password: 'not the password' },
      })
    ).status,
    401,
  );
  const login = await send('login', {
    method: 'POST',
    body: { username: 'narrator-one', password: account.password },
  });
  assert.equal(login.status, 204);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  let workspace = await (await send('workspace', { cookie })).json();
  assert.deepEqual(workspace.providers, { clone: false, speech: [], transcription: [] });
  assert.deepEqual(workspace.keys.elevenlabs, { operator: false });

  const rejected = await send('key', {
    cookie,
    method: 'PUT',
    body: { provider: 'elevenlabs', key: 'sk_wrong_key_000000000000' },
  });
  assert.deepEqual([rejected.status, (await rejected.json()).error], [400, 'cloud.keyRejected']);
  const connected = await send('key', {
    cookie,
    method: 'PUT',
    body: { provider: 'elevenlabs', key: ownKey },
  });
  assert.equal((await connected.json()).hint, 'abcd');
  const stored = JSON.stringify(store.raw());
  assert.doesNotMatch(stored, new RegExp(ownKey));
  assert.doesNotMatch(stored, /correct horse/);

  workspace = await (await send('workspace', { cookie })).json();
  assert.equal(workspace.providers.clone, true);
  assert.deepEqual(workspace.providers.speech, ['elevenlabs']);
  assert.doesNotMatch(JSON.stringify(workspace), new RegExp(ownKey));

  const form = new FormData();
  form.set('name', 'My narration voice');
  form.set('consent', 'own-voice');
  form.set('audio', voice(), 'reference.wav');
  const profile = await (await send('profile', { cookie, method: 'POST', body: form })).json();
  const project = await (
    await send('project', { cookie, method: 'POST', body: { name: 'Audiobook' } })
  ).json();
  const cloned = await send('clone', {
    cookie,
    method: 'POST',
    body: { id: profile.id, confirm: true },
  });
  assert.equal((await cloned.json()).clone, 'ready');

  // A tiny limit stops paid work before any provider request is sent.
  assert.equal(
    (await send('limit', { cookie, method: 'PUT', body: { monthly: 0.1 } })).status,
    400,
  );
  assert.equal((await send('limit', { cookie, method: 'PUT', body: { monthly: 0.5 } })).status, 204);
  const speech = {
    provider: 'elevenlabs',
    text: 'Chapter one. '.repeat(100),
    profileId: profile.id,
    projectId: project.id,
    confirm: true,
  };
  const take = await (await send('speech', { cookie, method: 'POST', body: speech })).json();
  assert.equal(take.projectId, project.id);
  const before = calls.length;
  const capped = await send('speech', {
    cookie,
    method: 'POST',
    body: { ...speech, text: 'x'.repeat(1500) },
  });
  assert.deepEqual([capped.status, (await capped.json()).error], [402, 'cloud.userBudget']);
  assert.equal(calls.length, before);

  // Another account sees none of this, and cannot read the take.
  const other = await send('signup', {
    method: 'POST',
    body: { username: 'second', password: 'another long password', code: 'studio-access-42' },
  });
  const otherCookie = other.headers.get('set-cookie').split(';')[0];
  assert.equal((await send('audio', { cookie: otherCookie, params: `&id=${take.id}` })).status, 404);
  assert.deepEqual((await (await send('workspace', { cookie: otherCookie })).json()).takes, []);

  // Reopening later: a fresh handler over the same store still has the voice, project and take.
  const later = client(createCloudStudio({ env, store, fetchImpl: () => Promise.reject(new Error()) }));
  const reopened = await (await later('workspace', { cookie })).json();
  assert.equal(reopened.profiles[0].clone, 'ready');
  assert.equal(reopened.projects[0].name, 'Audiobook');
  assert.equal(reopened.takes[0].id, take.id);
  const download = await later('audio', { cookie, params: `&id=${take.id}&download=1` });
  assert.match(download.headers.get('content-disposition'), /^attachment/);

  // Disconnecting the key revokes the voice it created and stops cloning.
  assert.equal(
    (await send('key', { cookie, method: 'DELETE', params: '&provider=elevenlabs' })).status,
    204,
  );
  assert.ok(calls.some((call) => call.method === 'DELETE' && call.url.endsWith('/own-voice-1')));
  workspace = await (await send('workspace', { cookie })).json();
  assert.equal(workspace.providers.clone, false);
  assert.equal(workspace.profiles[0].clone, 'none');

  // Account deletion requires the password and removes every stored file.
  assert.equal(
    (
      await send('account', {
        cookie,
        method: 'DELETE',
        body: { confirm: 'narrator-one', password: 'wrong password!' },
      })
    ).status,
    401,
  );
  const deleted = await send('account', {
    cookie,
    method: 'DELETE',
    body: { confirm: 'narrator-one', password: account.password },
  });
  assert.equal(deleted.status, 204);
  assert.equal((await send('workspace', { cookie })).status, 401);
  assert.ok([...store.media.keys()].every((path) => !path.includes('/narrator-one/')));
});

test('repeated wrong passwords lock the account temporarily', async () => {
  const env = {
    VOICE_SUITE_CLOUD_ENABLED: '1',
    VOICE_SUITE_CLOUD_SECRET: secret,
    DATABASE_URL: 'postgresql://fixture.invalid/voice-suite',
    VOICE_SUITE_CLOUD_SIGNUP: 'open',
  };
  const send = client(createCloudStudio({ env, store: memoryStore() }));
  const body = { username: 'locked-out', password: 'the right password' };
  assert.equal((await send('signup', { method: 'POST', body })).status, 204);
  for (let attempt = 0; attempt < 10; attempt++)
    assert.equal(
      (await send('login', { method: 'POST', body: { ...body, password: 'wrong guess ' + attempt } }))
        .status,
      401,
    );
  assert.equal((await send('login', { method: 'POST', body })).status, 429);
});

test('sign-up stays closed without an operator policy', async () => {
  const env = {
    VOICE_SUITE_CLOUD_ENABLED: '1',
    VOICE_SUITE_CLOUD_SECRET: secret,
    DATABASE_URL: 'postgresql://fixture.invalid/voice-suite',
  };
  const send = client(createCloudStudio({ env, store: memoryStore() }));
  const response = await send('signup', {
    method: 'POST',
    body: { username: 'someone', password: 'a long password here' },
  });
  assert.deepEqual([response.status, (await response.json()).error], [403, 'cloud.signupClosed']);
});

test('an invited account can set a password and sign in with it later', async () => {
  const env = {
    VOICE_SUITE_CLOUD_ENABLED: '1',
    VOICE_SUITE_CLOUD_SECRET: secret,
    DATABASE_URL: 'postgresql://fixture.invalid/voice-suite',
  };
  const send = client(createCloudStudio({ env, store: memoryStore() }));
  const invited = await send('signin', {
    method: 'POST',
    body: { code: createInvite(secret, 'ab') },
  });
  const cookie = invited.headers.get('set-cookie').split(';')[0];
  const body = { password: 'invited user password' };
  assert.equal((await send('password', { cookie, method: 'PUT', body })).status, 204);
  assert.equal(
    (await send('password', { cookie, method: 'PUT', body: { password: 'a second password!' } }))
      .status,
    401,
    'changing an existing password needs the current one',
  );
  const login = await send('login', { method: 'POST', body: { username: 'AB', ...body } });
  assert.equal(login.status, 204);
});

test('key submissions are rate limited per account', async () => {
  const env = {
    VOICE_SUITE_CLOUD_ENABLED: '1',
    VOICE_SUITE_CLOUD_SECRET: secret,
    DATABASE_URL: 'postgresql://fixture.invalid/voice-suite',
    VOICE_SUITE_CLOUD_SIGNUP: 'open',
  };
  let checks = 0;
  const send = client(
    createCloudStudio({
      env,
      store: memoryStore(),
      fetchImpl: async () => {
        checks++;
        return new Response(null, { status: 401 });
      },
    }),
  );
  const created = await send('signup', {
    method: 'POST',
    body: { username: 'key-tester', password: 'long enough password' },
  });
  const cookie = created.headers.get('set-cookie').split(';')[0];
  const statuses = [];
  for (let attempt = 0; attempt < 6; attempt++)
    statuses.push(
      (
        await send('key', {
          cookie,
          method: 'PUT',
          body: { provider: 'openai', key: `sk-guess-${attempt}-0000000000000` },
        })
      ).status,
    );
  assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429]);
  assert.equal(checks, 5);
});

const baseEnv = {
  VOICE_SUITE_CLOUD_ENABLED: '1',
  VOICE_SUITE_CLOUD_SECRET: secret,
  DATABASE_URL: 'postgresql://fixture.invalid/voice-suite',
  VOICE_SUITE_CLOUD_SIGNUP: 'open',
};
const cookieOf = (response) => response.headers.get('set-cookie').split(';')[0];

test('an invitation never opens an account someone created for themselves', async () => {
  const send = client(createCloudStudio({ env: baseEnv, store: memoryStore() }));
  await send('signup', { method: 'POST', body: { username: 'alice', password: 'squatter password' } });
  const redeemed = await send('signin', {
    method: 'POST',
    body: { code: createInvite(secret, 'alice') },
  });
  assert.deepEqual([redeemed.status, (await redeemed.json()).error], [409, 'cloud.nameTaken']);
});

test('deleting an account or changing its password ends earlier sessions', async () => {
  const send = client(createCloudStudio({ env: baseEnv, store: memoryStore() }));
  const body = { username: 'dave', password: 'first dave password' };
  const old = cookieOf(await send('signup', { method: 'POST', body }));
  const other = cookieOf(await send('login', { method: 'POST', body }));
  const changed = await send('password', {
    cookie: old,
    method: 'PUT',
    body: { current: body.password, password: 'second dave password' },
  });
  assert.equal(changed.status, 204);
  const fresh = cookieOf(changed);
  assert.equal((await send('workspace', { cookie: other })).status, 401);
  assert.equal((await send('workspace', { cookie: old })).status, 401);
  assert.equal((await send('workspace', { cookie: fresh })).status, 200);
  const deleted = await send('account', {
    cookie: fresh,
    method: 'DELETE',
    body: { confirm: 'dave', password: 'second dave password' },
  });
  assert.equal(deleted.status, 204);
  await send('signup', { method: 'POST', body: { username: 'dave', password: 'new owner password' } });
  assert.equal((await send('workspace', { cookie: fresh })).status, 401);
});

test('parallel password guesses cannot pass the attempt limit', async () => {
  const send = client(createCloudStudio({ env: baseEnv, store: memoryStore() }));
  const body = { username: 'carol', password: 'carol real password' };
  await send('signup', { method: 'POST', body });
  const guesses = await Promise.all(
    Array.from({ length: 30 }, (_, n) =>
      send('login', { method: 'POST', body: { ...body, password: 'guess number ' + n } }),
    ),
  );
  let checked = guesses.filter((response) => response.status === 401).length;
  // Keep guessing one at a time until the window closes: still no more than ten checks in total.
  for (let n = 0; n < 15; n++) {
    const status = (
      await send('login', { method: 'POST', body: { ...body, password: 'late guess ' + n } })
    ).status;
    if (status === 429) break;
    if (status === 401) checked++;
  }
  assert.ok(checked <= 10, `${checked} guesses reached the password check`);
  assert.equal((await send('login', { method: 'POST', body })).status, 429);
});

test('voices are revoked with the key that created them', async () => {
  const revoked = [];
  const env = {
    ...baseEnv,
    VOICE_SUITE_CLOUD_SIGNUP: '',
    ELEVENLABS_API_KEY: 'operator-elevenlabs-key',
    VOICE_SUITE_CLOUD_BUDGET: JSON.stringify({ monthly: 5, clone: 0.01 }),
  };
  let created = 0;
  const send = client(
    createCloudStudio({
      env,
      store: memoryStore(),
      fetchImpl: async (url, init) => {
        const key = init.headers['xi-api-key'];
        if (url.endsWith('/models')) return Response.json([]);
        if (url.endsWith('/voices/add')) return Response.json({ voice_id: `voice-${++created}-x` });
        if (init.method === 'DELETE') {
          revoked.push([key, url.split('/').pop()]);
          return new Response(null, { status: 200 });
        }
        throw new Error('Unexpected provider call ' + url);
      },
    }),
  );
  const cookie = cookieOf(
    await send('signin', { method: 'POST', body: { code: createInvite(secret, 'invitee') } }),
  );
  const form = new FormData();
  form.set('name', 'Invitee voice');
  form.set('consent', 'own-voice');
  form.set('audio', voice(), 'reference.wav');
  const profile = await (await send('profile', { cookie, method: 'POST', body: form })).json();
  await send('clone', { cookie, method: 'POST', body: { id: profile.id, confirm: true } });
  await send('key', {
    cookie,
    method: 'PUT',
    body: { provider: 'elevenlabs', key: 'sk_own_key_for_invitee_000000' },
  });
  // Re-cloning with the person's own key first revokes the operator-owned voice.
  await send('clone', { cookie, method: 'POST', body: { id: profile.id, confirm: true } });
  assert.deepEqual(revoked, [['operator-elevenlabs-key', 'voice-1-x']]);
  const deleted = await send('account', {
    cookie,
    method: 'DELETE',
    body: { confirm: 'invitee' },
  });
  assert.equal(deleted.status, 204);
  assert.deepEqual(revoked.at(-1), ['sk_own_key_for_invitee_000000', 'voice-2-x']);
});

test('speech is refused before the provider call when storage is full', async () => {
  let calls = 0;
  const store = memoryStore();
  store.audioBytes = async () => ({ account: 23 * 1024 * 1024, total: 30 * 1024 * 1024 });
  const send = client(
    createCloudStudio({
      env: baseEnv,
      store,
      fetchImpl: async () => {
        calls++;
        return Response.json([]);
      },
    }),
  );
  const cookie = cookieOf(
    await send('signup', { method: 'POST', body: { username: 'full', password: 'full account pw' } }),
  );
  await send('key', {
    cookie,
    method: 'PUT',
    body: { provider: 'openai', key: 'sk-openai-key-for-full-account' },
  });
  const before = calls;
  const response = await send('speech', {
    cookie,
    method: 'POST',
    body: { provider: 'openai', text: 'Hello.', confirm: true },
  });
  assert.deepEqual([response.status, (await response.json()).error], [409, 'cloud.storageLimit']);
  assert.equal(calls, before);
});

test('sign-in attempts for unknown names never write the workspace', async () => {
  const store = memoryStore();
  let writes = 0;
  const replace = store.replaceWorkspace;
  store.replaceWorkspace = (...args) => {
    writes++;
    return replace(...args);
  };
  const send = client(createCloudStudio({ env: baseEnv, store }));
  for (let n = 0; n < 5; n++)
    assert.equal(
      (await send('login', { method: 'POST', body: { username: 'nobody-' + n, password: 'x'.repeat(12) } }))
        .status,
      401,
    );
  assert.equal(writes, 0);
});
