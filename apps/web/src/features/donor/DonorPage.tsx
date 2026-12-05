import { WorkflowProgress } from '../../components/WorkflowProgress';
import { Button } from '../../components/Button';
import { DonationTimeline } from '../../components/DonationTimeline';
import { getOrganization } from '../../api/session';
import { getCachedPanel, setCachedPanel, useCommand, useWorkspace } from '../../hooks/useWorkspace';
import {
  WorkspaceHeader,
  Notice,
  StatusBadge,
  Stats,
  formatTime,
  ConfirmAction,
  humanize,
} from '../../components/Workspace';
import { cancelDonation } from '../../api/workflow';
import { getDraft } from '../../api/intake';
import { locationInput, locationInstant, parseAllergens } from '../../api/time';
import { useEffect, useRef, useState } from 'react';
import { MapPin, OctagonAlert, Sparkles } from 'lucide-react';
import { FoodTile } from '../../components/WorkspaceIcon';
import { StepTracker, donationSteps } from '../../components/Delivery';
import { DonationPhotoPicker, PhotoGallery, PhotoImage, copyPhotos } from './DonationPhotos';
import type { FormEvent } from 'react';
import type {
  DonationInput,
  DraftRead,
  DonorIdentity,
  IntakeDonationRead,
  EvaluationRead,
  IntakePolicy,
  PhotoRead,
} from '../../api/generated/intake';
import {
  createDraft,
  demoEligibility,
  getDonorIdentity,
  getIntakePolicy,
  getDonation,
  getEvaluation,
  IntakeApiError,
  listDonations,
  submitDonation,
} from '../../api/intake';
import './donor.css';

type ReviewSummary = Record<
  | 'food_name'
  | 'quantity_kg'
  | 'portions'
  | 'category'
  | 'storage'
  | 'allergens'
  | 'safe_use_by'
  | 'start'
  | 'end',
  string
>;
const EMPTY_SUMMARY: ReviewSummary = {
  food_name: '',
  quantity_kg: '',
  portions: '',
  category: '',
  storage: '',
  allergens: '',
  safe_use_by: '',
  start: '',
  end: '',
};
/** The order-summary card mirrors the review form as the donor edits it. */
function readSummary(form: HTMLFormElement | null): ReviewSummary {
  if (!form) return EMPTY_SUMMARY;
  const values = new FormData(form);
  const text = (key: keyof ReviewSummary) => String(values.get(key) ?? '').trim();
  return Object.fromEntries(
    Object.keys(EMPTY_SUMMARY).map((key) => [key, text(key as keyof ReviewSummary)]),
  ) as ReviewSummary;
}
/** A datetime-local value, shown as entered (pickup-location time), e.g. "Dec 4, 6:00 PM". */
function shortTime(value: string) {
  const [day, time] = value.split('T');
  if (!day || !time) return value;
  const [year, month, date] = day.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, date, hour, minute)));
}

function RecentDonations({
  recent,
  nextCursor,
  paging,
  onSelect,
  onLoadMore,
}: {
  recent: IntakeDonationRead[];
  nextCursor: string | null | undefined;
  paging: boolean;
  onSelect: (item: IntakeDonationRead) => void;
  onLoadMore: () => void;
}) {
  return (
    <section className="recent-donations" aria-labelledby="recent-donations-title">
      <h2 id="recent-donations-title">Your latest donations</h2>
      {recent.length === 0 ? (
        <p className="form-hint">Posted donations will appear here.</p>
      ) : (
        <div className="row-list">
          {recent.map((item) => (
            <div className="recent-donation list-row" key={item.donation.id}>
              {item.photos?.length ? (
                <PhotoImage id={item.photos[0].id} alt="" className="row-photo" />
              ) : (
                <FoodTile category={item.donation.category} />
              )}
              <div className="row-main">
                <Button type="button" variant="ghost" onClick={() => onSelect(item)}>
                  {item.donation.food_name}
                </Button>
                <p>
                  {item.donation.quantity_kg} kg · Pickup by{' '}
                  {formatTime(
                    item.donation.pickup_window.end,
                    item.donation.pickup_location.timezone,
                  )}
                </p>
              </div>
              <div className="row-side">
                <StatusBadge status={item.donation.status} />
              </div>
            </div>
          ))}
        </div>
      )}
      {nextCursor && (
        <div className="load-more">
          <Button type="button" variant="secondary" busy={paging} onClick={onLoadMore}>
            Load older donations
          </Button>
        </div>
      )}
    </section>
  );
}

function errorText(error: unknown) {
  return error instanceof IntakeApiError
    ? `${error.message} ${Object.values(error.details).join(' ')}`
    : 'Could not reach the API. Your details are still here; please retry.';
}

export function DonorPage() {
  const setupCacheKey = `donor-setup:${getOrganization() ?? ''}`;
  const cachedSetup = getCachedPanel<{ identity: DonorIdentity; policy: IntakePolicy }>(
    setupCacheKey,
  );
  const dashboard = useWorkspace('donor', listDonations);
  const latestSnapshot = useRef(dashboard.data);
  latestSnapshot.current = dashboard.data;
  const cancellation = useCommand();
  const [nextCursor, setNextCursor] = useState<string | null | undefined>(
    dashboard.data?.next_cursor,
  );
  const [paging, setPaging] = useState(false);
  const [notice, setNotice] = useState('');
  const [history, setHistory] = useState<string>();
  const [identity, setIdentity] = useState<DonorIdentity | undefined>(cachedSetup?.identity);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [setupLoading, setSetupLoading] = useState(!cachedSetup);
  const [setupError, setSetupError] = useState('');
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  const [recovering, setRecovering] = useState(false);
  const [recoveryError, setRecoveryError] = useState('');
  const [draft, setDraft] = useState<DraftRead>();
  const [posted, setPosted] = useState<IntakeDonationRead>();
  const [recent, setRecent] = useState<IntakeDonationRead[]>(dashboard.data?.items ?? []);
  const [policy, setPolicy] = useState<IntakePolicy | undefined>(cachedSetup?.policy);
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [summary, setSummary] = useState<ReviewSummary>(EMPTY_SUMMARY);
  const [evaluation, setEvaluation] = useState<EvaluationRead>();
  const [polling, setPolling] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  // Photos to move onto the next draft after the donor edits the description.
  const carriedPhotos = useRef<PhotoRead[]>([]);
  const [pollRun, setPollRun] = useState(0);
  const draftKey = useRef(crypto.randomUUID());
  const submitKey = useRef(crypto.randomUUID());
  const evaluationKey = useRef(crypto.randomUUID());
  const formRef = useRef<HTMLFormElement>(null);
  const mounted = useRef(true);
  const selection = useRef({ id: undefined as string | undefined });
  const detailRequest = useRef(0);
  const recoveryRequest = useRef(0);

  function stopDraftRecovery() {
    recoveryRequest.current++;
    setRecovering(false);
    setRecoveryError('');
  }

  function selectDonation(value: IntakeDonationRead) {
    stopDraftRecovery();
    setNotice('');
    selection.current = { id: value.donation.id };
    detailRequest.current++;
    setHistory(undefined);
    setPosted(value);
  }

  async function refreshSelectedDonation() {
    const selected = selection.current;
    if (!selected.id) return;
    const request = ++detailRequest.current;
    try {
      const value = await getDonation(selected.id);
      if (mounted.current && selected === selection.current && request === detailRequest.current)
        setPosted(value);
    } catch (err) {
      if (mounted.current && selected === selection.current && request === detailRequest.current)
        setError(errorText(err));
    }
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const key = `donor-setup:${getOrganization() ?? ''}`;
    if (!getCachedPanel(key) || setupAttempt > 0) setSetupLoading(true);
    setSetupError('');
    void Promise.all([getDonorIdentity(), getIntakePolicy()])
      .then(([donor, configured]) => {
        if (active) {
          setCachedPanel(key, { identity: donor, policy: configured });
          setPolicy(configured);
          setIdentity(donor);
        }
      })
      .catch((err) => {
        if (active) setSetupError(errorText(err));
      })
      .finally(() => {
        if (active) setSetupLoading(false);
      });
    return () => {
      active = false;
    };
  }, [setupAttempt]);

  async function refreshWorkspace() {
    if (!identity || !policy) setSetupAttempt((attempt) => attempt + 1);
    await dashboard.refresh();
  }

  useEffect(() => {
    if (!dashboard.data) return;
    setRecent(dashboard.data.items);
    setNextCursor(dashboard.data.next_cursor);
    let active = true;
    const selected = selection.current;
    const request = ++detailRequest.current;
    if (posted)
      void getDonation(posted.donation.id)
        .then((value) => {
          if (active && selected === selection.current && request === detailRequest.current)
            setPosted(value);
        })
        .catch((e) => {
          if (active && selected === selection.current && request === detailRequest.current)
            setError(errorText(e));
        });
    return () => {
      active = false;
    };
  }, [dashboard.data, posted?.donation.id]);

  useEffect(() => {
    if (!identity) return;
    const key = 'foodbridge:draft:' + identity.organization_id;
    const id = sessionStorage.getItem(key);
    if (!id) return;
    let active = true;
    const request = ++recoveryRequest.current;
    const isCurrent = () =>
      active && request === recoveryRequest.current && sessionStorage.getItem(key) === id;
    setRecovering(true);
    setRecoveryError('');
    void getDraft(id)
      .then((value) => {
        if (!isCurrent()) return;
        if (value.status === 'review_required') {
          setDraft(value);
          setDescription(value.description);
          setReviewed(false);
          setNotice('Your saved draft is ready to review.');
        } else {
          // Only a confirmed server result can retire this exact recovery pointer.
          sessionStorage.removeItem(key);
        }
      })
      .catch((err) => {
        if (!isCurrent()) return;
        if (err instanceof IntakeApiError && err.status === 404) {
          sessionStorage.removeItem(key);
          setNotice('Your saved draft is no longer available. You can start a new donation.');
        } else {
          setRecoveryError(
            'Could not load your saved draft. It is still saved. Retry recovery or start a new donation.',
          );
        }
      })
      .finally(() => {
        if (active && request === recoveryRequest.current) setRecovering(false);
      });
    return () => {
      active = false;
    };
  }, [identity, recoveryAttempt]);

  useEffect(() => {
    if (!evaluation || evaluation.status !== 'pending') return;
    const controller = new AbortController();
    let stopped = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout>;
    setPolling(true);
    async function poll() {
      try {
        const result = await getEvaluation(evaluation!.id, controller.signal);
        if (stopped) return;
        setEvaluation(result);
        if (result.status === 'pending' && ++attempts < 30)
          timer = setTimeout(() => void poll(), 1000);
        else setPolling(false);
      } catch (err) {
        if (!stopped) {
          setError(errorText(err));
          setPolling(false);
        }
      }
    }
    timer = setTimeout(() => void poll(), 600);
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [evaluation?.id, evaluation?.status, pollRun]);

  async function describe(event: FormEvent) {
    event.preventDefault();
    if (!identity) return;
    stopDraftRecovery();
    setError('');
    setBusy(true);
    try {
      let value = await createDraft(
        { description, pickup_location: identity.pickup_location },
        draftKey.current,
      );
      const carried = carriedPhotos.current;
      carriedPhotos.current = [];
      if (carried.length && !value.photos?.length) {
        try {
          value = { ...value, photos: await copyPhotos(value.id, carried) };
        } catch {
          setNotice('Your photos could not be carried over. Please add them again.');
        }
      }
      setDraft(value);
      sessionStorage.setItem('foodbridge:draft:' + identity.organization_id, value.id);
      setReviewed(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function post(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!identity || !draft || !reviewed) return;
    stopDraftRecovery();
    setError('');
    const photos = draft.photos ?? [];
    if (photos.length < minPhotos) {
      setError(
        minPhotos === 1
          ? 'Add at least one photo of the food before posting.'
          : `Add at least ${minPhotos} photos of the food before posting.`,
      );
      return;
    }
    try {
      const values = new FormData(event.currentTarget);
      const text = (key: string) => String(values.get(key) ?? '').trim();
      const tokens = (key: string) =>
        text(key)
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean);
      const donation: DonationInput = {
        description: draft.description,
        food_name: text('food_name'),
        category: text('category') as DonationInput['category'],
        quantity_kg: Number(text('quantity_kg')),
        portions: text('portions') ? Number(text('portions')) : null,
        packaging_type: (text('packaging_type') || null) as DonationInput['packaging_type'],
        storage: text('storage') as DonationInput['storage'],
        dietary_tags: tokens('dietary_tags'),
        allergens: parseAllergens(text('allergens')),
        pickup_location: draft.pickup_location,
        pickup_window: {
          start: locationInstant(
            text('start'),
            draft.pickup_location.timezone ?? 'America/Los_Angeles',
          ),
          end: locationInstant(
            text('end'),
            draft.pickup_location.timezone ?? 'America/Los_Angeles',
          ),
        },
        safe_use_by: locationInstant(
          text('safe_use_by'),
          draft.pickup_location.timezone ?? 'America/Los_Angeles',
        ),
        handling_notes: text('handling_notes'),
      };
      setBusy(true);
      setError('');
      try {
        const value = await submitDonation(
          {
            draft_id: draft.id,
            expected_draft_version: draft.version,
            confirmed: true,
            donation,
            photo_ids: photos.map((photo) => photo.id),
          },
          submitKey.current,
        );
        selectDonation(value);
        sessionStorage.removeItem('foodbridge:draft:' + identity.organization_id);
        setRecent((items) => [value, ...items]);
      } catch (err) {
        if (err instanceof IntakeApiError && err.status === 409) {
          const fresh = await getDraft(draft.id);
          setDraft(fresh);
          setReviewed(false);
          if (fresh.donation_id) selectDonation(await getDonation(fresh.donation_id));
        }
        setError(errorText(err));
      } finally {
        setBusy(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Check the donation details.');
    }
  }

  async function preview() {
    if (!posted) return;
    setBusy(true);
    setError('');
    try {
      const value = await demoEligibility(posted.donation.id, evaluationKey.current);
      setEvaluation(value);
      setPollRun((run) => run + 1);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    // The review form renders with the draft's values; mirror them once it is in the page.
    setSummary(readSummary(formRef.current));
  }, [draft?.id, draft?.version]);

  async function loadOlder() {
    if (!nextCursor) return;
    setPaging(true);
    const requestedSnapshot = dashboard.data;
    try {
      const page = await listDonations(nextCursor);
      if (latestSnapshot.current !== requestedSnapshot) return;
      setRecent((old) => [...old, ...page.items]);
      setNextCursor(page.next_cursor);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPaging(false);
    }
  }

  function startAgain() {
    stopDraftRecovery();
    selection.current = { id: undefined };
    detailRequest.current++;
    setHistory(undefined);
    setDraft(undefined);
    setPosted(undefined);
    setEvaluation(undefined);
    setDescription('');
    carriedPhotos.current = [];
    draftKey.current = crypto.randomUUID();
    submitKey.current = crypto.randomUUID();
    evaluationKey.current = crypto.randomUUID();
    setError('');
    setNotice('');
    if (identity) sessionStorage.removeItem('foodbridge:draft:' + identity.organization_id);
  }

  /** Photos are part of what the donor confirms, so a change needs a fresh confirmation. */
  function changePhotos(photos: PhotoRead[]) {
    setDraft((current) => (current ? { ...current, photos } : current));
    setReviewed(false);
    submitKey.current = crypto.randomUUID();
  }

  const minPhotos = policy?.min_photos ?? 1;
  const maxPhotos = policy?.max_photos ?? 6;
  const draftPhotos = draft?.photos ?? [];
  const photosMissing = draftPhotos.length < minPhotos;
  const fields = draft?.extraction.fields;
  const timezone = draft?.pickup_location.timezone ?? 'America/Los_Angeles';
  const inProgress = recent.filter((item) =>
    ['submitted', 'matching', 'offered', 'reserved', 'pickup_assigned', 'picked_up'].includes(
      item.donation.status,
    ),
  ).length;
  const deliveredItems = recent.filter((item) => item.donation.status === 'delivered');
  const deliveredKg = deliveredItems.reduce((total, item) => total + item.donation.quantity_kg, 0);
  return (
    <section className="donor-workspace">
      <WorkspaceHeader
        eyebrow="Donor workspace"
        title={posted ? 'Donation posted' : 'Post today’s surplus'}
        {...dashboard}
        refresh={refreshWorkspace}
        loading={dashboard.loading || (setupLoading && !identity)}
      />
      {!posted && !draft && (
        <div className="send-banner">
          <div className="send-banner-copy">
            <h2>Extra food today? Send it where it’s needed.</h2>
            <p>
              Describe what’s left over. FoodBridge finds a nearby organization that can take it in
              time and arranges a volunteer driver to your door.
            </p>
          </div>
          <Stats
            items={[
              { label: 'Donations on this page', value: recent.length },
              { label: 'In progress', value: inProgress },
              {
                label: 'Delivered on this page',
                value: deliveredItems.length,
                hint: deliveredKg ? `${Math.round(deliveredKg * 10) / 10} kg of food` : undefined,
              },
            ]}
          />
        </div>
      )}
      {!posted && (
        <WorkflowProgress
          steps={['Describe', 'Review', 'Post']}
          current={draft ? 1 : 0}
          complete={false}
          label="Donation progress"
        />
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {identity?.mode === 'local_demo' && (
        <p className="demo-label">
          Local demo identity · {identity.display_name} · synthetic organization. Extraction and
          donation records are real local database operations.
        </p>
      )}
      {error && <Notice error>{error}</Notice>}
      {setupLoading && !identity && (
        <p role="status" className="loading-status">
          Loading donor details…
        </p>
      )}
      {setupError && (
        <div role="alert" className="notice error">
          {setupError}
          <Button
            variant="secondary"
            disabled={setupLoading}
            onClick={() => setSetupAttempt((attempt) => attempt + 1)}
          >
            Retry donor setup
          </Button>
        </div>
      )}
      {recovering && (
        <p role="status" className="loading-status">
          Loading your saved draft… You can start a new donation while it loads.
        </p>
      )}
      {recoveryError && (
        <div role="alert" className="notice error">
          {recoveryError}
          <Button variant="secondary" onClick={() => setRecoveryAttempt((attempt) => attempt + 1)}>
            Retry saved draft
          </Button>
        </div>
      )}
      {identity && !posted && (
        <div className={draft ? 'donor-columns is-checkout' : 'donor-columns'}>
          <div className="donor-sheet">
            {!draft ? (
              <form className="checkout-step" onSubmit={(event) => void describe(event)}>
                <h2>
                  <span className="step-number">1</span>What are you sending?
                </h2>
                <p className="form-hint">
                  Say it however you like. We fill in the details for you to check next.
                </p>
                <label htmlFor="description">Food description</label>
                <textarea
                  id="description"
                  required
                  maxLength={policy?.max_description_length ?? 2000}
                  rows={6}
                  value={description}
                  onChange={(event) => {
                    stopDraftRecovery();
                    setDescription(event.target.value);
                    draftKey.current = crypto.randomUUID();
                  }}
                  placeholder={
                    'Food: vegetable rice bowls. 20 meals, 10 kg. Refrigerated. Vegetarian. Allergens: soy. Today pickup 4 PM to 6 PM. Use by 8 PM.'
                  }
                />
                <p className="form-hint">
                  Include weight, storage, allergens and times. Missing details stay blank for you
                  to fill in.
                </p>
                <div className="actions form-actions">
                  <Button type="submit" busy={busy}>
                    {busy ? 'Checking…' : 'Review details'}
                  </Button>
                </div>
              </form>
            ) : (
              <form
                id="donation-review"
                ref={formRef}
                onSubmit={(event) => void post(event)}
                onChange={() => {
                  stopDraftRecovery();
                  setReviewed(false);
                  submitKey.current = crypto.randomUUID();
                  setSummary(readSummary(formRef.current));
                }}
              >
                <div className="checkout-step">
                  <div className="donor-row">
                    <h2>
                      <span className="step-number">2</span>Check the details
                    </h2>
                    <Button
                      variant="secondary"
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        stopDraftRecovery();
                        carriedPhotos.current = draft.photos ?? [];
                        setDraft(undefined);
                        draftKey.current = crypto.randomUUID();
                      }}
                    >
                      Edit description
                    </Button>
                  </div>
                  <p className="form-hint extraction-source">
                    <Sparkles size={14} aria-hidden="true" />
                    {draft.extraction.provider === 'rules'
                      ? 'Basic extraction · no model used'
                      : `Model proposal · ${draft.extraction.provider} · ${draft.extraction.model}`}
                    . Every field can be corrected.
                  </p>
                  {(draft.extraction.issues ?? []).length > 0 && (
                    <div className="review-issues">
                      <OctagonAlert size={20} aria-hidden="true" />
                      <div>
                        <strong>Please review</strong>
                        <ul>
                          {(draft.extraction.issues ?? []).map((issue, i) => (
                            <li key={`${issue.field}-${i}`}>{issue.message}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}
                  <label htmlFor="food_name">Food name</label>
                  <input
                    id="food_name"
                    name="food_name"
                    required
                    maxLength={200}
                    defaultValue={fields?.food_name ?? ''}
                  />
                  <div className="donor-fields is-three">
                    <div>
                      <label htmlFor="quantity_kg">Weight, kg</label>
                      <input
                        id="quantity_kg"
                        name="quantity_kg"
                        type="number"
                        min="0.001"
                        step="0.001"
                        required
                        defaultValue={fields?.quantity_kg ?? ''}
                      />
                    </div>
                    <div>
                      <label htmlFor="portions">
                        Meals / portions{' '}
                        {policy?.required_fields?.includes('portions')
                          ? '(required)'
                          : '(optional)'}
                      </label>
                      <input
                        id="portions"
                        name="portions"
                        required={policy?.required_fields?.includes('portions')}
                        type="number"
                        min="1"
                        step="1"
                        defaultValue={fields?.portions ?? ''}
                      />
                    </div>
                    <div>
                      <label htmlFor="packaging_type">
                        Packaging{' '}
                        {policy?.required_fields?.includes('packaging_type')
                          ? '(required)'
                          : '(optional)'}
                      </label>
                      <select
                        id="packaging_type"
                        name="packaging_type"
                        required={policy?.required_fields?.includes('packaging_type')}
                        defaultValue={fields?.packaging_type ?? ''}
                      >
                        <option value="">Unspecified</option>
                        <option value="boxed">Boxed</option>
                        <option value="sealed">Sealed</option>
                        <option value="bulk">Bulk</option>
                        <option value="other">Other</option>
                      </select>
                    </div>
                  </div>
                  <div className="donor-fields">
                    <div>
                      <label htmlFor="category">Category</label>
                      <select
                        id="category"
                        name="category"
                        required
                        defaultValue={fields?.category ?? ''}
                      >
                        <option value="" disabled>
                          Select category
                        </option>
                        {['prepared_meals', 'produce', 'bakery', 'dairy', 'pantry', 'other'].map(
                          (value) => (
                            <option key={value} value={value}>
                              {humanize(value)}
                            </option>
                          ),
                        )}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="storage">Storage needed</label>
                      <select
                        id="storage"
                        name="storage"
                        required
                        defaultValue={fields?.storage ?? ''}
                      >
                        <option value="" disabled>
                          Select storage
                        </option>
                        <option value="ambient">Ambient</option>
                        <option value="chilled">Chilled</option>
                        <option value="frozen">Frozen</option>
                      </select>
                    </div>
                  </div>
                  <label htmlFor="dietary_tags">Dietary tags (optional)</label>
                  <input
                    id="dietary_tags"
                    name="dietary_tags"
                    defaultValue={fields?.dietary_tags?.join(', ') ?? ''}
                    placeholder="vegetarian"
                  />
                </div>
                <div className="checkout-step">
                  <h2>
                    <span className="step-number">3</span>Add photos of the food
                  </h2>
                  <p className="form-hint">
                    Required. Show the food and its packaging so the recipient knows what is coming.
                    Photos are only shared through FoodBridge.
                  </p>
                  <DonationPhotoPicker
                    draftId={draft.id}
                    photos={draftPhotos}
                    min={minPhotos}
                    max={maxPhotos}
                    disabled={busy}
                    onChange={changePhotos}
                    onBusyChange={setPhotoBusy}
                  />
                </div>
                <div className="checkout-step is-safety">
                  <h2>
                    <span className="step-number">4</span>Confirm food safety
                  </h2>
                  <p className="form-hint">
                    Only you know this. FoodBridge never guesses allergens or how long food is safe.
                  </p>
                  <label htmlFor="allergens">Allergens (comma separated, or “none”)</label>
                  <input
                    id="allergens"
                    name="allergens"
                    required
                    defaultValue={
                      fields?.allergens == null
                        ? ''
                        : fields.allergens.length
                          ? fields.allergens.join(', ')
                          : 'none'
                    }
                    placeholder="soy, wheat"
                  />
                  <label htmlFor="safe_use_by">Safe-use deadline (donor confirmed)</label>
                  <input
                    id="safe_use_by"
                    name="safe_use_by"
                    type="datetime-local"
                    required
                    defaultValue={
                      fields?.safe_use_by ? locationInput(fields?.safe_use_by, timezone) : ''
                    }
                  />
                  <p className="form-hint">We never offer the food past this time.</p>
                </div>
                <div className="checkout-step">
                  <h2>
                    <span className="step-number">5</span>Pickup
                  </h2>
                  <p className="form-hint">
                    Times use the pickup location timezone: {draft.pickup_location.timezone}.
                  </p>
                  <div className="donor-fields">
                    <div>
                      <label htmlFor="start">Pickup starts</label>
                      <input
                        id="start"
                        name="start"
                        type="datetime-local"
                        required
                        defaultValue={
                          fields?.pickup_window?.start
                            ? locationInput(fields?.pickup_window?.start, timezone)
                            : ''
                        }
                      />
                    </div>
                    <div>
                      <label htmlFor="end">Pickup ends</label>
                      <input
                        id="end"
                        name="end"
                        type="datetime-local"
                        required
                        defaultValue={
                          fields?.pickup_window?.end
                            ? locationInput(fields?.pickup_window?.end, timezone)
                            : ''
                        }
                      />
                    </div>
                  </div>
                  <label htmlFor="handling_notes">
                    Pickup / handling notes{' '}
                    {policy?.required_fields?.includes('handling_notes')
                      ? '(required)'
                      : '(optional)'}
                  </label>
                  <textarea
                    id="handling_notes"
                    name="handling_notes"
                    required={policy?.required_fields?.includes('handling_notes')}
                    rows={2}
                    maxLength={1000}
                    defaultValue={fields?.handling_notes ?? ''}
                  />
                  <p className="pickup-address">
                    <MapPin size={16} aria-hidden="true" />
                    Pickup: {draft.pickup_location.address}
                  </p>
                </div>
              </form>
            )}
          </div>
          <aside className="donor-aside">
            {draft ? (
              <div className="order-summary">
                {draftPhotos.length ? (
                  <PhotoImage id={draftPhotos[0].id} alt="" className="summary-photo" />
                ) : (
                  <FoodTile category={summary.category || undefined} large />
                )}
                <div className="order-summary-body">
                  <h2>{summary.food_name || 'Your donation'}</h2>
                  <p className="muted">
                    {[
                      summary.quantity_kg && `${summary.quantity_kg} kg`,
                      summary.portions && `about ${summary.portions} portions`,
                      summary.category && humanize(summary.category),
                    ]
                      .filter(Boolean)
                      .join(' · ') || 'Details from your description'}
                  </p>
                  <dl className="summary-rows">
                    <div>
                      <dt>From</dt>
                      <dd>{draft.pickup_location.address}</dd>
                    </div>
                    <div>
                      <dt>Pickup</dt>
                      <dd>
                        {summary.start && summary.end
                          ? `${shortTime(summary.start)} – ${shortTime(summary.end)}`
                          : 'Add a pickup window'}
                      </dd>
                    </div>
                    <div>
                      <dt>Storage</dt>
                      <dd>{summary.storage ? humanize(summary.storage) : 'Choose storage'}</dd>
                    </div>
                    <div>
                      <dt>Allergens</dt>
                      <dd>{summary.allergens || 'Confirm allergens'}</dd>
                    </div>
                    <div>
                      <dt>Safe until</dt>
                      <dd>
                        {summary.safe_use_by ? shortTime(summary.safe_use_by) : 'Confirm a time'}
                      </dd>
                    </div>
                    <div>
                      <dt>Photos</dt>
                      <dd className={photosMissing ? 'summary-missing' : undefined}>
                        {photosMissing
                          ? `Add at least ${minPhotos}`
                          : `${draftPhotos.length} added`}
                      </dd>
                    </div>
                  </dl>
                  <label className="confirmation">
                    <input
                      type="checkbox"
                      form="donation-review"
                      checked={reviewed}
                      onChange={(event) => {
                        event.stopPropagation();
                        setReviewed(event.target.checked);
                      }}
                      required
                    />
                    I checked the photos, quantities, allergens, storage and all times. These are
                    the details I confirm.
                  </label>
                  <Button
                    type="submit"
                    form="donation-review"
                    size="large"
                    className="order-submit"
                    busy={busy}
                    disabled={!reviewed || photoBusy || photosMissing}
                  >
                    {busy ? 'Posting…' : 'Confirm and post donation'}
                  </Button>
                  {photosMissing && (
                    <p className="form-hint order-footnote summary-missing">
                      Add at least {minPhotos} photo{minPhotos === 1 ? '' : 's'} to post.
                    </p>
                  )}
                  <p className="form-hint order-footnote">
                    Free · you can cancel any time before pickup.
                  </p>
                </div>
              </div>
            ) : (
              <RecentDonations
                recent={recent}
                nextCursor={nextCursor}
                paging={paging}
                onSelect={(item) => {
                  selectDonation(item);
                  setError('');
                }}
                onLoadMore={loadOlder}
              />
            )}
          </aside>
        </div>
      )}
      {identity && !posted && draft && (
        <RecentDonations
          recent={recent}
          nextCursor={nextCursor}
          paging={paging}
          onSelect={(item) => {
            selectDonation(item);
            setError('');
          }}
          onLoadMore={loadOlder}
        />
      )}
      {posted && (
        <div className="posted-layout">
          <div className="donor-sheet posted-donation" aria-live="polite">
            <div className="posted-head">
              {posted.photos?.length ? (
                <PhotoImage id={posted.photos[0].id} alt="" className="row-photo" />
              ) : (
                <FoodTile category={posted.donation.category} />
              )}
              <div>
                <h2>{posted.donation.food_name}</h2>
                <p>
                  {posted.donation.quantity_kg} kg · {posted.donation.portions ?? 'Unspecified'}{' '}
                  portions
                </p>
              </div>
              <StatusBadge status={posted.donation.status} />
            </div>
            <PhotoGallery
              photos={posted.photos ?? []}
              label={`Photos of ${posted.donation.food_name}`}
            />
            <StepTracker
              steps={donationSteps(posted.donation.status)}
              label={`Progress for ${posted.donation.food_name}`}
            />
            <div className="donor-row posted-actions">
              {[
                'submitted',
                'needs_review',
                'matching',
                'offered',
                'reserved',
                'pickup_assigned',
              ].includes(posted.donation.status) && (
                <ConfirmAction
                  label="Cancel donation"
                  danger
                  disabled={cancellation.busy}
                  onConfirm={() => {
                    const selected = selection.current;
                    void (async () => {
                      try {
                        await cancellation.run(
                          `${posted.donation.id}:${posted.donation.version}:cancel`,
                          (key) => cancelDonation(posted.donation.id, posted.donation.version, key),
                        );
                        if (selected === selection.current) {
                          await refreshSelectedDonation();
                          if (selected === selection.current)
                            setNotice('Donation cancelled. Any active hold has been released.');
                        }
                        await dashboard.refresh();
                      } catch (e) {
                        await dashboard.refresh();
                        if (selected === selection.current) setError(errorText(e));
                      }
                    })();
                  }}
                >
                  Cancel this donation and release any reservation before pickup?
                </ConfirmAction>
              )}
              <Button
                variant="secondary"
                type="button"
                onClick={() => setHistory(posted.donation.id)}
              >
                View donation history
              </Button>
              <Button
                variant="secondary"
                type="button"
                onClick={() => void refreshSelectedDonation()}
              >
                Refresh status
              </Button>
              <Button type="button" onClick={startAgain}>
                Post another donation
              </Button>
            </div>
          </div>
          <aside className="donor-aside">
            <div className="panel">
              <h2 className="panel-title">Donation details</h2>
              <dl className="detail-grid">
                <div>
                  <dt>Status</dt>
                  <dd>{humanize(posted.donation.status)}</dd>
                </div>
                <div>
                  <dt>Urgency</dt>
                  <dd>{humanize(posted.urgency.priority)} · confirmed-deadline rule</dd>
                </div>
                <div>
                  <dt>Pickup ends</dt>
                  <dd>
                    {formatTime(
                      posted.donation.pickup_window.end,
                      posted.donation.pickup_location.timezone,
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Safe use by</dt>
                  <dd>
                    {formatTime(
                      posted.donation.safe_use_by,
                      posted.donation.pickup_location.timezone,
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Storage</dt>
                  <dd>{humanize(posted.donation.storage)}</dd>
                </div>
                <div>
                  <dt>Allergens</dt>
                  <dd>{posted.donation.allergens.join(', ') || 'None declared'}</dd>
                </div>
              </dl>
              <p className="form-hint">
                ID: {posted.donation.id}. Status updates follow confirmed workflow changes. Matching
                requires an available matching service.
              </p>
            </div>
            {identity?.mode === 'local_demo' &&
              ['submitted', 'matching', 'offered'].includes(posted.donation.status) && (
                <div className="eligibility-demo panel">
                  <h3>Try the eligibility worker</h3>
                  <p className="form-hint">
                    Uses synthetic recipients, a 14-minute route and a demo driver. It does not
                    reserve or match the food.
                  </p>
                  <Button type="button" onClick={() => void preview()} disabled={busy || polling}>
                    {polling ? 'Worker evaluating…' : 'Check demo recipients'}
                  </Button>
                  {evaluation?.status === 'pending' && !polling && (
                    <p role="status">
                      Still queued. Check the intake worker / relay, then retry this button with the
                      same request key.
                    </p>
                  )}
                  {evaluation?.failure_code && (
                    <p role="alert">{evaluation.failure_code.replaceAll('_', ' ')}</p>
                  )}
                  {evaluation?.result?.decisions.map((decision, index) => (
                    <div className="eligibility-decision" key={decision.recipient_organization_id}>
                      <strong>
                        Demo recipient {index + 1}:{' '}
                        {decision.eligible ? 'Eligible' : 'Not eligible'}
                      </strong>
                      <p>
                        {decision.reasons.length
                          ? decision.reasons
                              .map((reason) => reason.replaceAll('_', ' '))
                              .join(' · ')
                          : 'Category, diet, storage, capacity, route and driver checks passed.'}
                      </p>
                    </div>
                  ))}
                </div>
              )}
          </aside>
        </div>
      )}
      {history && (
        <DonationTimeline
          role="donor"
          id={history}
          version={posted?.donation.version}
          onClose={() => setHistory(undefined)}
        />
      )}
      <h2>Live donation activity</h2>
      <p className="form-hint">Updates received during this session.</p>
      <ol className="activity-list">
        {dashboard.events.map((event) => (
          <li key={event.event_id}>
            <strong>{humanize(event.event_type.replace('.v1', '').replaceAll('.', ' '))}</strong>
            <span>{formatTime(event.occurred_at)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
