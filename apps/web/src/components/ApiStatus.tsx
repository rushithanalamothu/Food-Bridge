import { useEffect, useState } from 'react';
import { getLiveStatus } from '../api/health';

export function ApiStatus() {
  const [message, setMessage] = useState('Checking service status…');
  useEffect(() => {
    const controller = new AbortController();
    void getLiveStatus(controller.signal)
      .then((data) => setMessage(`Service online · v${data.version}`))
      .catch(() => {
        if (!controller.signal.aborted)
          setMessage('Service temporarily unavailable. Try refreshing the page.');
      });
    return () => controller.abort();
  }, []);
  return (
    <p role="status" className="api-status">
      {message}
    </p>
  );
}
