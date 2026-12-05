import { sessionHeaders, setAccessToken } from './session';
import type {
  DonationSubmit,
  DraftCreate,
  DraftRead,
  DonorIdentity,
  IntakeDonationRead,
  EvaluationRead,
  DonationPage,
  IntakePolicy,
  PhotoRead,
} from './generated/intake';

export class IntakeApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public details: Record<string, string> = {},
  ) {
    super(message);
  }
}

// The gateway can provide an in-memory access token; never persist it in localStorage or URLs.

export function setIntakeAccessToken(token?: string) {
  setAccessToken(token);
}

function unreadable(status: number) {
  return new IntakeApiError(
    'invalid_response',
    'The service returned an unreadable response. Retry shortly.',
    status,
  );
}

/** Sends a request and throws the API error for a non-2xx response; the body is left unread. */
async function intakeFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const response = await fetch(`/api/v1${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...sessionHeaders(),
      ...options.headers,
    },
  });
  if (response.ok) return response;
  let body;
  try {
    body = await response.json();
  } catch {
    throw unreadable(response.status);
  }
  throw new IntakeApiError(
    body.code ?? 'request_failed',
    body.message ?? 'Request failed.',
    response.status,
    body.details ?? {},
  );
}

export async function intakeRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await intakeFetch(path, options);
  try {
    return (await response.json()) as T;
  } catch {
    throw unreadable(response.status);
  }
}
export const getDonorIdentity = () => intakeRequest<DonorIdentity>('/me');
export const createDraft = (body: DraftCreate, key: string) =>
  intakeRequest<DraftRead>('/donation-drafts', {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
export const submitDonation = (body: DonationSubmit, key: string) =>
  intakeRequest<IntakeDonationRead>('/donations', {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
export const getDonation = (id: string) => intakeRequest<IntakeDonationRead>(`/donations/${id}`);
export const listDonations = (cursor?: string | null) =>
  intakeRequest<DonationPage>(
    '/donations' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
  );
export const getDraft = (id: string) => intakeRequest<DraftRead>(`/donation-drafts/${id}`);
export const demoEligibility = (id: string, key: string) =>
  intakeRequest<EvaluationRead>(`/donations/${id}/demo-eligibility`, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
  });
export const getEvaluation = (id: string, signal?: AbortSignal) =>
  intakeRequest<EvaluationRead>(`/intake/evaluations/${id}`, { signal });

export const getIntakePolicy = () => intakeRequest<IntakePolicy>('/intake/policy');

/** Uploads image bytes as the request body; the server detects the type from the bytes. */
export const uploadDraftPhoto = (draftId: string, photo: Blob) =>
  intakeRequest<PhotoRead>(`/donation-drafts/${encodeURIComponent(draftId)}/photos`, {
    method: 'POST',
    headers: { 'Content-Type': photo.type || 'application/octet-stream' },
    body: photo,
  });
export const deleteDraftPhoto = async (draftId: string, photoId: string) => {
  await intakeFetch(
    `/donation-drafts/${encodeURIComponent(draftId)}/photos/${encodeURIComponent(photoId)}`,
    { method: 'DELETE' },
  );
};
/** Photo bytes need the session/organization headers, so an <img src> cannot load them directly. */
export const getPhotoBlob = async (photoId: string) =>
  (await intakeFetch(`/donation-photos/${encodeURIComponent(photoId)}`)).blob();
