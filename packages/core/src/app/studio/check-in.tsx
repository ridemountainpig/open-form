import { ArrowLeft, Camera, CameraOff, Check, CircleAlert, LogIn, Search, X } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ApiError,
  type Attendance,
  type CheckInResult,
  type CheckInSummary,
  checkIn,
  formPath,
  type SubmissionPage,
  undoCheckIn,
  useResource,
} from './api.ts';
import { useT } from './i18n.tsx';
import { useReadOnly, useSession } from './session.tsx';
import { Button, Card, cx, ErrorNotice, Segmented, Skeleton } from './ui.tsx';

const LIST_LIMIT = 500;
/** The camera keeps seeing a ticket after it's read: the same one is ignored this long. */
const SAME_TICKET_MS = 4000;

type Outcome =
  | { kind: 'ok' | 'already'; result: CheckInResult }
  | { kind: 'invalid'; message: string };

type Detector = (video: HTMLVideoElement) => Promise<string | null>;

type BarcodeDetectorLike = {
  detect(source: CanvasImageSource): Promise<Array<{ rawValue: string }>>;
};

/** The browser's own QR reader where there is one (Chrome on Android), else jsQR (Safari). */
async function createDetector(): Promise<Detector> {
  const Native = (
    globalThis as {
      BarcodeDetector?: {
        new (opts: { formats: string[] }): BarcodeDetectorLike;
        getSupportedFormats?(): Promise<string[]>;
      };
    }
  ).BarcodeDetector;
  if (Native && (await Native.getSupportedFormats?.())?.includes('qr_code')) {
    const detector = new Native({ formats: ['qr_code'] });
    return async (video) => (await detector.detect(video))[0]?.rawValue ?? null;
  }
  const { default: jsQR } = await import('jsqr');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return async (video) => {
    if (!ctx || !video.videoWidth) return null;
    // A ticket fills the middle of the frame; reading a smaller copy keeps phones cool.
    const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return (
      jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })?.data ?? null
    );
  };
}

function feedback(ok: boolean) {
  try {
    navigator.vibrate?.(ok ? 80 : [60, 60, 60]);
  } catch {}
}

export function CheckIn() {
  const { formId = '' } = useParams();
  const t = useT();
  const readOnly = useReadOnly();
  const summary = useResource<CheckInSummary>(`${formPath(formId)}/check-ins`, { refresh: 5000 });
  const [counts, setCounts] = useState<Attendance>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [undoError, setUndoError] = useState<string>();
  const session = useSession();
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [show, setShow] = useState<'all' | 'waiting' | 'arrived'>('all');
  const params = new URLSearchParams({ limit: String(LIST_LIMIT) });
  if (search) params.set('q', search);
  const list = useResource<SubmissionPage>(`${formPath(formId)}/submissions?${params}`, {
    scope: `check-in:${formId}`,
    refresh: 5000,
  });

  useEffect(() => {
    if (summary.data) setCounts({ total: summary.data.total, checkedIn: summary.data.checkedIn });
  }, [summary.data]);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    document.title = `${t('checkin.title')} · ${summary.data?.title ?? formId}`;
  }, [t, summary.data?.title, formId]);

  const reloadList = list.reload;
  const reloadSummary = summary.reload;
  // Scans can finish out of order: only the newest one gets to speak.
  const latest = useRef(0);
  const submit = useCallback(
    async (by: { ticket: string } | { id: string }) => {
      const attempt = ++latest.current;
      setUndoError(undefined);
      try {
        const result = await checkIn(formId, by);
        if (attempt !== latest.current) return;
        setCounts({ total: result.total, checkedIn: result.checkedIn });
        setOutcome({ kind: result.status === 'checked-in' ? 'ok' : 'already', result });
        feedback(result.status === 'checked-in');
        reloadList();
        reloadSummary();
      } catch (err) {
        if (attempt !== latest.current) return;
        const status = err instanceof ApiError ? err.status : 0;
        const message =
          status === 400
            ? t('checkin.invalidDetail')
            : status === 404
              ? t('checkin.deleted')
              : err instanceof Error
                ? err.message
                : String(err);
        setOutcome({ kind: 'invalid', message });
        feedback(false);
      }
    },
    [formId, reloadList, reloadSummary, t],
  );

  // A ticket scanned with the phone's own camera app opens this page with it in the hash.
  useEffect(() => {
    if (readOnly) return;
    const fromHash = () => {
      const ticket = new URLSearchParams(window.location.hash.slice(1)).get('ticket');
      if (!ticket) return;
      history.replaceState(null, '', window.location.pathname + window.location.search);
      void submit({ ticket });
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
    return () => window.removeEventListener('hashchange', fromHash);
  }, [readOnly, submit]);

  const undo = async (id: string) => {
    setUndoError(undefined);
    try {
      const result = await undoCheckIn(formId, id);
      setCounts({ total: result.total, checkedIn: result.checkedIn });
      setOutcome((shown) =>
        shown?.kind !== 'invalid' && shown?.result.attendee.id === id ? undefined : shown,
      );
    } catch (err) {
      setUndoError(`${t('checkin.undoFailed')} ${err instanceof Error ? err.message : ''}`.trim());
    }
    reloadList();
    reloadSummary();
  };

  if (summary.error) {
    const missing = summary.error instanceof ApiError && summary.error.status === 404;
    return (
      <Page formId={formId} title={formId}>
        {missing ? (
          <Card className="p-4 text-sm text-zinc-600 dark:text-zinc-400">
            {t('checkin.noTickets')}
          </Card>
        ) : (
          <ErrorNotice error={summary.error} />
        )}
      </Page>
    );
  }

  const nameField = summary.data?.name ?? null;
  const emailColumn = list.data?.columns.find((column) => column.type === 'email')?.key;
  const items = (list.data?.items ?? []).filter((item) =>
    show === 'all' ? true : show === 'arrived' ? item.checkedInAt : !item.checkedInAt,
  );
  const timeOf = (iso: string) =>
    new Date(iso).toLocaleTimeString(t.locale, { hour: '2-digit', minute: '2-digit' });

  return (
    <Page formId={formId} title={summary.data?.title ?? formId}>
      <Counts counts={counts} />

      {outcome && (
        <OutcomeBanner
          outcome={outcome}
          time={timeOf}
          onUndo={outcome.kind === 'ok' ? () => undo(outcome.result.attendee.id) : undefined}
          onClose={() => setOutcome(undefined)}
        />
      )}

      {undoError && (
        <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-400">
          {undoError}
        </p>
      )}

      {readOnly ? (
        <Card className="mt-4 flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-zinc-600 dark:text-zinc-400">
          {t('checkin.readOnly')}
          {session?.info.signIn && (
            <Button variant="primary" onClick={session.openSignIn}>
              <LogIn />
              {t('session.submit')}
            </Button>
          )}
        </Card>
      ) : (
        <Scanner onTicket={(ticket) => submit({ ticket })} />
      )}

      <section className="mt-8">
        <h2 className="text-sm font-semibold">{t('checkin.list')}</h2>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <label className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('checkin.search')}
              className="focus-ring h-9 w-full rounded-md border border-zinc-200 bg-white pr-3 pl-8 text-sm dark:border-zinc-800 dark:bg-zinc-900"
            />
          </label>
          <Segmented<'all' | 'waiting' | 'arrived'>
            label={t('checkin.list')}
            value={show}
            onChange={setShow}
            options={[
              { value: 'all', label: t('checkin.all') },
              { value: 'waiting', label: t('checkin.waiting') },
              { value: 'arrived', label: t('checkin.arrived') },
            ]}
          />
        </div>

        {!list.data && list.error ? (
          <div className="mt-3">
            <ErrorNotice error={list.error} />
          </div>
        ) : !list.data ? (
          <Skeleton className="mt-3 h-40 w-full" />
        ) : items.length === 0 ? (
          <p className="mt-6 text-center text-sm text-zinc-500">{t('checkin.empty')}</p>
        ) : (
          <ul className="mt-3 divide-y divide-zinc-100 overflow-hidden rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
            {items.map((item) => {
              const name = nameField ? item.data[nameField] : undefined;
              const email = emailColumn ? item.data[emailColumn] : undefined;
              return (
                <li
                  key={item.id}
                  className="flex items-center gap-3 bg-white px-3 py-2.5 dark:bg-zinc-900/60"
                >
                  <span
                    className={cx(
                      'grid size-6 shrink-0 place-items-center rounded-full [&_svg]:size-3.5',
                      item.checkedInAt
                        ? 'bg-emerald-500 text-white'
                        : 'border border-zinc-300 dark:border-zinc-700',
                    )}
                    aria-label={item.checkedInAt ? t('checkin.arrived') : t('checkin.waiting')}
                    role="img"
                  >
                    {item.checkedInAt && <Check />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {typeof name === 'string' && name ? name : `#${item.number}`}
                    </p>
                    <p className="truncate text-xs text-zinc-500">
                      #{item.number}
                      {typeof email === 'string' && email ? ` · ${email}` : ''}
                      {item.checkedInAt ? ` · ${timeOf(item.checkedInAt)}` : ''}
                    </p>
                  </div>
                  {!readOnly &&
                    (item.checkedInAt ? (
                      <Button variant="ghost" onClick={() => undo(item.id)}>
                        {t('checkin.undo')}
                      </Button>
                    ) : (
                      <Button onClick={() => submit({ id: item.id })}>
                        {t('checkin.checkIn')}
                      </Button>
                    ))}
                </li>
              );
            })}
          </ul>
        )}
        {list.data && list.data.total > LIST_LIMIT && (
          <p className="mt-3 text-xs text-zinc-500">{t('checkin.more', { n: LIST_LIMIT })}</p>
        )}
      </section>
    </Page>
  );
}

function Page({ formId, title, children }: { formId: string; title: string; children: ReactNode }) {
  const t = useT();
  return (
    <div className="min-h-dvh bg-zinc-50 dark:bg-zinc-950">
      <div className="mx-auto max-w-xl px-4 pt-4 pb-16 sm:pt-8">
        <Link
          to={`/studio/${encodeURIComponent(formId)}`}
          className="focus-ring inline-flex items-center gap-1.5 rounded-md text-[13px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 [&_svg]:size-3.5"
        >
          <ArrowLeft />
          {t('checkin.back')}
        </Link>
        <h1 className="mt-3 text-xl font-semibold tracking-tight">
          {t('checkin.title')}
          <span className="font-normal text-zinc-500"> · {title}</span>
        </h1>
        <div className="mt-5">{children}</div>
      </div>
    </div>
  );
}

function Counts({ counts }: { counts: Attendance | undefined }) {
  const t = useT();
  if (!counts) return <Skeleton className="h-24 w-full" />;
  const share = counts.total ? counts.checkedIn / counts.total : 0;
  return (
    <Card className="p-4">
      <div className="grid grid-cols-2 gap-4">
        <div>
          <p className="text-xs font-medium text-zinc-500">{t('checkin.arrived')}</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums" data-testid="checked-in">
            {counts.checkedIn}
            <span className="text-base font-normal text-zinc-400"> / {counts.total}</span>
          </p>
        </div>
        <div>
          <p className="text-xs font-medium text-zinc-500">{t('checkin.waiting')}</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">
            {Math.max(0, counts.total - counts.checkedIn)}
          </p>
        </div>
      </div>
      <div
        className="mt-4 h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={counts.total}
        aria-valuenow={counts.checkedIn}
      >
        <div className="h-full rounded-full bg-emerald-500" style={{ width: `${share * 100}%` }} />
      </div>
    </Card>
  );
}

function Scanner({ onTicket }: { onTicket: (ticket: string) => void }) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  const [on, setOn] = useState(false);
  const [problem, setProblem] = useState<'blocked' | 'insecure'>();
  const last = useRef<{ text: string; at: number } | undefined>(undefined);
  const report = useRef(onTicket);
  report.current = onTicket;

  useEffect(() => {
    if (!on) return;
    let stopped = false;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: false,
        });
        if (stopped || !video.current) {
          // Stopped while the camera was opening: let it go.
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        video.current.srcObject = stream;
        await video.current.play();
        const detect = await createDetector();
        const tick = async () => {
          if (stopped || !video.current) return;
          const text = await detect(video.current).catch(() => null);
          if (stopped) return;
          const now = Date.now();
          if (text && (text !== last.current?.text || now - last.current.at > SAME_TICKET_MS)) {
            last.current = { text, at: now };
            report.current(text);
          } else if (text && last.current) {
            last.current.at = now;
          }
          timer = setTimeout(tick, 150);
        };
        void tick();
      } catch {
        if (!stopped) {
          setProblem('blocked');
          setOn(false);
        }
      }
    })();
    return () => {
      stopped = true;
      clearTimeout(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };
  }, [on]);

  const start = () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setProblem('insecure');
      return;
    }
    setProblem(undefined);
    setOn(true);
  };

  return (
    <div className="mt-4">
      {on ? (
        <div className="relative overflow-hidden rounded-xl bg-black">
          <video
            ref={video}
            className="aspect-square w-full object-cover"
            muted
            playsInline
            aria-label={t('checkin.pointCamera')}
          />
          <div className="pointer-events-none absolute inset-[18%] rounded-2xl border-2 border-white/80 shadow-[0_0_0_9999px_rgb(0_0_0/0.35)]" />
          <p className="absolute inset-x-0 bottom-3 text-center text-xs text-white/90">
            {t('checkin.pointCamera')}
          </p>
          <Button className="absolute top-3 right-3" onClick={() => setOn(false)}>
            <CameraOff />
            {t('checkin.stopCamera')}
          </Button>
        </div>
      ) : (
        <Button variant="primary" className="h-11 w-full text-sm" onClick={start}>
          <Camera />
          {t('checkin.startCamera')}
        </Button>
      )}
      {problem && (
        <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
          {problem === 'insecure' ? t('checkin.cameraInsecure') : t('checkin.cameraBlocked')}
        </p>
      )}
    </div>
  );
}

function OutcomeBanner({
  outcome,
  time,
  onUndo,
  onClose,
}: {
  outcome: Outcome;
  time: (iso: string) => string;
  onUndo?: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const tone =
    outcome.kind === 'ok'
      ? 'border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-100'
      : outcome.kind === 'already'
        ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100'
        : 'border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950/50 dark:text-red-100';
  const attendee = outcome.kind === 'invalid' ? undefined : outcome.result.attendee;
  const heading =
    outcome.kind === 'ok'
      ? t('checkin.ok')
      : outcome.kind === 'already'
        ? t('checkin.already', { time: time(attendee?.checkedInAt ?? '') })
        : t('checkin.invalid');
  return (
    <div
      role="status"
      aria-live="assertive"
      data-testid="check-in-outcome"
      data-kind={outcome.kind}
      className={cx('mt-4 flex items-start gap-3 rounded-xl border p-4', tone)}
    >
      <span className="mt-0.5 shrink-0 [&_svg]:size-6">
        {outcome.kind === 'ok' ? <Check /> : outcome.kind === 'already' ? <CircleAlert /> : <X />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-base font-semibold">{heading}</p>
        {attendee ? (
          <p className="mt-0.5 truncate text-lg">
            {attendee.name ?? `#${attendee.number}`}
            {attendee.name && <span className="text-sm opacity-70"> · #{attendee.number}</span>}
          </p>
        ) : (
          outcome.kind === 'invalid' && (
            <p className="mt-0.5 text-sm opacity-80">{outcome.message}</p>
          )
        )}
      </div>
      {onUndo && (
        <Button variant="ghost" onClick={onUndo}>
          {t('checkin.undo')}
        </Button>
      )}
      <button
        type="button"
        onClick={onClose}
        className="focus-ring rounded-md p-1 opacity-60 hover:opacity-100 [&_svg]:size-4"
        aria-label={t('common.close')}
      >
        <X />
      </button>
    </div>
  );
}
