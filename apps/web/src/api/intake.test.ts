import { afterEach, expect, it, vi } from 'vitest';
import {
  createDraft,
  deleteDraftPhoto,
  intakeRequest,
  setIntakeAccessToken,
  uploadDraftPhoto,
} from './intake';

afterEach(() => {
  vi.unstubAllGlobals();
  setIntakeAccessToken();
});

it('sends the same explicit command key and in-memory bearer token on a retry', async () => {
  const fetch = vi.fn().mockImplementation(async () => Response.json({ id: 'draft' }));
  vi.stubGlobal('fetch', fetch);
  setIntakeAccessToken('test-token');
  const body = {
    description: 'food',
    pickup_location: { address: 'test', latitude: 1, longitude: 1, timezone: 'UTC' },
  };
  await createDraft(body, 'same-key');
  await createDraft(body, 'same-key');
  const headers = fetch.mock.calls[1][1].headers;
  expect(headers['Idempotency-Key']).toBe('same-key');
  expect(headers.Authorization).toBe('Bearer test-token');
  expect(fetch.mock.calls[0][1].body).toBe(fetch.mock.calls[1][1].body);
});

it('surfaces a conflict instead of reporting submission success', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ code: 'stale_version', message: 'Refresh draft.' }, { status: 409 }),
      ),
  );
  await expect(intakeRequest('/donations')).rejects.toMatchObject({
    code: 'stale_version',
    status: 409,
  });
});

it('retains field validation messages for the review form', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json(
        {
          code: 'validation_error',
          message: 'Check details.',
          details: { 'body.donation.quantity_kg': 'Must be positive' },
        },
        { status: 422 },
      ),
    ),
  );
  await expect(intakeRequest('/donations')).rejects.toMatchObject({
    details: { 'body.donation.quantity_kg': 'Must be positive' },
  });
});

it('uploads photo bytes as the raw body with the image type', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ id: 'photo' }, { status: 201 }));
  vi.stubGlobal('fetch', fetch);
  const photo = new Blob(['jpeg'], { type: 'image/jpeg' });
  await expect(uploadDraftPhoto('draft-1', photo)).resolves.toEqual({ id: 'photo' });
  const [url, options] = fetch.mock.calls[0];
  expect(url).toBe('/api/v1/donation-drafts/draft-1/photos');
  expect(options.body).toBe(photo);
  expect(options.headers['Content-Type']).toBe('image/jpeg');
});

it('treats an empty 204 photo removal as success and surfaces a closed draft', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
  await expect(deleteDraftPhoto('draft-1', 'photo-1')).resolves.toBeUndefined();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ code: 'draft_closed', message: 'Already posted.' }, { status: 409 }),
      ),
  );
  await expect(deleteDraftPhoto('draft-1', 'photo-1')).rejects.toMatchObject({
    code: 'draft_closed',
    status: 409,
  });
});
