import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmDialog } from '@/features/clone/confirm-dialog';
import { prepareCloudRecording } from './audio';
import { RecordingInput } from './recording-input';

type Provider = 'elevenlabs' | 'openai' | 'groq';
const PROVIDERS: Provider[] = ['elevenlabs', 'openai', 'groq'];
const providerName: Record<Provider, string> = {
  elevenlabs: 'ElevenLabs',
  openai: 'OpenAI',
  groq: 'Groq',
};
const providerUse: Record<Provider, string> = {
  elevenlabs: 'studioCloud.elevenlabsUse',
  openai: 'studioCloud.openaiUse',
  groq: 'studioCloud.groqUse',
};
const keyPage: Record<Provider, string> = {
  elevenlabs: 'https://elevenlabs.io/app/settings/api-keys',
  openai: 'https://platform.openai.com/api-keys',
  groq: 'https://console.groq.com/keys',
};
const OPENAI_VOICES = ['alloy', 'coral', 'nova', 'onyx', 'sage', 'shimmer'] as const;

type Profile = { id: string; name: string; clone: 'ready' | 'none' | 'pending' | 'verification' };
type Project = { id: string; name: string };
type Take = {
  id: string;
  provider: Provider;
  createdAt: string;
  projectId: string | null;
  voiceName?: string;
};
type KeyState = { hint?: string; checkedAt?: string; operator?: boolean };
type Workspace = {
  account: { name: string; password: boolean; selfService: boolean };
  profiles: Profile[];
  projects: Project[];
  takes: Take[];
  providers: { clone: boolean; speech: Provider[]; transcription: Provider[] };
  keys: Record<Provider, KeyState>;
  own: { limit: number; reserved: number };
  budget: {
    month: string;
    limit: number;
    reserved: number;
    usage: Record<string, { calls: number }>;
  };
};

const apiUrl = (action: string, params: Record<string, string> = {}) =>
  `/api/cloud?${new URLSearchParams({ action, ...params })}`;

class CloudFailure extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

async function cloud<T>(
  action: string,
  init?: RequestInit,
  params?: Record<string, string>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(apiUrl(action, params), {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      // Every Cloud request is bounded: provider work finishes or fails within a minute.
      signal: AbortSignal.timeout(65_000),
    });
  } catch {
    throw new CloudFailure('cloud.network', 0);
  }
  if (response.status === 204) return undefined as T;
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null)
    throw new CloudFailure(result?.error ?? 'cloud.unavailable', response.status);
  return result as T;
}

const send = (body: object, method = 'POST'): RequestInit => ({
  method,
  body: JSON.stringify(body),
  headers: { 'Content-Type': 'application/json' },
});

const actionErrors: Record<string, string> = {
  'cloud.invite': 'studioSetup.codeExpired',
  'cloud.session': 'studioSetup.reconnect',
  'cloud.budget': 'studioCloud.budgetReached',
  'cloud.userBudget': 'studioCloud.userBudget',
  'cloud.voiceRequired': 'studioCloud.cloneNeeded',
  'cloud.invalidRecording': 'studioCloud.invalidRecording',
  'cloud.consent': 'studioCloud.ownVoice',
  'cloud.providerUnavailable': 'studioCloud.notConnected',
  'cloud.providerFailed': 'studioCloud.providerFailed',
  'cloud.providerBusy': 'studioCloud.providerFailed',
  'cloud.keyRejected': 'settings.llmp_err_auth',
  'cloud.storageLimit': 'studioCloud.storageLimit',
  'cloud.busy': 'preferences.loading',
  'cloud.invalidInput': 'studioCloud.invalidInput',
  'cloud.missing': 'studioCloud.missing',
  'cloud.signupClosed': 'studioCloud.signupClosed',
  'cloud.accessCode': 'studioCloud.accessCodeWrong',
  'cloud.username': 'studioCloud.usernameRule',
  'cloud.nameTaken': 'studioCloud.nameTaken',
  'cloud.weakPassword': 'studioCloud.weakPassword',
  'cloud.login': 'studioCloud.login',
  'cloud.locked': 'studioCloud.locked',
  'cloud.unavailable': 'studioCloud.unconfigured',
  'cloud.network': 'tts_errors.backend_unreachable',
};

const PREFERENCE = 'voice-suite.cloud-provider.';

/** The provider a person last chose for each task, kept in this browser only. */
function remembered(task: string, fallback: Provider): Provider {
  try {
    const value = localStorage.getItem(PREFERENCE + task);
    return PROVIDERS.includes(value as Provider) ? (value as Provider) : fallback;
  } catch {
    return fallback;
  }
}

function remember(task: string, provider: Provider) {
  try {
    localStorage.setItem(PREFERENCE + task, provider);
  } catch {
    // The choice still applies for this visit.
  }
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-5">
      <h2 className="text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1 text-sm">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function CloudWorkspace() {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<'loading' | 'unavailable' | 'signin' | 'ready'>('loading');
  const [signup, setSignup] = useState<'open' | 'code' | 'closed'>('closed');
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [ownVoice, setOwnVoice] = useState(false);
  const [shareWithProviders, setShareWithProviders] = useState(false);
  const [profileId, setProfileId] = useState('');
  const [deleteProfile, setDeleteProfile] = useState<Profile | null>(null);
  const [deleteTake, setDeleteTake] = useState<Take | null>(null);
  const [disconnect, setDisconnect] = useState<Provider | null>(null);
  const [script, setScript] = useState('');
  const [speechProvider, setSpeechProvider] = useState<Provider>(() =>
    remembered('speech', 'elevenlabs'),
  );
  const [openaiVoice, setOpenaiVoice] = useState<(typeof OPENAI_VOICES)[number]>('alloy');
  const [transcriptionProvider, setTranscriptionProvider] = useState<Provider>(() =>
    remembered('transcription', 'groq'),
  );
  useEffect(() => remember('speech', speechProvider), [speechProvider]);
  useEffect(() => remember('transcription', transcriptionProvider), [transcriptionProvider]);
  const [selectedTakeId, setSelectedTakeId] = useState('');
  const [projectName, setProjectName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [transcript, setTranscript] = useState('');
  const profile = workspace?.profiles.find((voice) => voice.id === profileId);
  const selectedProjectTakes =
    workspace?.takes.filter((item) => !projectId || item.projectId === projectId) ?? [];
  const take =
    selectedProjectTakes.find((item) => item.id === selectedTakeId) ?? selectedProjectTakes[0];

  const load = useCallback(async () => {
    const status = await cloud<{
      configured: boolean;
      authenticated: boolean;
      signup?: 'open' | 'code' | 'closed';
    }>('status');
    setSignup(status.signup ?? 'closed');
    if (!status.configured || !status.authenticated) {
      setWorkspace(null);
      setStatus(status.configured ? 'signin' : 'unavailable');
      return;
    }
    const next = await cloud<Workspace>('workspace');
    setWorkspace(next);
    setProfileId((current) =>
      next.profiles.some((voice) => voice.id === current) ? current : (next.profiles[0]?.id ?? ''),
    );
    setSpeechProvider((current) =>
      next.providers.speech.includes(current)
        ? current
        : (next.providers.speech[0] ?? 'elevenlabs'),
    );
    setTranscriptionProvider((current) =>
      next.providers.transcription.includes(current)
        ? current
        : (next.providers.transcription[0] ?? 'groq'),
    );
    setStatus('ready');
  }, []);

  const report = useCallback((failure: unknown) => {
    const code = failure instanceof CloudFailure ? failure.code : '';
    const message = failure instanceof Error ? failure.message : '';
    setError(
      actionErrors[code] ??
        (message === 'studioCloud.invalidRecording' ? message : 'studioCloud.providerFailed'),
    );
    if (
      failure instanceof CloudFailure &&
      failure.status === 401 &&
      !['cloud.invite', 'cloud.login'].includes(code)
    ) {
      setStatus('signin');
      setWorkspace(null);
    }
  }, []);

  useEffect(() => {
    void load().catch((error) => {
      setStatus('unavailable');
      report(error);
    });
  }, [load, report]);

  const run = async (task: () => Promise<unknown>, refresh = true, done = '') => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await task();
      if (refresh) await load();
      if (done) setNotice(done);
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  };

  const messages = (
    <>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {t(error)}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {t(notice)}
        </p>
      )}
    </>
  );
  if (status === 'loading') return <p role="status">{t('common.loading')}</p>;
  if (status === 'unavailable')
    return (
      <Block title={t('studioCloud.title')}>
        <p className="text-sm text-muted-foreground">{t('studioCloud.unconfigured')}</p>
        {messages}
        <Button variant="outline" disabled={busy} onClick={() => void run(load, false)}>
          {t('backend.retry')}
        </Button>
      </Block>
    );
  if (status === 'signin' || !workspace)
    return <SignIn signup={signup} busy={busy} run={run} messages={messages} />;

  const money = (micros: number) =>
    new Intl.NumberFormat(i18n.language, { style: 'currency', currency: 'USD' }).format(
      micros / 1_000_000,
    );
  const ownKeys = PROVIDERS.some((name) => workspace.keys[name]?.hint);
  const cloneDisabled =
    !profile || profile.clone === 'ready' || profile.clone === 'pending' || !shareWithProviders;
  const speechAllowed = workspace.providers.speech.includes(speechProvider);
  const canTranscribe = workspace.providers.transcription.includes(transcriptionProvider);

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">{t('studioCloud.title')}</h1>
          <p className="text-sm text-muted-foreground">{workspace.account.name}</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await cloud('signout', send({}));
              setRecording(null);
              setShareWithProviders(false);
              setOwnVoice(false);
              setScript('');
              setTranscript('');
            })
          }
        >
          {t('account.sign_out')}
        </Button>
      </header>
      <p className="text-sm text-muted-foreground" role="status">
        {ownKeys &&
          t('studioCloud.ownSpend', {
            used: money(workspace.own.reserved),
            limit: money(workspace.own.limit),
          })}
        {ownKeys && workspace.budget.limit > 0 && ' · '}
        {workspace.budget.limit > 0 &&
          !workspace.account.selfService &&
          t('studioCloud.budget', {
            used: money(workspace.budget.reserved),
            limit: money(workspace.budget.limit),
          })}
      </p>
      {messages}
      <Providers
        workspace={workspace}
        busy={busy}
        run={run}
        onDisconnect={setDisconnect}
        money={money}
      />
      <Block title={t('clone.reference_audio')}>
        <p className="text-xs text-muted-foreground">{t('studioCloud.cloneHint')}</p>
        <RecordingInput
          file={recording}
          disabled={busy}
          onFile={(file) => {
            setRecording(file);
            setOwnVoice(false);
          }}
        />
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!recording || !ownVoice) return;
            void run(async () => {
              const form = new FormData();
              form.set('audio', await prepareCloudRecording(recording));
              form.set('name', name);
              form.set('consent', 'own-voice');
              const profile = await cloud<Profile>('profile', { method: 'POST', body: form });
              setProfileId(profile.id);
              setName('');
              setOwnVoice(false);
            });
          }}
          className="space-y-3"
        >
          <Field label={t('clone.profile_name')}>
            <Input
              required
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={ownVoice}
              onChange={(event) => setOwnVoice(event.target.checked)}
            />
            {t('studioCloud.ownVoice')}
          </label>
          <Button disabled={busy || !recording || !ownVoice} type="submit">
            {t('clone.save')}
          </Button>
        </form>
      </Block>
      <Block title={t('clone.saved_profiles')}>
        <div className="flex flex-wrap gap-2">
          {workspace.profiles.map((item) => (
            <Button
              key={item.id}
              size="sm"
              variant={profileId === item.id ? 'secondary' : 'outline'}
              aria-pressed={profileId === item.id}
              onClick={() => setProfileId(item.id)}
            >
              {item.name}
            </Button>
          ))}
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={shareWithProviders}
            onChange={(event) => setShareWithProviders(event.target.checked)}
          />
          {t('studioCloud.providerConsent')}
        </label>
        {profile && (
          <div className="space-y-2">
            <audio
              controls
              className="w-full"
              src={apiUrl('audio', { kind: 'reference', id: profile.id })}
              aria-label={profile.name}
            />
            <p className="text-xs text-muted-foreground">
              {t(
                profile.clone === 'verification'
                  ? 'studioCloud.verification'
                  : profile.clone === 'ready'
                    ? 'studioCloud.cloneReady'
                    : workspace.providers.clone
                      ? 'studioCloud.cloneNeeded'
                      : 'studioCloud.connectToClone',
              )}
            </p>
            <div className="flex flex-wrap gap-2">
              {workspace.providers.clone && profile.clone !== 'ready' && (
                <Button
                  disabled={busy || cloneDisabled}
                  onClick={() =>
                    void run(() => cloud('clone', send({ id: profile.id, confirm: true })))
                  }
                >
                  {t('nav.clone')} · ElevenLabs
                </Button>
              )}
              <Button
                variant="ghost"
                disabled={busy || profile.clone === 'pending'}
                onClick={() => setDeleteProfile(profile)}
              >
                {t('common.delete')}
              </Button>
            </div>
          </div>
        )}
      </Block>
      <Block title={t('projects.title')}>
        <div className="flex flex-wrap gap-2">
          {workspace.projects.map((item) => (
            <Button
              key={item.id}
              size="sm"
              variant={projectId === item.id ? 'secondary' : 'outline'}
              aria-pressed={projectId === item.id}
              onClick={() => setProjectId(projectId === item.id ? '' : item.id)}
            >
              {item.name}
            </Button>
          ))}
        </div>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              const project = await cloud<Project>('project', send({ name: projectName }));
              setProjectId(project.id);
              setProjectName('');
            });
          }}
        >
          <Input
            aria-label={t('projects.title')}
            className="max-w-xs"
            required
            maxLength={80}
            value={projectName}
            onChange={(e) => setProjectName(e.target.value)}
          />
          <Button type="submit" variant="outline" disabled={busy}>
            {t('common.save')}
          </Button>
        </form>
      </Block>
      <Block title={t('sidebarTools.tts')}>
        <div className="flex flex-wrap gap-2">
          {workspace.providers.speech.map((engine) => (
            <Button
              key={engine}
              size="sm"
              variant={speechProvider === engine ? 'secondary' : 'outline'}
              aria-pressed={speechProvider === engine}
              onClick={() => setSpeechProvider(engine)}
            >
              {providerName[engine]}
            </Button>
          ))}
        </div>
        {speechProvider === 'elevenlabs' && profile && (
          <p className="text-xs text-muted-foreground">
            {profile.name} ·{' '}
            {t(profile.clone === 'ready' ? 'studioCloud.cloneReady' : 'studioCloud.cloneNeeded')}
          </p>
        )}
        {speechProvider === 'openai' && (
          <div className="flex flex-wrap gap-2">
            {OPENAI_VOICES.map((option) => (
              <Button
                key={option}
                size="xs"
                variant={openaiVoice === option ? 'secondary' : 'ghost'}
                aria-pressed={openaiVoice === option}
                onClick={() => setOpenaiVoice(option)}
              >
                {option}
              </Button>
            ))}
          </div>
        )}
        <Textarea
          rows={5}
          aria-label={t('sidebarTools.tts')}
          maxLength={1500}
          value={script}
          onChange={(event) => setScript(event.target.value)}
        />
        {!speechAllowed && (
          <p className="text-sm text-muted-foreground">{t('studioCloud.notConnected')}</p>
        )}
        <Button
          disabled={
            busy ||
            !speechAllowed ||
            !script.trim() ||
            !shareWithProviders ||
            (speechProvider === 'elevenlabs' && profile?.clone !== 'ready')
          }
          onClick={() =>
            void run(async () => {
              const take = await cloud<Take>(
                'speech',
                send({
                  text: script,
                  provider: speechProvider,
                  profileId,
                  projectId,
                  voice: openaiVoice,
                  confirm: true,
                }),
              );
              setSelectedTakeId(take.id);
            })
          }
        >
          {t(busy ? 'preferences.loading' : 'studioCloud.generate')}
        </Button>
        {take && (
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              {t('studioCloud.synthetic')} · {providerName[take.provider]}
              {take.voiceName ? ` · ${take.voiceName}` : ''}
            </p>
            <audio
              className="w-full"
              controls
              src={apiUrl('audio', { id: take.id })}
              aria-label={t('common.play')}
            />
            <div className="flex flex-wrap gap-2">
              <a
                className={buttonVariants({ variant: 'outline' })}
                href={apiUrl('audio', { id: take.id, download: '1' })}
                download
              >
                {t('projects.export')} MP3
              </a>
              <Button variant="ghost" disabled={busy} onClick={() => setDeleteTake(take)}>
                {t('clone.history_delete')}
              </Button>
            </div>
          </div>
        )}
        {selectedProjectTakes.length > 1 && (
          <div className="flex flex-wrap gap-2">
            {selectedProjectTakes.map((item) => (
              <Button
                key={item.id}
                size="xs"
                aria-pressed={item.id === take?.id}
                variant={item.id === take?.id ? 'secondary' : 'ghost'}
                onClick={() => setSelectedTakeId(item.id)}
              >
                {new Date(item.createdAt).toLocaleString(i18n.language)} ·{' '}
                {item.voiceName ?? providerName[item.provider]}
              </Button>
            ))}
          </div>
        )}
      </Block>
      <Block title={t('nav.transcribe')}>
        <div className="flex flex-wrap gap-2">
          {workspace.providers.transcription.map((engine) => (
            <Button
              key={engine}
              size="sm"
              variant={transcriptionProvider === engine ? 'secondary' : 'outline'}
              aria-pressed={transcriptionProvider === engine}
              onClick={() => setTranscriptionProvider(engine)}
            >
              {providerName[engine]}
            </Button>
          ))}
        </div>
        {!canTranscribe && (
          <p className="text-sm text-muted-foreground">{t('studioCloud.notConnected')}</p>
        )}
        <Button
          disabled={busy || !recording || !shareWithProviders || !canTranscribe}
          onClick={() =>
            void run(async () => {
              if (!recording) return;
              const form = new FormData();
              form.set('audio', await prepareCloudRecording(recording));
              form.set('provider', transcriptionProvider);
              form.set('confirm', 'true');
              const result = await cloud<{ text: string }>('transcribe', {
                method: 'POST',
                body: form,
              });
              setTranscript(result.text);
            })
          }
        >
          {t('nav.transcribe')}
        </Button>
        {transcript && <Textarea aria-label={t('nav.transcribe')} readOnly value={transcript} />}
      </Block>
      <AccountSettings workspace={workspace} busy={busy} run={run} />
      {deleteProfile && (
        <ConfirmDialog
          open
          title={t('clone.delete_profile')}
          description={t('clone.delete_profile_confirm', { name: deleteProfile.name })}
          confirmLabel={t('common.delete')}
          onOpenChange={(open) => {
            if (!open) setDeleteProfile(null);
          }}
          onConfirm={() => {
            const id = deleteProfile.id;
            setDeleteProfile(null);
            void run(() => cloud('profile', { method: 'DELETE' }, { id }));
          }}
        />
      )}
      {deleteTake && (
        <ConfirmDialog
          open
          title={t('clone.history_delete')}
          description={t('clone.delete_profile_confirm', {
            name: new Date(deleteTake.createdAt).toLocaleString(i18n.language),
          })}
          confirmLabel={t('common.delete')}
          onOpenChange={(open) => {
            if (!open) setDeleteTake(null);
          }}
          onConfirm={() => {
            const id = deleteTake.id;
            setDeleteTake(null);
            void run(() => cloud('audio', { method: 'DELETE' }, { id }));
          }}
        />
      )}
      {disconnect && (
        <ConfirmDialog
          open
          title={`${t('hosted.disconnect')} ${providerName[disconnect]}`}
          description={t('studioCloud.disconnectHelp')}
          confirmLabel={t('hosted.disconnect')}
          onOpenChange={(open) => {
            if (!open) setDisconnect(null);
          }}
          onConfirm={() => {
            const provider = disconnect;
            setDisconnect(null);
            void run(() => cloud('key', { method: 'DELETE' }, { provider }));
          }}
        />
      )}
    </div>
  );
}

type Runner = (task: () => Promise<unknown>, refresh?: boolean, done?: string) => Promise<void>;

function SignIn({
  signup,
  busy,
  run,
  messages,
}: {
  signup: 'open' | 'code' | 'closed';
  busy: boolean;
  run: Runner;
  messages: ReactNode;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'login' | 'signup' | 'invite'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      if (tab === 'invite') await cloud('signin', send({ code }));
      else
        await cloud(
          tab,
          send(tab === 'signup' ? { username, password, code } : { username, password }),
        );
      setPassword('');
      setCode('');
    });
  };
  const tabs = [
    ['login', 'account.sign_in'],
    ['signup', 'studioCloud.createAccount'],
    ['invite', 'studioSetup.code'],
  ] as const;
  return (
    <Block title={t('studioCloud.title')}>
      <div className="flex flex-wrap gap-2" role="tablist">
        {tabs.map(([value, label]) => (
          <Button
            key={value}
            size="sm"
            role="tab"
            aria-selected={tab === value}
            variant={tab === value ? 'secondary' : 'ghost'}
            onClick={() => setTab(value)}
          >
            {t(label)}
          </Button>
        ))}
      </div>
      {tab === 'signup' && signup === 'closed' ? (
        <p className="text-sm text-muted-foreground">{t('studioCloud.signupClosed')}</p>
      ) : (
        <form onSubmit={submit} className="space-y-3">
          {tab !== 'invite' && (
            <>
              <Field label={t('studioCloud.username')}>
                <Input
                  required
                  autoComplete="username"
                  minLength={tab === 'signup' ? 3 : 2}
                  maxLength={tab === 'signup' ? 32 : 48}
                  pattern={
                    tab === 'signup'
                      ? '[A-Za-z0-9][A-Za-z0-9\\-]{2,31}'
                      : '[A-Za-z0-9][A-Za-z0-9\\-]{1,47}'
                  }
                  title={t('studioCloud.usernameRule')}
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                />
              </Field>
              <Field label={t('studioCloud.password')}>
                <Input
                  required
                  type="password"
                  autoComplete={tab === 'signup' ? 'new-password' : 'current-password'}
                  minLength={tab === 'signup' ? 10 : 1}
                  maxLength={200}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </Field>
              {tab === 'signup' && (
                <p className="text-xs text-muted-foreground">
                  {t('studioCloud.usernameRule')} {t('studioCloud.weakPassword')}
                </p>
              )}
            </>
          )}
          {(tab === 'invite' || (tab === 'signup' && signup === 'code')) && (
            <Field label={t(tab === 'invite' ? 'studioSetup.code' : 'studioCloud.accessCode')}>
              <Input
                required
                maxLength={512}
                value={code}
                autoComplete="one-time-code"
                onChange={(event) => setCode(event.target.value)}
              />
            </Field>
          )}
          {messages}
          <Button disabled={busy} type="submit">
            {t(tab === 'signup' ? 'studioCloud.createAccount' : 'account.sign_in')}
          </Button>
        </form>
      )}
    </Block>
  );
}

function Providers({
  workspace,
  busy,
  run,
  onDisconnect,
  money,
}: {
  workspace: Workspace;
  busy: boolean;
  run: Runner;
  onDisconnect: (provider: Provider) => void;
  money: (micros: number) => string;
}) {
  const { t } = useTranslation();
  const [keys, setKeys] = useState<Record<Provider, string>>({
    elevenlabs: '',
    openai: '',
    groq: '',
  });
  const [limit, setLimit] = useState(String(workspace.own.limit / 1_000_000));
  return (
    <Block title={t('studioCloud.providers')}>
      <p className="text-xs text-muted-foreground">{t('studioCloud.providersHelp')}</p>
      <div className="divide-y rounded-lg border border-border">
        {PROVIDERS.map((name) => {
          const state = workspace.keys[name] ?? {};
          return (
            <div key={name} className="space-y-2 p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-sm font-medium">
                  {providerName[name]}{' '}
                  <span className="text-xs font-normal text-muted-foreground">
                    {t(providerUse[name])}
                  </span>
                </h3>
                <span className="text-xs text-muted-foreground">
                  {state.hint
                    ? t('studioCloud.connected', { hint: state.hint })
                    : state.operator
                      ? t('studioCloud.operatorKey')
                      : t('studioCloud.notConnected')}
                </span>
              </div>
              {state.hint ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => cloud('key-test', send({ provider: name })),
                        true,
                        'studioCloud.keyOk',
                      )
                    }
                  >
                    {t('settings.remote_backend_test')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => onDisconnect(name)}
                  >
                    {t('hosted.disconnect')}
                  </Button>
                </div>
              ) : (
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void run(
                      async () => {
                        await cloud('key', send({ provider: name, key: keys[name] }, 'PUT'));
                        setKeys((current) => ({ ...current, [name]: '' }));
                      },
                      true,
                      'studioCloud.keySaved',
                    );
                  }}
                >
                  <Input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`${providerName[name]} ${t('settings.llmp_api_key')}`}
                    placeholder={t('settings.llmp_api_key')}
                    className="max-w-xs"
                    required
                    minLength={16}
                    maxLength={256}
                    value={keys[name]}
                    onChange={(event) =>
                      setKeys((current) => ({ ...current, [name]: event.target.value }))
                    }
                  />
                  <Button size="sm" type="submit" disabled={busy || !keys[name].trim()}>
                    {t('settings.llmp_connect')}
                  </Button>
                  <a
                    className="text-xs text-primary underline"
                    href={keyPage[name]}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('settings.llmp_get_key')}
                  </a>
                </form>
              )}
            </div>
          );
        })}
      </div>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void run(
            () => cloud('limit', send({ monthly: Number(limit) }, 'PUT')),
            true,
            'studioCloud.saved',
          );
        }}
      >
        <Field label={t('studioCloud.limit')}>
          <Input
            type="number"
            min={0.5}
            max={1000}
            step={0.5}
            className="w-32"
            value={limit}
            onChange={(event) => setLimit(event.target.value)}
          />
        </Field>
        <Button size="sm" variant="outline" type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
        <span className="text-xs text-muted-foreground">
          {t('studioCloud.ownSpend', {
            used: money(workspace.own.reserved),
            limit: money(workspace.own.limit),
          })}
        </span>
      </form>
    </Block>
  );
}

function AccountSettings({
  workspace,
  busy,
  run,
}: {
  workspace: Workspace;
  busy: boolean;
  run: Runner;
}) {
  const { t } = useTranslation();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirmName, setConfirmName] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  return (
    <Block title={t('studioCloud.account')}>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void run(
            async () => {
              await cloud('password', send({ current, password: next }, 'PUT'));
              setCurrent('');
              setNext('');
            },
            true,
            'studioCloud.saved',
          );
        }}
      >
        <input type="text" hidden readOnly autoComplete="username" value={workspace.account.name} />
        {workspace.account.password && (
          <Field label={t('studioCloud.currentPassword')}>
            <Input
              type="password"
              required
              autoComplete="current-password"
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
            />
          </Field>
        )}
        <Field label={t('studioCloud.newPassword')}>
          <Input
            type="password"
            required
            minLength={10}
            maxLength={200}
            autoComplete="new-password"
            value={next}
            onChange={(event) => setNext(event.target.value)}
          />
        </Field>
        <Button size="sm" variant="outline" type="submit" disabled={busy}>
          {t('studioCloud.setPassword')}
        </Button>
      </form>
      {deleting ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() =>
              cloud(
                'account',
                send({ confirm: confirmName.trim(), password: confirmPassword }, 'DELETE'),
              ),
            );
          }}
        >
          <p className="text-sm text-destructive">{t('studioCloud.deleteAccountConfirm')}</p>
          <Field label={t('studioCloud.username')}>
            <Input
              required
              value={confirmName}
              onChange={(event) => setConfirmName(event.target.value)}
            />
          </Field>
          {workspace.account.password && (
            <Field label={t('studioCloud.password')}>
              <Input
                type="password"
                required
                autoComplete="current-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
              />
            </Field>
          )}
          <div className="flex gap-2">
            <Button
              variant="destructive"
              type="submit"
              disabled={busy || confirmName.trim() !== workspace.account.name}
            >
              {t('studioCloud.deleteAccount')}
            </Button>
            <Button variant="ghost" type="button" onClick={() => setDeleting(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      ) : (
        <Button variant="ghost" size="sm" onClick={() => setDeleting(true)}>
          {t('studioCloud.deleteAccount')}
        </Button>
      )}
    </Block>
  );
}
