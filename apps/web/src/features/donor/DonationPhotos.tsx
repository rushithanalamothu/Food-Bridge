import { useEffect, useRef, useState } from 'react';
import { Camera, ImagePlus, X } from 'lucide-react';
import { deleteDraftPhoto, getPhotoBlob, IntakeApiError, uploadDraftPhoto } from '../../api/intake';
import type { PhotoRead } from '../../api/generated/intake';

const ACCEPTED = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_EDGE = 1600;

/**
 * Downscales a photo to at most 1600 px and re-encodes it as JPEG. Re-encoding also drops the
 * camera metadata (such as GPS location) before the photo leaves the device. If the browser
 * cannot decode the file, an accepted type is sent unchanged and anything else is refused.
 */
export async function preparePhoto(file: File): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no canvas');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.85),
    );
    if (blob) return blob;
  } catch {
    // Fall through to the original file below.
  }
  if (ACCEPTED.includes(file.type)) return file;
  throw new Error(`${file.name} is not a JPEG, PNG or WebP photo.`);
}

/** Object URLs for photos this session has seen; photo bytes never change for an ID. */
const urls = new Map<string, Promise<string>>();

function rememberPhoto(id: string, blob: Blob) {
  urls.set(id, Promise.resolve(URL.createObjectURL(blob)));
}

function photoUrl(id: string) {
  let url = urls.get(id);
  if (!url) {
    url = getPhotoBlob(id).then((blob) => URL.createObjectURL(blob));
    url.catch(() => urls.delete(id));
    urls.set(id, url);
  }
  return url;
}

/** Copies photos to another draft, e.g. after the donor edits the description. */
export async function copyPhotos(draftId: string, photos: PhotoRead[]): Promise<PhotoRead[]> {
  const copied: PhotoRead[] = [];
  for (const photo of photos) {
    const blob = await fetch(await photoUrl(photo.id)).then((response) => response.blob());
    const value = await uploadDraftPhoto(draftId, blob);
    rememberPhoto(value.id, blob);
    copied.push(value);
  }
  return copied;
}

export function PhotoImage({
  id,
  alt,
  className,
}: {
  id: string;
  alt: string;
  className?: string;
}) {
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setFailed(false);
    photoUrl(id)
      .then((value) => active && setSrc(value))
      .catch(() => active && setFailed(true));
    return () => {
      active = false;
    };
  }, [id]);
  if (failed)
    return (
      <span className={`photo-missing ${className ?? ''}`.trim()} role="img" aria-label={alt}>
        Photo unavailable
      </span>
    );
  return src ? (
    <img src={src} alt={alt} className={className} />
  ) : (
    <span className={`photo-loading ${className ?? ''}`.trim()} aria-hidden="true" />
  );
}

export function PhotoGallery({ photos, label }: { photos: PhotoRead[]; label: string }) {
  if (!photos.length) return null;
  return (
    <ul className="photo-gallery" aria-label={label}>
      {photos.map((photo, index) => (
        <li key={photo.id}>
          <PhotoImage id={photo.id} alt={`${label}, photo ${index + 1}`} />
        </li>
      ))}
    </ul>
  );
}

export function DonationPhotoPicker({
  draftId,
  photos,
  min,
  max,
  disabled,
  onChange,
  onBusyChange,
}: {
  draftId: string;
  photos: PhotoRead[];
  min: number;
  max: number;
  disabled?: boolean;
  onChange: (photos: PhotoRead[]) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const latest = useRef(photos);
  latest.current = photos;
  const busy = Boolean(progress);

  function setBusy(value: string) {
    setProgress(value);
    onBusyChange?.(Boolean(value));
  }

  async function add(files: File[]) {
    setError('');
    const room = max - latest.current.length;
    if (files.length > room)
      setError(
        room > 0
          ? `Only ${room} more photo${room === 1 ? '' : 's'} can be added (up to ${max}).`
          : `You can add up to ${max} photos. Remove one first.`,
      );
    const chosen = files.slice(0, Math.max(0, room));
    try {
      for (const [index, file] of chosen.entries()) {
        setBusy(`Uploading photo ${index + 1} of ${chosen.length}…`);
        const blob = await preparePhoto(file);
        const value = await uploadDraftPhoto(draftId, blob);
        rememberPhoto(value.id, blob);
        if (!latest.current.some((photo) => photo.id === value.id)) {
          latest.current = [...latest.current, value];
          onChange(latest.current);
        }
      }
    } catch (err) {
      setError(
        err instanceof IntakeApiError || err instanceof Error
          ? err.message
          : 'Could not upload the photo. Please retry.',
      );
    } finally {
      setBusy('');
    }
  }

  async function remove(photo: PhotoRead) {
    setError('');
    setBusy('Removing photo…');
    try {
      await deleteDraftPhoto(draftId, photo.id);
      latest.current = latest.current.filter((item) => item.id !== photo.id);
      onChange(latest.current);
    } catch (err) {
      if (err instanceof IntakeApiError && err.status === 404) {
        latest.current = latest.current.filter((item) => item.id !== photo.id);
        onChange(latest.current);
      } else setError(err instanceof Error ? err.message : 'Could not remove the photo.');
    } finally {
      setBusy('');
    }
  }

  const missing = Math.max(0, min - photos.length);
  return (
    <div className="photo-picker">
      <ul className="photo-grid" aria-label="Food photos">
        {photos.map((photo, index) => (
          <li key={photo.id} className="photo-cell">
            <PhotoImage id={photo.id} alt={`Food photo ${index + 1}`} />
            <button
              type="button"
              className="photo-remove"
              aria-label={`Remove photo ${index + 1}`}
              disabled={disabled || busy}
              onClick={() => void remove(photo)}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </li>
        ))}
        {photos.length < max && (
          <li className="photo-cell">
            <button
              type="button"
              className="photo-add"
              disabled={disabled || busy}
              aria-describedby="photo-rule"
              onClick={() => input.current?.click()}
            >
              {photos.length ? (
                <ImagePlus size={24} aria-hidden="true" />
              ) : (
                <Camera size={24} aria-hidden="true" />
              )}
              <span>{photos.length ? 'Add more' : 'Add photos'}</span>
            </button>
          </li>
        )}
      </ul>
      <input
        ref={input}
        type="file"
        accept={ACCEPTED.join(',')}
        multiple
        hidden
        onChange={(event) => {
          // Keep this out of the review form's change handling and allow re-picking a file.
          event.stopPropagation();
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (files.length) void add(files);
        }}
      />
      <p
        id="photo-rule"
        className={missing ? 'form-hint photo-rule is-missing' : 'form-hint photo-rule'}
      >
        {missing
          ? `Add at least ${min} photo${min === 1 ? '' : 's'} so the recipient can see the food.`
          : `${photos.length} of up to ${max} photos added.`}{' '}
        JPEG, PNG or WebP.
      </p>
      {progress && (
        <p role="status" className="loading-status">
          {progress}
        </p>
      )}
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
    </div>
  );
}
